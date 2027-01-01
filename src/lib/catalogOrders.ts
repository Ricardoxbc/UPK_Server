import { randomBytes } from 'node:crypto'
import { MongoClient, type Db } from 'mongodb'
import { clients, type Client } from './db.js'
import { syncSettings, webCommandsFor } from './components.js'
import { catalogStatus } from './catalog.js'
import { sendCatalogOrderPush } from './pushNotifications.js'

/*
 * Pedidos del catálogo web que llegan «directo a la tienda» (fase 4). El comprador envía el pedido desde la página
 * pública (Cloudflare Pages, functions/c), que lo verifica con Turnstile y lo reenvía aquí con CATALOG_ORDERS_TOKEN.
 * Así Vercel no recibe nada de los compradores y este servidor solo recibe pedidos ya verificados.
 *
 * - Se guarda en la base del negocio (catalogOrders); UPK Web los lista en Ventas › Pedidos.
 * - Precio y existencia se toman de la copia de UPK Sync al recibirlo (el precio del catálogo publicado puede tener
 *   minutos de atraso); los que no se pueden pedir (agotados, quitados del catálogo) se rechazan con su id para que
 *   la página los saque del carrito.
 * - El comprador ve el estado con un token aleatorio (sin datos personales en la dirección).
 * - Topes en memoria por IP y por negocio, y un máximo de pendientes por negocio.
 */

const MAX_ITEMS = 50
const MAX_QTY = 999
const MAX_PENDING = 300
const IP_WINDOW_MS = 10 * 60_000
const IP_MAX = 4
const CLIENT_WINDOW_MS = 3600_000
const CLIENT_MAX = 60
/** Los pedidos facturados o descartados se borran solos (TTL de expireAt). */
export const CLOSED_TTL_DAYS = 90

export interface OrderInput {
  slug: string
  ip: string
  buyer: { name: string; phone: string; address: string }
  note: string
  /** variant: lo que eligió el comprador en el catálogo («Negro · 128 GB»), detalles de UPK Web. */
  items: { id: string; qty: number; variant?: string }[]
}

export type CreateResult =
  | { ok: true; number: number; token: string }
  | { ok: false; status: 400 | 404 | 409 | 429; error: string; message: string; unavailable?: string[] }

interface CatalogSettingsDoc {
  enabled?: boolean
  products?: { mode?: string; categoryIds?: number[]; priceLevel?: number; stock?: string }
  orders?: { channel?: string; askName?: boolean; askAddress?: boolean }
}

// ---------------------------------------------------------------- conexiones

/** Conexiones a las bases de los negocios que recibieron pedidos hace poco (se cierran tras 5 min sin uso). */
const pool = new Map<string, { mc: MongoClient; used: number }>()
const IDLE_MS = 5 * 60_000

async function businessDb(uri: string, dbName: string): Promise<Db> {
  const key = `${uri}\n${dbName}`
  const found = pool.get(key)
  if (found) {
    found.used = Date.now()
    return found.mc.db(dbName)
  }
  const mc = new MongoClient(uri, {
    maxPoolSize: 2, serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000, socketTimeoutMS: 20_000, appName: 'upk-server-orders',
  })
  await mc.connect()
  pool.set(key, { mc, used: Date.now() })
  return mc.db(dbName)
}

setInterval(() => {
  const now = Date.now()
  for (const [key, entry] of pool) {
    if (now - entry.used > IDLE_MS) {
      pool.delete(key)
      void entry.mc.close().catch(() => {})
    }
  }
}, 60_000).unref()

export async function closeOrderConnections(): Promise<void> {
  const all = [...pool.values()]
  pool.clear()
  await Promise.all(all.map((e) => e.mc.close().catch(() => {})))
}

// ---------------------------------------------------------------- topes

const hits = new Map<string, number[]>()

/** true si todavía cabe otro intento de esa clave en la ventana (y lo cuenta). */
function allow(key: string, max: number, windowMs: number): boolean {
  const now = Date.now()
  const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs)
  if (list.length >= max) {
    hits.set(key, list)
    return false
  }
  list.push(now)
  hits.set(key, list)
  if (hits.size > 20_000) hits.clear()
  return true
}

// ---------------------------------------------------------------- negocio

/** Negocio de esa dirección con el catálogo publicable y su conexión; null = mismo 404 sin decir por qué. */
async function catalogClient(slug: string): Promise<{ client: Client; uri: string; dbName: string } | null> {
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(slug)) return null
  const client = await clients().findOne({ 'catalog.slug': slug })
  if (!client) return null
  const status = catalogStatus(client)
  if (!status.allowed || status.suspended) return null
  const web = webCommandsFor(client, syncSettings(client))
  if (!web.enabled || !web.mongoUri || !web.mongoDb) return null
  return { client, uri: web.mongoUri, dbName: web.mongoDb }
}

/** «12» → Producto:12; «ProductoPorPeso-12» → ProductoPorPeso:12 (como publicId de UPK Web). */
function productKey(id: string): { className: string; localId: number } | null {
  const m = /^(?:([A-Za-z]{1,40})-)?(\d{1,10})$/.exec(id)
  if (!m) return null
  return { className: m[1] || 'Producto', localId: Number(m[2]) }
}

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')
const round2 = (n: number) => Math.round(n * 100) / 100

