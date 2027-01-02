import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { BSON, type Db, type Document } from 'mongodb'
import { collect, DamagedError, decrypt, encrypt, WrongKeyError } from './backupCrypto.js'
import { config } from './config.js'
import { clients, componentPackages, getDb, launcherReleases, versions, type AppVersion, type Client } from './db.js'
import { withClientDb } from './pushNotifications.js'
import { presign } from './s3.js'
import { absolutePath } from './storage.js'
import { compareVersions } from './version.js'
import { runnersFor } from './webCommands.js'

/**
 * Respaldo diario del propio servidor en el bucket privado de R2, para poder levantarlo en otro VPS
 * (scripts/restoreServer.ts):
 * - la base de UPK Server completa (clientes, claves, versiones, ajustes);
 * - de la base de cada negocio, lo que nadie más puede volver a llenar: todo menos lo que UPK Sync copia de MariaDB;
 * - los archivos que se entregan hoy (app.jar publicados, Launcher actual, paquetes en uso), una sola vez cada uno.
 *
 * Las copias y su lista van cifradas (lib/backupCrypto.ts) con BACKUP_ENCRYPTION_KEY: llevan las claves de todas las bases.
 * Los archivos no: son los mismos que se entregan a los clientes.
 *
 * Una copia por día de la semana (7): la de hoy reemplaza la de hace una semana. `_server/manifest.enc` dice cuáles hay
 * y de qué servidor son: uno recién instalado, con la base vacía, no puede pisar las copias del que se perdió.
 */

const PREFIX = '_server'
export const MANIFEST_KEY = `${PREFIX}/manifest.enc`
const SETTINGS_ID = 'serverBackup'
/** Hora del servidor (TIMEZONE) desde la que se hace la copia del día. */
const HOUR = 3
const CHECK_MS = 10 * 60_000
const RETRY_MS = 60 * 60_000
/** Sin una copia buena en este tiempo, hay un problema. */
const OLD_MS = 36 * 3600_000
/** Contadores que caducan en minutos: no sirven después. */
const SERVER_SKIP = new Set(['webLoginAttempts'])
/**
 * Lo que UPK Sync vuelve a copiar desde MariaDB, y lo pasajero. Se excluye por nombre para que una colección nueva de
 * UPK Web entre sola en el respaldo. `products` y `categories` sí van: guardan datos que solo están en Mongo (`images`,
 * `emoji`, la unidad que se muestra).
 */
const CLIENT_SKIP = new Set(['sales', 'customers', 'receivables', 'receivablePayments', 'payables', 'suppliers', 'stockEntries',
  'stockMovements', 'eventLog', 'productSerials', 'users', 'settings', 'heartbeats', 'webCommands', 'webSessions', 'webUsage'])

export interface ServerCopy {
  key: string
  at: Date
  size: number
  documents: number
  /** Clientes registrados en UPK Server. */
  clients: number
  /** clientId de los negocios cuya base se pudo leer. */
  databases: string[]
  failed: { clientId: string; message: string }[]
}

export interface BackupManifest { serverId: string; copies: ServerCopy[] }

interface ServerBackupState {
  _id: string
  serverId: string
  copies?: ServerCopy[]
  /** Archivos ya subidos. */
  files?: { key: string; size: number }[]
  lastTryAt?: Date | null
  /**
   * `guarded`: no se hizo para no perder las copias buenas; se puede aceptar desde el panel. `locked`: las copias guardadas no
   * se pueden leer con la clave de ahora, y eso no se acepta con un botón.
   */
  error?: { message: string; at: Date; since: Date; guarded?: boolean; locked?: boolean } | null
}

const states = () => getDb().collection<ServerBackupState>('settings')
export const serverBackupStatus = () => states().findOne({ _id: SETTINGS_ID })
export const fileKey = (path: string) => `${PREFIX}/files/${path.replace(/\\/g, '/')}`

// ---------- Almacenamiento ----------

