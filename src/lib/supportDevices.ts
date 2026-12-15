import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Db, ObjectId } from 'mongodb'
import { config } from './config.js'
import { supportDevices, supportRejections, type SupportDevice, type SupportRejectionReason } from './db.js'

/**
 * Dispositivos de soporte. Las versiones viejas de la app traen el mismo usuario administrador de desarrollo (cédula
 * en `config.supportIdNumbers`) con su clave en el código. Ese usuario solo puede entrar a UPK Web desde los
 * navegadores del dueño registrados aquí; desde cualquier otro, UPK Web lo rechaza en todos los negocios.
 *
 * Alta: el panel crea el dispositivo y un enlace de un solo uso (15 min). Al abrirlo en UPK Web, este pide `enroll`,
 * recibe `deviceId` + secreto y los guarda en una cookie HttpOnly de ese navegador. Aquí solo queda el hash del secreto.
 * Quitar el dispositivo en el panel cierra sus sesiones (UPK Web lo vuelve a revisar en cada consulta, caché ≤ 1 min).
 */

const ENROLL_MINUTES = 15
/** Cada cuánto se anota el último uso (no en cada consulta). */
const TOUCH_MS = 10 * 60 * 1000

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex')
const randomToken = (bytes: number) => randomBytes(bytes).toString('base64url')

export const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{16,40}$/
export const SECRET_PATTERN = /^[A-Za-z0-9_-]{32,100}$/

/** Crea un dispositivo pendiente de registrar y devuelve el token del enlace (solo se muestra esta vez). */
export async function createSupportDevice(name: string, createdBy: string): Promise<{ device: SupportDevice; token: string }> {
  const token = randomToken(24)
  const device: SupportDevice = {
    deviceId: randomToken(18),
    name,
    keyHash: null,
    enrollTokenHash: sha256Hex(token),
    enrollExpiresAt: new Date(Date.now() + ENROLL_MINUTES * 60 * 1000),
    createdAt: new Date(),
    createdBy,
    enrolledAt: null,
    enrolledUserAgent: null,
    lastUsedAt: null,
    lastClientId: null,
    lastIp: null,
    revokedAt: null,
    revokedBy: null,
  }
  await supportDevices().insertOne(device)
  return { device, token }
}

/** Nuevo enlace para un dispositivo: el secreto anterior deja de valer (navegador perdido o cookies borradas). */
export async function renewEnrollment(id: ObjectId): Promise<{ device: SupportDevice; token: string } | null> {
  const token = randomToken(24)
  const device = await supportDevices().findOneAndUpdate(
    { _id: id, revokedAt: null },
    { $set: { keyHash: null, enrollTokenHash: sha256Hex(token), enrollExpiresAt: new Date(Date.now() + ENROLL_MINUTES * 60 * 1000) } },
    { returnDocument: 'after' },
  )
  return device ? { device, token } : null
}

/** Usa el enlace (una sola vez): devuelve el secreto del dispositivo, o null si no vale o venció. */
export async function enrollSupportDevice(token: string, userAgent: string | null): Promise<{ deviceId: string; secret: string; name: string } | null> {
  if (!/^[A-Za-z0-9_-]{20,60}$/.test(token)) return null
  const secret = randomToken(32)
  const device = await supportDevices().findOneAndUpdate(
    { enrollTokenHash: sha256Hex(token), enrollExpiresAt: { $gt: new Date() }, revokedAt: null },
    { $set: {
      keyHash: sha256Hex(secret), enrollTokenHash: null, enrollExpiresAt: null,
      enrolledAt: new Date(), enrolledUserAgent: userAgent?.slice(0, 300) ?? null,
    } },
    { returnDocument: 'after' },
  )
  return device ? { deviceId: device.deviceId, secret, name: device.name } : null
}

export interface DeviceCheck {
  clientId: string
  idNumber: string
  deviceId: string | null
  secret: string | null
  /** login: inicio de sesión (si falla se registra); session: cada consulta; status: solo consultar. */
  purpose: 'login' | 'session' | 'status'
  ip: string | null
  userAgent: string | null
}

