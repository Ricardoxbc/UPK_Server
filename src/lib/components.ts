import { createHash, timingSafeEqual } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { ObjectId } from 'mongodb'
import {
  audit, clients, componentPackages, COMPONENT_NAMES, SYNC_ENV_KEYS,
  type AppVersion, type Client, type ComponentName, type ComponentPackage, type SyncEnvKey, type SyncServiceSettings,
} from './db.js'
import { field, looksLikeJar, storeComponentFile, type JarUpload } from './storage.js'
import { verifySignature } from './signature.js'
import { ValidationError } from './releases.js'
import { isValidVersion, maxVersion } from './version.js'
import { currentRunner } from './webCommands.js'

/**
 * Registra un paquete de componente subido (por el panel o por `Firmador publicar-componente`).
 * Campos: component, version, signature, sha256 (opcional), notes + archivo "package" (zip).
 */
export async function registerComponentPackage(upload: JarUpload, username: string): Promise<ComponentPackage> {
  const tempPath = upload.tempPath
  try {
    const component = (field(upload, 'component') || 'syncService') as ComponentName
    const number = field(upload, 'version')
    const signature = field(upload, 'signature')
    const sentSha = field(upload, 'sha256').toLowerCase()

    if (!COMPONENT_NAMES.includes(component)) throw new ValidationError(`Componente desconocido: ${component}`)
    if (!tempPath || !upload.sha256 || upload.size === 0) throw new ValidationError('Falta el archivo del paquete (zip)')
    if (!isValidVersion(number)) throw new ValidationError('Número de versión inválido (ej.: 1.0.0)')
    if (!signature) throw new ValidationError('Falta la firma (salida de Firmador firmar)')
    if (sentSha && sentSha !== upload.sha256) {
      throw new ValidationError('El SHA-256 enviado no coincide con el del archivo recibido')
    }
    if (!(await looksLikeJar(tempPath))) throw new ValidationError('El archivo no es un zip')
    if (!(await verifySignature(tempPath, signature))) {
      throw new ValidationError('Firma inválida: el paquete no fue firmado con la clave privada de UPK')
    }
    if (await componentPackages().findOne({ component, number })) {
      throw new ValidationError(`Ya existe la versión ${number} de ${component}`)
    }

    const id = new ObjectId()
    const path = await storeComponentFile(tempPath, id.toHexString())
    const pkg: ComponentPackage = {
      _id: id,
      component,
      number,
      notes: field(upload, 'notes').slice(0, 4000),
      sha256: upload.sha256,
      signature,
      size: upload.size,
      path,
      createdAt: new Date(),
      createdBy: username,
    }
    await componentPackages().insertOne(pkg)
    await audit(username, 'component.upload', `${component} ${number}`)
    return pkg
  } finally {
    if (tempPath) await rm(tempPath, { force: true })
  }
}

export function emptySyncSettings(): SyncServiceSettings {
  return {
    enabled: false, installed: false, packageId: null, env: {}, keyHash: null, boundMachine: null, boundAt: null, status: null,
    resetId: null, resetRequestedAt: null, resetDoneAt: null, lastContact: null, lastRejected: null, health: null,
  }
}

export function syncSettings(client: Client): SyncServiceSettings {
  const s = { ...emptySyncSettings(), ...(client.syncService ?? {}) }
  // Antes de separar desactivar/desinstalar: activado = instalado
  if (typeof client.syncService?.installed !== 'boolean') s.installed = s.enabled
  if (s.enabled) s.installed = true
  return s
}

export type SyncMode = 'active' | 'disabled' | 'uninstalled'
export const SYNC_MODES: SyncMode[] = ['active', 'disabled', 'uninstalled']
export const SYNC_MODE_LABEL: Record<SyncMode, string> = {
  active: 'Activo',
  disabled: 'Desactivado',
  uninstalled: 'Desinstalado',
}

/** Activo: sincroniza. Desactivado: instalado y atento al panel, sin credenciales. Desinstalado: se quita. */
export function syncMode(s: SyncServiceSettings): SyncMode {
  return s.enabled ? 'active' : s.installed ? 'disabled' : 'uninstalled'
}

/** Cada cuánto consulta el servicio instalado (1.4.0+) el estado deseado. */
export const SERVICE_POLL_SECONDS = 60

/** Variables que se quitan al desactivar: credenciales y destinos externos. */
const SECRET_ENV_KEYS: SyncEnvKey[] = ['UPK_MONGODB_URI', 'UPK_WEBHOOK_URL']

