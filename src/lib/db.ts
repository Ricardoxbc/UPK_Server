import { MongoClient, type Collection, type Db, type ObjectId } from 'mongodb'
import { config } from './config.js'
import type { ClientAiSettings } from './ai.js'

export type VersionState = 'draft' | 'published' | 'retired'

/**
 * Una versión (un app.jar firmado) asignada a uno o varios clientes.
 * Solo los clientes de clientIds pueden verla y descargarla.
 */
export interface AppVersion {
  _id?: ObjectId
  number: string
  state: VersionState
  mandatory: boolean
  /** Marca la versión como "global" (versión general de la app): sirve para el historial. */
  isGlobal: boolean
  clientIds: string[]
  notes: string
  sha256: string
  signature: string
  size: number
  /** Ruta relativa a DATA_DIR. */
  path: string
  createdAt: Date
  createdBy: string
  publishedAt: Date | null
  /**
   * Protocolo de órdenes web que trae el jar (atributo UPK-Web-Commands del manifest): null = no trae el
   * procesador. undefined = versión subida antes de registrarlo (se lee del jar la primera vez que hace falta).
   */
  webCommandsProtocol?: number | null
}

export interface Client {
  _id?: ObjectId
  clientId: string
  name: string
  /** Un cliente inactivo no recibe actualizaciones. */
  active: boolean
  lastVersion: string | null
  lastSeenAt: Date | null
  lastIp: string | null
  createdAt: Date
  /** Servicio de sincronización (UPK Sync) que el Launcher del equipo servidor instala o desinstala. */
  syncService?: SyncServiceSettings
  /** Registro de equipos (clientMachines). undefined = activado. */
  telemetry?: boolean
  /** UPK Web puede usar la base de MongoDB de este cliente (ver routes/web.ts). undefined = no. */
  webAccess?: boolean
  /** Sus Launcher usan el dominio propio de este servidor (lib/apiAddress.ts). undefined = la dirección de siempre. */
  useOwnDomain?: boolean
  /**
   * «Cerrar sesiones web»: las sesiones de UPK Web iniciadas antes de esta fecha dejan de valer (en ≤ 5 minutos,
   * la caché de la conexión en UPK Web). El acceso web sigue: basta volver a iniciar sesión.
   */
  webSessionsRevokedAt?: Date | null
  /** Navegadores de UPK Web cerrados uno por uno (id de su cookie de equipo; ver «Equipos web» en el panel). */
  webRevokedBrowsers?: string[]
  /**
   * Dispositivos con UPK Web abierta a la vez en este negocio, sin importar el usuario (lib/webSessions.ts).
   * undefined/null = DEFAULT_WEB_SESSION_LIMIT.
   */
  webSessionLimit?: number | null
  /**
   * Identificador público y aleatorio del negocio (12 caracteres) para todo lo que se ve desde afuera: prefijo de
   * las fotos en R2 y del catálogo. El clientId sirve para iniciar sesión en UPK Web y nunca debe ser público.
   * Lo crea la API web la primera vez (ensureMediaId) y no cambia.
   */
  mediaId?: string
  /** Catálogo web (lib/catalog.ts): permiso de soporte, suspensión y dirección pública. */
  catalog?: CatalogAccess
  /** Titular (persona) al que pertenece este cliente.id; varios servidores de una persona comparten titular. */
  ownerId?: ObjectId | null
  /**
   * Órdenes de UPK Web que este negocio no permite ("Entidad" o "Entidad:tipo"), p. ej. funciones bloqueadas en
   * su versión personalizada. La app las rechaza sin tocar su base.
   */
  webDisabledCommands?: string[]
  /**
   * Quién procesa las órdenes web: "background" (por defecto, la versión general en segundo plano aunque la app
   * traiga su procesador; la app le cede el trabajo) o "app" (la app de este cliente, p. ej. muy personalizada;
   * el segundo plano solo corre si su app no trae procesador).
   */
  webCommandsProcessor?: 'background' | 'app'
  /**
   * Versión del segundo plano fijada para este cliente (lib/webCommands.ts). undefined/null = la general elegida en
   * Sincronización › Órdenes web; también si la fijada se retira o se elimina.
   */
  webRunnerVersionId?: ObjectId | null
  /** Último estado reportado del procesador de órdenes web en segundo plano (si la app no lo trae). */
  webCommandsStatus?: ComponentStatus | null
  /** Último ciclo de notificaciones push de este negocio (lib/pushNotifications.ts). */
  pushStatus?: PushStatus
  /** Funciones de IA de UPK Web (lib/ai.ts). undefined = sin IA (no hay valores por defecto). */
  ai?: ClientAiSettings
  /** Respaldo diario de su base (lib/backups.ts). undefined = valores por defecto, sin copias todavía. */
  backup?: ClientBackup
}

