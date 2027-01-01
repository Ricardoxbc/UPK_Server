import type { KeyObject } from 'node:crypto'
import { MongoClient, type Db, type Document } from 'mongodb'
import { config } from './config.js'
import { clients, pushStates, type Client, type PushState, type PushStateEntry } from './db.js'
import { syncSettings, webCommandsFor } from './components.js'
import { filterSupportSubscriptions } from './supportDevices.js'
import { sendPush, vapidKeyObject, type PushSubscriptionKeys, type SendOptions, type VapidKeys } from './webPush.js'

/*
 * Notificaciones push de UPK Web. Cada PUSH_INTERVAL_MINUTES (10) revisa, uno por uno, los negocios con acceso web y
 * sincronización activa: abre su base de MongoDB (la copia de UPK Sync), mira si hay dispositivos suscritos
 * (pushSubscriptions, las escribe UPK Web) y avisa solo de lo nuevo desde la última revisión (pushStates):
 *   - outOfStock: productos que se agotaron (todos los usuarios).
 *   - lowStock: productos que llegaron a su stock mínimo sin agotarse (administradores).
 *   - payables: deudas con proveedores que vencieron (administradores).
 *   - receivables: cuentas por cobrar cuyo plazo venció (administradores).
 *   - appDown: la app del negocio dejó de procesar las órdenes web (administradores).
 *   - dailySummary: ventas, abonos, agotados y pedidos sin atender del día, una vez por día (administradores que lo
 *     activaron). Cada dispositivo elige cuándo (`summaryAt`): al apagarse el equipo en la tarde o a una hora. No
 *     depende del horario de silencio: la hora la eligió el usuario.
 *   - catalogOrders: pedido nuevo del catálogo web (todos los usuarios). No se revisa: lo envía al momento
 *     lib/catalogOrders.ts al recibir el pedido, también en el horario de silencio (un cliente está esperando).
 * Los `kinds` son los mismos de UPK Web (src/lib/pushKinds.ts): si se agrega uno allá, agregarlo aquí.
 *
 * Horario de silencio de 21:00 a 7:00 (PUSH_TIMEZONE): no se envía ni se marca nada como avisado, así la primera
 * revisión de las 7:00 resume lo acumulado. La primera revisión de un negocio solo guarda lo que hay (no avisa de
 * todo lo que ya estaba agotado o vencido).
 */

export type PushKind = 'outOfStock' | 'lowStock' | 'payables' | 'receivables' | 'appDown' | 'catalogOrders' | 'dailySummary'
const ADMIN_ONLY: Record<PushKind, boolean> = {
  outOfStock: false, lowStock: true, payables: true, receivables: true, appDown: true, catalogOrders: false, dailySummary: true,
}
/** Los que hay que activar a mano: si faltan en la suscripción, están apagados. */
const OPT_IN = new Set<PushKind>(['dailySummary'])

const QUIET_FROM = 21
const QUIET_TO = 7
/** Sin latido del procesador durante este tiempo = la app no responde (UPK Web lo marca a los 90 s; aquí con margen). */
const APP_DOWN_MS = 15 * 60_000
/** Lo que deja de estar agotado o vencido se olvida 24 h después de verlo por última vez. */
const FORGET_MS = 24 * 3600_000
/** Tope de elementos leídos por revisión (una base anormal no debe llenar la memoria). */
const MAX_ITEMS = 5000
const DAY_MS = 86_400_000
/** Resumen «al apagarse el equipo»: desde esta hora se mira si se apagó… */
const SHUTDOWN_FROM = 13
/** …y si a esta sigue encendido, llega igual. */
const SHUTDOWN_LIMIT = 21
/** Antes de esta hora un equipo sin responder puede ser un corte o el almuerzo: se espera más. */
const EVENING_FROM = 17
const EARLY_SHUTDOWN_MS = 45 * 60_000
/** Campos de la suscripción que hacen falta para enviar. */
const SUB_FIELDS = { _id: 0, endpoint: 1, keys: 1, isAdmin: 1, kinds: 1, userId: 1, supportDeviceId: 1, summaryAt: 1, summaryDay: 1 }

