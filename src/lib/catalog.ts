import { clients, type Client } from './db.js'

/**
 * Catálogo web por negocio. UPK Server guarda solo lo que no puede decidir el negocio: si soporte lo habilitó,
 * si lo suspendió (con el motivo), la dirección pública (slug) y el dominio propio, únicos entre todos los negocios.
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
  /** Dominio propio de la tienda, sin www (null = no tiene). */
  domain: string | null
  /** La dirección de siempre (/c/<slug>) redirige al dominio propio. */
  domainRedirect: boolean
  /** Los buscadores pueden mostrar la tienda. */
  indexed: boolean
}

export function catalogStatus(client: Pick<Client, 'catalog'>): CatalogStatus {
  const cat = client.catalog
  return {
    allowed: cat?.allowed === true,
    suspended: cat?.suspendedReason ? { reason: cat.suspendedReason, at: cat.suspendedAt?.toISOString() ?? null } : null,
    slug: cat?.slug ?? null,
    domain: cat?.domain ?? null,
    domainRedirect: !!cat?.domain && cat.domainRedirect === true,
    indexed: cat?.indexed === true,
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

// ---------------------------------------------------------------- dominio propio

const DOMAIN = /^(?=.{4,100}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
/** Dominios que no son de ningún negocio: los de la plataforma y los que nunca abren una tienda. */
const NOT_OWN = /(?:^|\.)(?:pages\.dev|workers\.dev|vercel\.app|easypanel\.host|localhost|local|test|example|invalid)$/

/**
 * Deja el dominio como se guarda: «https://www.MiTienda.com/algo» → «mitienda.com» (www siempre redirige al principal; ñ y
 * acentos pasan a punycode). null si no es un dominio.
 */
export function normalizeDomain(raw: string): string | null {
  const text = raw.trim().replace(/^[a-z]+:\/\//i, '')
  if (!text || /[\s@]/.test(text)) return null
  try {
    const host = new URL(`https://${text}`).hostname.replace(/\.$/, '').replace(/^www\./, '')
    return DOMAIN.test(host) ? host : null
  } catch {
    return null
  }
}

/** Motivo por el que el dominio (ya normalizado) no sirve, o null si sirve. */
export function domainProblem(domain: string, clientId: string): string | null {
  if (NOT_OWN.test(domain)) return 'Ese dominio no es propio de un negocio.'
  // Igual que la dirección pública: el clientId sirve para iniciar sesión y no debe leerse en el dominio
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  const id = plain(clientId)
  if (domain.split('.').slice(0, -1).some((label) => plain(label) === id || (id.length >= 3 && plain(label).includes(id)))) {
    return 'El dominio contiene el cliente.id, que sirve para iniciar sesión y no debe ser público.'
  }
  return null
}

export type DomainResult = { ok: true; domain: string | null; previous: string | null } | { ok: false; message: string }

/**
 * Guarda o quita (texto vacío) el dominio propio. Al cambiarlo se apaga la redirección: el dominio nuevo todavía no está
 * probado. El índice único decide si otro negocio lo tiene.
 */
export async function setCatalogDomain(clientId: string, raw: string): Promise<DomainResult> {
  const domain = raw.trim() ? normalizeDomain(raw) : null
  if (raw.trim() && !domain) return { ok: false, message: 'Escriba un dominio válido, por ejemplo mitienda.com.' }
  const problem = domain ? domainProblem(domain, clientId) : null
  if (problem) return { ok: false, message: problem }
  const client = await clients().findOne({ clientId }, { projection: { catalog: 1 } })
  const previous = client?.catalog?.domain ?? null
  if (previous === domain) return { ok: true, domain, previous }
  try {
    await clients().updateOne({ clientId }, domain
      ? { $set: { 'catalog.domain': domain, 'catalog.domainChangedAt': new Date(), 'catalog.domainRedirect': false } }
      : { $unset: { 'catalog.domain': '', 'catalog.domainChangedAt': '', 'catalog.domainRedirect': '' } })
    return { ok: true, domain, previous }
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return { ok: false, message: 'Otro cliente ya tiene ese dominio.' }
    throw e
  }
}