export interface ClientBackup {
  /** undefined = activado si el cliente tiene UPK Web y la sincronización activa. */
  enabled?: boolean
  /** Hora del equipo (0–23) desde la que se hace la copia del día. */
  hour?: number
  /** Peso máximo de la copia comprimida que se sube. */
  maxMb?: number
  /** «Respaldar ahora» pendiente: el servicio lo ve en su consulta de cada minuto. */
  requestId?: string | null
  requestedAt?: Date | null
  /** Las dos copias de R2, que se reemplazan por turnos. */
  copies?: { a?: BackupCopy; b?: BackupCopy }
  /** Última copia hecha en el disco del equipo. */
  local?: BackupCopy
  pending?: (BackupCopy & { ticket: string; slot: 'a' | 'b'; requestId: string | null }) | null
  error?: { message: string; code: string; at: Date; since: Date } | null
}

export interface BackupCopy {
  at: Date
  /** Bytes comprimida. */
  size: number
  /** Bytes del SQL sin comprimir. */
  rawSize: number
  tables: number
  database: string
  machine: string
}

export interface CatalogAccess {
  /** Soporte deja que el negocio active su catálogo (casilla «Catálogo web» en Clientes). undefined = no. */
  allowed?: boolean
  /** Dirección pública (upk-web.pages.dev/c/<slug>); única entre todos los negocios. La elige el negocio. */
  slug?: string
  slugChangedAt?: Date
  /** Dominio propio («distribuidoralawaka.com», sin www); único entre todos los negocios. Lo pone soporte en el panel. */
  domain?: string
  domainChangedAt?: Date
  /** upk-web.pages.dev/c/<slug> redirige (302) al dominio propio. Se enciende cuando el dominio ya está probado. */
  domainRedirect?: boolean
  /** Google y otros buscadores pueden mostrar la tienda (lo decide soporte). undefined = no. */
  indexed?: boolean
  /** Suspendido por soporte (con texto = suspendido): el negocio ve el motivo y no puede reactivarlo. */
  suspendedReason?: string | null
  suspendedAt?: Date | null
  suspendedBy?: string | null
}

export interface PushStatus {
  lastRunAt: Date
  /** Último ciclo que envió algo (no cambia en los ciclos sin novedades). */
  lastSentAt: Date | null
  /** Dispositivos suscritos en la base del negocio. */
  subscriptions: number
  /** Del último ciclo que envió algo. */
  sent: number
  failed: number
  error: string | null
}

/**
 * Lo ya avisado por push a un negocio (_id = clientId), para enviar solo lo nuevo. Cada clave guarda cuándo se
 * avisó: lo que deja de estar (producto repuesto, deuda pagada) se olvida a las 24 h, así un producto que entra y
 * sale de cero no avisa en cada ciclo.
 */
export interface PushState {
  _id: string
  outOfStock: PushStateEntry[]
  /** Falta en los estados guardados antes de existir el aviso de stock bajo. */
  lowStock?: PushStateEntry[]
  payables: PushStateEntry[]
  receivables: PushStateEntry[]
  /** La app (procesador de órdenes) estaba sin responder en el último ciclo. */
  appDown: boolean
  updatedAt: Date
}

