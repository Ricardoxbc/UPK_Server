import { randomBytes } from 'node:crypto'
import { syncSettings } from './components.js'
import { config } from './config.js'
import { clients, componentReports, type BackupCopy, type Client } from './db.js'
import { presign } from './s3.js'
import { lastSignal } from './syncHealth.js'
import { compareVersions } from './version.js'

/**
 * Respaldo diario de la base de cada negocio. UPK Sync (1.10.0+) hace una copia completa de MariaDB, la deja en el equipo
 * y la sube directo al bucket privado de R2 con una dirección firmada: el archivo no pasa por este servidor.
 *
 * Dos copias por negocio (a y b) que se reemplazan por turnos: la de hoy se escribe siempre sobre la misma hasta que la
 * otra cumple 7 días; entonces cambian los papeles. Así la anterior tiene entre 1 y 7 días y un error que se descubre
 * tarde todavía se puede recuperar.
 */

export const MIN_BACKUP_SERVICE = '1.10.0'
export const DEFAULT_BACKUP_HOUR = 17
export const DEFAULT_BACKUP_MAX_MB = 200
/** Tope de una subida simple (un solo PUT) en S3/R2, con margen. */
export const BACKUP_MAX_MB_LIMIT = 4000
const DAY_MS = 86_400_000
const ROTATE_MS = 7 * DAY_MS
/** Sin copia nueva en este tiempo, aunque el equipo esté encendido, hay un problema. */
const OLD_MS = 3 * DAY_MS
const UPLOAD_SECONDS = 2 * 3600
/** Una copia con menos de esta parte de la anterior no la reemplaza (base vacía tras reinstalar, otra base…). */
const SHRINK_RATIO = 0.5
/** Por debajo de esto no se compara: una base recién creada cambia mucho de tamaño. */
const SHRINK_MIN_BYTES = 1024 * 1024

export type SlotName = 'a' | 'b'

export interface BackupSettings { enabled: boolean; hour: number; maxMb: number }

/** Por defecto, con copia todo negocio con UPK Web y la sincronización activa; el panel puede cambiarlo por cliente. */
export function backupSettings(client: Client): BackupSettings {
  const s = syncSettings(client)
  const b = client.backup
  return {
    enabled: client.active && s.installed && (b?.enabled ?? (client.webAccess === true && s.enabled)),
    hour: b?.hour ?? DEFAULT_BACKUP_HOUR,
    maxMb: b?.maxMb ?? DEFAULT_BACKUP_MAX_MB,
  }
}

/** Lo que recibe el servicio en /components. No entra en `revision`: cambiarlo no reinstala ni reinicia nada. */
export function backupOrder(client: Client): { enabled: boolean; hour: number; requestId?: string } {
  const { enabled, hour } = backupSettings(client)
  return { enabled, hour, ...(enabled && client.backup?.requestId ? { requestId: client.backup.requestId } : {}) }
}

const objectKey = (clientId: string, slot: SlotName) => `${clientId}/${slot}.sql.gz`

/** La más nueva primero. */
export function backupCopies(client: Client): { slot: SlotName; copy: BackupCopy }[] {
  return (['a', 'b'] as const)
    .flatMap((slot) => (client.backup?.copies?.[slot] ? [{ slot, copy: client.backup.copies[slot]! }] : []))
    .sort((x, y) => y.copy.at.getTime() - x.copy.at.getTime())
}

/** Dónde va la próxima copia: un sitio vacío, el anterior si ya cumplió 7 días, o encima de la más nueva. */
export function nextSlot(client: Client, now = Date.now()): SlotName {
  const copies = client.backup?.copies ?? {}
  if (!copies.a) return 'a'
  if (!copies.b) return 'b'
  const [newest, oldest] = backupCopies(client)
  return now - oldest.copy.at.getTime() >= ROTATE_MS ? oldest.slot : newest.slot
}

const megabytes = (n: number) => `${(n / 1048576).toFixed(1)} MB`

export interface BackupFile { size: number; rawSize: number; tables: number; md5: string; database: string; machine: string; serviceVersion: string }

export type StartResult = { upload: false; message: string } | { upload: true; ticket: string; url: string; headers: Record<string, string> }