/** Paquete que debe tener instalado el cliente: el elegido en el panel o el más reciente. */
export async function targetPackage(settings: SyncServiceSettings): Promise<ComponentPackage | null> {
  if (settings.packageId) return componentPackages().findOne({ _id: settings.packageId })
  const all = await componentPackages().find({ component: 'syncService' }).toArray()
  return maxVersion(all, (p) => p.number) ?? null
}

export function hashClientKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

/** Clave que genera el Launcher (LauncherConfig.generarClave): solo alfanumérica, 32–128 caracteres. */
export function isValidClientKey(key: string): boolean {
  return /^[A-Za-z0-9]{32,128}$/.test(key)
}

export type KeyCheck = 'ok' | 'bound' | 'mismatch'

/**
 * Verifica la clave del Launcher (cabecera X-Client-Key). Vínculo en el primer uso: si el cliente
 * aún no tiene clave, queda vinculado a esta (y al equipo que la envía). Después, solo ese Launcher
 * recibe la configuración del componente (que incluye la URI de MongoDB).
 */
export async function checkClientKey(client: Client, key: string, machine: string): Promise<KeyCheck> {
  const hash = hashClientKey(key)
  const settings = syncSettings(client)
  if (!settings.keyHash) {
    // Condición en el filtro: si dos equipos llegan a la vez, solo uno queda vinculado
    const result = await clients().updateOne(
      { clientId: client.clientId, $or: [{ 'syncService.keyHash': null }, { 'syncService.keyHash': { $exists: false } }] },
      {
        $set: {
          syncService: { ...settings, keyHash: hash, boundMachine: machine || null, boundAt: new Date() },
        },
      },
    )
    if (result.modifiedCount === 1) {
      await audit('launcher', 'component.bind', `${client.clientId} → ${machine || '?'}`)
      return 'bound'
    }
    const fresh = await clients().findOne({ clientId: client.clientId })
    return fresh?.syncService?.keyHash === hash ? 'ok' : 'mismatch'
  }
  const a = Buffer.from(settings.keyHash)
  const b = Buffer.from(hash)
  return a.length === b.length && timingSafeEqual(a, b) ? 'ok' : 'mismatch'
}

/** Solo las variables conocidas, recortadas; los valores vacíos se omiten. */
export function cleanSyncEnv(input: Record<string, unknown>): Partial<Record<SyncEnvKey, string>> {
  const env: Partial<Record<SyncEnvKey, string>> = {}
  for (const key of SYNC_ENV_KEYS) {
    const value = typeof input[key] === 'string' ? (input[key] as string).trim() : ''
    // Sin saltos de línea: el Launcher escribe un .env de una línea por variable
    if (value && !/[\r\n]/.test(value)) env[key] = value.slice(0, 1000)
  }
  return env
}

/** Respuesta de /components que entiende el Launcher (ComponentsResponse). */
export interface ComponentsResponse {
  clientId: string
  /**
   * Huella del estado deseado. El Launcher la guarda tras aplicarlo; el servicio instalado consulta cada
   * pollSeconds y, si cambió, ejecuta `Launcher.jar --componentes` para aplicarlo sin esperar un inicio.
   */
  revision: string
  pollSeconds: number
  /**
   * Órdenes de edición de UPK Web: el Launcher (modo servidor) activa o desactiva el procesador de la app
   * (preferencias _web_comandos_, _mongo_uri_, _mongo_db_). Solo con acceso web y la base configurada.
   */
  webCommands: WebCommandsResponse
  syncService: {
    /** Instalado (nombre de siempre: los Launcher anteriores instalan o desinstalan según este campo). */
    enabled: boolean
    installed: boolean
    /** Sincronizando. false con installed = desactivado: env sin credenciales y UPK_SYNC_ACTIVE=false. */
    active: boolean
    version?: string
    downloadUrl?: string
    sha256?: string
    signature?: string
    size?: number
    env?: Record<string, string>
    /** Motivo por el que no se instala aunque esté activado (p. ej. no hay paquete subido). */
    message?: string
    /** Reinicio pendiente: el Launcher borra sync_state.db una vez por cada resetId distinto. */
    resetId?: string
  }
}

