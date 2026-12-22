import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import qrcode from 'qrcode-generator'

/**
 * Segundo paso del panel: códigos de 6 dígitos que cambian cada 30 s (TOTP, RFC 6238, SHA-1), los de Google
 * Authenticator, Microsoft Authenticator, Aegis… y códigos de recuperación de un solo uso.
 */

const STEP_SECONDS = 30
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** Clave nueva de 160 bits en Base32 (el formato que piden las aplicaciones). */
export function newTotpSecret(): string {
  let bits = ''
  for (const b of randomBytes(20)) bits += b.toString(2).padStart(8, '0')
  return bits.match(/.{5}/g)!.map((x) => BASE32[parseInt(x, 2)]).join('')
}

function fromBase32(secret: string): Buffer {
  let bits = ''
  for (const ch of secret) bits += BASE32.indexOf(ch).toString(2).padStart(5, '0')
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((x) => parseInt(x, 2)))
}

export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', fromBase32(secret)).update(counter).digest()
  const offset = mac[mac.length - 1] & 15
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

/**
 * Paso al que corresponde el código, o null si no vale. Acepta el anterior y el siguiente (reloj del teléfono algo
 * desfasado) y nunca un paso ya usado (`lastStep`): un código visto por otro no sirve dos veces.
 */
export function matchTotp(secret: string, code: string, lastStep = 0, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null
  const current = Math.floor(now / 1000 / STEP_SECONDS)
  for (const step of [current, current - 1, current + 1]) {
    if (step > lastStep && timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(code))) return step
  }
  return null
}

/** QR (SVG) que escanea la aplicación. */
export function totpQr(username: string, secret: string): string {
  const label = encodeURIComponent(`UPK Server:${username}`)
  const qr = qrcode(0, 'M')
  qr.addData(`otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent('UPK Server')}`)
  qr.make()
  return qr.createSvgTag({ cellSize: 5, margin: 20, scalable: false })
}

const normalizeRecovery = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '')
export const hashRecoveryCode = (code: string) => createHash('sha256').update(normalizeRecovery(code)).digest('hex')

/** Ocho códigos de recuperación (50 bits cada uno), p. ej. «k3mfa-9q2xt». Solo se guarda su hash. */
export function newRecoveryCodes(): string[] {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789x'
  return Array.from({ length: 8 }, () => {
    const s = [...randomBytes(10)].map((b) => alphabet[b & 31]).join('')
    return `${s.slice(0, 5)}-${s.slice(5)}`
  })
}
