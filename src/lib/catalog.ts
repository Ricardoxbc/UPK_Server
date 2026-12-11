import { clients, type Client } from './db.js'

/**
 * Catálogo web por negocio. UPK Server guarda solo lo que no puede decidir el negocio: si soporte lo habilitó,
 * si lo suspendió (con el motivo) y la dirección pública (slug), que debe ser única entre todos los negocios.
 * El resto de la configuración (marca, diseño, productos, pedidos) la guarda UPK Web en la base del negocio
 * (webSettings, _id "catalog").
 */

/** Dirección pública: 3 a 40 letras minúsculas, números o guiones; sin guion al inicio, al final ni doble. */
const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/

/** Direcciones que no puede tomar ningún negocio (rutas propias o que se prestan a engaño). */
const RESERVED = new Set([
  'admin', 'api', 'app', 'ayuda', 'c', 'catalog', 'catalogo', 'error', 'help', 'img', 'login', 'panel', 'soporte',
  'static', 'assets', 'store', 'support', 'tienda', 'upk', 'upkweb', 'upk-web', 'upksoft', 'www', 'web', '404',
])

/** Motivo por el que la dirección no sirve, o null si sirve (no revisa si otro negocio ya la tiene). */
export function slugProblem(slug: string, clientId: string): string | null {
  if (!SLUG.test(slug) || slug.includes('--')) {
    return 'Usa de 3 a 40 letras minúsculas, números o guiones (sin guion al inicio ni al final).'
  }
  if (RESERVED.has(slug)) return 'Esa dirección está reservada. Prueba con otra.'
  // El clientId sirve para iniciar sesión: la dirección pública no puede contenerlo ni parecérsele
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  const a = plain(slug)
  const b = plain(clientId)
  if (a === b || (b.length >= 3 && a.includes(b)) || (a.length >= 4 && b.includes(a))) {
    return 'No puede parecerse al ID con el que inicias sesión.'
  }
  return null
}

export interface CatalogStatus {
  /** Soporte lo habilitó (casilla «Catálogo web» en Clientes). */
  allowed: boolean
  /** Soporte lo suspendió: el negocio ve el motivo; sus clientes, «Catálogo no disponible». */
  suspended: { reason: string; at: string | null } | null
  slug: string | null
}

export function catalogStatus(client: Pick<Client, 'catalog'>): CatalogStatus {
  const cat = client.catalog
  return {
    allowed: cat?.allowed === true,
    suspended: cat?.suspendedReason ? { reason: cat.suspendedReason, at: cat.suspendedAt?.toISOString() ?? null } : null,
    slug: cat?.slug ?? null,
  }
}

export type SlugResult = { ok: true; slug: string } | { ok: false; error: 'invalid'; message: string } | { ok: false; error: 'taken' }

/** Guarda la dirección del catálogo (el índice único decide si otro negocio la tiene). */
export async function setCatalogSlug(clientId: string, slug: string): Promise<SlugResult> {
  const problem = slugProblem(slug, clientId)
  if (problem) return { ok: false, error: 'invalid', message: problem }
  try {
    await clients().updateOne({ clientId }, { $set: { 'catalog.slug': slug, 'catalog.slugChangedAt': new Date() } })
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return { ok: false, error: 'taken' }
    throw e
  }
  return { ok: true, slug }
}
