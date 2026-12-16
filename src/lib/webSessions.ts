import type { Client } from './db.js'

/*
 * Límite de sesiones de UPK Web abiertas a la vez (dispositivos) por usuario del negocio. Lo aplica UPK Web
 * (lib/sessionLimit.ts, colección webSessions de la base del negocio) con lo que envía GET /api/web/clients/:id.
 * Al bajarlo, se mantienen las sesiones más antiguas y se cierran las últimas.
 */

export const DEFAULT_WEB_SESSION_LIMIT = 3
export const MAX_WEB_SESSION_LIMIT = 20

export interface WebSessionLimits {
  /** Límite de los usuarios sin uno propio. */
  default: number
  /** Por empleado.id (texto); 0 = no puede entrar a la web. */
  users: Record<string, number>
}

/** Número válido de 0 a MAX_WEB_SESSION_LIMIT; null si está vacío o no es válido. */
export function parseSessionLimit(raw: unknown): number | null {
  const text = String(raw ?? '').trim()
  if (!/^\d{1,2}$/.test(text)) return null
  const n = Number(text)
  return n <= MAX_WEB_SESSION_LIMIT ? n : null
}

export function defaultSessionLimit(client: Pick<Client, 'webSessionLimit'>): number {
  const n = client.webSessionLimit
  return typeof n === 'number' && n >= 1 && n <= MAX_WEB_SESSION_LIMIT ? n : DEFAULT_WEB_SESSION_LIMIT
}

export function webSessionLimits(client: Pick<Client, 'webSessionLimit' | 'webUserSessionLimits'>): WebSessionLimits {
  const users: Record<string, number> = {}
  for (const u of client.webUserSessionLimits ?? []) {
    if (Number.isInteger(u.userId) && Number.isInteger(u.limit) && u.limit >= 0 && u.limit <= MAX_WEB_SESSION_LIMIT) {
      users[String(u.userId)] = u.limit
    }
  }
  return { default: defaultSessionLimit(client), users }
}
