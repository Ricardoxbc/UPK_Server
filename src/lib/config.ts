import { createPublicKey, type KeyObject } from 'node:crypto'
import { resolve } from 'node:path'
import type { S3Target } from './s3.js'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) {
    throw new Error(`Falta la variable de entorno ${name} (ver .env.example)`)
  }
  return value
}

function parsePublicKey(b64: string): KeyObject {
  // Mismo formato que update_public_key.b64 del Launcher: X.509 (SPKI) DER en Base64
  return createPublicKey({ key: Buffer.from(b64.replace(/\s+/g, ''), 'base64'), format: 'der', type: 'spki' })
}

/**
 * Bucket privado de R2 para los respaldos (lib/backups.ts), distinto del de las fotos (que es público). Sin las cuatro
 * variables no se sube nada. BACKUP_R2_ENDPOINT solo sirve para pruebas.
 */
function backupStorage(): S3Target | null {
  const env = (name: string) => process.env[`BACKUP_R2_${name}`]?.trim() || ''
  const [account, accessKeyId, secretAccessKey, bucket] = ['ACCOUNT_ID', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY', 'BUCKET'].map(env)
  const given = [account, accessKeyId, secretAccessKey, bucket].filter(Boolean).length
  if (given > 0 && given < 4) console.warn('[backups] Faltan variables BACKUP_R2_*: los respaldos no se subirán')
  if (given < 4) return null
  return { endpoint: env('ENDPOINT').replace(/\/+$/, '') || `https://${account}.r2.cloudflarestorage.com`, bucket, accessKeyId, secretAccessKey, region: 'auto' }
}

/**
 * Clave del respaldo de este servidor (lib/backupCrypto.ts): 64 caracteres hexadecimales. Propia, y no SESSION_SECRET: si esa
 * cambiara, las copias viejas quedarían ilegibles. Mal escrita no detiene el servidor: no se respalda y el panel lo avisa.
 */
function backupKey(): { key: Buffer | null; problem: string | null } {
  const value = process.env.BACKUP_ENCRYPTION_KEY?.trim() ?? ''
  if (!value) return { key: null, problem: 'Falta la variable BACKUP_ENCRYPTION_KEY' }
  if (!/^[0-9a-f]{64}$/i.test(value)) return { key: null, problem: 'BACKUP_ENCRYPTION_KEY no es válida: deben ser 64 caracteres hexadecimales (0-9, a-f)' }
  if (new Set(value.toLowerCase()).size < 8) return { key: null, problem: 'BACKUP_ENCRYPTION_KEY no es aleatoria: genérela como indica el README' }
  return { key: Buffer.from(value, 'hex'), problem: null }
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  mongoUrl: required('MONGO_URL'),
  mongoDb: process.env.MONGO_DB?.trim() || 'upk_server',
  /** Secreto para firmar la cookie de sesión del panel (mínimo 32 caracteres). */
  sessionSecret: required('SESSION_SECRET'),
  publicKey: parsePublicKey(required('PUBLIC_KEY_B64')),
  dataDir: resolve(process.env.DATA_DIR?.trim() || './data'),
  /** URL externa del servicio (la de EasyPanel), sin barra final. Se usa para armar downloadUrl. */
  baseUrl: process.env.BASE_URL?.trim().replace(/\/+$/, '') || '',
  /** Si se define, cada Launcher cambia su update.api.url a esta (migrar de dominio sin visitar cada PC). */
  newApiUrl: process.env.NEW_API_URL?.trim() || null,
  /** Crea este administrador al arrancar si todavía no existe ninguno. */
  initialAdmin: {
    username: process.env.ADMIN_USER?.trim() || '',
    password: process.env.ADMIN_PASSWORD ?? '',
  },
  /** Cookies Secure (desactivar solo en desarrollo local por http). */
  secureCookie: process.env.SECURE_COOKIE !== 'false',
  timeZone: process.env.TIMEZONE?.trim() || 'America/Lima',
  /** Token que usa UPK Web para pedir la conexión de MongoDB de un cliente (/api/web). Sin definir = API apagada. */
  webApiToken: process.env.WEB_API_TOKEN?.trim() || null,
  /**
   * Catálogo web (lib/catalogPublisher.ts): dirección de UPK Web (sin / final) a la que se pide volver a publicar el
   * catálogo de un negocio cuando cambian sus productos. Sin ella (o sin WEB_API_TOKEN) el catálogo solo se publica al
   * guardar desde UPK Web.
   */
  webAppUrl: process.env.WEB_APP_URL?.trim().replace(/\/+$/, '') || null,
  catalogRefreshMinutes: Math.max(2, Number(process.env.CATALOG_REFRESH_MINUTES ?? 10) || 10),
  /**
   * Pedidos del catálogo (routes/catalogOrders.ts): secreto que comparte con Cloudflare Pages, que reenvía aquí los
   * pedidos ya verificados con Turnstile. Sin definir = la API de pedidos no existe (404).
   */
  catalogOrdersToken: process.env.CATALOG_ORDERS_TOKEN?.trim() || null,
  /**
   * Cédulas de los usuarios de soporte (el admin de desarrollo que traen las versiones viejas de la app): en UPK Web
   * solo entran desde los dispositivos de soporte registrados en el panel (lib/supportDevices.ts). Separadas por coma;
   * debe coincidir con SUPPORT_ID_NUMBERS de UPK Web.
   */
  supportIdNumbers: (process.env.SUPPORT_ID_NUMBERS ?? '12345678').split(',').map((s) => s.trim()).filter(Boolean),
  /**
   * Host:puerto público del MongoDB de los clientes, con el que el certificado TLS coincide
   * (ej. mongo.xxxx.easypanel.host:3030). El asistente del panel arma las URIs con él y tls=true.
   */
  mongoPublicHost: process.env.MONGO_PUBLIC_HOST?.trim() || null,
  backupStorage: backupStorage(),
  backupEncryption: backupKey(),
  /**
   * Notificaciones push de UPK Web (lib/pushNotifications.ts). Sin las dos claves VAPID no se envía nada.
   * La pública es la misma NEXT_PUBLIC_VAPID_PUBLIC_KEY de UPK Web.
   */
  push: {
    vapid: process.env.VAPID_PUBLIC_KEY?.trim() && process.env.VAPID_PRIVATE_KEY?.trim()
      ? {
        publicKey: process.env.VAPID_PUBLIC_KEY.trim(),
        privateKey: process.env.VAPID_PRIVATE_KEY.trim(),
        subject: process.env.VAPID_SUBJECT?.trim() || 'https://upk-web.vercel.app',
      }
      : null,
    /** Minutos entre revisiones de los negocios. */
    intervalMinutes: Math.max(1, Number(process.env.PUSH_INTERVAL_MINUTES ?? 10) || 10),
    /** Zona horaria de los negocios: horario de silencio (21:00 a 7:00) y "hoy" de las deudas vencidas. */
    timeZone: process.env.PUSH_TIMEZONE?.trim() || 'America/Caracas',
  },
}

if (config.webApiToken !== null && config.webApiToken.length < 32) {
  throw new Error('WEB_API_TOKEN debe tener al menos 32 caracteres')
}

if (config.catalogOrdersToken !== null && config.catalogOrdersToken.length < 32) {
  throw new Error('CATALOG_ORDERS_TOKEN debe tener al menos 32 caracteres')
}

if (config.sessionSecret.length < 32) {
  throw new Error('SESSION_SECRET debe tener al menos 32 caracteres')
}
