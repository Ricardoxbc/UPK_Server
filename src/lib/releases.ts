import { rm } from 'node:fs/promises'
import { ObjectId } from 'mongodb'
import { audit, clientRequests, clients, versions, type AppVersion, type Client, type ClientRequest } from './db.js'
import { field, looksLikeJar, storeVersionFile, type JarUpload } from './storage.js'
import { verifySignature } from './signature.js'
import { parseManifest, ZipReader } from './zip.js'
import { compareVersions, isValidAppVersion, maxVersion } from './version.js'

export class ValidationError extends Error {}

const isTrue = (v: string) => v === 'true' || v === 'on' || v === '1'

/** Lee clientIds del formulario: acepta campos repetidos y/o valores separados por comas. */
export function parseClientIds(values: string[] | undefined): string[] {
  const ids = (values ?? []).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean)
  return [...new Set(ids)]
}

/**
 * Valida la lista de clientes de una versión:
 *  - todos deben existir (evita asignar a un cliente mal escrito),
 *  - ningún cliente puede tener dos versiones con el mismo número (sería ambiguo cuál recibe);
 *    el sufijo no cuenta: 1.0.0 y 1.0.0-emmanuel chocan.
 */
export async function validateTargets(number: string, clientIds: string[], excludeVersionId?: ObjectId): Promise<void> {
  if (clientIds.length === 0) return
  const existing = await clients().find({ clientId: { $in: clientIds } }, { projection: { clientId: 1 } }).toArray()
  const known = new Set(existing.map((c) => c.clientId))
  const unknown = clientIds.filter((id) => !known.has(id))
  if (unknown.length > 0) {
    throw new ValidationError(`Clientes no registrados: ${unknown.join(', ')}. Agréguelos primero en Clientes.`)
  }
  // El sufijo no cuenta al comparar (1.0.0-emmanuel = 1.0.0): se compara el número, no el texto
  const others = await versions().find(
    { clientIds: { $in: clientIds }, ...(excludeVersionId ? { _id: { $ne: excludeVersionId } } : {}) },
    { projection: { number: 1, clientIds: 1 } },
  ).toArray()
  const clash = others.find((v) => compareVersions(v.number, number) === 0)
  if (clash) {
    const shared = clash.clientIds.filter((id) => clientIds.includes(id))
    const same = clash.number === number ? '' : ' (el sufijo no cuenta: suba el número)'
    throw new ValidationError(`Ya existe la versión ${clash.number} para: ${shared.join(', ')}${same}`)
  }
}

/**
 * Registra una versión subida (por el panel o por `Firmador publicar`).
 * Campos: version, signature, sha256 (opcional), notes, mandatory, isGlobal, publish, clientIds (uno o varios).
 * Valida número, SHA-256, que sea un jar, la firma RSA y los clientes destino.
 */