/** Sube un archivo en flujo (con su tamaño y MD5 firmados) y comprueba que quedó completo. */
async function upload(key: string, path: string, size: number, md5: string): Promise<void> {
  const headers = { 'content-length': String(size), 'content-md5': md5 }
  const url = presign(config.backupStorage!, 'PUT', key, { expiresSeconds: 3600, headers })
  await new Promise<void>((resolve, reject) => {
    // fetch enviaría el flujo por partes (chunked), que S3 no acepta
    const req = (url.startsWith('https:') ? httpsRequest : httpRequest)(url, { method: 'PUT', headers }, (res) => {
      res.resume()
      res.on('end', () => (res.statusCode === 200 ? resolve() : reject(new Error(`el almacenamiento respondió HTTP ${res.statusCode}`))))
      res.on('error', reject)
    })
    req.setTimeout(60_000, () => req.destroy(new Error('el almacenamiento no respondió')))
    req.on('error', reject)
    pipeline(createReadStream(path), req).catch(reject)
  })
  const head = await fetch(presign(config.backupStorage!, 'HEAD', key, { expiresSeconds: 60 }), { method: 'HEAD', signal: AbortSignal.timeout(15_000) })
  if (!head.ok || Number(head.headers.get('content-length')) !== size) throw new Error(`la copia subida no quedó completa (HTTP ${head.status})`)
}

/** Lo que falta para poder respaldar o restaurar; null = todo listo. */
export const backupSetupProblem = () => (config.backupStorage ? config.backupEncryption.problem : 'Faltan las variables BACKUP_R2_*')

/** null = no hay ninguna; cualquier otro problema lanza (nunca se confunde con «no hay»). */
export async function readManifest(): Promise<BackupManifest | null> {
  const r = await fetch(presign(config.backupStorage!, 'GET', MANIFEST_KEY, { expiresSeconds: 60 }), { signal: AbortSignal.timeout(15_000) })
  if (r.status === 404) return null
  if (!r.ok) throw new Error(`no se pudo leer la lista de copias (HTTP ${r.status})`)
  const plain = await collect(decrypt(config.backupEncryption.key!, 'manifest')([Buffer.from(await r.arrayBuffer())]))
  const m = JSON.parse(plain.toString('utf8')) as BackupManifest
  return { serverId: m.serverId, copies: m.copies.map((c) => ({ ...c, at: new Date(c.at) })) }
}

async function writeManifest(manifest: BackupManifest): Promise<void> {
  const body = await collect(encrypt(config.backupEncryption.key!, 'manifest')([JSON.stringify(manifest)]))
  const headers = { 'content-length': String(body.length) }
  const r = await fetch(presign(config.backupStorage!, 'PUT', MANIFEST_KEY, { expiresSeconds: 60 }), { method: 'PUT', body: new Uint8Array(body), headers, signal: AbortSignal.timeout(15_000) })
  if (!r.ok) throw new Error(`no se pudo guardar la lista de copias (HTTP ${r.status})`)
}

// ---------- Contenido ----------

/**
 * Una línea JSON por registro: `start`, `database` (clientId null = UPK Server), `collection` con sus índices, `doc` y `end`.
 * Cada documento va como el BSON original en Base64: vuelve idéntico, con cualquier tipo de número y cualquier nombre de campo.
 */
export type BackupLine =
  | { t: 'start'; v: 1; at: string; serverId: string }
  | { t: 'database'; clientId: string | null }
  | { t: 'collection'; name: string; indexes: Document[] }
  | { t: 'doc'; b: string }
  | { t: 'end'; documents: number }

const line = (l: BackupLine) => `${l.t === 'doc' ? JSON.stringify(l) : BSON.EJSON.stringify(l, { relaxed: false })}\n`

