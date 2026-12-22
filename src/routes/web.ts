import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { config } from '../lib/config.js'
import { aiClientPlan, aiClientStatus, completeAi, parseFeature, reserveAi } from '../lib/ai.js'
import { attemptSucceeded, startAttempt, type AttemptInput } from '../lib/loginAttempts.js'
import { catalogStatus, setCatalogSlug } from '../lib/catalog.js'
import { clients } from '../lib/db.js'
import { sendTestPush } from '../lib/pushNotifications.js'
import { checkSupportDevice, enrollSupportDevice } from '../lib/supportDevices.js'
import { webSessionLimit } from '../lib/webSessions.js'

/**
 * API para UPK Web (servicio a servicio). UPK Web pregunta aquí, al iniciar sesión, a qué base de MongoDB
 * (y con qué usuario) conectarse para un cliente. Así cada sesión usa el usuario de Mongo de su propio
 * cliente (readWrite solo en su base) y nunca ve los datos de otro.
 *
 * Requiere Authorization: Bearer <WEB_API_TOKEN>. Si WEB_API_TOKEN no está definido, la API no existe (404).
 */
export const webRoutes = new Hono()

const sha256 = (s: string) => createHash('sha256').update(s).digest()

const requireWebToken: MiddlewareHandler = async (c, next) => {
  if (!config.webApiToken) return c.json({ error: 'not_found' }, 404)
  const match = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')
  if (!match || !timingSafeEqual(sha256(match[1]), sha256(config.webApiToken))) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  await next()
}

webRoutes.use('*', requireWebToken)

/**
 * Conexión de MongoDB de un cliente con acceso web. Mismo 404 si el cliente no existe, está inactivo o no
 * tiene acceso web (no revela cuál). 409 si tiene acceso pero falta configurar la sincronización.
 */
webRoutes.get('/clients/:clientId', async (c) => {
  const clientId = c.req.param('clientId').trim()
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(clientId)) return c.json({ error: 'not_found' }, 404)
  const client = await clients().findOne({ clientId }, {
    projection: {
      clientId: 1, name: 1, active: 1, webAccess: 1, mediaId: 1, 'syncService.env': 1, telemetry: 1,
      webSessionsRevokedAt: 1, webRevokedBrowsers: 1, webSessionLimit: 1,
    },
  })
  if (!client || !client.active || client.webAccess !== true) return c.json({ error: 'not_found' }, 404)
  const mongoUri = client.syncService?.env?.UPK_MONGODB_URI?.trim()
  const mongoDb = client.syncService?.env?.UPK_MONGODB_DB?.trim()
  if (!mongoUri || !mongoDb) return c.json({ error: 'not_configured' }, 409)
  const mediaId = client.mediaId ?? await ensureMediaId(client.clientId)
  // telemetry: «Registrar equipos» (UPK Web guarda los navegadores y los minutos de uso en la base del negocio).
  // sessionsRevokedAt / revokedBrowsers: «Cerrar sesiones web» y «Cerrar» de un navegador (panel › Equipos web).
  return c.json({
    clientId: client.clientId, name: client.name, mongoUri, mongoDb, mediaId,
    telemetry: client.telemetry !== false,
    sessionsRevokedAt: client.webSessionsRevokedAt ? client.webSessionsRevokedAt.toISOString() : null,
    revokedBrowsers: client.webRevokedBrowsers ?? [],
    // Dispositivos con sesión abierta a la vez en el negocio, sin importar el usuario (panel › Equipos web)
    sessionLimit: webSessionLimit(client),
  })
})

/** Cliente con acceso web (mismas condiciones que la conexión); null = 404 sin decir por qué. */
async function webClient(rawId: string) {
  const clientId = rawId.trim()
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(clientId)) return null
  const client = await clients().findOne({ clientId }, { projection: { clientId: 1, active: 1, webAccess: 1, mediaId: 1, catalog: 1 } })
  return client && client.active && client.webAccess === true ? client : null
}

/** Datos del intento de contraseña, o null si faltan. */
async function attemptInput(c: Context): Promise<AttemptInput | null> {
  const b = await c.req.json().catch(() => null) as Record<string, unknown> | null
  const s = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
  const scope = b?.scope === 'login' || b?.scope === 'password' ? b.scope : null
  const clientId = s(b?.clientId, 64)
  const user = s(b?.user, 64)
  return scope && clientId && user ? { scope, clientId, user, ip: s(b?.ip, 64) || null } : null
}

/**
 * Límite de intentos de contraseña de UPK Web (lib/loginAttempts.ts). Se pide antes de comprobar la contraseña:
 * {allowed, retryAfterSeconds}. No revela si el cliente o el usuario existen: cuenta igual cualquiera.
 */