interface SubscriptionDoc extends PushSubscriptionKeys {
  isAdmin?: boolean
  userId?: number
  /** Dispositivo de soporte de la sesión que la creó (solo el usuario de soporte; ver supportDevices.ts). */
  supportDeviceId?: string | null
  kinds?: Partial<Record<PushKind, boolean>>
  /** Cuándo llega el resumen del día: 'shutdown' (o sin el dato) = al apagarse el equipo; un número = esa hora. */
  summaryAt?: 'shutdown' | number
  /** Último día resumido a este dispositivo (lo escribe este servicio). */
  summaryDay?: string
}

export interface PushMessage {
  kind: PushKind | 'test'
  title: string
  body: string
  url: string
  tag: string
  level: 'error' | 'warning' | 'info'
}

interface Item {
  key: string
  label: string
}

interface Snapshot {
  outOfStock: Item[]
  lowStock: Item[]
  payables: Item[]
  receivables: Item[]
  /** null = la app no tiene procesador de órdenes (nunca dejó latido): no se avisa. */
  appDown: boolean | null
  /** Última señal del equipo (procesador de órdenes o UPK Sync), en ms. */
  aliveAt: number | null
}

let vapid: { keys: VapidKeys; key: KeyObject } | null = null
let timer: NodeJS.Timeout | null = null
let running = false

/** Arranca las revisiones periódicas. Sin claves VAPID no hace nada. */
export function startPushNotifications(): void {
  if (!config.push.vapid) {
    console.log('[push] Sin VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY: las notificaciones push están desactivadas.')
    return
  }
  vapid = { keys: config.push.vapid, key: vapidKeyObject(config.push.vapid) }
  const every = config.push.intervalMinutes * 60_000
  // La primera, un minuto después de arrancar (no compite con el arranque)
  setTimeout(() => void runCycle(), 60_000).unref()
  timer = setInterval(() => void runCycle(), every)
  timer.unref()
  console.log(`[push] Notificaciones push cada ${config.push.intervalMinutes} min (zona ${config.push.timeZone}).`)
}

export function stopPushNotifications(): void {
  if (timer) clearInterval(timer)
  timer = null
}

/** Hora (0-23) y fecha YYYY-MM-DD en la zona de los negocios. */
export function localClock(now: Date, timeZone = config.push.timeZone): { hour: number; day: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((p) => [p.type, p.value]))
  return { hour: Number(parts.hour), day: `${parts.year}-${parts.month}-${parts.day}` }
}

export function isQuietHour(hour: number): boolean {
  return hour >= QUIET_FROM || hour < QUIET_TO
}

/** Una revisión de todos los negocios. No se solapa con la anterior si esta tarda. */
export async function runCycle(now = new Date()): Promise<void> {
  if (running || !vapid) return
  running = true
  const started = Date.now()
  let checked = 0
  let sent = 0
  try {
    const list = await clients().find(
      { active: true, webAccess: true },
      { projection: { clientId: 1, name: 1, active: 1, webAccess: 1, syncService: 1 } },
    ).toArray()
    for (const client of list) {
      const web = webCommandsFor(client, syncSettings(client))
      if (!web.enabled || !web.mongoUri || !web.mongoDb) continue
      checked++
      sent += await checkClient(client, web.mongoUri, web.mongoDb, now)
    }
  } catch (e) {
    console.error('[push] Error en la revisión:', e instanceof Error ? e.message : e)
  } finally {
    running = false
  }
  if (checked > 0) console.log(`[push] Revisión: ${checked} negocio(s), ${sent} notificación(es) enviada(s) (${Date.now() - started} ms)`)
}

/** Conexión corta a la base de un negocio (una a la vez, pool mínimo). También la usa el panel (Equipos web). */
export async function withClientDb<T>(mongoUri: string, mongoDb: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const mc = new MongoClient(mongoUri, {
    maxPoolSize: 2, serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000, socketTimeoutMS: 30_000, appName: 'upk-server-push',
  })
  try {
    await mc.connect()
    return await fn(mc.db(mongoDb))
  } finally {
    await mc.close().catch(() => {})
  }
}

