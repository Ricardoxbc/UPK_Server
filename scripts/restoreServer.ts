/**
 * Levanta UPK Server en otro VPS con las copias de R2 (lib/serverBackup.ts). Se ejecuta en la consola del servicio nuevo,
 * con las mismas variables de entorno que tenía el anterior (también BACKUP_R2_* y BACKUP_ENCRYPTION_KEY). Guía: README › Si se pierde el VPS.
 *
 *   npm run restore -- list                            copias que hay
 *   npm run restore -- server [--copy day-3]           base de UPK Server y archivos
 *   npm run restore -- clients [--host nuevo:puerto] [--only CLIENTE]
 *                                                      usuarios y bases de los negocios; necesita MONGO_ADMIN_URL
 *
 * Nunca escribe sobre una base que ya tiene datos.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import { createGunzip } from 'node:zlib'
import { BSON, MongoClient, type Db, type Document } from 'mongodb'
import { DamagedError, decrypt, WrongKeyError } from '../src/lib/backupCrypto.js'
import { config } from '../src/lib/config.js'
import { clients, componentPackages, connect, disconnect, getDb, launcherReleases, versions } from '../src/lib/db.js'
import { presign } from '../src/lib/s3.js'
import { backupSetupProblem, clientDatabase, fileKey, readManifest, runnersInUse, type BackupLine, type ServerCopy } from '../src/lib/serverBackup.js'
import { absolutePath, fileStatus } from '../src/lib/storage.js'

const [command, ...args] = process.argv.slice(2)
const option = (name: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}

class Stop extends Error {}

async function download(key: string): Promise<Readable> {
  const r = await fetch(presign(config.backupStorage!, 'GET', key, { expiresSeconds: 3600 }))
  if (!r.ok || !r.body) throw new Stop(`No se pudo descargar ${key} (HTTP ${r.status})`)
  return Readable.fromWeb(r.body as ReadableStream)
}

/** Copias ya descargadas y comprobadas: siguen cifradas en el disco y se borran al terminar. */
const local = new Map<string, string>()
let folder: string | null = null

/**
 * Descarga una copia y la recorre entera (clave, autenticidad y contenido) antes de que nadie escriba nada con ella. Después se
 * lee siempre de este archivo, no del almacenamiento: es exactamente lo que se comprobó.
 */
async function prepare(copy: ServerCopy): Promise<void> {
  if (local.has(copy.key)) return
  folder ??= await mkdtemp(join(tmpdir(), 'upk-restore-'))
  const path = join(folder, `${local.size}.enc`)
  await pipeline(await download(copy.key), createWriteStream(path, { mode: 0o600 }))
  local.set(copy.key, path)
  try {
    for await (const _ of readCopy(copy)) { /* solo comprobar */ }
  } catch (e) {
    local.delete(copy.key)
    throw e instanceof WrongKeyError ? new Stop(`La copia ${copy.key} ${e.message}: ponga en BACKUP_ENCRYPTION_KEY la que tenía el servidor anterior. No se escribió nada.`)
      : e instanceof Stop ? e
        : new Stop(`La copia ${copy.key} ${e instanceof DamagedError ? e.message : 'no se puede leer'}: use otra con --copy. No se escribió nada.`)
  }
}

async function* readLines(source: AsyncIterable<Buffer>): AsyncGenerator<string> {
  let parts: Buffer[] = []
  for await (const chunk of source) {
    let from = 0
    for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10, from)) {
      yield Buffer.concat([...parts, chunk.subarray(from, i)]).toString('utf8')
      parts = []
      from = i + 1
    }
    if (from < chunk.length) parts.push(chunk.subarray(from))
  }
  if (parts.length) yield Buffer.concat(parts).toString('utf8')
}

async function* readCopy(copy: ServerCopy): AsyncGenerator<BackupLine> {
  const source = createGunzip()
  // El fallo llega a quien recorre `source`
  pipeline(createReadStream(local.get(copy.key)!), decrypt(config.backupEncryption.key!, 'copy'), source).catch((e) => source.destroy(e as Error))
  let documents = 0
  let complete = false
  for await (const text of readLines(source)) {
    const l = (text.startsWith('{"t":"doc"') ? JSON.parse(text) : BSON.EJSON.parse(text, { relaxed: false })) as BackupLine
    if (l.t === 'doc') documents++
    if (l.t === 'end') complete = Number(l.documents) === documents
    yield l
  }
  if (!complete) throw new DamagedError('está incompleta')
}

