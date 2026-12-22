import { MongoClient } from 'mongodb'
import type { SyncHealth, SyncServiceSettings, SyncTableHealth, SyncVerification } from './db.js'

/**
 * Estado de la sincronización de UPK Sync. El reporte del Launcher solo dice si el proceso está en pm2: un
 * servicio "en ejecución" cuyos ciclos fallan siempre (tabla o columna inexistente, MariaDB o MongoDB sin
 * conexión) pasaba por sano. Desde 1.8.0 el servicio envía su estado a /components/health; para los
 * anteriores, el panel lee el latido que escriben en la colección `heartbeats` de la base del cliente.
 */

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** Fecha ISO del equipo pasada a la hora del servidor. */
function date(v: unknown, skewMs: number): Date | null {
  if (typeof v !== 'string') return null
  const t = Date.parse(v)
  return Number.isFinite(t) ? new Date(t + skewMs) : null
}

/** Valida y limpia el cuerpo que envía el servicio. */
export function parseHealth(body: Record<string, unknown>, now = new Date()): SyncHealth {
  const sentAt = typeof body.sentAt === 'string' ? Date.parse(body.sentAt) : NaN
  // Desfase del reloj del equipo: las fechas se corrigen con él (la latencia de red es despreciable aquí)
  const skew = Number.isFinite(sentAt) ? now.getTime() - sentAt : 0
  const t = (body.target && typeof body.target === 'object' ? body.target : null) as Record<string, unknown> | null
  const tables: SyncTableHealth[] = (Array.isArray(body.tables) ? body.tables : []).slice(0, 40)
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    .map((x) => ({
      table: str(x.table, 60) ?? '?',
      rows: num(x.rows),
      upserts: num(x.upserts) ?? 0,
      deletes: num(x.deletes) ?? 0,
      ms: num(x.ms) ?? 0,
      error: str(x.error, 400),
    }))
  return {
    machine: str(body.machine, 100) ?? '?',
    serviceVersion: str(body.serviceVersion, 40) ?? '',
    active: body.active !== false,
    cron: str(body.cron, 100) ?? '',
    startedAt: date(body.startedAt, skew),
    target: t ? {
      mariaHost: str(t.mariaHost, 200) ?? '',
      mariaDb: str(t.mariaDb, 100) ?? '',
      mariaUser: str(t.mariaUser, 100) ?? '',
      mongoHost: str(t.mongoHost, 300) ?? '',
      mongoDb: str(t.mongoDb, 100) ?? '',
      webhook: t.webhook === true,
    } : null,
    lastRunAt: date(body.lastRunAt, skew),
    lastOkAt: date(body.lastOkAt, skew),
    lastErrorAt: date(body.lastErrorAt, skew),
    lastDurationMs: num(body.lastDurationMs),
    consecutiveFailures: Math.max(0, Math.trunc(num(body.consecutiveFailures) ?? 0)),
    error: str(body.error, 400),
    tables,
    warnings: (Array.isArray(body.warnings) ? body.warnings : []).slice(0, 10)
      .map((w) => str(w, 400)).filter((w): w is string => !!w),
    lastChangeAt: date(body.lastChangeAt, skew),
    lastChanges: str(body.lastChanges, 400),
    watcherError: str(body.watcherError, 400),
    verification: parseVerification(body.verification, skew),
    clockSkewMs: skew,
    receivedAt: now,
  }
}

function parseVerification(v: unknown, skew: number): SyncVerification | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const count = (x: unknown) => Math.max(0, Math.trunc(num(x) ?? 0))
  return {
    lastFullAt: date(o.lastFullAt, skew),
    tables: (Array.isArray(o.tables) ? o.tables : []).slice(0, 40)
      .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
      .map((x) => ({
        table: str(x.table, 60) ?? '?',
        fixedAt: date(x.fixedAt, skew),
        missing: count(x.missing),
        orphans: count(x.orphans),
        corrected: count(x.corrected),
        blocked: count(x.blocked),
      })),
  }
}

/** Resumen del problema actual (null = sincroniza bien). Sirve para el historial y la lista. */
export function healthProblem(h: SyncHealth): string | null {
  if (!h.active) return null
  if (h.error) return h.error
  const failed = h.tables.filter((t) => t.error)
  if (failed.length > 0) return failed.map((t) => `${t.table}: ${t.error}`).join(' | ').slice(0, 900)
  return null
}

/** Minutos entre ciclos según el cron, para los casos comunes; null = no se sabe. */
export function cronMinutes(cron: string): number | null {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5 || parts.slice(2).some((p) => p !== '*')) return null
  const [min, hour] = parts
  if (hour === '*') {
    if (min === '*') return 1
    const m = /^\*\/(\d+)$/.exec(min)
    if (m) return Number(m[1])
    if (/^\d+$/.test(min)) return 60
    return null
  }
  if (/^\d+$/.test(min)) {
    const h = /^\*\/(\d+)$/.exec(hour)
    if (h) return Number(h[1]) * 60
  }
  return null
}

export type HealthLevel = 'ok' | 'error' | 'stale' | 'offline' | 'pending' | 'inactive' | 'none'

export const HEALTH_LABEL: Record<HealthLevel, string> = {
  ok: 'sincroniza', error: 'con error', stale: 'sin ciclos recientes', offline: 'sin contacto',
  pending: 'sin ciclos aún', inactive: 'desactivado', none: 'sin datos',
}