export async function registerVersion(upload: JarUpload, username: string): Promise<AppVersion> {
  const tempPath = upload.tempPath
  try {
    const number = field(upload, 'version')
    const signature = field(upload, 'signature')
    const sentSha = field(upload, 'sha256').toLowerCase()
    const clientIds = parseClientIds(upload.fields.clientIds)
    const publish = isTrue(field(upload, 'publish'))

    if (!tempPath || !upload.sha256 || upload.size === 0) throw new ValidationError('Falta el archivo jar')
    if (!isValidAppVersion(number)) {
      throw new ValidationError('Número de versión inválido (ej.: 1.5.0 o 1.5.0-cliente: números con puntos y un sufijo opcional con letras, números y guiones)')
    }
    if (!signature) throw new ValidationError('Falta la firma (salida de Firmador firmar)')
    if (sentSha && sentSha !== upload.sha256) {
      throw new ValidationError('El SHA-256 enviado no coincide con el del archivo recibido')
    }
    if (publish && clientIds.length === 0) {
      throw new ValidationError('Para publicar, seleccione al menos un cliente')
    }
    if (!(await looksLikeJar(tempPath))) throw new ValidationError('El archivo no es un jar')
    const manifest = await jarManifest(tempPath)
    const manifestVersion = manifest['Implementation-Version']?.trim() || null
    if (manifestVersion && compareVersions(manifestVersion, number) !== 0) {
      // Los Launcher anteriores a 2026-11-30 toman la versión del manifest al iniciar: con otro número
      // el equipo consultaría siempre con la vieja y descargaría la misma en cada inicio.
      // Solo el sufijo distinto (manifest 1.0.0, publicada 1.0.0-cliente) sí se acepta: para el
      // Launcher son la misma versión, así se pueden registrar jar viejos sin su código fuente.
      throw new ValidationError(`El jar dice versión ${manifestVersion} en su manifest (Implementation-Version), no ${number}. `
        + 'Use el mismo número (el sufijo puede ser distinto) o cambie <version> en el pom.xml de la app, recompile y vuelva a firmar.')
    }
    if (!(await verifySignature(tempPath, signature))) {
      throw new ValidationError('Firma inválida: el jar no fue firmado con la clave privada de UPK')
    }
    await validateTargets(number, clientIds)

    const id = new ObjectId()
    const path = await storeVersionFile(tempPath, id.toHexString())
    const version: AppVersion = {
      _id: id,
      number,
      state: publish ? 'published' : 'draft',
      mandatory: isTrue(field(upload, 'mandatory')),
      isGlobal: isTrue(field(upload, 'isGlobal')),
      clientIds,
      notes: field(upload, 'notes').slice(0, 4000),
      sha256: upload.sha256,
      signature,
      size: upload.size,
      path,
      createdAt: new Date(),
      createdBy: username,
      publishedAt: publish ? new Date() : null,
      webCommandsProtocol: parseWebCommandsProtocol(manifest),
    }
    await versions().insertOne(version)
    await audit(username, 'version.upload',
      `${number}${version.isGlobal ? ' (global)' : ''} ${version.state} → ${clientIds.join(', ') || 'sin clientes'}`)
    return version
  } finally {
    if (tempPath) await rm(tempPath, { force: true })
  }
}

/** Atributos principales del manifest del jar; vacío si no lo trae o no se puede leer. */
export async function jarManifest(path: string): Promise<Record<string, string>> {
  let zip: ZipReader | null = null
  try {
    zip = await ZipReader.open(path)
    const bytes = await zip.read('META-INF/MANIFEST.MF')
    return bytes ? parseManifest(bytes.toString('utf8')) : {}
  } catch {
    return {}
  } finally {
    await zip?.close()
  }
}

/** Atributo del manifest con el que la app declara que trae el procesador de órdenes de UPK Web. */
export const WEB_COMMANDS_MANIFEST_ATTRIBUTE = 'UPK-Web-Commands'

/** Protocolo de órdenes web del manifest (entero positivo), o null si la app no trae el procesador. */
export function parseWebCommandsProtocol(manifest: Record<string, string>): number | null {
  const raw = manifest[WEB_COMMANDS_MANIFEST_ATTRIBUTE]?.trim() ?? ''
  return /^\d{1,4}$/.test(raw) && Number(raw) > 0 ? Number(raw) : null
}

/** Respuesta JSON que entiende el Launcher (UpdateResponse). */
export interface UpdateResponse {
  /** Cliente para el que se calculó esta respuesta: el Launcher la ignora si no es su cliente.id. */
  clientId: string
  hasUpdate: boolean
  newVersion?: string
  downloadUrl?: string
  sha256?: string
  signature?: string
  minVersion?: string
  mandatory?: boolean
  message?: string
  newApiUrl?: string
}

/**
 * Decide qué se ofrece a un cliente con versión local `localVersion`. Solo se consideran las
 * versiones publicadas asignadas a ese cliente (`assigned`):
 *  - target = la mayor;
 *  - minVersion = la mayor obligatoria ≤ target;
 *  - mandatory = hay alguna obligatoria en (localVersion, target];
 *  - message = notas de todas las versiones que se salta.
 */