/** Escribe en `db` (la copia ya pasó por `prepare`) la parte de la copia que corresponde a `clientId` (null = UPK Server). */
async function restoreDatabase(copy: ServerCopy, clientId: string | null, db: Db): Promise<number> {
  let inside = false
  let name = ''
  let batch: Document[] = []
  let total = 0
  const flush = async () => {
    if (batch.length) await db.collection(name).insertMany(batch, { ordered: true })
    total += batch.length
    batch = []
  }
  for await (const l of readCopy(copy)) {
    if (l.t === 'doc') {
      if (!inside) continue
      batch.push(BSON.deserialize(Buffer.from(l.b, 'base64'), { promoteValues: false }))
      if (batch.length >= 200) await flush()
      continue
    }
    await flush()
    if (l.t === 'database') inside = l.clientId === clientId
    else if (l.t === 'collection' && inside) {
      name = l.name
      for (const { v: _v, ns: _ns, key, ...options } of l.indexes) await db.collection(name).createIndex(key, options)
    }
  }
  return total
}

function choose(copies: ServerCopy[], clientId?: string): ServerCopy {
  const wanted = option('copy')
  const list = wanted ? copies.filter((c) => c.key.includes(`/${wanted}.`)) : copies
  const copy = clientId ? list.find((c) => c.databases.includes(clientId)) : list[0]
  if (!copy) throw new Stop(clientId ? `Ninguna copia tiene la base de ${clientId}` : `No existe la copia ${wanted ?? ''}`)
  return copy
}

async function restoreServer(copies: ServerCopy[]): Promise<void> {
  if (await clients().countDocuments()) {
    throw new Stop(`La base ${config.mongoDb} ya tiene clientes: no se toca. Use una base vacía (cambie MONGO_DB) y vuelva a intentarlo.`)
  }
  const copy = choose(copies)
  console.log(`Copia ${copy.key} del ${copy.at.toISOString()}: ${copy.clients} clientes. Comprobando…`)
  await prepare(copy)
  // Lo que crea el arranque de un servidor nuevo (el administrador inicial) deja su lugar a lo respaldado
  for (const c of await getDb().listCollections({ type: 'collection' }, { nameOnly: true }).toArray()) {
    if (!c.name.startsWith('system.')) await getDb().collection(c.name).deleteMany({})
  }
  console.log(`${await restoreDatabase(copy, null, getDb())} documentos restaurados en ${config.mongoDb}.`)
  await restoreFiles()
  console.log('Listo. Reinicie el servicio y entre con su usuario y clave de siempre. Después: npm run restore -- clients')
}

async function restoreFiles(): Promise<void> {
  const files = [
    ...await versions().find({ state: 'published' }).toArray(),
    ...(await runnersInUse(await clients().find().toArray())).filter((v) => v.state !== 'published'),
    ...await componentPackages().find().toArray(),
    ...await launcherReleases().find({ state: 'current' }).toArray(),
  ]
  for (const f of files) {
    if (!f.path || (await fileStatus(f.path, f.size)) === 'ok') continue
    const target = absolutePath(f.path)
    const partial = `${target}.part`
    const sha = createHash('sha256')
    try {
      const source = await download(fileKey(f.path))
      await mkdir(dirname(target), { recursive: true })
      await pipeline(source, new Transform({ transform(chunk: Buffer, _e, done) { sha.update(chunk); done(null, chunk) } }), createWriteStream(partial))
      if (sha.digest('hex') !== f.sha256.toLowerCase()) throw new Stop('no coincide su SHA-256')
      await rename(partial, target)
      console.log(`  archivo ${f.path} (${f.number})`)
    } catch (e) {
      await rm(partial, { force: true })
      console.warn(`  SIN archivo ${f.path} (${f.number}): ${e instanceof Error ? e.message : e}. Si hace falta, vuelva a subirlo.`)
    }
  }
}