export interface PushStateEntry {
  /** Clave del elemento (producto `className:id_local`, deuda o cuenta `id_local`). */
  k: string
  /** Cuándo se vio por última vez (ms). */
  t: number
}

/** Persona dueña de uno o varios clientes (un cliente.id por empresa o servidor). Solo agrupa en el panel. */
export interface Owner {
  _id?: ObjectId
  name: string
  phone: string
  notes: string
  createdAt: Date
}

/**
 * Equipo distinto que usó un cliente.id (telemetría básica): uno por (clientId, machineId). Sirve para
 * ver si un Launcher se copió a otra PC con su launcher.properties. machineId = hash del MachineGuid.
 */
export interface ClientMachine {
  _id?: ObjectId
  clientId: string
  machineId: string
  machine: string
  mode: 'servidor' | 'cliente' | ''
  firstSeenAt: Date
  lastSeenAt: Date
  lastIp: string | null
  lastVersion: string
  /** Versión del propio Launcher (Implementation-Version). Los Launcher antiguos no la envían. */
  launcherVersion?: string
  /** Dirección con la que consultó la última vez (lib/apiAddress.ts). */
  apiHost?: string
  starts: number
}

export type LauncherReleaseState = 'current' | 'archived'

/**
 * Versión del propio Launcher.jar. Solo una es la actual (state=current) y se entrega a todos los
 * clientes activos mientras la distribución esté activada; las demás quedan como historial.
 */
export interface LauncherRelease {
  _id?: ObjectId
  number: string
  state: LauncherReleaseState
  notes: string
  sha256: string
  signature: string
  size: number
  /** Ruta relativa a DATA_DIR; null si el archivo se borró (historial antiguo). */
  path: string | null
  /** Versión de bytecode más alta encontrada en las clases del Launcher (52 = Java 8). */
  classVersion: number
  createdAt: Date
  createdBy: string
  /** Cuándo dejó de ser la actual. */
  archivedAt: Date | null
}

/** Ajustes globales del Launcher (documento único _id="launcher" en settings). */
export interface LauncherSettings {
  _id: 'launcher'
  /** false = pausa: ningún Launcher recibe la versión actual (los enlaces públicos siguen funcionando). */
  distribution: boolean
  updatedAt: Date
  updatedBy: string
}

/**
 * Versión general de la app que el Launcher ejecuta en segundo plano para procesar las órdenes de UPK Web
 * cuando la app del cliente no trae el procesador (documento único _id="webCommandsRunner" en settings).
 * Se elige a mano en el panel: nunca se toma sola la más reciente.
 */
export interface WebCommandsRunnerSettings {
  _id: 'webCommandsRunner'
  /** null = ninguna: los Launcher no ejecutan el procesador en segundo plano. */
  versionId: ObjectId | null
  updatedAt: Date
  updatedBy: string
}

/** Enlace público temporal para descargar el Launcher actual (soporte / instalación manual). */
export interface LauncherLink {
  _id?: ObjectId
  /** SHA-256 del token; el enlace completo solo se muestra al crearlo. */
  tokenHash: string
  releaseId: ObjectId
  releaseNumber: string
  note: string
  expiresAt: Date
  maxDownloads: number
  downloads: number
  revoked: boolean
  createdAt: Date
  createdBy: string
  lastDownloadAt: Date | null
  lastIp: string | null
}

/** Componentes que el Launcher sabe instalar (paquetes .zip firmados). */
export const COMPONENT_NAMES = ['syncService'] as const
export type ComponentName = (typeof COMPONENT_NAMES)[number]

/** Paquete subido de un componente (zip firmado con la misma clave que los jar). */
export interface ComponentPackage {
  _id?: ObjectId
  component: ComponentName
  number: string
  notes: string
  sha256: string
  signature: string
  size: number
  /** Ruta relativa a DATA_DIR. */
  path: string
  createdAt: Date
  createdBy: string
}

