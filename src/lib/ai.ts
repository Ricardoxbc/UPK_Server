import { ObjectId, type Collection } from 'mongodb'
import { config } from './config.js'
import { clients, getDb, type Client } from './db.js'

/**
 * Funciones de IA de UPK Web: UPK Server es el control (qué puede usar cada cliente, créditos, topes y registro de
 * uso); las claves de Replicate y OpenRouter viven solo en UPK Web (servidor, Vercel) y las imágenes nunca pasan por
 * aquí. Flujo de cada uso:
 *
 *   UPK Web → POST /api/web/ai/reserve {clientId, feature}  → aquí se descuentan los créditos de forma atómica y
 *             se responde el modelo y la entrada a usar (o el motivo del rechazo)
 *   UPK Web → proveedor (Replicate / OpenRouter)
 *   UPK Web → POST /api/web/ai/complete {usageId, ok, costUsd} → se confirma o se devuelve el crédito
 *
 * Sin configuración no hay IA: ni global (settings._id = "ai") ni por cliente (clients.ai). No hay valores por
 * defecto que la enciendan sola.
 */

export const AI_FEATURES = ['removeBackground', 'enhancePhoto', 'productFields', 'whatsappPost', 'readInvoice'] as const
export type AiFeature = (typeof AI_FEATURES)[number]
export type AiProvider = 'replicate' | 'openrouter'

export const FEATURE_INFO: Record<AiFeature, { label: string; provider: AiProvider; description: string }> = {
  removeBackground: {
    label: 'Quitar fondo', provider: 'replicate',
    description: 'Recorta el producto y deja el fondo transparente (Carga rápida de fotos).',
  },
  enhancePhoto: {
    label: 'Mejorar foto', provider: 'replicate',
    description: 'Edita la foto con un modelo generativo; puede inventar detalles: UPK Web muestra antes/después.',
  },
  productFields: {
    label: 'Rellenar campos del catálogo', provider: 'openrouter',
    description: 'Propone marca, características y descripción a partir del nombre y la foto.',
  },
  whatsappPost: {
    label: 'Publicaciones para las redes', provider: 'openrouter',
    description: 'Texto de la oferta a partir de productos del catálogo (la imagen se arma en el navegador).',
  },
  readInvoice: {
    label: 'Leer factura de proveedor', provider: 'openrouter',
    description: 'Fotos de la factura (hasta 5 páginas) → líneas para Ingresos; modelo con visión. La instrucción se agrega a la de UPK Web. Con «Leer también los seriales» se cobran además los créditos de seriales.',
  },
}

/** Valores sugeridos para el formulario global (no se guardan solos). Revisar precios en la página de cada modelo. */
export const SUGGESTED_FEATURES: Record<AiFeature, AiFeatureSettings> = {
  removeBackground: {
    enabled: true, model: 'bria/remove-background', credits: 1, estimatedCostUsd: 0.018,
    input: '{"image":"{{image}}"}', prompt: '',
  },
  enhancePhoto: {
    enabled: false, model: 'google/nano-banana', credits: 2, estimatedCostUsd: 0.039,
    input: '{"prompt":"{{prompt}}","image_input":["{{image}}"],"output_format":"jpg"}',
    prompt: 'Foto de producto para catálogo: mismo producto, fondo blanco limpio, luz de estudio suave, nítida y centrada. No cambies textos, etiquetas, colores ni la forma del producto.',
  },
  productFields: {
    enabled: false, model: 'google/gemini-3.5-flash-lite', credits: 1, estimatedCostUsd: 0.002, input: '', prompt: '',
  },
  whatsappPost: {
    enabled: false, model: 'google/gemini-3.5-flash-lite', credits: 1, estimatedCostUsd: 0.002, input: '', prompt: '',
  },
  readInvoice: {
    enabled: false, model: 'google/gemini-3.8-flash', credits: 3, estimatedCostUsd: 0.01, input: '', prompt: '', serialCredits: 1,
  },
}

