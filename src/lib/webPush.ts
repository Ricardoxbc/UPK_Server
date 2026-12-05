import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign, type KeyObject } from 'node:crypto'

/*
 * Envío de notificaciones Web Push sin dependencias (solo node:crypto y fetch):
 * - Cifrado del contenido: RFC 8291 (Message Encryption for Web Push) con "aes128gcm" (RFC 8188).
 * - Identificación del remitente: VAPID (RFC 8292), JWT ES256 firmado con la clave privada.
 * Las suscripciones las crea UPK Web en el navegador (pushManager.subscribe con la clave pública).
 */

export interface PushSubscriptionKeys {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

export interface VapidKeys {
  /** Clave pública P-256 sin comprimir (65 bytes) en base64url: la misma NEXT_PUBLIC_VAPID_PUBLIC_KEY de UPK Web. */
  publicKey: string
  /** Escalar privado (32 bytes) en base64url. */
  privateKey: string
  /** Contacto del remitente para el servicio push: "mailto:…" o una URL https. */
  subject: string
}

export interface SendOptions {
  /** Segundos que el servicio guarda el mensaje si el dispositivo está apagado. */
  ttl?: number
  urgency?: 'very-low' | 'low' | 'normal' | 'high'
  /** Mensajes pendientes con el mismo topic se reemplazan (máx. 32 caracteres base64url). */
  topic?: string
}

export type SendResult =
  | { ok: true; status: number }
  /** gone: la suscripción ya no existe (desinstalada, permiso quitado): hay que borrarla. */
  | { ok: false; status: number; gone: boolean; error: string }

const RECORD_SIZE = 4096
const b64url = (b: Buffer) => b.toString('base64url')
const fromB64url = (s: string) => Buffer.from(s, 'base64url')

/** Clave privada VAPID como KeyObject (JWK con x/y de la pública). */
export function vapidKeyObject(v: VapidKeys): KeyObject {
  const pub = fromB64url(v.publicKey)
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC_KEY inválida (se espera P-256 sin comprimir en base64url)')
  const d = fromB64url(v.privateKey)
  if (d.length !== 32) throw new Error('VAPID_PRIVATE_KEY inválida (se esperan 32 bytes en base64url)')
  return createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: b64url(d), x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33)) },
    format: 'jwk',
  })
}

/** Cabecera Authorization de VAPID para el origen del endpoint (válida 12 h). */
export function vapidAuthorization(endpoint: string, v: VapidKeys, key: KeyObject, now = Date.now()): string {
  const header = b64url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const claims = b64url(Buffer.from(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: v.subject,
  })))
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' })
  return `vapid t=${header}.${claims}.${b64url(signature)}, k=${v.publicKey}`
}

/**
 * Cifra el contenido para una suscripción (RFC 8291). `salt` y `serverKeys` solo se pasan en las pruebas;
 * normalmente son aleatorios en cada mensaje.
 */
export function encryptPayload(
  sub: PushSubscriptionKeys,
  payload: Buffer,
  testing?: { salt: Buffer; serverPrivateKey: Buffer },
): Buffer {
  const uaPublic = fromB64url(sub.keys.p256dh)
  const authSecret = fromB64url(sub.keys.auth)
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error('Claves de la suscripción inválidas')

  const ecdh = createECDH('prime256v1')
  if (testing) ecdh.setPrivateKey(testing.serverPrivateKey)
  else ecdh.generateKeys()
  const asPublic = ecdh.getPublicKey()
  const shared = ecdh.computeSecret(uaPublic)

  // IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" || 0x00 || ua_public || as_public, 32)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic])
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32))
  const salt = testing?.salt ?? randomBytes(16)
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))

  // Un solo registro: contenido + delimitador 0x02 (último registro), sin relleno
  if (payload.length + 1 + 16 > RECORD_SIZE) throw new Error('El contenido de la notificación es demasiado grande')
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()])

  const header = Buffer.alloc(16 + 4 + 1)
  salt.copy(header, 0)
  header.writeUInt32BE(RECORD_SIZE, 16)
  header[20] = asPublic.length
  return Buffer.concat([header, asPublic, encrypted])
}

/** Envía una notificación. Nunca lanza por respuestas del servicio push: lo informa en el resultado. */
export async function sendPush(
  sub: PushSubscriptionKeys,
  payload: unknown,
  v: VapidKeys,
  key: KeyObject,
  opts: SendOptions = {},
): Promise<SendResult> {
  let url: URL
  try {
    url = new URL(sub.endpoint)
  } catch {
    return { ok: false, status: 0, gone: true, error: 'endpoint inválido' }
  }
  if (url.protocol !== 'https:') return { ok: false, status: 0, gone: true, error: 'endpoint sin https' }
  let body: Buffer
  try {
    body = encryptPayload(sub, Buffer.from(JSON.stringify(payload)))
  } catch (e) {
    return { ok: false, status: 0, gone: true, error: e instanceof Error ? e.message : String(e) }
  }
  const headers: Record<string, string> = {
    Authorization: vapidAuthorization(sub.endpoint, v, key),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(opts.ttl ?? 86400),
    Urgency: opts.urgency ?? 'normal',
  }
  if (opts.topic) headers.Topic = opts.topic.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  try {
    const r = await fetch(url, { method: 'POST', headers, body: new Uint8Array(body), signal: AbortSignal.timeout(15_000) })
    if (r.ok) return { ok: true, status: r.status }
    const text = (await r.text().catch(() => '')).slice(0, 200)
    return { ok: false, status: r.status, gone: r.status === 404 || r.status === 410, error: text || r.statusText }
  } catch (e) {
    return { ok: false, status: 0, gone: false, error: e instanceof Error ? e.message : String(e) }
  }
}