/** Revisa un negocio. Devuelve cuántas notificaciones se entregaron. Nunca lanza. */
async function checkClient(client: Client, mongoUri: string, mongoDb: string, now: Date): Promise<number> {
  const clientId = client.clientId
  try {
    return await withClientDb(mongoUri, mongoDb, async (db) => {
      const subs = await filterSupportSubscriptions(db, await db.collection<SubscriptionDoc>('pushSubscriptions')
        .find({}, { projection: SUB_FIELDS }).toArray())
      if (subs.length === 0) {
        await saveStatus(clientId, now, { subscriptions: 0, error: null })
        return 0
      }
      const { hour, day } = localClock(now)
      const quiet = isQuietHour(hour)
      const snap = await snapshot(db, day, now)
      const prev = await pushStates().findOne({ _id: clientId })
      const { messages, next } = plan(prev, snap, now.getTime(), quiet)
      await pushStates().replaceOne({ _id: clientId }, { ...next, updatedAt: now }, { upsert: true })
      const summaries = await sendSummaries(db, client, subs, snap.aliveAt, now)
      if (messages.length === 0 && summaries.sent + summaries.failed === 0) {
        await saveStatus(clientId, now, { subscriptions: subs.length, error: null })
        return 0
      }
      // A quien le acaba de llegar el resumen porque el equipo se apagó no le hace falta «la app no responde»
      const r = await deliver(db, subs, messages, origin(client), (sub, m) => m.kind === 'appDown' && summaries.shutdown.has(sub.endpoint))
      r.sent += summaries.sent
      r.failed += summaries.failed
      r.lastError ??= summaries.lastError
      await saveStatus(clientId, now, { subscriptions: subs.length - r.gone, error: r.lastError, sent: r.sent, failed: r.failed })
      console.log(`[push] ${clientId}: ${[...messages.map((m) => m.kind), ...(summaries.sent + summaries.failed ? ['dailySummary'] : [])].join(', ')} → ${r.sent} enviada(s), ${r.failed} fallida(s)` +
        (r.gone ? `, ${r.gone} suscripción(es) vencida(s) borrada(s)` : ''))
      return r.sent
    })
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    console.error(`[push] ${clientId}: ${error}`)
    await saveStatus(clientId, now, { error }).catch(() => {})
    return 0
  }
}

async function saveStatus(
  clientId: string,
  now: Date,
  s: { subscriptions?: number; error: string | null; sent?: number; failed?: number },
): Promise<void> {
  const set: Document = { 'pushStatus.lastRunAt': now, 'pushStatus.error': s.error }
  if (s.subscriptions !== undefined) set['pushStatus.subscriptions'] = s.subscriptions
  if (s.sent !== undefined) {
    set['pushStatus.lastSentAt'] = now
    set['pushStatus.sent'] = s.sent
    set['pushStatus.failed'] = s.failed ?? 0
  }
  await clients().updateOne({ clientId }, { $set: set })
}