async function restoreClients(copies: ServerCopy[]): Promise<void> {
  const adminUrl = process.env.MONGO_ADMIN_URL?.trim()
  if (!adminUrl) throw new Stop('Falta MONGO_ADMIN_URL: la dirección del Mongo nuevo con su usuario administrador (solo para esta orden).')
  const host = option('host')
  if (args.includes('--host') && !/^[a-z0-9.-]+:\d{2,5}$/i.test(host ?? '')) throw new Stop('--host debe ser dirección:puerto, sin mongodb:// ni claves')
  const only = option('only')
  const list = await clients().find(only ? { clientId: only } : {}).sort({ clientId: 1 }).toArray()
  if (!list.length) throw new Stop(only ? `No existe el cliente ${only}` : 'No hay clientes: restaure primero con «server»')
  const admin = new MongoClient(adminUrl, { serverSelectionTimeoutMS: 8000 })
  await admin.connect()
  let problems = 0
  try {
    for (const c of list) {
      const target = clientDatabase(c)
      if (!target) continue
      try {
        const uri = new URL(target.uri)
        const user = decodeURIComponent(uri.username)
        const db = admin.db(target.db)
        const filled = (await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray()).some((x) => !x.name.startsWith('system.'))
        let result = 'ya tenía datos: no se tocan'
        if (!filled) {
          const copy = choose(copies, c.clientId)
          await prepare(copy)
          try {
            result = `${await restoreDatabase(copy, c.clientId, db)} documentos (copia del ${copy.at.toISOString().slice(0, 10)})`
          } catch (e) {
            // Estaba vacía: se deja vacía para poder repetir
            await db.dropDatabase()
            throw e
          }
        }
        // Al final: mientras no exista el usuario, su equipo no puede escribir en la base a medio restaurar
        if (user) {
          // Mismo usuario y clave: la URI guardada en cada equipo sigue valiendo
          const auth = admin.db(uri.searchParams.get('authSource') || uri.pathname.slice(1) || target.db)
          const exists = (await auth.command({ usersInfo: user })).users.length > 0
          if (!exists) await auth.command({ createUser: user, pwd: decodeURIComponent(uri.password), roles: [{ role: 'readWrite', db: target.db }] })
        }
        const set: Document = {}
        if (host) {
          const next = target.uri.replace(/^(mongodb:\/\/(?:[^@/]*@)?)[^/?]+/, `$1${host}`)
          if (next !== target.uri) set['syncService.env.UPK_MONGODB_URI'] = next
        }
        // «Reconstruir copia»: el equipo vuelve a enviar ventas, clientes, deudas… que no están en el respaldo
        if (!filled && c.syncService?.enabled) {
          set['syncService.resetId'] = randomBytes(8).toString('hex')
          set['syncService.resetRequestedAt'] = new Date()
        }
        if (Object.keys(set).length) await clients().updateOne({ clientId: c.clientId }, { $set: set })
        console.log(`  ${c.clientId}: ${result}${host ? ` → ${host}` : ''}`)
      } catch (e) {
        problems++
        console.error(`  ${c.clientId}: FALLÓ, ${(e instanceof Error ? e.message : String(e)).replace(/mongodb(\+srv)?:\/\/\S+/g, 'mongodb://…')}`)
      }
    }
  } finally {
    await admin.close()
  }
  if (problems) throw new Stop(`${problems} negocio(s) sin restaurar. Corrija y repita: los que ya están no se tocan.`)
  console.log('Listo. Cada equipo recibe la dirección nueva en su próxima consulta y vuelve a enviar sus datos.')
}

try {
  if (!['list', 'server', 'clients'].includes(command)) throw new Stop('Uso: npm run restore -- list | server [--copy day-3] | clients [--host dirección:puerto] [--only CLIENTE]')
  const setup = backupSetupProblem()
  if (setup) throw new Stop(`${setup}.`)
  const manifest = await readManifest().catch((e) => {
    if (e instanceof WrongKeyError) throw new Stop('Las copias se cifraron con otra clave: ponga en BACKUP_ENCRYPTION_KEY la que tenía el servidor anterior. No se escribió nada.')
    if (e instanceof DamagedError) throw new Stop(`La lista de copias ${e.message}. No se escribió nada.`)
    throw e
  })
  if (!manifest?.copies.length) throw new Stop('No hay copias en el almacenamiento')
  if (command === 'list') {
    for (const c of manifest.copies) {
      console.log(`${c.key.replace(/^.*\/|\..*$/g, '')}  ${c.at.toISOString()}  ${c.clients} clientes, ${c.databases.length} bases, ${c.documents} documentos, ${(c.size / 1048576).toFixed(1)} MB`
        + (c.failed.length ? `  (sin ${c.failed.map((f) => f.clientId).join(', ')})` : ''))
    }
  } else {
    await connect()
    await (command === 'server' ? restoreServer : restoreClients)(manifest.copies)
  }
} catch (e) {
  console.error(e instanceof Stop ? e.message : e)
  process.exitCode = 1
} finally {
  if (folder) await rm(folder, { recursive: true, force: true })
  await disconnect()
}