/** Variables de entorno que el Launcher escribe en el .env del servicio de sincronización. */
export const SYNC_ENV_KEYS = ['UPK_MONGODB_URI', 'UPK_MONGODB_DB', 'UPK_WEBHOOK_URL', 'SYNC_CRON'] as const
export type SyncEnvKey = (typeof SYNC_ENV_KEYS)[number]

/** Componentes que reporta el Launcher a /components/report (paquetes + procesador de órdenes web). */
export const REPORTED_COMPONENTS = ['syncService', 'webCommands'] as const
export type ReportedComponent = (typeof REPORTED_COMPONENTS)[number]

export const COMPONENT_STATES = ['running', 'stopped', 'uninstalled', 'failed'] as const
export type ComponentState = (typeof COMPONENT_STATES)[number]

/**
 * Estado deseado del servicio de sincronización de un cliente (lo decide el panel) y último estado
 * reportado por el Launcher. Solo lo aplica el Launcher en modo servidor que esté vinculado.
 */
export interface SyncServiceSettings {
  /**
   * Sincronización activa (con las credenciales de MongoDB). false con installed=true = desactivado: el
   * servicio sigue instalado y atento al panel, pero sin credenciales ni sincronización.
   */
  enabled: boolean
  /** Servicio instalado en el equipo servidor. false = el Launcher lo desinstala. */
  installed: boolean
  /** Paquete a instalar; null = el más reciente subido. */
  packageId: ObjectId | null
  env: Partial<Record<SyncEnvKey, string>>
  /** SHA-256 de la clave del Launcher vinculado (se fija en su primer contacto). */
  keyHash: string | null
  boundMachine: string | null
  boundAt: Date | null
  status: ComponentStatus | null
  /**
   * Reinicio del estado de sincronización pedido desde el panel: mientras no sea null, el Launcher
   * borra sync_state.db (y sus -wal/-shm) en su próximo inicio y lo confirma en el reporte.
   */
  resetId: string | null
  resetRequestedAt: Date | null
  resetDoneAt: Date | null
  /** Última consulta aceptada del Launcher vinculado (para saber si llega, aunque no reporte nada nuevo). */
  lastContact: SyncContact | null
  /** Último Launcher rechazado por traer otra clave (equipo no vinculado o clave perdida). */
  lastRejected: SyncContact | null
  /** Estado de la sincronización que envía el propio servicio (1.8.0+) a /components/health. */
  health?: SyncHealth | null
}

/** Una tabla en el último ciclo del servicio. */
export interface SyncTableHealth {
  table: string
  /** Filas en MariaDB (null si la tabla falló antes de contarlas). */
  rows: number | null
  upserts: number
  deletes: number
  ms: number
  error: string | null
}

/**
 * Estado de la sincronización según el servicio. Las fechas ya vienen corregidas con el desfase del reloj
 * del equipo (`clockSkewMs` = hora del servidor − hora del equipo al recibirlo).
 */
/** Por tabla: la última corrección que hizo la verificación y los sobrantes retenidos en el último ciclo. */
export interface SyncVerificationTable {
  table: string
  fixedAt: Date | null
  /** Faltaban en MongoDB y se enviaron. */
  missing: number
  /** Sobraban en MongoDB (sin fila en MariaDB) y se borraron. */
  orphans: number
  /** Tenían campos distintos a MariaDB y se corrigieron (revisión completa). */
  corrected: number
  /** Sobrantes que no se borraron por ser demasiados (tope de seguridad). */
  blocked: number
}

export interface SyncVerification {
  /** Última revisión completa de los campos (cada noche y tras «Reconstruir copia»). */
  lastFullAt: Date | null
  tables: SyncVerificationTable[]
}