const money = (n: unknown) =>
  typeof n === 'number' && Number.isFinite(n)
    ? `$${n.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : ''

const joinParts = (...parts: (string | undefined | null)[]) => parts.map((p) => p?.trim()).filter(Boolean).join(' · ')

/** Lo que hay ahora en la base del negocio. */
async function snapshot(db: Db, today: string, now: Date): Promise<Snapshot> {
  const [products, low, payables, receivables, beats] = await Promise.all([
    // Sin los bultos: se agotan porque se agotó uno de sus productos, que ya se avisa
    db.collection('products').find(
      { stock: { $lte: 0 }, className: { $ne: 'ProductoBulto' } },
      { projection: { _id: 0, className: 1, id_local: 1, description: 1 } },
    )
      .limit(MAX_ITEMS).toArray(),
    // En el mínimo o por debajo, con mínimo configurado y aún con existencia (agotado = outOfStock)
    db.collection('products').find(
      { minStock: { $gt: 0 }, stock: { $gt: 0 }, $expr: { $lte: ['$stock', '$minStock'] } },
      { projection: { _id: 0, className: 1, id_local: 1, description: 1, stock: 1 } },
    ).limit(MAX_ITEMS).toArray(),
    // Igual que UPK Web (Deudas, estado "overdue"): dueDate es "YYYY-MM-DD" y se compara con el día del negocio
    db.collection('payables').find(
      { paid: false, dueDate: { $lt: today } },
      { projection: { _id: 0, id_local: 1, concept: 1, beneficiary: 1, 'supplier.name': 1, debtUsd: 1 } },
    ).limit(MAX_ITEMS).toArray(),
    // Igual que UPK Web (CREDIT_STAGES): vencida en cuanto pasan los días de crédito del cliente, como el rojo de la app
    db.collection('receivables').aggregate([
      { $match: { paid: { $ne: true } } },
      {
        $lookup: {
          from: 'customers', localField: 'account.identification', foreignField: 'identification',
          pipeline: [{ $project: { _id: 0, creditDays: 1 } }], as: '_customer',
        },
      },
      { $addFields: { creditDays: { $ifNull: [{ $first: '$_customer.creditDays' }, 0] } } },
      { $match: { $expr: { $gt: ['$$NOW', { $add: ['$date', { $multiply: ['$creditDays', DAY_MS] }] }] } } },
      { $project: { _id: 0, id_local: 1, 'account.name': 1, debtUsd: 1 } },
      { $limit: MAX_ITEMS },
    ]).toArray(),
    db.collection<{ _id: string; lastSeenAt?: Date; lastSyncAt?: Date }>('heartbeats')
      .find({ _id: { $in: ['desktopCommandProcessor', 'syncService'] } }, { projection: { lastSeenAt: 1, lastSyncAt: 1 } }).toArray(),
  ])
  const at = (v: Date | undefined) => (v ? new Date(v).getTime() : null)
  const seen = at(beats.find((b) => b._id === 'desktopCommandProcessor')?.lastSeenAt)
  const synced = at(beats.find((b) => b._id === 'syncService')?.lastSyncAt)
  return {
    outOfStock: products.map((p) => ({ key: `${p.className ?? ''}:${p.id_local}`, label: String(p.description ?? `Producto ${p.id_local}`) })),
    lowStock: low.map((p) => ({
      key: `${p.className ?? ''}:${p.id_local}`,
      label: `${p.description ?? `Producto ${p.id_local}`} (${Number(p.stock).toLocaleString('es-VE', { maximumFractionDigits: 3 })})`,
    })),
    payables: payables.map((p) => ({
      key: String(p.id_local),
      label: joinParts(p.supplier?.name || p.beneficiary, p.concept, money(p.debtUsd)) || `Deuda #${p.id_local}`,
    })),
    receivables: receivables.map((r) => ({
      key: String(r.id_local),
      label: joinParts(r.account?.name, money(r.debtUsd)) || `Cuenta #${r.id_local}`,
    })),
    appDown: seen === null ? null : now.getTime() - seen > APP_DOWN_MS,
    aliveAt: seen === null && synced === null ? null : Math.max(seen ?? 0, synced ?? 0),
  }
}

/**
 * ¿Le toca ahora el resumen del día a este dispositivo? Una vez por día. `false` si no lo activó.
 * 'shutdown': el equipo dio señales hoy y dejó de darlas (15 min desde las 17:00, 45 min antes), o ya son las 21:00.
 */
export function summaryDue(
  sub: Pick<SubscriptionDoc, 'isAdmin' | 'kinds' | 'summaryAt' | 'summaryDay'>, aliveAt: number | null, now: Date,
): false | 'hour' | 'shutdown' {
  const { hour, day } = localClock(now)
  if (!wants(sub, 'dailySummary') || sub.summaryDay === day) return false
  if (typeof sub.summaryAt === 'number') return hour >= sub.summaryAt ? 'hour' : false
  if (hour >= SHUTDOWN_FROM && aliveAt !== null && localClock(new Date(aliveAt)).day === day
    && now.getTime() - aliveAt > (hour >= EVENING_FROM ? APP_DOWN_MS : EARLY_SHUTDOWN_MS)) return 'shutdown'
  return hour >= SHUTDOWN_LIMIT ? 'hour' : false
}