export interface AiFeatureSettings {
  enabled: boolean
  /** Replicate: "dueño/modelo" o "dueño/modelo:versión". OpenRouter: id del modelo. */
  model: string
  /** Créditos que se descuentan al cliente por uso. */
  credits: number
  /** Costo aproximado por uso (USD) para el tope global cuando el proveedor no informa el costo real. */
  estimatedCostUsd: number
  /** Replicate: entrada del modelo en JSON con {{image}} y {{prompt}}. Vacío en OpenRouter. */
  input: string
  /** Instrucción fija de la función (p. ej. la de «Mejorar foto»). */
  prompt: string
  /** Solo readInvoice: créditos que se suman cuando también se leen los seriales (sin dato = 1). */
  serialCredits?: number
}

/** Créditos extra de «Leer factura» con seriales. */
export const serialCreditsOf = (s: AiFeatureSettings) => (Number.isInteger(s.serialCredits) ? s.serialCredits! : 1)

/** Documento único settings._id = "ai". */
export interface AiSettings {
  _id: 'ai'
  /** Interruptor general: false = nadie usa IA. */
  enabled: boolean
  /** Tope de gasto real del mes (USD) sumando todos los clientes; al llegar se detiene toda la IA. */
  monthlyBudgetUsd: number
  /** Precio de cada crédito extra para cobrar el excedente (USD). Solo para reportes. */
  creditPriceUsd: number
  /** Usos por minuto de un mismo cliente (protección ante abuso o un error que repite peticiones). */
  perMinuteLimit: number
  features: Record<AiFeature, AiFeatureSettings>
  updatedAt: Date
  updatedBy: string
}

/** Configuración de IA de un cliente (clients.ai). Sin ella, el cliente no tiene IA. */
export interface ClientAiSettings {
  enabled: boolean
  features: AiFeature[]
  /** Créditos incluidos en el plan cada mes. */
  monthlyCredits: number
  /** Permitir pasar de los créditos del plan (se cobran aparte). */
  overageAllowed: boolean
  /** Máximo de créditos extra por mes cuando se permite el excedente. */
  overageMaxCredits: number
  /** Máximo de créditos por día (protección); null = sin tope diario. */
  dailyMaxCredits: number | null
  updatedAt: Date
  updatedBy: string
}

export type AiUsageStatus = 'reserved' | 'succeeded' | 'failed' | 'expired'

/** Un uso (aiUsage, 400 días). */
export interface AiUsage {
  _id?: ObjectId
  clientId: string
  month: string
  day: string
  feature: AiFeature
  provider: AiProvider
  model: string
  credits: number
  /** Parte de los créditos que fue excedente (se cobra aparte). */
  overageCredits: number
  status: AiUsageStatus
  /** Costo estimado al reservar; al confirmar, el real si el proveedor lo informó. */
  costUsd: number
  costEstimated: boolean
  userName: string | null
  /** Leer factura con seriales (los créditos ya los incluyen). */
  serials?: boolean
  providerRef: string | null
  durationMs: number | null
  error: string | null
  createdAt: Date
  completedAt: Date | null
}

/** Totales del mes por cliente (_id = clientId|AAAA-MM) y globales (_id = *|AAAA-MM). */
export interface AiMonthly {
  _id: string
  clientId: string
  month: string
  credits: number
  overageCredits: number
  costUsd: number
  calls: number
  failed: number
  /** Créditos por día del mes ("01"…"31") para el tope diario. */
  days: Record<string, number>
  byFeature: Partial<Record<AiFeature, { calls: number; credits: number; costUsd: number; failed?: number }>>
  updatedAt: Date
}

export const aiUsage = () => getDb().collection<AiUsage>('aiUsage')
export const aiMonthly = () => getDb().collection<AiMonthly>('aiMonthly')
const aiSettingsCol = () => getDb().collection<AiSettings>('settings') as unknown as Collection<AiSettings>