/** La copia ya está hecha en el equipo: decide si se sube y entrega la dirección firmada. */
export async function startBackup(client: Client, file: BackupFile, ip: string | null, now = new Date()): Promise<StartResult> {
  const { clientId } = client
  const settings = backupSettings(client)
  const local = { at: now, size: file.size, rawSize: file.rawSize, tables: file.tables, database: file.database, machine: file.machine }
  // «Respaldar ahora» aceptado: también vale para reemplazar aunque la copia sea mucho más pequeña
  const requestId = client.backup?.requestId ?? null
  await clients().updateOne({ clientId }, { $set: { 'backup.local': local } })
  // El pedido termina cuando la copia se sube o se rechaza; si la subida falla, sigue pendiente y se reintenta
  const refuse = async (message: string, code: 'size' | 'shrunk'): Promise<StartResult> => {
    await recordFailure(client, { message, code, machine: file.machine, serviceVersion: file.serviceVersion, ip })
    await clearRequest(clientId, requestId)
    return { upload: false, message }
  }
  if (!config.backupStorage) {
    // Nada más que hacer con esta copia: si antes fallaba, ya no falla
    await recordRecovery(client, file, ip)
    await clearRequest(clientId, requestId)
    return { upload: false, message: 'Almacenamiento de respaldos sin configurar en UPK Server: la copia queda solo en el equipo' }
  }
  if (file.size > settings.maxMb * 1048576) {
    return refuse(`La copia pesa ${megabytes(file.size)} y el máximo de este cliente es ${settings.maxMb} MB: no se subió`, 'size')
  }
  const previous = backupCopies(client)[0]?.copy
  if (previous && !requestId && previous.rawSize > SHRINK_MIN_BYTES && file.rawSize < previous.rawSize * SHRINK_RATIO) {
    return refuse(`La base pasó de ${megabytes(previous.rawSize)} a ${megabytes(file.rawSize)}: no se reemplazó la copia anterior. `
      + 'Revise que sea la base correcta; si lo es, use «Respaldar ahora»', 'shrunk')
  }
  const slot = nextSlot(client, now.getTime())
  const ticket = randomBytes(12).toString('hex')
  await clients().updateOne({ clientId }, {
    $set: { 'backup.pending': { ticket, slot, requestId, size: file.size, rawSize: file.rawSize, tables: file.tables, database: file.database, machine: file.machine, at: now } },
  })
  const headers = { 'content-length': String(file.size), 'content-md5': file.md5 }
  return { upload: true, ticket, headers, url: presign(config.backupStorage, 'PUT', objectKey(clientId, slot), { expiresSeconds: UPLOAD_SECONDS, headers }) }
}

/** Fin de la subida: se comprueba en el almacenamiento antes de darla por buena. */
export async function finishBackup(client: Client, ticket: string, serviceVersion: string, ip: string | null): Promise<string | null> {
  const pending = client.backup?.pending
  if (!pending || pending.ticket !== ticket) return 'La subida no corresponde a la última pedida'
  const { clientId } = client
  let problem: string | null = null
  try {
    const res = await fetch(presign(config.backupStorage!, 'HEAD', objectKey(clientId, pending.slot), { expiresSeconds: 60 }),
      { method: 'HEAD', signal: AbortSignal.timeout(15_000) })
    const size = Number(res.headers.get('content-length'))
    if (!res.ok) problem = `el almacenamiento respondió HTTP ${res.status}`
    else if (size !== pending.size) problem = `se guardaron ${size} bytes de ${pending.size}`
  } catch (e) {
    problem = e instanceof Error && e.name === 'TimeoutError' ? 'el almacenamiento no respondió' : 'no se pudo consultar el almacenamiento'
  }
  if (problem) {
    const message = `No se pudo comprobar la copia subida: ${problem}`
    await recordFailure(client, { message, code: 'upload', machine: pending.machine, serviceVersion, ip })
    return message
  }
  const copy: BackupCopy = {
    at: pending.at, size: pending.size, rawSize: pending.rawSize, tables: pending.tables, database: pending.database, machine: pending.machine,
  }
  await clients().updateOne({ clientId, 'backup.pending.ticket': ticket },
    { $set: { [`backup.copies.${pending.slot}`]: copy, 'backup.pending': null } })
  await clearRequest(clientId, pending.requestId)
  await recordRecovery(client, { machine: pending.machine, serviceVersion }, ip)
  return null
}

