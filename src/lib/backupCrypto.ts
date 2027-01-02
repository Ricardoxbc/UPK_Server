import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'

/**
 * Cifrado en flujo del respaldo del servidor: AES-256-GCM con un IV al azar por archivo.
 * Formato: marca (6 bytes) + huella de la clave (8) + IV (12) + datos cifrados + etiqueta de autenticación (16).
 * La huella no revela la clave; sirve para distinguir «clave equivocada» de «archivo dañado».
 */
const MAGIC = Buffer.from('UPKBK1')
const KEY_ID_BYTES = 8
const IV_BYTES = 12
const TAG_BYTES = 16
const HEADER_BYTES = MAGIC.length + KEY_ID_BYTES + IV_BYTES

/** El archivo se cifró con otra clave. */
export class WrongKeyError extends Error {}
/** No está cifrado con este formato, está cortado o alguien lo cambió. */
export class DamagedError extends Error {}

const keyId = (key: Buffer) => createHmac('sha256', key).update('upk-backup-key-id').digest().subarray(0, KEY_ID_BYTES)

type Source = AsyncIterable<Buffer | string> | Iterable<Buffer | string>
/** Para qué es el archivo: queda autenticado, así uno no se puede hacer pasar por otro. */
export type BackupKind = 'copy' | 'manifest' | 'temp'

export function encrypt(key: Buffer, kind: BackupKind) {
  return async function* (source: Source): AsyncGenerator<Buffer> {
    const iv = randomBytes(IV_BYTES)
    const header = Buffer.concat([MAGIC, keyId(key), iv])
    const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.concat([header, Buffer.from(kind)]))
    yield header
    for await (const chunk of source) {
      const out = typeof chunk === 'string' ? cipher.update(chunk, 'utf8') : cipher.update(chunk)
      if (out.length) yield out
    }
    const rest = cipher.final()
    if (rest.length) yield rest
    yield cipher.getAuthTag()
  }
}

/**
 * Entrega los datos mientras los lee y comprueba la etiqueta al final: hasta que termina sin error no son de fiar, así que
 * quien escribe en una base debe recorrerlo entero antes.
 */
export function decrypt(key: Buffer, kind: BackupKind) {
  return async function* (source: Source): AsyncGenerator<Buffer> {
    let pending: Buffer = Buffer.alloc(0)
    let decipher: ReturnType<typeof open> | null = null
    for await (const chunk of source) {
      pending = Buffer.concat([pending, typeof chunk === 'string' ? Buffer.from(chunk) : chunk])
      if (!decipher) {
        if (pending.length < HEADER_BYTES) continue
        decipher = open(key, kind, pending.subarray(0, HEADER_BYTES))
        pending = pending.subarray(HEADER_BYTES)
      }
      // Los últimos 16 bytes pueden ser la etiqueta: se guardan hasta saber si hay más
      if (pending.length > TAG_BYTES) {
        const out = decipher.update(pending.subarray(0, pending.length - TAG_BYTES))
        pending = pending.subarray(pending.length - TAG_BYTES)
        if (out.length) yield out
      }
    }
    if (!decipher || pending.length !== TAG_BYTES) throw new DamagedError('está cortada')
    decipher.setAuthTag(pending)
    let rest: Buffer
    try {
      rest = decipher.final()
    } catch {
      throw new DamagedError('está cortada o alterada')
    }
    if (rest.length) yield rest
  }
}

function open(key: Buffer, kind: BackupKind, header: Buffer) {
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new DamagedError('no es una copia cifrada de UPK Server')
  if (!header.subarray(MAGIC.length, MAGIC.length + KEY_ID_BYTES).equals(keyId(key))) throw new WrongKeyError('se cifró con otra clave')
  return createDecipheriv('aes-256-gcm', key, header.subarray(HEADER_BYTES - IV_BYTES), { authTagLength: TAG_BYTES })
    .setAAD(Buffer.concat([header, Buffer.from(kind)]))
}

export async function collect(source: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const p of source) parts.push(p)
  return Buffer.concat(parts)
}