/** Normaliza lo que reenvía la página; null = mal formado. */
export function readOrderInput(body: unknown): OrderInput | null {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const buyer = (b.buyer && typeof b.buyer === 'object' ? b.buyer : {}) as Record<string, unknown>
  const items = Array.isArray(b.items) ? b.items : []
  if (items.length === 0 || items.length > MAX_ITEMS) return null
  // Mismo producto con otra elección (color, talla…) = otra línea
  const merged = new Map<string, { id: string; qty: number; variant: string }>()
  for (const raw of items) {
    const it = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const id = typeof it.id === 'string' ? it.id.trim() : ''
    const qty = Number(it.qty)
    if (!productKey(id) || !Number.isFinite(qty) || qty <= 0 || qty > MAX_QTY) return null
    const variant = clean(it.variant, 80)
    const line = merged.get(`${id}|${variant}`) ?? { id, qty: 0, variant }
    line.qty = Math.min(MAX_QTY, line.qty + Math.round(qty * 1000) / 1000)
    merged.set(`${id}|${variant}`, line)
  }
  const input: OrderInput = {
    slug: clean(b.slug, 40).toLowerCase(),
    ip: clean(b.ip, 64),
    buyer: { name: clean(buyer.name, 60), phone: clean(buyer.phone, 30), address: clean(buyer.address, 160) },
    note: clean(b.note, 280),
    items: [...merged.values()].map(({ id, qty, variant }) => (variant ? { id, qty, variant } : { id, qty })),
  }
  // El nombre lo exige o no cada negocio (createCatalogOrder)
  if (!/\d{7,}/.test(input.buyer.phone.replace(/\D/g, ''))) return null
  return input
}

/** ¿Está el producto en el catálogo? Igual que isListed de UPK Web. */
function isListed(mode: string | undefined, categoryIds: number[], category: unknown, listed: boolean | undefined) {
  if (listed === true) return true
  if (listed === false) return false
  if (mode === 'manual') return false
  if (mode === 'categories') return typeof category === 'number' && categoryIds.includes(category)
  return true
}

function newToken(): string {
  return randomBytes(16).toString('base64url')
}