export interface SyncHealth {
  machine: string
  serviceVersion: string
  /** false = desactivado desde el panel (no sincroniza). */
  active: boolean
  cron: string
  startedAt: Date | null
  /** Hacia dónde sincroniza (sin claves). */
  target: {
    mariaHost: string
    mariaDb: string
    mariaUser: string
    mongoHost: string
    mongoDb: string
    webhook: boolean
  } | null
  lastRunAt: Date | null
  /** Último ciclo sin ningún error. */
  lastOkAt: Date | null
  lastErrorAt: Date | null
  lastDurationMs: number | null
  consecutiveFailures: number
  /** Error que impidió todo el ciclo (conexión a MariaDB o MongoDB…). */
  error: string | null
  tables: SyncTableHealth[]
  warnings: string[]
  lastChangeAt: Date | null
  lastChanges: string | null
  /** Error al revisar las órdenes de UPK Web para copiarlas al instante. */
  watcherError: string | null
  /** Verificación con MongoDB (servicio 1.9.0+): null en versiones anteriores. */
  verification: SyncVerification | null
  clockSkewMs: number
  receivedAt: Date
}

export interface SyncContact {
  /** Quién consultó: el Launcher al abrir el sistema o el propio servicio (1.4.0+, cada minuto). */
  source?: 'launcher' | 'service'
  serviceVersion?: string
  machine: string
  ip: string | null
  /** Dirección de este servidor con la que llegó (lib/apiAddress.ts). */
  apiHost?: string
  at: Date
}

export interface ComponentStatus {
  state: ComponentState
  version: string
  machine: string
  detail: string
  reportedAt: Date
}

export const REPORT_RESULTS = ['updated', 'cancelled', 'failed', 'reverted', 'skipped', 'postponed'] as const
export type ReportResult = (typeof REPORT_RESULTS)[number]

/** Qué se actualizó: la app (app.jar) o el propio Launcher. Reportes antiguos sin campo = app. */
export type ReportComponent = 'app' | 'launcher'

export interface Report {
  _id?: ObjectId
  clientId: string
  component?: ReportComponent
  machine: string
  fromVersion: string
  toVersion: string
  result: ReportResult
  detail: string
  ip: string | null
  createdAt: Date
}

export interface ComponentReport {
  _id?: ObjectId
  clientId: string
  component: ReportedComponent | 'backup'
  machine: string
  state: ComponentState
  version: string
  detail: string
  ip: string | null
  createdAt: Date
}

/** Resultado de la identificación de un Launcher que perdió su launcher.properties. */
export const IDENTIFY_RESULTS = ['ok', 'unknown_client', 'inactive', 'version_mismatch', 'blocked'] as const
export type IdentifyResult = (typeof IDENTIFY_RESULTS)[number]

/** Cada intento de identificación (aciertos y fallos): así se ve quién escribe un cliente.id ajeno. */
export interface Identification {
  _id?: ObjectId
  clientId: string
  version: string
  machine: string
  /** El equipo ya tenía app.jar (solo perdió launcher.properties). */
  hasApp: boolean
  result: IdentifyResult
  ip: string | null
  createdAt: Date
}

export interface Admin {
  _id?: ObjectId
  username: string
  passwordHash: string
  createdAt: Date
  /** Va en la cookie de sesión: al subirla (cambio de clave, dos pasos) dejan de valer las sesiones anteriores. */
  sessionVersion?: number
  /** Verificación en dos pasos activa (lib/totp.ts). */
  twoFactor?: { secret: string; lastStep: number; recoveryHashes: string[]; enabledAt: Date }
  /** Clave mostrada en el QR y aún sin confirmar con un código. */
  twoFactorPending?: { secret: string; createdAt: Date }
}

/**
 * Launcher que consultó con un cliente.id que no existe: queda aquí (panel › Clientes) hasta aprobarlo o descartarlo.
 * Se borra solo a los 30 días sin consultar.
 */
