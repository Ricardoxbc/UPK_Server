import { createHash, timingSafeEqual } from 'node:crypto'
import { Hono, type MiddlewareHandler } from 'hono'
import { config } from '../lib/config.js'
import { catalogOrderStatus, createCatalogOrder, readOrderInput } from '../lib/catalogOrders.js'

/**
 * Pedidos del catálogo web que reenvía Cloudflare Pages (cloudflare/pages/functions/c de UPK Web) después de
 * verificarlos con Turnstile. Requiere Authorization: Bearer <CATALOG_ORDERS_TOKEN>; sin él definido, 404.
 */
export const catalogOrderRoutes = new Hono()

const sha256 = (s: string) => createHash('sha256').update(s).digest()

const requireToken: MiddlewareHandler = async (c, next) => {
  if (!config.catalogOrdersToken) return c.json({ error: 'not_found' }, 404)
  const match = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')
  if (!match || !timingSafeEqual(sha256(match[1]), sha256(config.catalogOrdersToken))) {
    return c.json({ error: 'unauthorized' }, 401)
  }
  await next()
}

catalogOrderRoutes.use('*', requireToken)

/**
 * Pedido nuevo. Body: { slug, ip, buyer: { name, phone, address }, note, items: [{ id, qty }] }.
 * 201 { number, token } · 400 mal formado · 404 el catálogo no recibe pedidos · 409 { unavailable } · 429 topes.
 */
catalogOrderRoutes.post('/orders', async (c) => {
  const input = readOrderInput(await c.req.json().catch(() => null))
  if (!input) return c.json({ error: 'invalid', message: 'Revisa tu nombre, teléfono y los productos.' }, 400)
  const r = await createCatalogOrder(input)
  if (r.ok) return c.json({ number: r.number, token: r.token }, 201)
  return c.json({ error: r.error, message: r.message, unavailable: r.unavailable }, r.status)
})

/** Estado para la página del comprador: ?slug=&token=. Mismo 404 si no existe. */
catalogOrderRoutes.get('/orders/status', async (c) => {
  const v = await catalogOrderStatus((c.req.query('slug') ?? '').toLowerCase(), c.req.query('token') ?? '')
  if (!v) return c.json({ error: 'not_found' }, 404)
  return c.json(v)
})
