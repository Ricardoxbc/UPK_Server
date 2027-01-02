import { randomBytes } from 'node:crypto'
import type { Context } from 'hono'
import type { Collection } from 'mongodb'
import { config } from './config.js'
import { audit, clients, settings, type Client } from './db.js'
import { ValidationError } from './releases.js'

/**
 * Dirección propia de este servidor (dominio) y mudanza de los Launcher, cliente por cliente.
 *
 * Cada Launcher guarda la dirección que consulta. La respuesta de /update puede traer otra (`newApiUrl`): con el
 * dominio guardado aquí, los clientes marcados (`clients.useOwnDomain`) reciben la nueva y los demás la de siempre, así
 * que desmarcar a uno lo devuelve. Con un dominio propio, cambiar de servidor es cambiar un registro DNS.
 * El Launcher (1.4.0+) prueba la dirección antes de guardarla; UPK Sync recibe la suya del Launcher.
 */
export interface ApiAddressSettings {
  _id: 'apiAddress'
  /** …/api/v1/update del dominio propio. */
  url: string
  /** La que usaban los Launcher antes de la mudanza: a ella vuelven los clientes que se desmarcan. */
  previousUrl: string
  updatedAt: Date
  updatedBy: string
}

const UPDATE_PATH = '/api/v1/update'
const store = () => settings() as unknown as Collection<ApiAddressSettings>

export const apiAddress = () => store().findOne({ _id: 'apiAddress' })

export const hostOf = (url: string) => new URL(url).host

/** Dirección con la que llegó la consulta: así se ve qué equipos ya usan el dominio. */
export function requestHost(c: Context): string {
  return (c.req.header('x-forwarded-host') ?? c.req.header('host') ?? '').split(',')[0].trim().toLowerCase().slice(0, 120)
}

/** `newApiUrl` de la respuesta de /update. Sin dominio guardado en el panel vale NEW_API_URL (para todos), como antes. */
export async function newApiUrlFor(client: Client): Promise<string | null> {
  const address = await apiAddress()
  if (!address) return config.newApiUrl
  return client.useOwnDomain ? address.url : address.previousUrl
}

// ---------- Comprobación: la dirección tiene que llegar a este mismo servidor ----------
const probes = new Set<string>()
export const isProbe = (token: string) => probes.has(token)

const localTest = () => /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(config.baseUrl)

/** «api.midominio.com», con o sin https:// → https://api.midominio.com */
export function addressOrigin(input: string): string {
  const value = input.trim().toLowerCase().replace(/\/+$/, '')
  if (localTest() && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(value)) return value
  const host = value.replace(/^https:\/\//, '')
  if (host.length > 100 || !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(host)) {
    throw new ValidationError('Escriba solo el dominio, por ejemplo api.midominio.com')
  }
  if (host.endsWith('.easypanel.host')) throw new ValidationError('Ese dominio es del VPS, no suyo: se perdería con él')
  return `https://${host}`
}

async function checkReachesHere(origin: string): Promise<void> {
  const token = randomBytes(16).toString('hex')
  probes.add(token)
  try {
    const r = await fetch(`${origin}/api/v1/address-check/${token}`, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
    const body = await r.json().catch(() => null) as { ok?: boolean } | null
    if (!r.ok || body?.ok !== true) throw new ValidationError(`${origin} responde, pero no es este servidor (HTTP ${r.status}). Revise el dominio del servicio en EasyPanel`)
    if (r.headers.get('cf-ray')) {
      throw new ValidationError('El dominio pasa por el proxy de Cloudflare, que no deja subir archivos de más de 100 MB. Ponga el registro en «Solo DNS» (nube gris)')
    }
  } catch (e) {
    if (e instanceof ValidationError) throw e
    const cause = (e as { cause?: { code?: string; message?: string } }).cause
    throw new ValidationError(`No se pudo entrar por ${origin} (${cause?.code ?? cause?.message ?? (e instanceof Error ? e.message : e)}). Revise el registro DNS y que EasyPanel ya tenga el certificado`)
  } finally {
    probes.delete(token)
  }
}

/** Comprueba el dominio y lo guarda. No muda a nadie que no esté marcado. */
export async function saveApiAddress(input: string, currentBase: string, username: string): Promise<string> {
  const origin = addressOrigin(input)
  const url = origin + UPDATE_PATH
  const existing = await apiAddress()
  const previousUrl = existing?.previousUrl ?? currentBase + UPDATE_PATH
  if (previousUrl === url) throw new ValidationError('Es la dirección que los equipos ya usan')
  await checkReachesHere(origin)
  await store().updateOne({ _id: 'apiAddress' }, { $set: { url, previousUrl, updatedAt: new Date(), updatedBy: username } }, { upsert: true })
  await audit(username, 'api.address', hostOf(url))
  return hostOf(url)
}

/** Deja usando el dominio exactamente a `clientIds`; los demás vuelven a la dirección de siempre. */
export async function setDomainClients(clientIds: string[], username: string): Promise<{ added: string[]; removed: string[] }> {
  const address = await apiAddress()
  if (!address) throw new ValidationError('Primero guarde el dominio')
  const all = await clients().find({}, { projection: { clientId: 1, useOwnDomain: 1 } }).toArray()
  const known = new Set(all.map((c) => c.clientId))
  const unknown = clientIds.filter((id) => !known.has(id))
  if (unknown.length) throw new ValidationError(`Cliente no registrado: ${unknown.join(', ')}`)
  const wanted = new Set(clientIds)
  const added = all.filter((c) => wanted.has(c.clientId) && !c.useOwnDomain).map((c) => c.clientId)
  const removed = all.filter((c) => !wanted.has(c.clientId) && c.useOwnDomain).map((c) => c.clientId)
  // Antes de mandar a alguien nuevo, el dominio tiene que seguir funcionando
  if (added.length) await checkReachesHere(new URL(address.url).origin)
  if (added.length) await clients().updateMany({ clientId: { $in: added } }, { $set: { useOwnDomain: true } })
  if (removed.length) await clients().updateMany({ clientId: { $in: removed } }, { $set: { useOwnDomain: false } })
  if (added.length || removed.length) {
    await audit(username, 'api.address.clients', [added.length && `al dominio: ${added.join(', ')}`, removed.length && `vuelven: ${removed.join(', ')}`].filter(Boolean).join(' · '))
  }
  return { added, removed }
}