webRoutes.post('/login-attempts', async (c) => {
  const input = await attemptInput(c)
  return input ? c.json(await startAttempt(input)) : c.json({ error: 'bad_request' }, 400)
})

/** La contraseña era correcta: ese intento no cuenta. */
webRoutes.post('/login-attempts/success', async (c) => {
  const input = await attemptInput(c)
  if (!input) return c.json({ error: 'bad_request' }, 400)
  await attemptSucceeded(input)
  return c.json({ ok: true })
})

/**
 * Estado del catálogo web del negocio (Más › Catálogo web de UPK Web): si soporte lo habilitó o lo suspendió y su
 * dirección. La configuración del catálogo la guarda UPK Web en la base del negocio.
 */
webRoutes.get('/clients/:clientId/catalog', async (c) => {
  const client = await webClient(c.req.param('clientId'))
  if (!client) return c.json({ error: 'not_found' }, 404)
  const mediaId = client.mediaId ?? await ensureMediaId(client.clientId)
  return c.json({ ...catalogStatus(client), mediaId })
})

/**
 * Cambia la dirección del catálogo. Body: { slug }. 403 si soporte no lo habilitó o lo suspendió; 400 con el
 * motivo si la dirección no sirve; 409 si otro negocio ya la tiene.
 */
webRoutes.put('/clients/:clientId/catalog/slug', async (c) => {
  const client = await webClient(c.req.param('clientId'))
  if (!client) return c.json({ error: 'not_found' }, 404)
  const status = catalogStatus(client)
  if (!status.allowed || status.suspended) return c.json({ error: 'not_allowed' }, 403)
  const body = await c.req.json().catch(() => null) as { slug?: unknown } | null
  const slug = typeof body?.slug === 'string' ? body.slug.trim().toLowerCase() : ''
  if (slug === status.slug) return c.json({ ok: true, slug })
  const r = await setCatalogSlug(client.clientId, slug)
  if (r.ok) return c.json({ ok: true, slug: r.slug })
  if (r.error === 'taken') return c.json({ error: 'slug_taken', message: 'Otro negocio ya usa esa dirección.' }, 409)
  return c.json({ error: 'invalid_slug', message: r.message }, 400)
})

/**
 * Registro de un dispositivo de soporte con el enlace de un solo uso que creó el panel (página /dispositivo de UPK
 * Web). Body: { token, userAgent }. Devuelve { deviceId, secret, name }: UPK Web los guarda en una cookie HttpOnly de
 * ese navegador. 404 si el enlace no existe, ya se usó o venció.
 */
webRoutes.post('/support-devices/enroll', async (c) => {
  const body = await c.req.json().catch(() => null) as { token?: unknown; userAgent?: unknown } | null
  const token = typeof body?.token === 'string' ? body.token.trim() : ''
  const userAgent = typeof body?.userAgent === 'string' ? body.userAgent : null
  const r = await enrollSupportDevice(token, userAgent)
  if (!r) return c.json({ error: 'not_found' }, 404)
  return c.json(r)
})

/**
 * ¿El navegador es un dispositivo de soporte activo? UPK Web lo pregunta al iniciar sesión el usuario de soporte
 * (purpose login: si falla queda en el panel) y en sus consultas (session). Body: { clientId, idNumber, deviceId,
 * secret, purpose, ip, userAgent }. 200 { ok, deviceId, name } o 403 { error: 'device_not_allowed', reason }.
 */
webRoutes.post('/support-devices/check', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null)
  const purpose = body?.purpose === 'login' || body?.purpose === 'status' ? body.purpose : 'session'
  const r = await checkSupportDevice({
    clientId: str(body?.clientId, 64) ?? '',
    idNumber: str(body?.idNumber, 20) ?? '',
    deviceId: str(body?.deviceId, 64),
    secret: str(body?.secret, 128),
    purpose,
    ip: str(body?.ip, 64),
    userAgent: str(body?.userAgent, 300),
  })
  if (r.ok) return c.json(r)
  return c.json({ error: 'device_not_allowed', reason: r.reason }, 403)
})

// ---------------------------------------------------------------- IA (lib/ai.ts)
// UPK Web llama a Replicate/OpenRouter con sus claves; aquí solo se decide si puede y se lleva la cuenta.

const CLIENT_ID = /^[A-Za-z0-9_.-]{1,64}$/

/** Créditos y funciones de IA del negocio (mismas condiciones que la conexión: si no, 404). */
webRoutes.get('/clients/:clientId/ai', async (c) => {
  const clientId = c.req.param('clientId').trim()
  if (!CLIENT_ID.test(clientId)) return c.json({ error: 'not_found' }, 404)
  const client = await clients().findOne({ clientId }, { projection: { clientId: 1, active: 1, webAccess: 1, ai: 1 } })
  if (!client || !client.active || client.webAccess !== true) return c.json({ error: 'not_found' }, 404)
  return c.json(await aiClientStatus(client))
})

