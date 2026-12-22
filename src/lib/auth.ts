import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Context, MiddlewareHandler } from 'hono'
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie'
import bcrypt from 'bcryptjs'
import { admins, apiTokens, type Admin } from './db.js'
import { hashRecoveryCode, matchTotp } from './totp.js'
import { config } from './config.js'

const SESSION_COOKIE = 'upk_session'
const SESSION_MS = 12 * 3600 * 1000
/** Clave ya comprobada, falta el código de dos pasos. */
const STEP_COOKIE = 'upk_login_step'
const STEP_MS = 5 * 60 * 1000
const DUMMY_HASH = bcrypt.hashSync(randomBytes(16).toString('hex'), 12)

export type AuthVariables = { username: string }

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12)
}

/** Administrador si la clave es correcta; si no, null. */
export async function checkCredentials(username: string, password: string): Promise<Admin | null> {
  const admin = await admins().findOne({ username })
  // Se compara aunque el usuario no exista para no revelar cuáles existen por el tiempo de respuesta
  const ok = await bcrypt.compare(password, admin?.passwordHash ?? DUMMY_HASH)
  return ok ? admin : null
}

/** Abre la sesión con la versión actual del administrador (ver Admin.sessionVersion). */
export async function startSession(c: Context, username: string): Promise<void> {
  const admin = await admins().findOne({ username }, { projection: { sessionVersion: 1 } })
  deleteCookie(c, STEP_COOKIE, { path: '/panel/login' })
  await setSignedCookie(c, SESSION_COOKIE, `${username}|${Date.now() + SESSION_MS}|${admin?.sessionVersion ?? 0}`, config.sessionSecret, {
    httpOnly: true,
    secure: config.secureCookie,
    sameSite: 'Strict',
    path: '/',
    maxAge: SESSION_MS / 1000,
  })
}

/** Deja sin valor todas las sesiones abiertas del administrador. */
export async function revokeSessions(username: string): Promise<void> {
  await admins().updateOne({ username }, { $inc: { sessionVersion: 1 } })
}

/** `usuario|vence|versión` de una cookie firmada: el administrador si sigue valiendo. */
async function adminFromCookie(c: Context, name: string): Promise<Admin | null> {
  const value = await getSignedCookie(c, config.sessionSecret, name)
  const [username, expires, version] = typeof value === 'string' ? value.split('|') : []
  if (!username || !expires || !(Number(expires) > Date.now())) return null
  const admin = await admins().findOne({ username })
  return admin && version === String(admin.sessionVersion ?? 0) ? admin : null
}

/** La clave era correcta: guarda por 5 minutos que solo falta el código (no abre nada del panel). */
export async function startSecondStep(c: Context, admin: Admin): Promise<void> {
  await setSignedCookie(c, STEP_COOKIE, `${admin.username}|${Date.now() + STEP_MS}|${admin.sessionVersion ?? 0}`, config.sessionSecret, {
    httpOnly: true, secure: config.secureCookie, sameSite: 'Strict', path: '/panel/login', maxAge: STEP_MS / 1000,
  })
}

export const secondStepAdmin = (c: Context) => adminFromCookie(c, STEP_COOKIE)

/**
 * Comprueba el código de la aplicación o uno de recuperación y lo gasta (la condición va en el filtro: dos peticiones
 * a la vez no usan el mismo).
 */
export async function useSecondFactor(admin: Admin, code: string): Promise<'totp' | 'recovery' | null> {
  const two = admin.twoFactor
  if (!two) return null
  const digits = code.replace(/\s+/g, '')
  const step = matchTotp(two.secret, digits, two.lastStep)
  if (step !== null) {
    const r = await admins().updateOne(
      { _id: admin._id, 'twoFactor.secret': two.secret, 'twoFactor.lastStep': { $lt: step } }, { $set: { 'twoFactor.lastStep': step } })
    return r.modifiedCount === 1 ? 'totp' : null
  }
  const hash = hashRecoveryCode(code)
  if (!two.recoveryHashes.includes(hash)) return null
  const r = await admins().updateOne(
    { _id: admin._id, 'twoFactor.recoveryHashes': hash }, { $pull: { 'twoFactor.recoveryHashes': hash } })
  return r.modifiedCount === 1 ? 'recovery' : null
}

export function endSession(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: '/' })
}

/** Panel: exige sesión válida; si no, redirige al login. En POST exige además mismo origen. */
export const requireSession: MiddlewareHandler<{ Variables: AuthVariables }> = async (c, next) => {
  const admin = await adminFromCookie(c, SESSION_COOKIE)
  if (!admin) return c.redirect('/panel/login')
  if (c.req.method !== 'GET' && !isSameOrigin(c)) {
    return c.text('Origen no permitido', 403)
  }
  c.set('username', admin.username)
  await next()
}

/** Protección CSRF adicional a SameSite=Strict: el Origin (si viene) debe ser este mismo host. */
export function isSameOrigin(c: Context): boolean {
  const origin = c.req.header('origin')
  if (!origin) return true
  try {
    const host = c.req.header('x-forwarded-host') ?? c.req.header('host')
    return new URL(origin).host === host
  } catch {
    return false
  }
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function generateToken(): string {
  return 'upk_' + randomBytes(24).toString('base64url')
}

/** API de administración: Authorization: Bearer <token>. */
export const requireApiToken: MiddlewareHandler<{ Variables: AuthVariables }> = async (c, next) => {
  const match = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')
  if (!match) return c.json({ error: 'Falta el token (Authorization: Bearer …)' }, 401)
  const hash = hashToken(match[1])
  const token = await apiTokens().findOne({ hash, revoked: false })
  if (!token || !timingSafeEqual(Buffer.from(token.hash), Buffer.from(hash))) {
    return c.json({ error: 'Token inválido o revocado' }, 401)
  }
  await apiTokens().updateOne({ _id: token._id }, { $set: { lastUsedAt: new Date() } })
  c.set('username', `token:${token.name}`)
  await next()
}