async function* databaseLines(db: Db, skip: Set<string>, count: () => void): AsyncGenerator<string> {
  const names = (await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray())
    .map((c) => c.name).filter((n) => !n.startsWith('system.') && !skip.has(n))
    // `settings` al final: lleva el serverId, que solo debe aparecer cuando lo demás ya está restaurado
    .sort((a, b) => Number(a === 'settings') - Number(b === 'settings') || a.localeCompare(b))
  for (const name of names) {
    const col = db.collection(name)
    yield line({ t: 'collection', name, indexes: (await col.listIndexes().toArray()).filter((i) => i.name !== '_id_') })
    for await (const d of col.find({}, { raw: true, batchSize: 200 })) {
      count()
      yield line({ t: 'doc', b: Buffer.from(d as unknown as Uint8Array).toString('base64') })
    }
  }
}

/** Negocios con base propia en Mongo, usen o no UPK Web. */
export function clientDatabase(c: Client): { uri: string; db: string } | null {
  const env = c.syncService?.env
  return env?.UPK_MONGODB_URI && env.UPK_MONGODB_DB ? { uri: env.UPK_MONGODB_URI, db: env.UPK_MONGODB_DB } : null
}

async function* backupLines(serverId: string, list: Client[], copy: ServerCopy): AsyncGenerator<string | Buffer> {
  const count = () => { copy.documents++ }
  yield line({ t: 'start', v: 1, at: copy.at.toISOString(), serverId })
  yield line({ t: 'database', clientId: null })
  yield* databaseLines(getDb(), SERVER_SKIP, count)
  for (const c of list) {
    const target = clientDatabase(c)
    if (!target) continue
    yield line({ t: 'database', clientId: c.clientId })
    // Una base que no responde no impide respaldar las demás: queda anotada y la copia de otro día la tiene
    try {
      yield* clientLines(target.uri, target.db, count)
      copy.databases.push(c.clientId)
    } catch (e) {
      // La de un cliente inactivo pudo borrarse a propósito: no cuenta como problema
      if (c.active) copy.failed.push({ clientId: c.clientId, message: errorText(e) })
      else console.warn(`[serverBackup] Cliente inactivo ${c.clientId}, sin copia: ${errorText(e)}`)
    }
  }
  yield line({ t: 'end', documents: copy.documents })
}

/**
 * La base de un negocio pasa antes por un archivo temporal: si se corta a la mitad, no entra nada de ella en la copia. Va
 * cifrado con una clave que solo existe en memoria: lo que quede tras un corte de luz no se puede leer.
 */
async function* clientLines(uri: string, name: string, count: () => void): AsyncGenerator<Buffer> {
  const path = tempPath('client')
  const key = randomBytes(32)
  let documents = 0
  try {
    await withClientDb(uri, name, (db) => pipeline(Readable.from(databaseLines(db, CLIENT_SKIP, () => { documents++ })), encrypt(key, 'temp'), createWriteStream(path, { mode: 0o600 })))
    for (; documents > 0; documents--) count()
    yield* decrypt(key, 'temp')(createReadStream(path) as AsyncIterable<Buffer>)
  } finally {
    await rm(path, { force: true })
  }
}

const tempPath = (kind: string) => join(config.dataDir, 'tmp', `backup-${kind}-${randomBytes(6).toString('hex')}`)

/** Sin la dirección del servidor de Mongo ni sus claves. */
function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/mongodb(\+srv)?:\/\/\S+/g, 'mongodb://…').slice(0, 300)
}

/** Versiones del segundo plano en uso: pueden ser borradores, que no están entre las publicadas. */
export async function runnersInUse(list: Client[]): Promise<AppVersion[]> {
  return [...new Map([...(await runnersFor(list)).values()].flatMap((v) => (v ? [[v._id!.toHexString(), v] as const] : []))).values()]
}

/** Archivos que los clientes pueden descargar hoy. */
async function neededFiles(list: Client[]): Promise<{ path: string; size: number; sha256: string }[]> {
  const pinned = new Set(list.map((c) => String(c.syncService?.packageId ?? '')))
  const packages = (await componentPackages().find().toArray()).sort((a, b) => compareVersions(b.number, a.number))
  const [published, runners, launchers] = await Promise.all([
    versions().find({ state: 'published' }).toArray(), runnersInUse(list), launcherReleases().find({ state: 'current' }).toArray(),
  ])
  return [...published, ...runners.filter((v) => v.state !== 'published'), ...packages.filter((p, i) => i === 0 || pinned.has(String(p._id))), ...launchers]
    .flatMap((f) => (f.path ? [{ path: f.path, size: f.size, sha256: f.sha256 }] : []))
}

