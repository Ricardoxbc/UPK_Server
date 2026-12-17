import type { Client } from './db.js'

/*
 * Límite de dispositivos con UPK Web abierta a la vez en un negocio, sin importar el usuario. Lo aplica UPK Web
 * (lib/sessionLimit.ts, colección webSessions de la base del negocio) con lo que envía GET /api/web/clients/:id.
 * Al bajarlo, se mantienen las sesiones más antiguas y se cierran las últimas.
 */

export const DEFAULT_WEB_SESSION_LIMIT = 3
export const MAX_WEB_SESSION_LIMIT = 50

/** Número válido de 1 a MAX_WEB_SESSION_LIMIT; null si está vacío o no es válido. */
export function parseSessionLimit(raw: unknown): number | null {
  const text = String(raw ?? '').trim()
  if (!/^\d{1,2}$/.test(text)) return null
  const n = Number(text)
  return n >= 1 && n <= MAX_WEB_SESSION_LIMIT ? n : null
}

export function webSessionLimit(client: Pick<Client, 'webSessionLimit'>): number {
  const n = client.webSessionLimit
  return typeof n === 'number' && n >= 1 && n <= MAX_WEB_SESSION_LIMIT ? n : DEFAULT_WEB_SESSION_LIMIT
}