export interface WebCommandsResponse {
  enabled: boolean
  mongoUri?: string
  mongoDb?: string
  /** Órdenes que este negocio no permite ("Entidad" o "Entidad:tipo"): preferencia _web_comandos_desactivados_. */
  disabledCommands?: string[]
  /**
   * "background": el Launcher ejecuta la versión general en segundo plano aunque la app traiga el procesador
   * (la app le cede las órdenes). "app": solo si la app no lo trae (comportamiento de Launchers anteriores).
   */
  processor?: 'background' | 'app'
  /**
   * Versión general que el Launcher ejecuta en segundo plano si la app instalada no trae el procesador
   * (manifest sin UPK-Web-Commands). Sin elegir en el panel no se envía.
   */
  runner?: { version: string; downloadUrl: string; sha256: string; signature: string; size: number }
}

/** Estado deseado del procesador de órdenes web de la app (ver ComponentsResponse.webCommands). */
export function webCommandsFor(
  client: Client,
  settings: SyncServiceSettings,
  runner: AppVersion | null = null,
  runnerUrl?: (v: AppVersion) => string,
): WebCommandsResponse {
  const mongoUri = settings.env.UPK_MONGODB_URI?.trim()
  const mongoDb = settings.env.UPK_MONGODB_DB?.trim()
  if (!client.active || client.webAccess !== true || !settings.enabled || !mongoUri || !mongoDb) return { enabled: false }
  return {
    enabled: true,
    mongoUri,
    mongoDb,
    disabledCommands: client.webDisabledCommands ?? [],
    processor: client.webCommandsProcessor === 'app' ? 'app' : 'background',
    ...(runner && runnerUrl ? {
      runner: {
        version: runner.number, downloadUrl: runnerUrl(runner), sha256: runner.sha256, signature: runner.signature, size: runner.size,
      },
    } : {}),
  }
}

export async function computeComponents(
  client: Client,
  downloadUrl: (p: ComponentPackage) => string,
  runnerUrl?: (v: AppVersion) => string,
): Promise<ComponentsResponse> {
  const settings = syncSettings(client)
  const webCommands = webCommandsFor(client, settings, runnerUrl ? await currentRunner() : null, runnerUrl)
  const mode: SyncMode = client.active ? syncMode(settings) : 'uninstalled'
  const done = (syncService: ComponentsResponse['syncService']): ComponentsResponse => {
    // Las URL de descarga no entran en la huella (llevan parámetros que no son parte del estado)
    const { downloadUrl: _url, ...stable } = syncService
    const stableWeb = webCommands.runner
      ? { ...webCommands, runner: { ...webCommands.runner, downloadUrl: undefined } }
      : webCommands
    const revision = createHash('sha256').update(stableJson({ webCommands: stableWeb, syncService: stable })).digest('hex').slice(0, 32)
    return { clientId: client.clientId, revision, pollSeconds: SERVICE_POLL_SECONDS, webCommands, syncService }
  }
  if (mode === 'uninstalled') return done({ enabled: false, installed: false, active: false })
  const active = mode === 'active'
  const pkg = await targetPackage(settings)
  // El reinicio del estado solo tiene sentido sincronizando
  const reset = settings.resetId && active ? { resetId: settings.resetId } : {}
  if (!pkg) {
    // Sin paquete: el Launcher no toca lo instalado (no desinstala por error)
    return done({ enabled: true, installed: true, active, message: 'No hay paquete del servicio de sincronización subido', ...reset })
  }
  return done({
    enabled: true,
    installed: true,
    active,
    version: pkg.number,
    downloadUrl: downloadUrl(pkg),
    sha256: pkg.sha256,
    signature: pkg.signature,
    size: pkg.size,
    env: { ...(active ? settings.env : disabledEnv(settings.env)), ...imagesEnv() },
    ...reset,
  })
}

/**
 * Dirección pública de las fotos (Worker de Cloudflare R2): UPK Sync arma con ella products.image para el agente.
 * Sin IMAGES_BASE_URL no se envía (la huella no cambia hasta configurarla).
 */
function imagesEnv(): Record<string, string> {
  let base = process.env.IMAGES_BASE_URL?.trim().replace(/\/+$/, '')
  // Se acepta sin https:// (upk-images.<subdominio>.workers.dev)
  if (base && !/^[a-z]+:\/\//i.test(base)) base = `https://${base}`
  return base && /^https:\/\/[^\s'"]+$/.test(base) ? { UPK_IMAGES_BASE_URL: base } : {}
}

/** Desactivado: sin URI de MongoDB ni webhook, y la orden explícita de no sincronizar. */
function disabledEnv(env: Partial<Record<SyncEnvKey, string>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (v && !SECRET_ENV_KEYS.includes(k as SyncEnvKey)) out[k] = v
  }
  out.UPK_SYNC_ACTIVE = 'false'
  return out
}

/** JSON con las claves ordenadas: la misma configuración da siempre la misma huella. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}