export type DeviceCheckResult = { ok: true; deviceId: string; name: string } | { ok: false; reason: SupportRejectionReason }

/** ¿Este navegador es un dispositivo de soporte activo? */
export async function checkSupportDevice(input: DeviceCheck): Promise<DeviceCheckResult> {
  const result = await verify(input.deviceId, input.secret)
  if (result.ok) {
    const now = new Date()
    if (input.purpose !== 'status') {
      await supportDevices().updateOne(
        { deviceId: result.deviceId, ...(input.purpose === 'login' ? {} : { $or: [{ lastUsedAt: null }, { lastUsedAt: { $lt: new Date(now.getTime() - TOUCH_MS) } }] }) },
        { $set: { lastUsedAt: now, lastClientId: input.clientId, lastIp: input.ip } },
      )
    }
    return { ok: true, deviceId: result.deviceId, name: result.name }
  }
  if (input.purpose === 'login') {
    await supportRejections().insertOne({
      clientId: input.clientId.slice(0, 64), idNumber: input.idNumber.slice(0, 20), reason: result.reason,
      deviceName: result.name ?? null, ip: input.ip?.slice(0, 64) ?? null, userAgent: input.userAgent?.slice(0, 300) ?? null,
      createdAt: new Date(),
    })
  }
  return { ok: false, reason: result.reason }
}

async function verify(deviceId: string | null, secret: string | null):
  Promise<{ ok: true; deviceId: string; name: string } | { ok: false; reason: SupportRejectionReason; name?: string }> {
  if (!deviceId || !secret) return { ok: false, reason: 'no_device' }
  if (!DEVICE_ID_PATTERN.test(deviceId) || !SECRET_PATTERN.test(secret)) return { ok: false, reason: 'unknown_device' }
  const device = await supportDevices().findOne({ deviceId }, { projection: { deviceId: 1, name: 1, keyHash: 1, revokedAt: 1 } })
  if (!device?.keyHash) return { ok: false, reason: 'unknown_device' }
  const same = timingSafeEqual(Buffer.from(sha256Hex(secret), 'hex'), Buffer.from(device.keyHash, 'hex'))
  if (!same) return { ok: false, reason: 'unknown_device' }
  if (device.revokedAt) return { ok: false, reason: 'revoked', name: device.name }
  return { ok: true, deviceId: device.deviceId, name: device.name }
}

/** Dispositivos activos (registrados y no quitados), por deviceId. */
async function activeDeviceIds(): Promise<Set<string>> {
  const list = await supportDevices().find({ revokedAt: null, keyHash: { $type: 'string' } }, { projection: { deviceId: 1 } }).toArray()
  return new Set(list.map((d) => d.deviceId))
}

/**
 * Avisos push: quita las suscripciones del usuario de soporte que no vienen de un dispositivo activo (las de equipos
 * que entraron antes de este control, o de un dispositivo quitado) y las borra de la base del negocio.
 */
export async function filterSupportSubscriptions<T extends { endpoint: string; userId?: number; supportDeviceId?: string | null }>(
  db: Db, subs: T[],
): Promise<T[]> {
  if (subs.length === 0 || config.supportIdNumbers.length === 0) return subs
  const users = await db.collection('users')
    .find({ idNumber: { $in: config.supportIdNumbers } }, { projection: { _id: 0, id_local: 1 } }).toArray()
  const supportUserIds = new Set(users.map((u) => u.id_local as number))
  if (supportUserIds.size === 0) return subs
  const active = await activeDeviceIds()
  const keep: T[] = []
  const drop: string[] = []
  for (const s of subs) {
    if (typeof s.userId === 'number' && supportUserIds.has(s.userId) && !(s.supportDeviceId && active.has(s.supportDeviceId))) drop.push(s.endpoint)
    else keep.push(s)
  }
  if (drop.length > 0) await db.collection('pushSubscriptions').deleteMany({ endpoint: { $in: drop } })
  return keep
}