/** Solo el pedido que se atendió: otro hecho mientras subía sigue pendiente. */
async function clearRequest(clientId: string, requestId: string | null): Promise<void> {
  if (requestId) await clients().updateOne({ clientId, 'backup.requestId': requestId }, { $set: { 'backup.requestId': null } })
}

interface Failure { message: string; code: 'dump' | 'upload' | 'size' | 'shrunk'; machine: string; serviceVersion: string; ip: string | null }

/** Guarda el fallo; al historial solo va cuando cambia (el equipo lo reintenta cada media hora). */
export async function recordFailure(client: Client, f: Failure): Promise<void> {
  const before = client.backup?.error
  await clients().updateOne({ clientId: client.clientId },
    { $set: { 'backup.error': { message: f.message, code: f.code, at: new Date(), since: before?.since ?? new Date() }, 'backup.pending': null } })
  if (before?.code === f.code && (f.code !== 'dump' || before.message === f.message)) return
  await componentReports().insertOne({
    clientId: client.clientId, component: 'backup', machine: f.machine, state: 'failed', version: f.serviceVersion,
    detail: f.message, ip: f.ip, createdAt: new Date(),
  })
}

async function recordRecovery(client: Client, from: { machine: string; serviceVersion: string }, ip: string | null): Promise<void> {
  if (!client.backup?.error) return
  await clients().updateOne({ clientId: client.clientId }, { $set: { 'backup.error': null } })
  await componentReports().insertOne({
    clientId: client.clientId, component: 'backup', machine: from.machine, state: 'running', version: from.serviceVersion,
    detail: 'El respaldo vuelve a funcionar', ip, createdAt: new Date(),
  })
}

/** Dirección para descargar una copia desde el panel: vence a los 5 minutos. */
export function backupDownloadUrl(client: Client, slot: SlotName): string | null {
  const copy = client.backup?.copies?.[slot]
  if (!copy || !config.backupStorage) return null
  const day = copy.at.toISOString().slice(0, 16).replace(/[:T]/g, '-')
  return presign(config.backupStorage, 'GET', objectKey(client.clientId, slot), {
    expiresSeconds: 300,
    query: { 'response-content-disposition': `attachment; filename="${client.clientId}_${day}.sql.gz"` },
  })
}

export type BackupTone = 'ok' | 'warn' | 'err' | 'off'
export interface BackupState { tone: BackupTone; label: string; detail: string; attention: boolean }

/** Estado del respaldo de un cliente. `attention`: sale en Inicio. */
export function backupState(client: Client, now = Date.now()): BackupState {
  const s = syncSettings(client)
  const b = client.backup
  if (!backupSettings(client).enabled) return { tone: 'off', label: 'apagado', detail: 'Este negocio no tiene respaldo automático.', attention: false }
  const last = backupCopies(client)[0]?.copy
  const age = last ? now - last.at.getTime() : null
  if (b?.error) {
    const recent = age !== null && age < DAY_MS && b.error.code !== 'shrunk'
    return { tone: recent ? 'warn' : 'err', label: recent ? 'falló el último intento' : 'con error', detail: b.error.message, attention: !recent }
  }
  const version = s.health?.serviceVersion ?? s.lastContact?.serviceVersion
  if (!last) {
    if (version && compareVersions(version, MIN_BACKUP_SERVICE) < 0) {
      return { tone: 'warn', label: `requiere Sync ${MIN_BACKUP_SERVICE}`, detail: `Tiene UPK Sync ${version}: se actualiza solo si usa «la más reciente».`, attention: false }
    }
    if (b?.local) return { tone: 'warn', label: 'solo en el equipo', detail: 'La copia no está en la nube: si se daña el equipo, se pierde con él.', attention: false }
    return { tone: 'warn', label: 'sin copias aún', detail: 'La primera se hace a la hora elegida, con el equipo encendido.', attention: false }
  }
  if (age! > OLD_MS) {
    const online = now - lastSignal(s) < DAY_MS
    return online
      ? { tone: 'err', label: 'atrasado', detail: 'El equipo está encendido, pero hace más de 3 días que no llega una copia.', attention: true }
      : { tone: 'warn', label: 'equipo apagado', detail: 'No hay copias nuevas porque el equipo no está en línea.', attention: false }
  }
  return { tone: 'ok', label: 'al día', detail: '', attention: false }
}