/** Una reserva sin confirmar se da por usada (no se sabe si el proveedor cobró) a los 15 minutos. */
const RESERVATION_TTL_MS = 15 * 60 * 1000

export async function getAiSettings(): Promise<AiSettings | null> {
  return aiSettingsCol().findOne({ _id: 'ai' })
}

export async function saveAiSettings(s: Omit<AiSettings, '_id'>): Promise<void> {
  await aiSettingsCol().updateOne({ _id: 'ai' }, { $set: s }, { upsert: true })
}

// ---------------------------------------------------------------- fechas (zona del negocio)

function parts(d: Date) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: config.push.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]))
  return { month: `${p.year}-${p.month}`, day: p.day }
}

export const currentMonth = () => parts(new Date()).month

/** Mes anterior en formato AAAA-MM. */
export function previousMonth(month: string): string {
  const [y, m] = month.split('-').map(Number)
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
}

// ---------------------------------------------------------------- validación de formularios

const MODEL_ID = /^[A-Za-z0-9._-]{1,80}\/[A-Za-z0-9._:-]{1,120}$/

/** Revisa la configuración de una función; devuelve el mensaje de error o null. */
export function featureProblem(feature: AiFeature, s: AiFeatureSettings): string | null {
  const label = FEATURE_INFO[feature].label
  if (!s.enabled) return null
  if (!MODEL_ID.test(s.model)) return `${label}: el modelo debe tener la forma dueño/modelo.`
  if (!Number.isInteger(s.credits) || s.credits < 1 || s.credits > 1000) return `${label}: los créditos deben ser un entero de 1 a 1000.`
  if (!(s.estimatedCostUsd >= 0 && s.estimatedCostUsd <= 5)) return `${label}: el costo estimado debe estar entre 0 y 5 USD.`
  if (s.serialCredits !== undefined && (!Number.isInteger(s.serialCredits) || s.serialCredits < 0 || s.serialCredits > 100)) {
    return `${label}: los créditos de seriales deben ser un entero de 0 a 100.`
  }
  if (FEATURE_INFO[feature].provider === 'replicate') {
    let input: unknown
    try {
      input = JSON.parse(s.input)
    } catch {
      return `${label}: la entrada del modelo no es un JSON válido.`
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return `${label}: la entrada debe ser un objeto JSON.`
    if (!s.input.includes('{{image}}')) return `${label}: la entrada debe incluir {{image}}.`
  }
  if (s.prompt.length > 2000) return `${label}: la instrucción es demasiado larga.`
  return null
}

export function clientAiProblem(s: Omit<ClientAiSettings, 'updatedAt' | 'updatedBy'>): string | null {
  if (!Number.isInteger(s.monthlyCredits) || s.monthlyCredits < 0 || s.monthlyCredits > 100000) {
    return 'Créditos del plan: un entero de 0 a 100 000.'
  }
  if (!Number.isInteger(s.overageMaxCredits) || s.overageMaxCredits < 0 || s.overageMaxCredits > 100000) {
    return 'Máximo de excedente: un entero de 0 a 100 000.'
  }
  if (s.overageAllowed && s.overageMaxCredits === 0) return 'Con excedente permitido, indique cuántos créditos extra como máximo.'
  if (s.dailyMaxCredits !== null && (!Number.isInteger(s.dailyMaxCredits) || s.dailyMaxCredits < 1 || s.dailyMaxCredits > 100000)) {
    return 'Tope diario: un entero de 1 a 100 000, o vacío.'
  }
  if (s.enabled && s.features.length === 0) return 'Elija al menos una función o desactive la IA del cliente.'
  if (s.enabled && s.monthlyCredits === 0 && !s.overageAllowed) return 'Sin créditos del plan ni excedente, el cliente no podría usar nada.'
  return null
}

// ---------------------------------------------------------------- reservar y confirmar

export type ReserveError =
  | 'disabled'          // IA apagada (global, función o cliente)
  | 'feature_disabled'  // el cliente no tiene esa función
  | 'quota'             // sin créditos (y sin excedente, o excedente agotado)
  | 'daily_limit'
  | 'rate_limit'
  | 'budget'            // tope de gasto global del mes

export interface ReserveOk {
  ok: true
  usageId: string
  provider: AiProvider
  model: string
  input: string
  prompt: string
  credits: number
  /** Los créditos de este uso fueron (en parte) excedente. */
  overage: boolean
  status: AiClientStatus
}

const recent = new Map<string, number[]>()

/** Límite por minuto en memoria (un solo proceso en EasyPanel). */
function rateLimited(clientId: string, perMinute: number): boolean {
  const now = Date.now()
  const list = (recent.get(clientId) ?? []).filter((t) => now - t < 60_000)
  if (list.length >= perMinute) {
    recent.set(clientId, list)
    return true
  }
  list.push(now)
  recent.set(clientId, list)
  if (recent.size > 2000) recent.clear()
  return false
}

/** Reservas viejas sin confirmar: se dan por usadas (los créditos ya se descontaron). */
export async function expireReservations(): Promise<void> {
  await aiUsage().updateMany(
    { status: 'reserved', createdAt: { $lt: new Date(Date.now() - RESERVATION_TTL_MS) } },
    { $set: { status: 'expired', completedAt: new Date(), error: 'Sin confirmación de UPK Web' } },
  )
}

async function ensureMonthly(clientId: string, month: string): Promise<void> {
  try {
    await aiMonthly().updateOne(
      { _id: `${clientId}|${month}` },
      { $setOnInsert: { clientId, month, credits: 0, overageCredits: 0, costUsd: 0, calls: 0, failed: 0, days: {}, byFeature: {}, updatedAt: new Date() } },
      { upsert: true },
    )
  } catch (e) {
    // Dos reservas a la vez: la otra lo creó
    if ((e as { code?: number }).code !== 11000) throw e
  }
}

export async function reserveAi(
  clientId: string, feature: AiFeature, userName: string | null, opts: { serials?: boolean } = {},
): Promise<ReserveOk | { ok: false; error: ReserveError; status?: AiClientStatus }> {
  const [settings, client] = await Promise.all([
    getAiSettings(),
    clients().findOne({ clientId }, { projection: { clientId: 1, active: 1, webAccess: 1, ai: 1 } }),
  ])
  const ai = client?.ai
  if (!settings?.enabled || !client?.active || client.webAccess !== true || !ai?.enabled) return { ok: false, error: 'disabled' }
  const fs = settings.features[feature]
  if (!fs?.enabled) return { ok: false, error: 'disabled' }
  if (!ai.features.includes(feature)) return { ok: false, error: 'feature_disabled' }
  if (rateLimited(clientId, settings.perMinuteLimit)) return { ok: false, error: 'rate_limit' }

  await expireReservations()
  const now = new Date()
  const { month, day } = parts(now)
  await Promise.all([ensureMonthly(clientId, month), ensureMonthly('*', month)])

  // Tope global de gasto (lo reservado cuenta con su costo estimado hasta confirmarse)
  const global = await aiMonthly().findOne({ _id: `*|${month}` })
  if ((global?.costUsd ?? 0) + fs.estimatedCostUsd > settings.monthlyBudgetUsd) {
    console.warn(`[ai] Tope de gasto del mes alcanzado (${settings.monthlyBudgetUsd} USD): se rechaza ${feature} de ${clientId}`)
    return { ok: false, error: 'budget', status: await aiClientStatus(client, settings) }
  }

  // Créditos: descuento atómico solo si alcanza (plan + excedente permitido) y no pasa del tope diario
  const serials = feature === 'readInvoice' && opts.serials === true
  const n = fs.credits + (serials ? serialCreditsOf(fs) : 0)
  const limit = ai.monthlyCredits + (ai.overageAllowed ? ai.overageMaxCredits : 0)
  const filter: Record<string, unknown> = { _id: `${clientId}|${month}`, credits: { $lte: limit - n } }
  if (ai.dailyMaxCredits !== null) {
    filter.$or = [{ [`days.${day}`]: { $exists: false } }, { [`days.${day}`]: { $lte: ai.dailyMaxCredits - n } }]
  }
  const after = await aiMonthly().findOneAndUpdate(filter, {
    $inc: {
      credits: n, calls: 1, costUsd: fs.estimatedCostUsd, [`days.${day}`]: n,
      [`byFeature.${feature}.calls`]: 1, [`byFeature.${feature}.credits`]: n, [`byFeature.${feature}.costUsd`]: fs.estimatedCostUsd,
    },
    $set: { updatedAt: now },
  }, { returnDocument: 'after' })
  if (!after) {
    const m = await aiMonthly().findOne({ _id: `${clientId}|${month}` })
    const dailyHit = ai.dailyMaxCredits !== null && (m?.days?.[day] ?? 0) + n > ai.dailyMaxCredits && (m?.credits ?? 0) + n <= limit
    return { ok: false, error: dailyHit ? 'daily_limit' : 'quota', status: await aiClientStatus(client, settings) }
  }
  const overage = Math.min(n, Math.max(0, after.credits - ai.monthlyCredits))
  await aiMonthly().updateOne({ _id: `*|${month}` }, {
    $inc: { credits: n, calls: 1, costUsd: fs.estimatedCostUsd }, $set: { updatedAt: now },
  })
  await recomputeOverage(clientId, month, ai.monthlyCredits)

  const usage: AiUsage = {
    clientId, month, day, feature, provider: FEATURE_INFO[feature].provider, model: fs.model, credits: n, overageCredits: overage,
    status: 'reserved', costUsd: fs.estimatedCostUsd, costEstimated: true, userName: userName?.slice(0, 80) ?? null,
    ...(serials ? { serials: true } : {}), providerRef: null, durationMs: null, error: null, createdAt: now, completedAt: null,
  }
  const { insertedId } = await aiUsage().insertOne(usage)
  return {
    ok: true, usageId: insertedId.toHexString(), provider: usage.provider, model: fs.model, input: fs.input, prompt: fs.prompt,
    credits: n, overage: overage > 0, status: await aiClientStatus(client, settings),
  }
}

export interface CompleteInput {
  clientId: string
  usageId: string
  ok: boolean
  /** Costo real informado por el proveedor (USD); null = se deja el estimado. */
  costUsd: number | null
  providerRef: string | null
  durationMs: number | null
  error: string | null
}

/**
 * Excedente del mes = créditos usados − créditos del plan (no se suma uso por uso: al devolver un crédito que no era
 * excedente, uno que sí lo era deja de serlo). Actualización atómica sobre el mismo documento.
 */
async function recomputeOverage(clientId: string, month: string, included: number): Promise<void> {
  await aiMonthly().updateOne({ _id: `${clientId}|${month}` }, [
    { $set: { overageCredits: { $max: [0, { $subtract: ['$credits', included] }] } } },
  ])
}

/** Excedente de todos los clientes en un mes (el documento global no lo guarda). */
export async function overageByMonth(months: string[]): Promise<Map<string, number>> {
  const rows = await aiMonthly().aggregate<{ _id: string; overage: number }>([
    { $match: { month: { $in: months }, clientId: { $ne: '*' } } },
    { $group: { _id: '$month', overage: { $sum: '$overageCredits' } } },
  ]).toArray()
  return new Map(rows.map((r) => [r._id, r.overage]))
}

/**
 * Confirma un uso. Si falló, se devuelven los créditos al cliente (el costo real, si lo hubo, se conserva para el
 * tope global). Solo cambia reservas de ese cliente y todavía abiertas: una segunda confirmación no hace nada.
 */
export async function completeAi(input: CompleteInput): Promise<boolean> {
  if (!ObjectId.isValid(input.usageId)) return false
  const _id = new ObjectId(input.usageId)
  const cost = input.costUsd !== null && input.costUsd >= 0 && input.costUsd < 50 ? input.costUsd : null
  const before = await aiUsage().findOneAndUpdate(
    { _id, clientId: input.clientId, status: 'reserved' },
    { $set: {
      status: input.ok ? 'succeeded' : 'failed', completedAt: new Date(), providerRef: input.providerRef?.slice(0, 120) ?? null,
      durationMs: input.durationMs, error: input.ok ? null : (input.error?.slice(0, 300) ?? 'Error'),
      ...(cost !== null ? { costUsd: cost, costEstimated: false } : input.ok ? {} : { costUsd: 0, costEstimated: true }),
    } },
    { returnDocument: 'before' },
  )
  if (!before) return false
  // Diferencia de costo: real − estimado (si falló sin costo informado, se quita el estimado)
  const newCost = cost ?? (input.ok ? before.costUsd : 0)
  const deltaCost = newCost - before.costUsd
  const f = before.feature
  const inc: Record<string, number> = { costUsd: deltaCost, [`byFeature.${f}.costUsd`]: deltaCost }
  if (!input.ok) {
    Object.assign(inc, {
      credits: -before.credits, failed: 1, [`days.${before.day}`]: -before.credits, [`byFeature.${f}.credits`]: -before.credits,
      [`byFeature.${f}.failed`]: 1,
    })
  }
  await aiMonthly().updateOne({ _id: `${before.clientId}|${before.month}` }, { $inc: inc, $set: { updatedAt: new Date() } })
  await aiMonthly().updateOne({ _id: `*|${before.month}` }, {
    $inc: input.ok ? { costUsd: deltaCost } : { costUsd: deltaCost, credits: -before.credits, failed: 1 },
    $set: { updatedAt: new Date() },
  })
  if (!input.ok) {
    const client = await clients().findOne({ clientId: before.clientId }, { projection: { ai: 1 } })
    await recomputeOverage(before.clientId, before.month, client?.ai?.monthlyCredits ?? 0)
  }
  return true
}

// ---------------------------------------------------------------- estado para UPK Web y el panel

export interface AiClientStatus {
  enabled: boolean
  month: string
  /** Funciones que el cliente puede usar ahora, con su costo en créditos. */
  features: { id: AiFeature; label: string; credits: number; serialCredits?: number }[]
  includedCredits: number
  usedCredits: number
  /** Créditos del plan que quedan este mes. */
  remainingIncluded: number
  overageAllowed: boolean
  overageMaxCredits: number
  overageUsed: number
}

export async function aiClientStatus(client: Pick<Client, 'clientId' | 'active' | 'webAccess' | 'ai'>, settings?: AiSettings | null): Promise<AiClientStatus> {
  const s = settings === undefined ? await getAiSettings() : settings
  const month = currentMonth()
  const ai = client.ai
  const m = ai ? await aiMonthly().findOne({ _id: `${client.clientId}|${month}` }) : null
  const enabled = !!(s?.enabled && client.active && client.webAccess === true && ai?.enabled)
  const features = enabled && ai
    ? AI_FEATURES.filter((f) => s!.features[f]?.enabled && ai.features.includes(f))
      .map((f) => ({
        id: f, label: FEATURE_INFO[f].label, credits: s!.features[f].credits,
        ...(f === 'readInvoice' ? { serialCredits: serialCreditsOf(s!.features[f]) } : {}),
      }))
    : []
  const used = m?.credits ?? 0
  return {
    enabled: enabled && features.length > 0, month, features,
    includedCredits: ai?.monthlyCredits ?? 0, usedCredits: used,
    remainingIncluded: Math.max(0, (ai?.monthlyCredits ?? 0) - used),
    overageAllowed: !!ai?.overageAllowed, overageMaxCredits: ai?.overageAllowed ? ai.overageMaxCredits : 0,
    overageUsed: m?.overageCredits ?? 0,
  }
}

export function parseFeature(v: unknown): AiFeature | null {
  return typeof v === 'string' && (AI_FEATURES as readonly string[]).includes(v) ? (v as AiFeature) : null
}

// ---------------------------------------------------------------- «Plan y créditos IA» de UPK Web

/** Mes siguiente en formato AAAA-MM (los créditos del plan se renuevan el día 1). */
export function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

/**
 * Detalle del plan para el negocio (solo lo que le sirve y no expone el control): sin modelos, proveedores, costos
 * reales, tope global ni mensajes de error del proveedor. Los usos recientes van resumidos.
 */
export interface AiClientPlan {
  status: AiClientStatus
  /** La IA existe para el negocio (tiene configuración) aunque esté pausada. */
  configured: boolean
  timeZone: string
  /** Fecha (AAAA-MM-DD) en que se renuevan los créditos del plan. */
  renewsOn: string
  dailyMaxCredits: number | null
  todayCredits: number
  /** Precio de cada crédito extra (USD); null si no hay excedente o no tiene precio. */
  creditPriceUsd: number | null
  byFeature: { id: AiFeature; label: string; uses: number; credits: number }[]
  history: { month: string; credits: number; overageCredits: number; uses: number }[]
  recent: { at: string; feature: AiFeature; label: string; credits: number; result: 'ok' | 'refunded' | 'pending'; overage: boolean; userName: string | null }[]
}

export async function aiClientPlan(client: Pick<Client, 'clientId' | 'active' | 'webAccess' | 'ai'>): Promise<AiClientPlan> {
  const settings = await getAiSettings()
  const status = await aiClientStatus(client, settings)
  const ai = client.ai
  const { month, day } = parts(new Date())
  const months = [month]
  while (months.length < 6) months.push(previousMonth(months[months.length - 1]))
  const [monthly, usage] = ai
    ? await Promise.all([
      aiMonthly().find({ _id: { $in: months.map((m) => `${client.clientId}|${m}`) } }).toArray(),
      aiUsage().find({ clientId: client.clientId }, {
        projection: { feature: 1, credits: 1, overageCredits: 1, status: 1, userName: 1, createdAt: 1 },
      }).sort({ createdAt: -1 }).limit(15).toArray(),
    ])
    : [[], []]
  const current = monthly.find((m) => m.month === month)
  const byFeature = AI_FEATURES
    .map((f) => ({ id: f, label: FEATURE_INFO[f].label, uses: (current?.byFeature?.[f]?.calls ?? 0) - (current?.byFeature?.[f]?.failed ?? 0), credits: current?.byFeature?.[f]?.credits ?? 0 }))
    .filter((f) => f.uses > 0)
  const price = settings?.creditPriceUsd
  return {
    status,
    configured: !!ai,
    timeZone: config.push.timeZone,
    renewsOn: `${nextMonth(month)}-01`,
    dailyMaxCredits: ai?.dailyMaxCredits ?? null,
    todayCredits: current?.days?.[day] ?? 0,
    creditPriceUsd: ai?.overageAllowed && price && price > 0 ? price : null,
    byFeature,
    history: months.slice(1).map((m) => {
      const r = monthly.find((x) => x.month === m)
      return { month: m, credits: r?.credits ?? 0, overageCredits: r?.overageCredits ?? 0, uses: (r?.calls ?? 0) - (r?.failed ?? 0) }
    }),
    recent: usage.map((u) => ({
      at: u.createdAt.toISOString(), feature: u.feature, label: FEATURE_INFO[u.feature]?.label ?? u.feature, credits: u.credits,
      result: u.status === 'failed' ? 'refunded' : u.status === 'reserved' ? 'pending' : 'ok',
      overage: u.overageCredits > 0, userName: u.userName,
    })),
  }
}