/** Sube los archivos que faltan. Uno dañado o ausente no se sube (el panel ya lo avisa en Inicio). */
async function uploadFiles(list: Client[], done: { key: string; size: number }[]): Promise<void> {
  const known = new Set(done.map((f) => `${f.key}|${f.size}`))
  for (const f of await neededFiles(list)) {
    const key = fileKey(f.path)
    if (known.has(`${key}|${f.size}`)) continue
    const md5 = createHash('md5')
    const sha = createHash('sha256')
    try {
      for await (const chunk of createReadStream(absolutePath(f.path))) {
        md5.update(chunk as Buffer)
        sha.update(chunk as Buffer)
      }
    } catch {
      console.warn(`[serverBackup] Falta el archivo ${f.path}: no se respalda`)
      continue
    }
    if (sha.digest('hex') !== f.sha256.toLowerCase()) {
      console.warn(`[serverBackup] El archivo ${f.path} está dañado: no se respalda`)
      continue
    }
    await upload(key, absolutePath(f.path), f.size, md5.digest('base64'))
    await states().updateOne({ _id: SETTINGS_ID }, { $push: { files: { key, size: f.size } } })
  }
}

// ---------- Copia ----------

/** No se reemplaza una copia que puede ser la única buena. */
class Guarded extends Error {}

let running = false
export const serverBackupRunning = () => running

const localParts = (d: Date) => {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d)
  const get = (t: string) => p.find((x) => x.type === t)!.value
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) }
}
const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay()

/**
 * Hace la copia de hoy. `force` («Reemplazar de todos modos») acepta reemplazar las copias de otro servidor y una base que perdió
 * más de la mitad de sus clientes; sin él se rechaza, porque puede ser un servidor recién instalado sin restaurar.
 * Nunca lanza: el resultado queda en el estado. Devuelve el problema, o null si salió bien.
 */
export async function runServerBackup(force = false): Promise<string | null> {
  const setup = backupSetupProblem()
  if (setup) return setup
  if (running) return 'Ya hay una copia en curso'
  running = true
  const now = new Date()
  const path = tempPath('server')
  try {
    await mkdir(join(config.dataDir, 'tmp'), { recursive: true })
    const state = await states().findOneAndUpdate({ _id: SETTINGS_ID },
      { $set: { lastTryAt: now }, $setOnInsert: { serverId: randomBytes(12).toString('hex') } }, { upsert: true, returnDocument: 'after' })
    const { serverId } = state!
    const list = await clients().find().sort({ clientId: 1 }).toArray()
    if (list.length === 0) throw new Error('no hay clientes registrados: no se respalda una base vacía')
    const manifest = await readManifest()
    if (manifest && manifest.serverId !== serverId && !force) {
      throw new Guarded('las copias guardadas son de otro servidor. Si este lo reemplaza, restáurelas antes de aceptar')
    }
    const previous = manifest?.copies[0]
    if (previous && list.length < previous.clients / 2 && !force) {
      throw new Guarded(`había ${previous.clients} clientes y ahora hay ${list.length}: no se reemplazó ninguna copia`)
    }

    const { day } = localParts(now)
    const copy: ServerCopy = { key: `${PREFIX}/day-${weekday(day)}.ndjson.gz.enc`, at: now, size: 0, documents: 0, clients: list.length, databases: [], failed: [] }
    const md5 = createHash('md5')
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        md5.update(chunk)
        copy.size += chunk.length
        callback(null, chunk)
      },
    })
    await pipeline(Readable.from(backupLines(serverId, list, copy)), createGzip(), encrypt(config.backupEncryption.key!, 'copy'), meter, createWriteStream(path, { mode: 0o600 }))
    await upload(copy.key, path, copy.size, md5.digest('base64'))
    const copies = [copy, ...(manifest?.copies ?? []).filter((c) => c.key !== copy.key)]
    await writeManifest({ serverId, copies })
    await states().updateOne({ _id: SETTINGS_ID }, { $set: { copies } })
    // Después de la base: si fallan, la copia de hoy ya está a salvo
    await uploadFiles(list, state!.files ?? [])
    await states().updateOne({ _id: SETTINGS_ID }, { $set: { error: null } })
    console.log(`[serverBackup] Copia ${copy.key}: ${copy.documents} documentos, ${copy.databases.length} negocio(s), ${copy.size} bytes (${Date.now() - now.getTime()} ms)`)
    return null
  } catch (e) {
    const locked = e instanceof WrongKeyError || e instanceof DamagedError
    const message = e instanceof WrongKeyError ? 'las copias guardadas se cifraron con otra clave y no se tocan. Ponga en BACKUP_ENCRYPTION_KEY la de antes'
      : e instanceof DamagedError ? `la lista de copias guardada ${e.message}: no se toca ninguna copia` : errorText(e)
    console.error('[serverBackup] No se pudo hacer la copia:', message)
    const before = await serverBackupStatus().catch(() => null)
    await states().updateOne({ _id: SETTINGS_ID }, { $set: { error: { message, at: new Date(), since: before?.error?.since ?? new Date(), guarded: e instanceof Guarded, locked } } }).catch(() => {})
    return message
  } finally {
    await rm(path, { force: true }).catch(() => {})
    running = false
  }
}