/** Texto del resumen, o null si ese día no hubo movimiento (negocio cerrado). */
async function summaryMessage(db: Db, day: string): Promise<PushMessage | null> {
  type Totals = { count: number; usd: number }
  const totals = (collection: string, field: string) => db.collection(collection).aggregate<Totals>([
    { $match: { day } }, { $group: { _id: null, count: { $sum: 1 }, usd: { $sum: `$${field}` } } },
  ]).toArray().then((r) => r[0] ?? { count: 0, usd: 0 })
  // Lo vendido hoy, de contado y a crédito, para saber qué se agotó hoy (y no todo lo que ya estaba agotado)
  const soldToday = (collection: string) => db.collection(collection)
    .find({ day }, { projection: { _id: 0, 'items.productId': 1, 'items.className': 1 } }).limit(MAX_ITEMS).toArray()
  const [sales, payments, credits, orders, sold, lent] = await Promise.all([
    totals('sales', 'totalUsd'), totals('receivablePayments', 'usd'), totals('receivables', 'totalUsd'),
    db.collection('catalogOrders').countDocuments({ status: 'new' }),
    soldToday('sales'), soldToday('receivables'),
  ])
  if (sales.count + payments.count + credits.count === 0) return null
  const keys = new Set([...sold, ...lent].flatMap((s) => (s.items ?? []) as { productId?: number; className?: string }[])
    .filter((i) => i.productId).map((i) => `${i.className ?? 'Producto'}:${i.productId}`))
  const ids = [...new Set([...keys].map((k) => Number(k.split(':')[1])))]
  const out = (await db.collection('products').find(
    { id_local: { $in: ids }, stock: { $lte: 0 } }, { projection: { _id: 0, className: 1, id_local: 1, description: 1 } },
  ).toArray()).filter((p) => keys.has(`${p.className ?? 'Producto'}:${p.id_local}`))
  return {
    kind: 'dailySummary', level: 'info', tag: 'daily-summary', url: '/ventas',
    title: `Resumen de hoy · ${money(sales.usd)}`,
    body: [
      joinParts(
        sales.count ? plural(sales.count, '1 venta', 'ventas') : 'Sin ventas',
        credits.count ? `${plural(credits.count, '1 crédito', 'créditos')} (${money(credits.usd)})` : null,
        payments.count ? `${plural(payments.count, '1 abono', 'abonos')} (${money(payments.usd)})` : null,
      ),
      out.length ? `Se agotó: ${summary(out.map((p) => ({ key: '', label: String(p.description ?? 'Producto') })), 2)}` : '',
      orders ? `${plural(orders, '1 pedido', 'pedidos')} sin atender` : '',
    ].filter(Boolean).join('\n'),
  }
}

/** Envía el resumen del día a los dispositivos a los que les toca. `shutdown`: los que lo recibieron porque el equipo se apagó. */
async function sendSummaries(db: Db, client: Client, subs: SubscriptionDoc[], aliveAt: number | null, now: Date) {
  const result = { sent: 0, failed: 0, lastError: null as string | null, shutdown: new Set<string>() }
  const due = subs.map((sub) => ({ sub, why: summaryDue(sub, aliveAt, now) })).filter((d) => d.why)
  if (due.length === 0) return result
  const { day } = localClock(now)
  const message = await summaryMessage(db, day)
  if (!message) return result
  const collection = db.collection('pushSubscriptions')
  for (const { sub, why } of due) {
    // Se anota antes de enviar: si algo falla en medio, mejor un resumen menos que uno repetido cada 10 minutos
    await collection.updateOne({ endpoint: sub.endpoint }, { $set: { summaryDay: day } })
    const r = await deliver(db, [sub], [message], origin(client))
    result.sent += r.sent
    result.failed += r.failed
    result.lastError ??= r.lastError
    if (r.sent && why === 'shutdown') result.shutdown.add(sub.endpoint)
    // Falla pasajera del servicio de avisos: se vuelve a intentar en la próxima revisión del mismo día
    if (r.failed) await collection.updateOne({ endpoint: sub.endpoint }, { $unset: { summaryDay: '' } })
  }
  return result
}

/** Claves nuevas respecto a lo ya avisado y el estado siguiente (lo visto ahora + lo que se olvida a las 24 h). */
export function diffItems(prev: PushStateEntry[] | undefined, current: Item[], now: number): { fresh: Item[]; next: PushStateEntry[] } {
  const known = new Map((prev ?? []).map((e) => [e.k, e.t]))
  const fresh = current.filter((i) => !known.has(i.key))
  const keys = new Set(current.map((i) => i.key))
  const next: PushStateEntry[] = [...keys].map((k) => ({ k, t: now }))
  for (const [k, t] of known) if (!keys.has(k) && now - t < FORGET_MS) next.push({ k, t })
  return { fresh, next }
}

/** Lista corta para el cuerpo: "A, B, C y 4 más". */
function summary(items: Item[], max = 3): string {
  const names = items.slice(0, max).map((i) => i.label)
  const rest = items.length - names.length
  const text = rest > 0 ? `${names.join(', ')} y ${rest} más` : names.join(', ')
  return text.length > 180 ? `${text.slice(0, 177)}…` : text
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : `${n.toLocaleString('es-VE')} ${many}`)