export function computeUpdate(
  client: Pick<Client, 'clientId' | 'active'>,
  localVersion: string,
  assigned: AppVersion[],
  downloadUrl: (v: AppVersion) => string,
): UpdateResponse {
  const base = { clientId: client.clientId }
  const mine = assigned.filter((v) => v.state === 'published' && v.clientIds.includes(client.clientId))
  if (!client.active || mine.length === 0) return { ...base, hasUpdate: false }

  const target = maxVersion(mine, (v) => v.number)!
  const upToTarget = mine.filter((v) => compareVersions(v.number, target.number) <= 0)
  const minimum = maxVersion(upToTarget.filter((v) => v.mandatory), (v) => v.number)

  if (compareVersions(target.number, localVersion) <= 0) {
    return minimum ? { ...base, hasUpdate: false, minVersion: minimum.number } : { ...base, hasUpdate: false }
  }

  const skipped = upToTarget
    .filter((v) => compareVersions(v.number, localVersion) > 0)
    .sort((a, b) => compareVersions(b.number, a.number))
  const message = skipped
    .filter((v) => v.notes)
    .map((v) => (skipped.length > 1 ? `Versión ${v.number}:\n${v.notes}` : v.notes))
    .join('\n\n')

  return {
    ...base,
    hasUpdate: true,
    newVersion: target.number,
    downloadUrl: downloadUrl(target),
    sha256: target.sha256,
    signature: target.signature,
    ...(minimum ? { minVersion: minimum.number } : {}),
    mandatory: skipped.some((v) => v.mandatory),
    ...(message ? { message } : {}),
  }
}

/** Registra el contacto de un cliente existente y lo devuelve; null si no existe (nunca lo crea). */
export async function touchClient(clientId: string, version: string, ip: string | null): Promise<Client | null> {
  return clients().findOneAndUpdate(
    { clientId }, { $set: { lastVersion: version, lastSeenAt: new Date(), lastIp: ip } }, { returnDocument: 'after' })
}

/** Tope de solicitudes en espera: nadie puede llenar la base inventando identificadores. */
const MAX_CLIENT_REQUESTS = 200

/** Anota un Launcher con un cliente.id que no existe, para aprobarlo en el panel (Clientes › Por aprobar). */
export async function recordClientRequest(r: Omit<ClientRequest, '_id' | 'firstSeenAt' | 'lastSeenAt'>): Promise<void> {
  const now = new Date()
  const { clientId, ...data } = r
  try {
    const known = await clientRequests().updateOne({ clientId }, { $set: { ...data, lastSeenAt: now } })
    if (known.matchedCount || await clientRequests().countDocuments() >= MAX_CLIENT_REQUESTS) return
    await clientRequests().insertOne({ clientId, ...data, firstSeenAt: now, lastSeenAt: now })
  } catch (e) {
    // Nunca impide responder al Launcher (p. ej. dos consultas a la vez del mismo ID nuevo)
    if ((e as { code?: number }).code !== 11000) console.error('[clients] No se pudo anotar la solicitud:', e instanceof Error ? e.message : e)
  }
}

export type ClientVersionKind = 'global' | 'custom' | 'unknown'

/**
 * Tipo de la versión que tiene instalada cada cliente: "global" si su versión actual es una
 * versión global asignada a él, "custom" si es una versión propia, "unknown" si no está en el servidor.
 */
export async function clientVersionKinds(list: Client[]): Promise<Map<string, ClientVersionKind>> {
  const ids = list.map((c) => c.clientId)
  const assigned = await versions()
    .find({ clientIds: { $in: ids } }, { projection: { number: 1, clientIds: 1, isGlobal: 1 } })
    .toArray()
  const kinds = new Map<string, ClientVersionKind>()
  for (const c of list) {
    // Primero el texto exacto; si no, el mismo número (un Launcher viejo informa 1.0.0 por 1.0.0-cliente)
    const mine = assigned.filter((v) => v.clientIds.includes(c.clientId))
    const match = mine.find((v) => v.number === c.lastVersion)
      ?? (c.lastVersion ? mine.find((v) => compareVersions(v.number, c.lastVersion) === 0) : undefined)
    kinds.set(c.clientId, match ? (match.isGlobal ? 'global' : 'custom') : 'unknown')
  }
  return kinds
}
