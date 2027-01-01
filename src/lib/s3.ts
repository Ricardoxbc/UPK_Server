import { createHash, createHmac } from 'node:crypto'

/**
 * Direcciones firmadas de una API S3 (Cloudflare R2) con AWS Signature V4 en la URL, sin dependencias. Quien tenga la
 * dirección puede hacer solo esa operación, sobre ese archivo y hasta que venza; la clave secreta nunca sale de aquí.
 */
export interface S3Target {
  /** Origen de la API, sin barra final (https://<cuenta>.r2.cloudflarestorage.com). */
  endpoint: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  region: string
}

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()
/** Codificación que pide AWS: todo menos A-Z a-z 0-9 - _ . ~ */
const encode = (v: string) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

export function presign(
  target: S3Target,
  method: 'GET' | 'PUT' | 'HEAD',
  key: string,
  options: { expiresSeconds: number; headers?: Record<string, string>; query?: Record<string, string>; now?: Date },
): string {
  const host = new URL(target.endpoint).host
  const amzDate = (options.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, '')
  const day = amzDate.slice(0, 8)
  const scope = `${day}/${target.region}/s3/aws4_request`
  // Las cabeceras firmadas son obligatorias: con otro tamaño u otro contenido, el almacenamiento rechaza la subida
  const headers: Record<string, string> = { host }
  for (const [name, value] of Object.entries(options.headers ?? {})) headers[name.toLowerCase()] = value.trim()
  const names = Object.keys(headers).sort()
  const params: Record<string, string> = {
    ...options.query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${target.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(options.expiresSeconds),
    'X-Amz-SignedHeaders': names.join(';'),
  }
  const queryString = Object.keys(params).sort().map((k) => `${encode(k)}=${encode(params[k])}`).join('&')
  const path = `/${[...(target.bucket ? [target.bucket] : []), ...key.split('/')].map(encode).join('/')}`
  const canonical = [method, path, queryString, names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n')
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${target.secretAccessKey}`, day), target.region), 's3'), 'aws4_request')
  const signature = createHmac('sha256', signingKey).update(['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')).digest('hex')
  return `${target.endpoint}${path}?${queryString}&X-Amz-Signature=${signature}`
}