export async function createCatalogOrder(input: OrderInput): Promise<CreateResult> {
  const notFound = { ok: false, status: 404, error: 'not_found', message: 'Este catálogo no recibe pedidos.' } as const
  if (input.ip && !allow(`ip:${input.ip}`, IP_MAX, IP_WINDOW_MS)) {
    return { ok: false, status: 429, error: 'rate_limited', message: 'Enviaste varios pedidos seguidos. Espera unos minutos.' }
  }
  const found = await catalogClient(input.slug)
  if (!found) return notFound
  const { client, uri, dbName } = found
  if (!allow(`client:${client.clientId}`, CLIENT_MAX, CLIENT_WINDOW_MS)) {
    return { ok: false, status: 429, error: 'rate_limited', message: 'La tienda recibió muchos pedidos. Intenta en un rato o escríbele por WhatsApp.' }
  }
  const db = await businessDb(uri, dbName)
  // Los guarda UPK Web (webSettings _id catalog, campo settings)
  const settingsDoc = await db.collection<{ _id: string; settings?: CatalogSettingsDoc }>('webSettings').findOne({ _id: 'catalog' })
  const s: CatalogSettingsDoc = settingsDoc?.settings ?? {}
  if (s.enabled !== true || (s.orders?.channel !== 'upk' && s.orders?.channel !== 'both')) return notFound
  // Obligatorio salvo que el negocio lo haga opcional (sin el dato = obligatorio, como antes de esa opción)
  if (s.orders?.askName !== false && input.buyer.name.length < 2) {
    return { ok: false, status: 400, error: 'name', message: 'Escribe tu nombre.' }
  }
  if (s.orders?.askAddress === true && input.buyer.address.length < 5) {
    return { ok: false, status: 400, error: 'address', message: 'Escribe la dirección de entrega.' }
  }
  const orders = db.collection('catalogOrders')
  if (await orders.countDocuments({ status: { $in: ['new', 'held'] } }, { limit: MAX_PENDING }) >= MAX_PENDING) {
    return { ok: false, status: 429, error: 'too_many_pending', message: 'La tienda tiene muchos pedidos pendientes. Escríbele por WhatsApp.' }
  }

  const level = s.products?.priceLevel === 2 || s.products?.priceLevel === 3 ? s.products.priceLevel : 1
  const priceField = level === 1 ? 'price' : `price${level}`
  const keys = input.items.map((it) => ({ it, key: productKey(it.id)! }))
  const docs = await db.collection('products').find({
    $or: keys.map(({ key }) => ({
      className: key.className === 'Producto' ? { $in: ['Producto', null] } : key.className, id_local: key.localId,
    })),
  }, { projection: { _id: 0, id_local: 1, className: 1, description: 1, stock: 1, category_local: 1, [priceField]: 1, [`${priceField}Bs`]: 1 } }).toArray()
  const flags = await db.collection<{ _id: string; listed?: boolean }>('catalogItems')
    .find({ _id: { $in: keys.map(({ key }) => `${key.className}:${key.localId}`) } }, { projection: { listed: 1 } }).toArray()
  const listedByKey = new Map(flags.map((f) => [f._id, f.listed]))
  const categoryIds = Array.isArray(s.products?.categoryIds) ? s.products.categoryIds : []

  // «No mostrar la disponibilidad»: el comprador no ve qué está agotado, así que la tienda confirma la existencia
  const checkStock = s.products?.stock !== 'none'
  const items = []
  const unavailable: string[] = []
  for (const { it, key } of keys) {
    const k = `${key.className}:${key.localId}`
    const d = docs.find((x) => x.id_local === key.localId && ((x.className ?? 'Producto') === key.className))
    const price = Number(d?.[priceField]) || 0
    // Un bulto sin productos (un servicio) no tiene existencia que revisar: stock null
    const out = (Number(d?.stock) || 0) <= 0 && !(d?.className === 'ProductoBulto' && d.stock === null)
    if (!d || !isListed(s.products?.mode, categoryIds, d.category_local, listedByKey.get(k)) || (checkStock && out) || price <= 0) {
      unavailable.push(it.id)
      continue
    }
    const qty = key.className === 'ProductoPorPeso' ? it.qty : Math.max(1, Math.round(it.qty))
    items.push({
      key: k, id: it.id, name: clean(d.description, 160), qty,
      price: round2(price), priceBs: round2(Number(d[`${priceField}Bs`]) || 0),
      ...(it.variant ? { variant: it.variant } : {}),
    })
  }
  if (unavailable.length) {
    return {
      ok: false, status: 409, error: 'unavailable', unavailable,
      message: unavailable.length === 1 ? 'Un producto ya no está disponible.' : `${unavailable.length} productos ya no están disponibles.`,
    }
  }

  const seq = await db.collection<{ _id: string; seq: number }>('webSettings')
    .findOneAndUpdate({ _id: 'catalogOrderSeq' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' })
  const number = seq?.seq ?? 1
  const token = newToken()
  const totalUsd = round2(items.reduce((a, i) => a + i.price * i.qty, 0))
  const totalBs = round2(items.reduce((a, i) => a + i.priceBs * i.qty, 0))
  const now = new Date()
  await orders.insertOne({
    number, token, status: 'new', buyer: input.buyer, note: input.note, items, priceLevel: level, totalUsd, totalBs,
    createdAt: now, updatedAt: now, seenAt: null,
  })
  await ensureIndexes(dbName, db)
  void sendCatalogOrderPush(client, db, {
    number, totalUsd, buyer: input.buyer.name, items: items.length, note: input.note,
  }).catch((e) => console.warn('[orders] aviso no enviado:', e instanceof Error ? e.message : e))
  console.log(`[orders] Pedido ${number} de ${client.clientId} (${items.length} productos)`)
  return { ok: true, number, token }
}

const indexed = new Set<string>()

async function ensureIndexes(key: string, db: Db) {
  if (indexed.has(key)) return
  const c = db.collection('catalogOrders')
  await Promise.all([
    c.createIndex({ token: 1 }, { unique: true }),
    c.createIndex({ status: 1, createdAt: -1 }),
    c.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }),
  ]).catch((e) => console.warn('[orders] índices:', e instanceof Error ? e.message : e))
  indexed.add(key)
}

export interface OrderStatusView {
  number: number
  status: 'new' | 'seen' | 'held' | 'invoiced' | 'discarded'
  /** Entrega que marca el negocio en UPK Web (Ventas › Pedidos): en ruta o entregado. */
  delivery: 'shipped' | 'delivered' | null
  createdAt: string
  buyer: string
  items: { name: string; qty: number; price: number; variant?: string }[]
  totalUsd: number
}

/** Estado para la página del comprador (sin teléfono ni dirección). */
export async function catalogOrderStatus(slug: string, token: string): Promise<OrderStatusView | null> {
  if (!/^[A-Za-z0-9_-]{20,30}$/.test(token)) return null
  const found = await catalogClient(slug)
  if (!found) return null
  const db = await businessDb(found.uri, found.dbName)
  const o = await db.collection('catalogOrders').findOne({ token })
  if (!o) return null
  const status = o.status === 'new' ? (o.seenAt ? 'seen' : 'new') : o.status
  return {
    number: o.number,
    status,
    delivery: o.status !== 'discarded' && (o.delivery === 'shipped' || o.delivery === 'delivered') ? o.delivery : null,
    createdAt: (o.createdAt as Date).toISOString(),
    buyer: String(o.buyer?.name ?? ''),
    items: (o.items as { name: string; qty: number; price: number; variant?: string }[])
      .map((i) => ({ name: i.name, qty: i.qty, price: i.price, ...(i.variant ? { variant: i.variant } : {}) })),
    totalUsd: o.totalUsd,
  }
}
