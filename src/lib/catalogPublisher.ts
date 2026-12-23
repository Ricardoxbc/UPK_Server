import { MongoClient } from 'mongodb'
import { config } from './config.js'
import { clients, type Client } from './db.js'
import { syncSettings, webCommandsFor } from './components.js'

/*
 * Catálogo web: UPK Web arma el catálogo público de cada negocio (R2, catalogs/<slug>.json) al guardar desde
 * Más › Catálogo web. Los precios y existencias cambian en la app, así que cada CATALOG_REFRESH_MINUTES (10) se revisa
 * cada negocio con catálogo y, si sus productos cambiaron (huella: cantidad + último updatedAt que escribe UPK Sync,
 * comparada con la de la revisión anterior, así no depende del reloj del equipo), se le pide a UPK Web que lo vuelva a
 * publicar (POST /api/internal/catalog/publish). Además, uno completo cada 6 h por si se borró algún producto.
 * Al suspender, quitar la suspensión o cambiar el permiso en el panel se pide al momento (requestCatalogPublish).
 */

const FULL_REFRESH_MS = 6 * 3600_000

const fingerprints = new Map<string, { fp: string; at: number }>()
/** Bases a las que ya se les creó el índice de `products.updatedAt` en este proceso (createIndex es idempotente). */
const indexed = new Set<string>()
let timer: NodeJS.Timeout | null = null
let running = false

export function startCatalogPublisher(): void {
  if (!config.webAppUrl || !config.webApiToken) {
    console.log('[catalog] Sin WEB_APP_URL o WEB_API_TOKEN: el catálogo web solo se publica al guardar desde UPK Web.')
    return
  }
  const every = config.catalogRefreshMinutes * 60_000
  setTimeout(() => void runCycle(), 90_000).unref()
  timer = setInterval(() => void runCycle(), every)
  timer.unref()
  console.log(`[catalog] Revisión del catálogo web cada ${config.catalogRefreshMinutes} min.`)
}

export function stopCatalogPublisher(): void {
  if (timer) clearInterval(timer)
  timer = null
}

/**
 * Pide a UPK Web que vuelva a publicar (o retire) el catálogo del negocio. Nunca lanza; false si no se pudo.
 * `slug` y `domain`: la dirección y el dominio propio actuales (o el que se acaba de quitar), para retirar sus archivos
 * aunque el negocio ya no tenga acceso web.
 */
export async function requestCatalogPublish(clientId: string, slug?: string | null, domain?: string | null): Promise<boolean> {
  if (!config.webAppUrl || !config.webApiToken) return false
  try {
    const r = await fetch(`${config.webAppUrl}/api/internal/catalog/publish`, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.webApiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId, slug: slug ?? undefined, domain: domain ?? undefined }),
      signal: AbortSignal.timeout(60_000),
    })
    if (!r.ok) console.warn(`[catalog] UPK Web respondió ${r.status} al publicar ${clientId}`)
    return r.ok
  } catch (e) {
    console.warn(`[catalog] No se pudo pedir la publicación de ${clientId}:`, e instanceof Error ? e.message : e)
    return false
  }
}

/** Igual que requestCatalogPublish pero sin esperar (desde el panel). `retiredDomain`: el dominio que se acaba de quitar. */
export function requestCatalogPublishLater(client: Pick<Client, 'clientId' | 'catalog'>, retiredDomain?: string | null): void {
  if (!client.catalog?.slug) return
  fingerprints.delete(client.clientId)
  void requestCatalogPublish(client.clientId, client.catalog.slug, retiredDomain ?? client.catalog.domain)
}

async function runCycle(): Promise<void> {
  if (running) return
  running = true
  let published = 0
  try {
    const list = await clients().find(
      { active: true, webAccess: true, 'catalog.allowed': true, 'catalog.slug': { $type: 'string' } },
      { projection: { clientId: 1, active: 1, webAccess: 1, syncService: 1, catalog: 1 } },
    ).toArray()
    for (const client of list) {
      const web = webCommandsFor(client, syncSettings(client))
      if (!web.enabled || !web.mongoUri || !web.mongoDb) continue
      const fp = await productsFingerprint(web.mongoUri, web.mongoDb, client.clientId)
      if (fp === null) continue
      const last = fingerprints.get(client.clientId)
      if (last && last.fp === fp && Date.now() - last.at < FULL_REFRESH_MS) continue
      if (await requestCatalogPublish(client.clientId, client.catalog?.slug, client.catalog?.domain)) {
        fingerprints.set(client.clientId, { fp, at: Date.now() })
        published++
      }
    }
  } catch (e) {
    console.error('[catalog] Error en la revisión:', e instanceof Error ? e.message : e)
  } finally {
    running = false
  }
  if (published > 0) console.log(`[catalog] ${published} catálogo(s) enviados a publicar`)
}

/**
 * «cantidad|último updatedAt» de los productos de la copia (null = no se pudo leer). Por índice, sin recorrer la
 * colección: la cantidad sale de los metadatos (estimatedDocumentCount) y el último cambio de `updatedAt: -1`, que se
 * crea la primera vez (UPK Sync no lo crea; con el usuario readWrite del negocio se puede).
 */
async function productsFingerprint(mongoUri: string, mongoDb: string, clientId: string): Promise<string | null> {
  const mc = new MongoClient(mongoUri, {
    maxPoolSize: 1, serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000, socketTimeoutMS: 30_000, appName: 'upk-server-catalog',
  })
  try {
    await mc.connect()
    const products = mc.db(mongoDb).collection('products')
    if (!indexed.has(clientId)) {
      await products.createIndex({ updatedAt: -1 }, { name: 'updatedAt_-1' }).catch(() => {})
      indexed.add(clientId)
    }
    const [n, last] = await Promise.all([
      products.estimatedDocumentCount(),
      products.findOne({}, { sort: { updatedAt: -1 }, projection: { _id: 0, updatedAt: 1 } }),
    ])
    const u = last?.updatedAt
    return `${n}|${u instanceof Date ? u.getTime() : ''}`
  } catch {
    return null
  } finally {
    await mc.close().catch(() => {})
  }
}