/** Decide qué avisar y cómo queda el estado. */
export function plan(
  prev: PushState | null,
  snap: Snapshot,
  now: number,
  quiet: boolean,
): { messages: PushMessage[]; next: Omit<PushState, '_id' | 'updatedAt'> } {
  const appDown = snap.appDown === true
  if (!prev || quiet) {
    // Primera revisión: se guarda todo como ya avisado. En silencio solo se sigue el estado de la app (así una app
    // cerrada por la noche no avisa a las 7:00); lo demás queda pendiente para la primera revisión del día.
    return {
      messages: [],
      next: prev
        ? { outOfStock: prev.outOfStock, lowStock: prev.lowStock ?? diffItems(undefined, snap.lowStock, now).next, payables: prev.payables, receivables: prev.receivables, appDown }
        : {
          outOfStock: diffItems(undefined, snap.outOfStock, now).next,
          lowStock: diffItems(undefined, snap.lowStock, now).next,
          payables: diffItems(undefined, snap.payables, now).next,
          receivables: diffItems(undefined, snap.receivables, now).next,
          appDown,
        },
    }
  }
  const out = diffItems(prev.outOfStock, snap.outOfStock, now)
  // Estado guardado antes de existir lowStock: la primera vez solo se anota lo que ya está bajo (no avisa de todo)
  const low = prev.lowStock ? diffItems(prev.lowStock, snap.lowStock, now) : { fresh: [], next: diffItems(undefined, snap.lowStock, now).next }
  const pay = diffItems(prev.payables, snap.payables, now)
  const rec = diffItems(prev.receivables, snap.receivables, now)
  const messages: PushMessage[] = []
  if (out.fresh.length > 0) {
    messages.push({
      kind: 'outOfStock', level: 'info', tag: 'out-of-stock', url: '/productos?stock=out',
      title: out.fresh.length === 1 ? 'Producto agotado' : `${plural(out.fresh.length, '', 'productos agotados')}`,
      body: summary(out.fresh),
    })
  }
  if (low.fresh.length > 0) {
    messages.push({
      kind: 'lowStock', level: 'info', tag: 'low-stock', url: '/productos/reportes',
      title: low.fresh.length === 1 ? 'Stock bajo' : plural(low.fresh.length, '', 'productos con stock bajo'),
      body: summary(low.fresh),
    })
  }
  if (pay.fresh.length > 0) {
    messages.push({
      kind: 'payables', level: 'warning', tag: 'payables', url: '/mas/deudas?estado=overdue',
      title: pay.fresh.length === 1 ? 'Deuda vencida' : plural(pay.fresh.length, '', 'deudas vencidas'),
      body: summary(pay.fresh, 2),
    })
  }
  if (rec.fresh.length > 0) {
    messages.push({
      kind: 'receivables', level: 'warning', tag: 'receivables', url: '/ventas/cuentas-por-cobrar?estado=late',
      title: rec.fresh.length === 1 ? 'Cuenta por cobrar vencida' : plural(rec.fresh.length, '', 'cuentas por cobrar vencidas'),
      body: summary(rec.fresh, 2),
    })
  }
  if (appDown && !prev.appDown) {
    messages.push({
      kind: 'appDown', level: 'error', tag: 'app-down', url: '/mas/notificaciones',
      title: 'La app del negocio no responde',
      body: 'Los cambios desde UPK Web no se aplicarán hasta que la app vuelva a abrirse en el equipo servidor.',
    })
  }
  return { messages, next: { outOfStock: out.next, lowStock: low.next, payables: pay.next, receivables: rec.next, appDown } }
}

function wants(sub: Pick<SubscriptionDoc, 'kinds' | 'isAdmin'>, kind: PushKind): boolean {
  // Un tipo agregado después de que el dispositivo se suscribió (no está guardado) cuenta como encendido, salvo OPT_IN
  return (sub.kinds?.[kind] ?? !OPT_IN.has(kind)) === true && (!ADMIN_ONLY[kind] || sub.isAdmin === true)
}

function sendOptions(m: PushMessage): SendOptions {
  return {
    // "La app no responde" pierde sentido después de unas horas; lo demás sigue valiendo un día
    ttl: m.kind === 'appDown' ? 4 * 3600 : 24 * 3600,
    // Pedido: cada uno es distinto, no se reemplazan entre sí (el tag lleva el número)
    urgency: m.level === 'error' ? 'high' : 'normal',
    // Un mensaje pendiente del mismo tipo (dispositivo apagado) se reemplaza por el nuevo
    topic: m.tag,
  }
}