export interface ClientRequest {
  _id?: ObjectId
  clientId: string
  version: string
  machine: string
  mode: string
  ip: string | null
  firstSeenAt: Date
  lastSeenAt: Date
}

/** Intentos de contraseña de UPK Web (lib/loginAttempts.ts); caduca solo. */
export interface WebLoginAttempt {
  _id: string
  count: number
  expireAt: Date
}

export interface ApiToken {
  _id?: ObjectId
  name: string
  /** SHA-256 del token; el token en claro solo se muestra al crearlo. */
  hash: string
  createdAt: Date
  createdBy: string
  revoked: boolean
  lastUsedAt: Date | null
}

export interface AuditEntry {
  _id?: ObjectId
  username: string
  action: string
  detail: string
  createdAt: Date
}

/**
 * Dispositivo de soporte (lib/supportDevices.ts): navegador del dueño desde el que el usuario de soporte puede entrar a
 * UPK Web. Se crea en el panel con un enlace de un solo uso; al abrirlo, UPK Web guarda en ese navegador una cookie con
 * `deviceId` + secreto (aquí solo el hash del secreto).
 */
export interface SupportDevice {
  _id?: ObjectId
  deviceId: string
  name: string
  /** SHA-256 (hex) del secreto; null mientras el enlace no se ha usado. */
  keyHash: string | null
  /** SHA-256 (hex) del enlace de registro; null una vez usado. */
  enrollTokenHash: string | null
  enrollExpiresAt: Date | null
  createdAt: Date
  createdBy: string
  enrolledAt: Date | null
  enrolledUserAgent: string | null
  lastUsedAt: Date | null
  lastClientId: string | null
  lastIp: string | null
  revokedAt: Date | null
  revokedBy: string | null
}

export const SUPPORT_REJECTION_REASONS = ['no_device', 'unknown_device', 'revoked'] as const
export type SupportRejectionReason = (typeof SUPPORT_REJECTION_REASONS)[number]

/** Inicio de sesión del usuario de soporte rechazado por venir de un dispositivo no registrado. */
export interface SupportRejection {
  _id?: ObjectId
  clientId: string
  idNumber: string
  reason: SupportRejectionReason
  /** Nombre del dispositivo si la cookie era de uno quitado. */
  deviceName: string | null
  ip: string | null
  userAgent: string | null
  createdAt: Date
}

let mongo: MongoClient | null = null
let db: Db | null = null

export async function connect(): Promise<Db> {
  if (db) return db
  // Pool pequeño: el servicio corre con poca memoria y poco tráfico
  mongo = new MongoClient(config.mongoUrl, { maxPoolSize: 5, serverSelectionTimeoutMS: 8000 })
  await mongo.connect()
  db = mongo.db(config.mongoDb)
  await createIndexes(db)
  return db
}

