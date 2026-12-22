import { isIP } from 'node:net'

/**
 * Freno a quien prueba identificadores de clientes en la API pública: el `cliente.id` es lo único que pide /update.
 * Una IP que consulta por muchos ID **distintos** que no existen queda en espera. Un negocio con su ID mal escrito
 * repite siempre el mismo y nunca llega al tope. En memoria (hay una sola instancia).
 */
const WINDOW_MS = 60 * 60 * 1000
const MAX_UNKNOWN = 10
const MAX_IPS = 5000

const seen = new Map<string, { since: number; ids: Set<string> }>()

/**
 * IP que sirve para contar: null si no la hay o es de una red interna (el proxy no dice cuál es la real y el freno
 * caería sobre todos los clientes a la vez). En IPv6, la red /64: un mismo equipo cambia de dirección dentro de ella.
 */
export function countableIp(ip: string | null | undefined): string | null {
  if (!ip) return null
  const v4 = ip.toLowerCase().replace(/^::ffff:/, '')
  if (isIP(v4) === 4) return /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(v4) ? null : v4
  if (isIP(ip) !== 6) return null
  if (/^f[cde]/i.test(ip)) return null
  const [head, tail] = ip.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const full = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
  return `${full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

export function isGuessing(ip: string | null): boolean {
  const key = countableIp(ip)
  const s = key ? seen.get(key) : undefined
  return !!s && Date.now() - s.since <= WINDOW_MS && s.ids.size >= MAX_UNKNOWN
}

export function recordUnknownClient(ip: string | null, clientId: string): void {
  const key = countableIp(ip)
  if (!key) return
  const s = seen.get(key)
  if (!s || Date.now() - s.since > WINDOW_MS) {
    if (seen.size >= MAX_IPS) seen.clear()
    seen.set(key, { since: Date.now(), ids: new Set([clientId]) })
    return
  }
  s.ids.add(clientId)
  if (s.ids.size === MAX_UNKNOWN) console.warn(`[guard] ${key} probó ${MAX_UNKNOWN} clientes que no existen: en espera`)
}

/** Tope de reportes por cliente: un equipo normal envía unos pocos al día. */
const REPORTS_PER_HOUR = 120
const reportHits = new Map<string, { since: number; n: number }>()

export function allowReport(clientId: string): boolean {
  const r = reportHits.get(clientId)
  if (!r || Date.now() - r.since > WINDOW_MS) {
    reportHits.set(clientId, { since: Date.now(), n: 1 })
    return true
  }
  return ++r.n <= REPORTS_PER_HOUR
}