/** El servicio consulta cada minuto: más de esto sin noticias = no está en línea. */
const OFFLINE_MS = 5 * 60 * 1000

/** Nivel del estado con una explicación corta. */
export function healthLevel(s: SyncServiceSettings, now = Date.now()): { level: HealthLevel; reason: string } {
  const h = s.health
  if (!h) return { level: 'none', reason: 'El servicio no envía su estado (versión anterior a 1.8.0).' }
  const serviceContact = s.lastContact?.source === 'service' ? new Date(s.lastContact.at).getTime() : 0
  const lastSeen = Math.max(serviceContact, new Date(h.receivedAt).getTime())
  if (now - lastSeen > OFFLINE_MS) {
    const before = healthProblem(h)
    return { level: 'offline', reason: `El servicio no consulta a UPK Server: está detenido, el equipo apagado o sin internet.${before ? ` Su último ciclo falló: ${before}` : ''}` }
  }
  if (!h.active) return { level: 'inactive', reason: 'Desactivado desde el panel: no sincroniza.' }
  const problem = healthProblem(h)
  if (problem) return { level: 'error', reason: problem }
  if (!h.lastRunAt) return { level: 'pending', reason: 'El servicio aún no terminó ningún ciclo desde que inició.' }
  const every = cronMinutes(h.cron)
  const staleMs = Math.max(20, (every ?? 120) * 3) * 60 * 1000
  if (now - new Date(h.lastRunAt).getTime() > staleMs) {
    return { level: 'stale', reason: `El último ciclo fue hace más de ${Math.round(staleMs / 60000)} min (cron "${h.cron}").` }
  }
  return { level: 'ok', reason: '' }
}

/** Un equipo apagado de noche o el fin de semana es normal: «sin contacto» solo es un problema pasado un día. */
const OFFLINE_ATTENTION_MS = 24 * 3600 * 1000

/** Última señal del equipo (consulta del servicio o del Launcher, o estado recibido). 0 = nunca. */
export function lastSignal(s: SyncServiceSettings): number {
  return Math.max(s.lastContact ? new Date(s.lastContact.at).getTime() : 0, s.health ? new Date(s.health.receivedAt).getTime() : 0)
}

/** Falla ahora, o fallaba en su último estado antes de quedar sin contacto (apagar el equipo no lo arregla). */
export function isFailing(s: SyncServiceSettings): boolean {
  return s.enabled && !!s.health && healthProblem(s.health) !== null
}

/** La sincronización necesita atención: falla, no copia o lleva más de un día sin contacto. */
export function needsAttention(s: SyncServiceSettings, now = Date.now()): boolean {
  if (!s.enabled) return false
  const { level } = healthLevel(s, now)
  return isFailing(s) || level === 'stale' || (level === 'offline' && now - lastSignal(s) > OFFLINE_ATTENTION_MS)
}

/** Latido que el servicio (también antes de 1.8.0) escribe en la base del cliente. */
export interface MongoHeartbeat {
  lastSyncAt: Date | null
  lastErrorAt: Date | null
  lastError: string | null
  failedTables: string[]
  lastDurationMs: number | null
  machine: string | null
  version: string | null
}

/** Lee `heartbeats/syncService` en la base del cliente (conexión corta). Nunca lanza. */
export async function readMongoHeartbeat(uri: string | undefined, dbName: string | undefined):
  Promise<{ heartbeat: MongoHeartbeat | null } | { error: string }> {
  if (!uri || !dbName) return { error: 'Falta la URI o la base de MongoDB.' }
  const mc = new MongoClient(uri, {
    maxPoolSize: 1, serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000, socketTimeoutMS: 10_000, appName: 'upk-server-panel',
  })
  try {
    await mc.connect()
    const doc = await mc.db(dbName).collection<{ _id: string } & Record<string, unknown>>('heartbeats')
      .findOne({ _id: 'syncService' })
    if (!doc) return { heartbeat: null }
    const d = (v: unknown) => (v instanceof Date ? v : null)
    return {
      heartbeat: {
        lastSyncAt: d(doc.lastSyncAt),
        lastErrorAt: d(doc.lastErrorAt),
        lastError: typeof doc.lastError === 'string' ? doc.lastError : null,
        failedTables: Array.isArray(doc.failedTables) ? doc.failedTables.map(String) : [],
        lastDurationMs: num(doc.lastDurationMs),
        machine: typeof doc.machine === 'string' ? doc.machine : null,
        version: typeof doc.version === 'string' ? doc.version : null,
      },
    }
  } catch (e) {
    // Sin la URI en el mensaje (lleva la clave)
    return { error: (e instanceof Error ? e.message : String(e)).replace(/mongodb(\+srv)?:\/\/\S+/gi, 'mongodb://…').slice(0, 300) }
  } finally {
    await mc.close().catch(() => {})
  }
}

/** "hace 3 min" para mostrar junto a la fecha. */
export function ago(d: Date | null | undefined, now = Date.now()): string {
  if (!d) return ''
  const s = Math.round((now - new Date(d).getTime()) / 1000)
  if (s < 0) return 'en el futuro'
  if (s < 60) return `hace ${s} s`
  const m = Math.round(s / 60)
  if (m < 60) return `hace ${m} min`
  const h = Math.round(m / 60)
  if (h < 48) return `hace ${h} h`
  return `hace ${Math.round(h / 24)} días`
}