let timer: NodeJS.Timeout | null = null

/** La copia de hoy, desde las 3:00; la primera de todas, sin esperar. Un fallo se reintenta cada hora. */
async function check(): Promise<void> {
  try {
    const state = await serverBackupStatus()
    const now = new Date()
    const last = state?.copies?.[0]?.at
    const today = localParts(now)
    const due = !last || (localParts(last).day !== today.day && today.hour >= HOUR) || !!state?.error
    const recentFailure = !!state?.error && now.getTime() - state.error.at.getTime() < RETRY_MS
    if (due && !recentFailure) await runServerBackup()
  } catch (e) {
    console.error('[serverBackup]', errorText(e))
  }
}

export function startServerBackup(): void {
  const setup = backupSetupProblem()
  if (setup) {
    console.warn(`[serverBackup] ${setup}: este servidor no tiene respaldo.`)
    return
  }
  setTimeout(() => void check(), 120_000).unref()
  timer = setInterval(() => void check(), CHECK_MS)
  timer.unref()
}

export function stopServerBackup(): void {
  if (timer) clearInterval(timer)
  timer = null
}

export interface ServerBackupSummary { tone: 'ok' | 'warn' | 'err'; label: string; detail: string; attention: boolean }

export function serverBackupSummary(state: ServerBackupState | null, now = Date.now()): ServerBackupSummary {
  const setup = backupSetupProblem()
  if (setup) return { tone: 'err', label: 'sin configurar', detail: `${setup}. No se sube nada. Si se pierde el VPS, se pierden los clientes, las claves y los datos de la web.`, attention: true }
  const last = state?.copies?.[0]
  const old = !last || now - last.at.getTime() > OLD_MS
  if (state?.error) return { tone: old ? 'err' : 'warn', label: old ? 'con error' : 'falló el último intento', detail: `${state.error.message.charAt(0).toUpperCase()}${state.error.message.slice(1)}.`, attention: old || !!state.error.guarded || !!state.error.locked }
  if (!last) return { tone: 'warn', label: 'sin copias aún', detail: 'La primera se hace a los 2 minutos de arrancar el servidor.', attention: false }
  if (old) return { tone: 'err', label: 'atrasado', detail: 'Hace más de un día que no se hace la copia.', attention: true }
  if (last.failed.length) {
    const names = last.failed.map((f) => f.clientId).join(', ')
    return { tone: 'warn', label: 'incompleto', detail: `No se pudo leer la base de ${names}. Las copias de otros días pueden tenerla.`, attention: true }
  }
  return { tone: 'ok', label: 'al día', detail: '', attention: false }
}