/**
 * Negocio que envía el aviso. Un mismo navegador puede tener abiertos varios negocios en UPK Web (una sola suscripción
 * push para todos): con esto el service worker abre el aviso en su negocio, no en el que esté abierto, y los avisos
 * de igual tipo de dos negocios no se reemplazan entre sí.
 */
function origin(client: Client): { clientId: string; business: string } {
  return { clientId: client.clientId, business: client.name || client.clientId }
}

/** Envía los mensajes a los dispositivos que los eligieron y borra las suscripciones vencidas. */
async function deliver(db: Db, subs: SubscriptionDoc[], messages: PushMessage[], from: { clientId: string; business: string },
  skip: (sub: SubscriptionDoc, m: PushMessage) => boolean = () => false) {
  if (!vapid) throw new Error('Push desactivado')
  let sent = 0
  let failed = 0
  let lastError: string | null = null
  const gone = new Set<string>()
  for (const sub of subs) {
    for (const m of messages) {
      if (m.kind !== 'test' && (!wants(sub, m.kind) || skip(sub, m))) continue
      if (gone.has(sub.endpoint)) break
      const r = await sendPush(sub, { title: m.title, body: m.body, url: m.url, tag: m.tag, level: m.level, ...from }, vapid.keys, vapid.key, sendOptions(m))
      if (r.ok) {
        sent++
      } else if (r.gone) {
        gone.add(sub.endpoint)
      } else {
        failed++
        lastError = `${r.status || ''} ${r.error}`.trim()
      }
    }
  }
  if (gone.size > 0) await db.collection('pushSubscriptions').deleteMany({ endpoint: { $in: [...gone] } })
  return { sent, failed, gone: gone.size, lastError }
}

/** Aviso al momento de un pedido nuevo del catálogo (lib/catalogOrders.ts). Nunca lanza por un dispositivo. */
export async function sendCatalogOrderPush(client: Client, db: Db, o: {
  number: number; totalUsd: number; buyer: string; items: number; note: string
}): Promise<void> {
  if (!vapid) return
  const subs = await filterSupportSubscriptions(db, await db.collection<SubscriptionDoc>('pushSubscriptions')
    .find({}, { projection: SUB_FIELDS }).toArray())
  if (!subs.length) return
  const body = joinParts(o.buyer, plural(o.items, '1 producto', 'productos'), o.note ? `«${o.note.slice(0, 80)}»` : null)
  await deliver(db, subs, [{
    kind: 'catalogOrders', title: `Pedido nuevo del catálogo · ${money(o.totalUsd)}`, body,
    url: `/ventas/pedidos?n=${o.number}`, tag: `catalogOrder-${o.number}`, level: 'warning',
  }], origin(client))
}

export type TestResult = { ok: true } | { ok: false; error: 'disabled' | 'not_found' | 'gone' | 'failed'; detail?: string }

/** Notificación de prueba a un dispositivo (botón "Enviar prueba" de UPK Web). */
export async function sendTestPush(client: Client, endpoint: string): Promise<TestResult> {
  if (!vapid) return { ok: false, error: 'disabled' }
  const web = webCommandsFor(client, syncSettings(client))
  if (!web.enabled || !web.mongoUri || !web.mongoDb) return { ok: false, error: 'not_found' }
  return withClientDb(web.mongoUri, web.mongoDb, async (db) => {
    const sub = await db.collection<SubscriptionDoc>('pushSubscriptions')
      .findOne({ endpoint }, { projection: { _id: 0, endpoint: 1, keys: 1 } })
    if (!sub || !vapid) return { ok: false, error: 'not_found' } as const
    const r = await sendPush(sub, {
      title: 'Notificaciones activadas',
      body: 'Así te avisará UPK Web de productos agotados, deudas vencidas y más.',
      url: '/mas/notificaciones', tag: 'test', level: 'info', ...origin(client),
    }, vapid.keys, vapid.key, { ttl: 600, urgency: 'high' })
    if (r.ok) return { ok: true } as const
    if (r.gone) {
      await db.collection('pushSubscriptions').deleteOne({ endpoint })
      return { ok: false, error: 'gone' } as const
    }
    return { ok: false, error: 'failed', detail: `${r.status || ''} ${r.error}`.trim() } as const
  })
}