async function createIndexes(d: Db): Promise<void> {
  await d.collection('versions').createIndex({ clientIds: 1, state: 1 })
  await d.collection('versions').createIndex({ number: 1 })
  await d.collection('clients').createIndex({ clientId: 1 }, { unique: true })
  await d.collection('clients').createIndex({ ownerId: 1 })
  await d.collection('clients').createIndex({ mediaId: 1 }, { unique: true, partialFilterExpression: { mediaId: { $type: 'string' } } })
  await d.collection('clients').createIndex({ 'catalog.slug': 1 }, { unique: true, partialFilterExpression: { 'catalog.slug': { $type: 'string' } } })
  await d.collection('clients').createIndex({ 'catalog.domain': 1 }, { unique: true, partialFilterExpression: { 'catalog.domain': { $type: 'string' } } })
  await d.collection('reports').createIndex({ clientId: 1, createdAt: -1 })
  // Los reportes caducan solos a los 180 días
  await d.collection('reports').createIndex({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 })
  await d.collection('componentPackages').createIndex({ component: 1, number: 1 }, { unique: true })
  await d.collection('componentReports').createIndex({ clientId: 1, createdAt: -1 })
  await d.collection('componentReports').createIndex({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 })
  await d.collection('clientMachines').createIndex({ clientId: 1, machineId: 1 }, { unique: true })
  await d.collection('identifications').createIndex({ createdAt: -1 })
  await d.collection('identifications').createIndex({ createdAt: 1 }, { expireAfterSeconds: 365 * 24 * 3600 })
  await d.collection('admins').createIndex({ username: 1 }, { unique: true })
  await d.collection('apiTokens').createIndex({ hash: 1 }, { unique: true })
  await d.collection('auditLog').createIndex({ createdAt: -1 })
  await d.collection('launcherReleases').createIndex({ state: 1 })
  await d.collection('launcherReleases').createIndex({ number: 1 }, { unique: true })
  await d.collection('launcherLinks').createIndex({ tokenHash: 1 }, { unique: true })
  // Los enlaces caducados se borran solos 30 días después (quedan en la auditoría)
  await d.collection('launcherLinks').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 })
  await d.collection('supportDevices').createIndex({ deviceId: 1 }, { unique: true })
  await d.collection('supportDevices').createIndex({ enrollTokenHash: 1 }, { partialFilterExpression: { enrollTokenHash: { $type: 'string' } } })
  await d.collection('supportRejections').createIndex({ createdAt: -1 })
  await d.collection('supportRejections').createIndex({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 })
  // IA (lib/ai.ts): cada uso 400 días; totales por mes sin vencimiento (son pocos)
  await d.collection('aiUsage').createIndex({ clientId: 1, createdAt: -1 })
  await d.collection('aiUsage').createIndex({ status: 1, createdAt: 1 })
  await d.collection('aiUsage').createIndex({ createdAt: 1 }, { expireAfterSeconds: 400 * 24 * 3600 })
  await d.collection('aiMonthly').createIndex({ month: 1 })
  await d.collection('clientRequests').createIndex({ clientId: 1 }, { unique: true })
  await d.collection('clientRequests').createIndex({ lastSeenAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 })
  await d.collection('webLoginAttempts').createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 })
}

/** Base conectada (para módulos con colecciones propias, p. ej. lib/ai.ts). */
export function getDb(): Db {
  if (!db) throw new Error('Base de datos no conectada')
  return db
}

function collection<T extends object>(name: string): Collection<T> {
  if (!db) throw new Error('Base de datos no conectada')
  return db.collection<T>(name)
}

export const versions = () => collection<AppVersion>('versions')
export const clients = () => collection<Client>('clients')
export const owners = () => collection<Owner>('owners')
export const reports = () => collection<Report>('reports')
export const componentPackages = () => collection<ComponentPackage>('componentPackages')
export const componentReports = () => collection<ComponentReport>('componentReports')
export const clientMachines = () => collection<ClientMachine>('clientMachines')
export const identifications = () => collection<Identification>('identifications')
export const admins = () => collection<Admin>('admins')
export const clientRequests = () => collection<ClientRequest>('clientRequests')
export const webLoginAttempts = () => collection<WebLoginAttempt>('webLoginAttempts')
export const apiTokens = () => collection<ApiToken>('apiTokens')
export const auditLog = () => collection<AuditEntry>('auditLog')
export const launcherReleases = () => collection<LauncherRelease>('launcherReleases')
export const launcherLinks = () => collection<LauncherLink>('launcherLinks')
export const settings = () => collection<LauncherSettings>('settings')
export const runnerSettings = () => collection<WebCommandsRunnerSettings>('settings')
export const pushStates = () => collection<PushState>('pushStates')
export const supportDevices = () => collection<SupportDevice>('supportDevices')
export const supportRejections = () => collection<SupportRejection>('supportRejections')

export async function audit(username: string, action: string, detail = ''): Promise<void> {
  await auditLog().insertOne({ username, action, detail, createdAt: new Date() })
}

export async function disconnect(): Promise<void> {
  await mongo?.close()
  mongo = null
  db = null
}
