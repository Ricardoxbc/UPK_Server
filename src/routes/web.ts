import { createHash, timingSafeEqual } from 'node:crypto'
import { Hono, type MiddlewareHandler } from 'hono'
import { config } from '../lib/config.js'
import { clients } from '../lib/db.js'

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
  const client = await clients().findOne({ clientId }, { projection: { clientId: 1, name: 1, active: 1, webAccess: 1, 'syncService.env': 1 } })
  if (!client || !client.active || client.webAccess !== true) return c.json({ error: 'not_found' }, 404)
  const mongoUri = client.syncService?.env?.UPK_MONGODB_URI?.trim()
  const mongoDb = client.syncService?.env?.UPK_MONGODB_DB?.trim()
  if (!mongoUri || !mongoDb) return c.json({ error: 'not_configured' }, 409)
  return c.json({ clientId: client.clientId, name: client.name, mongoUri, mongoDb })
})