/** Detalle del plan para «Plan y créditos IA» de UPK Web (mismas condiciones; sin costos, modelos ni errores). */
webRoutes.get('/clients/:clientId/ai/plan', async (c) => {
  const clientId = c.req.param('clientId').trim()
  if (!CLIENT_ID.test(clientId)) return c.json({ error: 'not_found' }, 404)
  const client = await clients().findOne({ clientId }, { projection: { clientId: 1, active: 1, webAccess: 1, ai: 1 } })
  if (!client || !client.active || client.webAccess !== true) return c.json({ error: 'not_found' }, 404)
  return c.json(await aiClientPlan(client))
})

/**
 * Reserva un uso: { clientId, feature, userName }. 200 { usageId, provider, model, input, prompt, credits, status } o
 * 403/429 { error: disabled | feature_disabled | quota | daily_limit | rate_limit | budget, status }.
 */
/** Reserva un uso: { clientId, feature, userName?, serials? } (serials: Leer factura con seriales, cobra los créditos extra). */
webRoutes.post('/ai/reserve', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
  const clientId = typeof body?.clientId === 'string' ? body.clientId.trim() : ''
  const feature = parseFeature(body?.feature)
  if (!CLIENT_ID.test(clientId) || !feature) return c.json({ error: 'bad_request' }, 400)
  const userName = typeof body?.userName === 'string' ? body.userName.trim() || null : null
  const r = await reserveAi(clientId, feature, userName, { serials: body?.serials === true })
  if (r.ok) return c.json(r)
  return c.json({ error: r.error, status: r.status ?? null }, r.error === 'rate_limit' ? 429 : 403)
})

/** Confirma un uso: { clientId, usageId, ok, costUsd?, providerRef?, durationMs?, error? }. */
webRoutes.post('/ai/complete', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
  const clientId = typeof body?.clientId === 'string' ? body.clientId.trim() : ''
  const usageId = typeof body?.usageId === 'string' ? body.usageId : ''
  if (!CLIENT_ID.test(clientId) || !usageId) return c.json({ error: 'bad_request' }, 400)
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const done = await completeAi({
    clientId, usageId, ok: body?.ok === true, costUsd: num(body?.costUsd), providerRef: str(body?.providerRef),
    durationMs: num(body?.durationMs), error: str(body?.error),
  })
  return c.json({ ok: done })
})

/** Letras minúsculas y números sin los que se confunden (0/o, 1/l): 12 caracteres ≈ 60 bits. */
const MEDIA_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'

function newMediaId(): string {
  const bytes = randomBytes(12)
  let out = ''
  for (const b of bytes) out += MEDIA_ALPHABET[b % MEDIA_ALPHABET.length]
  return out
}

/**
 * Crea el mediaId del cliente si aún no tiene (solo una vez: si dos peticiones llegan juntas, gana la primera y
 * ambas devuelven el mismo). Reintenta si el aleatorio ya existe (índice único).
 */
async function ensureMediaId(clientId: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await clients().updateOne({ clientId, mediaId: { $exists: false } }, { $set: { mediaId: newMediaId() } })
    } catch (e) {
      if ((e as { code?: number }).code === 11000) continue
      throw e
    }
    const saved = await clients().findOne({ clientId }, { projection: { mediaId: 1 } })
    if (saved?.mediaId) return saved.mediaId
  }
  throw new Error(`No se pudo crear el mediaId de ${clientId}`)
}

/**
 * Notificación de prueba a un dispositivo suscrito (botón "Enviar prueba" de UPK Web, que ya validó la sesión).
 * Body: { clientId, endpoint }. 404 igual que arriba si el negocio no tiene acceso web o el dispositivo no está
 * suscrito; 503 si el servidor no tiene claves VAPID; 410 si la suscripción venció (se borra).
 */
webRoutes.post('/push/test', async (c) => {
  const body = await c.req.json().catch(() => null) as { clientId?: unknown; endpoint?: unknown } | null
  const clientId = typeof body?.clientId === 'string' ? body.clientId.trim() : ''
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint.trim() : ''
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(clientId) || !/^https:\/\//.test(endpoint) || endpoint.length > 1000) {
    return c.json({ error: 'not_found' }, 404)
  }
  const client = await clients().findOne({ clientId, active: true, webAccess: true })
  if (!client) return c.json({ error: 'not_found' }, 404)
  const r = await sendTestPush(client, endpoint)
  if (r.ok) return c.json({ ok: true })
  if (r.error === 'disabled') return c.json({ error: 'push_disabled' }, 503)
  if (r.error === 'not_found') return c.json({ error: 'not_found' }, 404)
  if (r.error === 'gone') return c.json({ error: 'subscription_gone' }, 410)
  return c.json({ error: 'push_failed', detail: r.detail }, 502)
})
