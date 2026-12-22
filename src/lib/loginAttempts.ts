import { webLoginAttempts } from './db.js'
import { countableIp } from './clientGuard.js'

/**
 * Límite de intentos de contraseña de UPK Web. Vercel enciende varias copias de la web y cada una tenía su propia
 * cuenta en memoria; aquí es una sola. UPK Web pide permiso ANTES de comprobar la contraseña (`startAttempt`, que ya
 * cuenta el intento) y, si era correcta, lo devuelve (`attemptSucceeded`).
 *
 * Tres cuentas por ventana de 15 minutos:
 *  - usuario desde esa IP (8): lo normal al olvidar la clave;
 *  - usuario desde cualquier IP (40): ataque repartido. Es más alta para que un extraño no pueda dejar fuera al dueño
 *    con solo 8 intentos desde otra parte;
 *  - IP con cualquier usuario o negocio (30): una clave común probada con muchas cédulas.
 */
const WINDOW_MS = 15 * 60 * 1000
const MAX_USER_IP = 8
const MAX_USER = 40
const MAX_IP = 30

export type AttemptScope = 'login' | 'password'
export interface AttemptInput { scope: AttemptScope; clientId: string; user: string; ip: string | null }

function counters({ scope, clientId, user, ip }: AttemptInput) {
  const address = countableIp(ip)
  const who = `${scope}|${clientId.toLowerCase()}|${user.toLowerCase()}`
  return [
    { key: `userIp|${who}|${address ?? '-'}`, max: MAX_USER_IP },
    { key: `user|${who}`, max: MAX_USER },
    ...(address ? [{ key: `ip|${address}`, max: MAX_IP }] : []),
  ]
}

/** Suma uno (atómico; empieza una ventana nueva si la anterior venció) y devuelve la cuenta. */
async function bump(key: string): Promise<{ count: number; expireAt: Date }> {
  const now = new Date()
  const expireAt = new Date(now.getTime() + WINDOW_MS)
  const live = { $gt: ['$expireAt', now] }
  const update = [{ $set: {
    count: { $cond: [live, { $add: ['$count', 1] }, 1] },
    expireAt: { $cond: [live, '$expireAt', expireAt] },
  } }]
  for (let i = 0; ; i++) {
    try {
      const d = await webLoginAttempts().findOneAndUpdate({ _id: key }, update, { upsert: true, returnDocument: 'after' })
      return { count: d!.count, expireAt: d!.expireAt }
    } catch (e) {
      // Dos intentos a la vez crean el mismo documento: el segundo ya lo encuentra
      if ((e as { code?: number }).code !== 11000 || i >= 3) throw e
    }
  }
}

export async function startAttempt(input: AttemptInput): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const list = counters(input)
  const results = await Promise.all(list.map((c) => bump(c.key)))
  const over = results.filter((r, i) => r.count > list[i].max)
  if (over.length === 0) return { allowed: true, retryAfterSeconds: 0 }
  const until = Math.max(...over.map((r) => r.expireAt.getTime()))
  return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((until - Date.now()) / 1000)) }
}

/** Contraseña correcta: se olvidan los fallos de ese usuario desde esa IP y se devuelve este intento a las otras. */
export async function attemptSucceeded(input: AttemptInput): Promise<void> {
  const [mine, ...others] = counters(input)
  await Promise.all([
    webLoginAttempts().deleteOne({ _id: mine.key }),
    ...others.map((c) => webLoginAttempts().updateOne({ _id: c.key, count: { $gt: 0 } }, { $inc: { count: -1 } })),
  ])
}
