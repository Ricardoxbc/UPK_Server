import { Hono } from 'hono'
import type { ObjectId } from 'mongodb'
import {
  audit, clientMachines, clientRequests, clients, componentPackages, identifications, owners, reports, versions, type Client, type IdentifyResult, type Owner,
} from '../lib/db.js'
import { clientVersionKinds, type ClientVersionKind } from '../lib/releases.js'
import { compareVersions, isValidClientId } from '../lib/version.js'
import { aiMonthly, currentMonth } from '../lib/ai.js'
import { currentLauncher } from '../lib/launcher.js'
import { runnersFor } from '../lib/webCommands.js'
import { SYNC_MODE_LABEL, syncMode, syncSettings } from '../lib/components.js'
import { HEALTH_LABEL, healthLevel, needsAttention } from '../lib/syncHealth.js'
import { ClientHeader, aiHref, catalogHref, clientHref, clientLabel, machinesHref, syncHref, webDevicesHref } from './clientHeader.js'
import { KindTag, Layout, formatDate } from './layout.js'
import { HealthState } from './syncHealthView.js'
import { RESULT_LABEL } from './labels.js'
import {
  Ago, Avatar, Banner, Columns, FilterBar, Help, Icon, Meter, PageHead, Stat, State, TabPanel, Tabs, formatInt, plural,
} from './ui.js'
import { query, redirectWith, toObjectId, type PanelEnv } from './helpers.js'
import { requestCatalogPublishLater } from '../lib/catalogPublisher.js'
import { setCatalogDomain } from '../lib/catalog.js'
import { withClientDb } from '../lib/pushNotifications.js'
import { MAX_WEB_SESSION_LIMIT, parseSessionLimit, webSessionLimit } from '../lib/webSessions.js'

export const clientsPages = new Hono<PanelEnv>()

const IDENTIFY_LABEL: Record<IdentifyResult, [string, string]> = {
  ok: ['aceptado', 'updated'],
  unknown_client: ['ID inexistente', 'failed'],
  inactive: ['cliente inactivo', 'failed'],
  version_mismatch: ['versión incorrecta', 'failed'],
  blocked: ['bloqueado (intentos)', 'failed'],
}

/** Datos de la tabla de clientes que no están en el documento del cliente. */
export interface ClientStats {
  kinds: Map<string, ClientVersionKind>
  /** Mayor versión publicada asignada a cada cliente (lo que recibiría en su próximo inicio). */
  offered: Map<string, string>
  /** Equipos vistos en los últimos 30 días; más de un equipo servidor = posible copia. */
  machines: Map<string, { total: number; servers: number; launchers: string[] }>
  /** Versión que debería tener cada componente (null = ninguna subida o elegida). Sync: por id de paquete. */
  wanted: { syncLatest: string | null; syncById: Map<string, string>; webCommands: Map<string, string | null>; launcher: string | null }
}

export async function loadClientStats(list: Client[]): Promise<ClientStats> {
  const kinds = await clientVersionKinds(list)
  const ids = list.map((c) => c.clientId)
  const published = await versions()
    .find({ state: 'published', clientIds: { $in: ids } }, { projection: { number: 1, clientIds: 1 } }).toArray()
  const offered = new Map<string, string>()
  for (const v of published) {
    for (const id of v.clientIds) {
      const current = offered.get(id)
      if (!current || compareVersions(v.number, current) > 0) offered.set(id, v.number)
    }
  }
  const since = new Date(Date.now() - 30 * 24 * 3600 * 1000)
  const machines: ClientStats['machines'] = new Map()
  const found = await clientMachines()
    .find({ clientId: { $in: ids }, lastSeenAt: { $gte: since } }, { projection: { clientId: 1, mode: 1, launcherVersion: 1 } }).toArray()
  for (const m of found) {
    const st = machines.get(m.clientId) ?? { total: 0, servers: 0, launchers: [] }
    st.total++
    if (m.mode === 'servidor') st.servers++
    st.launchers.push(m.launcherVersion ?? '')
    machines.set(m.clientId, st)
  }
  const [packages, runners, launcher] = await Promise.all([
    componentPackages().find({ component: 'syncService' }, { projection: { number: 1 } }).toArray(), runnersFor(list), currentLauncher(),
  ])
  packages.sort((a, b) => compareVersions(b.number, a.number))
  return {
    kinds, offered, machines,
    wanted: {
      syncLatest: packages[0]?.number ?? null,
      syncById: new Map(packages.map((p) => [String(p._id), p.number])),
      webCommands: new Map([...runners].map(([id, v]) => [id, v?.number ?? null])),
      launcher: launcher?.number ?? null,
    },
  }
}

export const hasPendingVersion = (cl: Client, stats: ClientStats) => {
  const next = stats.offered.get(cl.clientId)
  return cl.active && !!next && compareVersions(next, cl.lastVersion) > 0
}

export const ownerHref = (id: ObjectId) => `/panel/owners/${id.toHexString()}`

/**
 * Titulares y clientes sueltos en un solo orden alfabético; los clientes con titular van en su grupo.
 * Un cliente cuyo titular ya no existe se muestra suelto.
 */
export function groupByOwner(list: Client[], ownerList: Owner[]) {
  const byOwner = new Map(ownerList.map((o) => [o._id!.toHexString(), [] as Client[]]))
  const loose: Client[] = []
  for (const cl of list) {
    const group = cl.ownerId ? byOwner.get(cl.ownerId.toHexString()) : undefined
    if (group) group.push(cl)
    else loose.push(cl)
  }
  const rows: { key: string; owner?: Owner; members: Client[]; client?: Client }[] = [
    ...ownerList.map((o) => ({ key: o.name, owner: o, members: byOwner.get(o._id!.toHexString())! })),
    ...loose.map((cl) => ({ key: cl.clientId, client: cl, members: [] })),
  ].sort((a, b) => a.key.localeCompare(b.key, 'es', { sensitivity: 'base' }))
  return rows
}

/** Filtros de la lista: lo que hay que mirar de cada cliente. */
function clientFlags(cl: Client, stats: ClientStats): string[] {
  const sync = syncSettings(cl)
  return [
    ...(hasPendingVersion(cl, stats) ? ['pending'] : []),
    ...(cl.active && needsAttention(sync) ? ['sync'] : []),
    ...(cl.webAccess === true ? ['web'] : []),
    ...(!cl.active ? ['inactive'] : []),
  ]
}

/** Servicios contratados: encendido = color; suspendido = rojo. Cada ícono abre su página. */
function ServiceIcons({ cl }: { cl: Client }) {
  const cat = cl.catalog
  const web = cl.webAccess === true
  return (
    <span class="svc">
      <a href={webDevicesHref(cl.clientId)} class={web ? 'on' : ''} title={`UPK Web: ${web ? 'con acceso' : 'sin acceso'}`} aria-label={`UPK Web: ${web ? 'con acceso' : 'sin acceso'}`}><Icon name="globe" /></a>
      <a href={catalogHref(cl.clientId)} class={cat?.suspendedReason ? 'bad' : cat?.allowed ? 'on' : ''}
        title={`Catálogo web: ${catalogState(cl)}`} aria-label={`Catálogo web: ${catalogState(cl)}`}><Icon name="store" /></a>
      <a href={aiHref(cl.clientId)} class={cl.ai?.enabled ? 'on' : ''} title={`IA: ${cl.ai?.enabled ? 'activa' : 'sin activar'}`} aria-label={`IA: ${cl.ai?.enabled ? 'activa' : 'sin activar'}`}><Icon name="sparkles" /></a>
    </span>
  )
}

const catalogState = (cl: Client) => (cl.catalog?.suspendedReason ? 'suspendido' : cl.catalog?.allowed ? 'habilitado' : 'sin habilitar')

/** Versión instalada de un componente y la que le toca, si es otra. '' = Launcher antiguo, que no la informa. */
interface InstalledPart { version: string; wanted: string | null; failed?: boolean }

const range = (list: string[]) => {
  const sorted = [...new Set(list)].sort(compareVersions).map((v) => v || 'antiguo')
  return sorted.length < 2 ? sorted[0] : `${sorted[0]} – ${sorted[sorted.length - 1]}`
}

/**
 * Sincronización, órdenes web y Launcher de uno o varios clientes, en una línea bajo la versión de la app. En ámbar,
 * con la versión que falta, lo que todavía no se actualizó.
 */
function Components({ list, stats }: { list: Client[]; stats: ClientStats }) {
  const parts: Record<'sync' | 'web' | 'launcher', InstalledPart[]> = { sync: [], web: [], launcher: [] }
  for (const cl of list) {
    const s = syncSettings(cl)
    // El propio servicio informa la versión que está funcionando; el reporte del Launcher puede ser de un intento fallido
    const syncVersion = s.health?.serviceVersion || s.status?.version
    if (s.installed && syncVersion) {
      parts.sync.push({ version: syncVersion, wanted: s.packageId ? stats.wanted.syncById.get(String(s.packageId)) ?? null : stats.wanted.syncLatest })
    }
    const web = cl.webCommandsStatus
    if (web?.version && web.state !== 'uninstalled') {
      parts.web.push({ version: web.version, wanted: stats.wanted.webCommands.get(cl.clientId) ?? null, failed: web.state === 'failed' })
    }
    for (const v of stats.machines.get(cl.clientId)?.launchers ?? []) parts.launcher.push({ version: v, wanted: stats.wanted.launcher })
  }
  const shown = ([['sync', 'Sync', 'Sincronización'], ['web', 'Órdenes', 'Órdenes web en segundo plano'], ['launcher', 'Launcher', 'Launcher (equipos de los últimos 30 días)']] as const)
    .filter(([key]) => parts[key].length > 0)
  if (shown.length === 0) return null
  return (
    <span class="sub parts">
      {shown.map(([key, label, title]) => {
        const items = parts[key]
        const installed = range(items.map((p) => p.version))
        const behind = items.filter((p) => p.wanted && compareVersions(p.version || '0', p.wanted) < 0)
        const failed = items.some((p) => p.failed)
        const next = behind.length > 0 ? range(behind.map((p) => p.wanted!)) : null
        return (
          <><span class={failed ? 'err' : next ? 'warn' : undefined}
            title={`${title}: ${installed}${failed ? ' · con error' : next ? ` · falta la ${next}` : ' · al día'}`}>
            {label} {installed}{failed ? ' con error' : next && !installed.includes(' ') && ` → ${next}`}</span> </>
        )
      })}
    </span>
  )
}

const ClientsHead = () => (
  <thead><tr><th>Cliente</th><th>Versión</th><th>Sincronización</th><th>Equipos</th><th>Último contacto</th><th>Servicios</th></tr></thead>
)

/** Fila de un cliente: solo lectura; se configura en su ficha. parent = titular en cuyo grupo va. */
export function ClientRow(props: { cl: Client; stats: ClientStats; parent?: string }) {
  const { cl, stats } = props
  const next = stats.offered.get(cl.clientId)
  const machines = stats.machines.get(cl.clientId)
  const sync = syncSettings(cl)
  return (
    <tr class={props.parent ? 'member' : undefined} data-parent={props.parent} data-href={clientHref(cl.clientId)}
      data-flags={clientFlags(cl, stats).join(' ')}>
      <td>
        <div class="who"><Avatar name={clientLabel(cl)} />
          <div><a class="name" href={clientHref(cl.clientId)}>{clientLabel(cl)}</a><small>{cl.clientId}</small>
            {!cl.active && <> <span class="tag inactive">inactivo</span></>}</div></div>
      </td>
      <td>{cl.lastVersion ?? <span class="muted">sin instalar</span>} {cl.lastVersion && <KindTag kind={stats.kinds.get(cl.clientId) ?? 'unknown'} />}
        {hasPendingVersion(cl, stats)
          ? <State tone="warn">falta la {next}</State>
          : cl.lastVersion && <span class="muted">{next ? 'al día' : 'sin versión asignada'}</span>}
        <Components list={[cl]} stats={stats} /></td>
      <td>{sync.installed ? <HealthState s={sync} /> : <span class="muted">no usa</span>}</td>
      <td>{cl.telemetry === false ? <span class="muted">sin registro</span> : formatInt(machines?.total ?? 0)}
        {(machines?.servers ?? 0) > 1 && <span class="sub"><State tone="err">{machines!.servers} servidores</State></span>}</td>
      <td><Ago d={cl.lastSeenAt} none="nunca" /></td>
      <td><ServiceIcons cl={cl} /></td>
    </tr>
  )
}

/** Tabla de clientes (la de un titular usa las mismas columnas). */
export function ClientsTable(props: { id: string; children?: unknown }) {
  return <table id={props.id} class="stack"><ClientsHead /><tbody>{props.children as never}</tbody></table>
}

/** Fila de un titular: resumen de sus clientes, que se despliegan debajo. */
function OwnerRow(props: { owner: Owner; list: Client[]; stats: ClientStats }) {
  const { owner, list, stats } = props
  const id = owner._id!.toHexString()
  const href = ownerHref(owner._id!)
  const installed = list.map((c) => c.lastVersion).filter((v): v is string => !!v)
  const lowest = installed.reduce<string | null>((min, v) => (!min || compareVersions(v, min) < 0 ? v : min), null)
  const highest = installed.reduce<string | null>((max, v) => (!max || compareVersions(v, max) > 0 ? v : max), null)
  const seen = list.map((c) => c.lastSeenAt).filter((d): d is Date => !!d)
  const latest = seen.length ? new Date(Math.max(...seen.map((d) => d.getTime()))) : null
  const pending = list.filter((c) => hasPendingVersion(c, stats)).length
  const failing = list.filter((c) => clientFlags(c, stats).includes('sync')).length
  const synced = list.filter((c) => syncSettings(c).installed).length
  const machines = list.reduce((n, c) => n + (stats.machines.get(c.clientId)?.total ?? 0), 0)
  const copied = list.filter((c) => (stats.machines.get(c.clientId)?.servers ?? 0) > 1).length
  return (
    <>
      <tr class="group" data-group={id}>
        <td><div class="who"><Avatar name={owner.name} owner />
          <div><a class="name" href={href}>{owner.name}</a><small>Titular · {plural(list.length, 'cliente')}</small></div></div></td>
        <td>{!lowest ? '—' : lowest === highest ? lowest : `${lowest} – ${highest}`}
          {pending > 0 && <> <State tone="warn">{pending} por actualizar</State></>}
          <Components list={list} stats={stats} /></td>
        <td>{synced === 0 ? <span class="muted">no usa</span>
          : failing > 0 ? <State tone="err">{failing} con problemas</State> : <State tone="ok">sin problemas</State>}</td>
        <td>{formatInt(machines)}{copied > 0 && <span class="sub"><State tone="err">{copied} con varios servidores</State></span>}</td>
        <td><Ago d={latest} none="nunca" /></td>
        <td>{list.length > 0 && <button type="button" class="js-only" data-toggle-group aria-expanded="false">Ver clientes</button>}</td>
      </tr>
      {list.map((cl) => <ClientRow cl={cl} stats={stats} parent={id} />)}
    </>
  )
}

clientsPages.get('/', async (c) => {
  const list = await clients().find().sort({ clientId: 1 }).toArray()
  const ownerList = await owners().find().sort({ name: 1 }).toArray()
  const stats = await loadClientStats(list)
  // Los clientes con titular se muestran dentro de su titular; el resto, sueltos, ordenados todos juntos
  const rows = groupByOwner(list, ownerList)
  const idents = await identifications().find().sort({ createdAt: -1 }).limit(30).toArray()
  const requests = await clientRequests().find().sort({ lastSeenAt: -1 }).toArray()
  const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000)
  const rejected = idents.filter((i) => i.result !== 'ok' && i.createdAt >= weekAgo).length
  const flagged = (flag: string) => list.filter((cl) => clientFlags(cl, stats).includes(flag)).length
  return c.html(
    <Layout title="Clientes" username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <PageHead title="Clientes" sub="Abra un cliente para ver todo lo suyo: versión, sincronización, equipos, UPK Web, catálogo e IA." />
      {requests.length > 0 && <div class="msg warn actions between"><span>{plural(requests.length, 'equipo consultó', 'equipos consultaron')} con un ID que no está en la lista.</span>
        <a href="#por-aprobar">Revisar</a></div>}
      <Tabs items={[['lista', 'Lista', list.length], ['por-aprobar', 'Por aprobar', requests.length], ['agregar', 'Agregar'], ['identificaciones', 'Identificaciones', rejected]]} />

      <TabPanel id="lista" first>
        <FilterBar table="#clients" placeholder="Buscar por nombre o ID" value={query(c, 'q')}
          flags={[['', 'Todos', list.length], ['pending', 'Por actualizar', flagged('pending')], ['sync', 'Sincronización con problemas', flagged('sync')],
            ['web', 'Con UPK Web', flagged('web')], ['inactive', 'Inactivos', flagged('inactive')]]} />
        <ClientsTable id="clients">
          {rows.length === 0 && <tr data-static><td colspan={6} class="empty">Sin clientes todavía. Agregue el primero en la pestaña «Agregar».</td></tr>}
          {rows.map((r) => r.owner
            ? <OwnerRow owner={r.owner} list={r.members} stats={stats} />
            : <ClientRow cl={r.client!} stats={stats} />)}
        </ClientsTable>
      </TabPanel>

      <TabPanel id="por-aprobar">
        <h2>Por aprobar</h2>
        <p class="muted">Equipos que consultaron con un <code>cliente.id</code> que no está en la lista. Apruebe solo los que
          reconozca: una instalación nueva suya. Si es un ID mal escrito, corríjalo en ese equipo y descarte la solicitud.
          Mientras tanto la aplicación les abre normal, sin actualizaciones. Se borran a los 30 días sin consultar.</p>
        <table class="stack">
          <thead><tr><th>ID</th><th>Equipo</th><th>Versión</th><th>Primera vez</th><th>Última vez</th><th></th></tr></thead>
          <tbody>
            {requests.length === 0 && <tr><td colspan={6} class="empty">Nada por aprobar.</td></tr>}
            {requests.map((r) => (
              <tr>
                <td><b>{r.clientId}</b></td>
                <td>{r.machine || '—'}<span class="sub">{[r.mode, r.ip].filter(Boolean).join(' · ')}</span></td>
                <td>{r.version}</td><td><Ago d={r.firstSeenAt} /></td><td><Ago d={r.lastSeenAt} /></td>
                <td class="end">
                  <form class="inline" method="post" action="/panel/clients/requests/approve">
                    <input type="hidden" name="clientId" value={r.clientId} /><button class="primary">Aprobar</button>
                  </form>{' '}
                  <form class="inline" method="post" action="/panel/clients/requests/discard">
                    <input type="hidden" name="clientId" value={r.clientId} /><button>Descartar</button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TabPanel>

      <TabPanel id="agregar">
        <div class="cols">
          <form method="post" action="/panel/clients" class="box stack">
            <h2>Agregar cliente</h2>
            <p class="muted">Hágalo antes de instalar. El identificador es el <code>cliente.id</code> del <code>launcher.properties</code> de
              esa instalación.</p>
            <div class="field"><label for="new-id">Identificador (cliente.id exacto)</label>
              <input id="new-id" name="clientId" required pattern="[A-Za-z0-9._\-]{2,60}" /></div>
            <div class="field"><label for="new-name">Nombre o empresa</label><input id="new-name" name="name" maxlength={100} /></div>
            <div><button class="primary">Agregar cliente</button></div>
          </form>
          <form method="post" action="/panel/owners" class="box stack">
            <h2>Agregar titular</h2>
            <p class="muted">Una persona con varios clientes (por ejemplo, una empresa por servidor). Después elija el titular en la
              ficha de cada cliente, o agréguelos desde la página del titular.</p>
            <div class="field"><label for="new-owner">Nombre de la persona</label><input id="new-owner" name="name" required maxlength={100} /></div>
            <div class="field"><label for="new-phone">Teléfono (opcional)</label><input id="new-phone" name="phone" maxlength={40} /></div>
            <div><button class="primary">Agregar titular</button></div>
          </form>
        </div>
      </TabPanel>

      <TabPanel id="identificaciones">
        <h2>Identificaciones</h2>
        <p class="muted">Cuando un equipo no tiene <code>launcher.properties</code> (instalación copiada o archivo borrado), el Launcher
          pide el ID del cliente y la versión. Se acepta solo si el cliente existe, está activo y la versión es exactamente la que
          tiene asignada (sin versiones publicadas: la instalada). Revise los rechazos: alguien escribió un ID ajeno o equivocado.</p>
        {rejected > 0 && <div class="msg err">{plural(rejected, 'identificación rechazada', 'identificaciones rechazadas')} en los últimos 7 días.</div>}
        <table class="stack">
          <thead><tr><th>ID escrito</th><th>Versión escrita</th><th>Equipo</th><th>Resultado</th><th>Fecha</th></tr></thead>
          <tbody>
            {idents.length === 0 && <tr><td colspan={5} class="empty">Sin identificaciones.</td></tr>}
            {idents.map((i) => (
              <tr>
                <td><b>{i.clientId}</b></td>
                <td>{i.version}</td>
                <td>{i.machine || '—'}<span class="sub">{i.ip ?? ''}{i.hasApp ? '' : ' · sin app.jar'}</span></td>
                <td><span class={`tag ${IDENTIFY_LABEL[i.result][1]}`}>{IDENTIFY_LABEL[i.result][0]}</span></td>
                <td><Ago d={i.createdAt} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </TabPanel>
    </Layout>,
  )
})

/** Ficha del cliente: el resumen de todo lo suyo y su configuración. Las demás pestañas son sus páginas. */
clientsPages.get('/:clientId', async (c) => {
  const clientId = c.req.param('clientId')
  const cl = await clients().findOne({ clientId })
  if (!cl) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  const [stats, ownerList, assigned, recent, month] = await Promise.all([
    loadClientStats([cl]),
    owners().find().sort({ name: 1 }).toArray(),
    versions().find({ clientIds: clientId }).toArray(),
    reports().find({ clientId }).sort({ createdAt: -1 }).limit(8).toArray(),
    aiMonthly().findOne({ clientId, month: currentMonth() }),
  ])
  assigned.sort((a, b) => compareVersions(b.number, a.number) || b.createdAt.getTime() - a.createdAt.getTime())
  const next = stats.offered.get(clientId)
  const pending = hasPendingVersion(cl, stats)
  const machines = stats.machines.get(clientId)
  const sync = syncSettings(cl)
  const health = healthLevel(sync)
  const ownerId = cl.ownerId?.toHexString() ?? ''
  const STATE = { draft: 'borrador', published: 'publicada', retired: 'retirada' } as const
  return c.html(
    <Layout title={clientLabel(cl)} username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <ClientHeader cl={cl} tab="summary" owner={ownerList.find((o) => o._id!.toHexString() === ownerId)} />
      {!cl.active && <div class="msg err">Cliente inactivo: no recibe actualizaciones y su Launcher desinstala la sincronización.</div>}
      <div class="stats">
        <Stat text icon="package" label="Versión instalada" value={cl.lastVersion ? <>{cl.lastVersion} <KindTag kind={stats.kinds.get(clientId) ?? 'unknown'} /></> : 'Sin instalar'} tone={pending ? 'warn' : undefined}
          hint={pending ? `Recibirá la ${next} en su próximo inicio` : next ? 'Al día' : 'Sin versión publicada asignada'} />
        <Stat text icon="sync" label="Sincronización" href={syncHref(clientId)}
          value={sync.installed ? HEALTH_LABEL[health.level].replace(/^./, (x) => x.toUpperCase()) : 'No instalada'}
          tone={!needsAttention(sync) ? undefined : health.level === 'stale' ? 'warn' : 'err'}
          hint={sync.health?.lastRunAt ? <>Último ciclo <Ago d={sync.health.lastRunAt} /></> : SYNC_MODE_LABEL[syncMode(sync)]} />
        <Stat text icon="monitor" label="Equipos (30 días)" href={machinesHref(clientId)} value={formatInt(machines?.total ?? 0)}
          tone={(machines?.servers ?? 0) > 1 ? 'err' : undefined}
          hint={cl.telemetry === false ? 'Registro desactivado' : `${machines?.servers ?? 0} en modo servidor`} />
        <Stat text icon="clock" label="Último contacto" value={<Ago d={cl.lastSeenAt} none="Nunca" />} hint={cl.lastIp ? `Desde ${cl.lastIp}` : 'Aún no consultó'} />
      </div>

      <div class="cols">
        <div>
          <h2>Servicios</h2>
          <table>
            <tbody>
              <tr data-href={webDevicesHref(clientId)}><td><a href={webDevicesHref(clientId)}>UPK Web</a></td>
                <td>{cl.webAccess === true ? <State tone="ok">con acceso</State> : <State tone="off">sin acceso</State>}</td>
                <td class="muted">Hasta {plural(webSessionLimit(cl), 'dispositivo')} a la vez</td></tr>
              <tr data-href={catalogHref(clientId)}><td><a href={catalogHref(clientId)}>Catálogo web</a></td>
                <td>{cl.catalog?.suspendedReason ? <State tone="err">suspendido</State> : cl.catalog?.allowed ? <State tone="ok">habilitado</State> : <State tone="off">sin habilitar</State>}</td>
                <td class="muted">{cl.catalog?.slug ? <code>{cl.catalog.domain ?? `/c/${cl.catalog.slug}`}</code> : 'Sin dirección'}</td></tr>
              <tr data-href={aiHref(clientId)}><td><a href={aiHref(clientId)}>IA</a></td>
                <td>{cl.ai?.enabled ? <State tone="ok">activa</State> : <State tone="off">sin activar</State>}</td>
                <td>{cl.ai ? <div class="metercell"><span class="muted">{formatInt(month?.credits ?? 0)} de {formatInt(cl.ai.monthlyCredits)} créditos</span>
                  <Meter value={month?.credits ?? 0} max={cl.ai.monthlyCredits} tone={(month?.credits ?? 0) > cl.ai.monthlyCredits ? 'err' : (month?.credits ?? 0) >= cl.ai.monthlyCredits * 0.8 ? 'warn' : undefined}
                    label={`${month?.credits ?? 0} de ${cl.ai.monthlyCredits} créditos del mes`} /></div>
                  : <span class="muted">Sin configurar</span>}</td></tr>
              <tr data-href={`${syncHref(clientId)}#ordenes`}><td><a href={`${syncHref(clientId)}#ordenes`}>Órdenes web</a></td>
                <td>{!cl.webCommandsStatus ? <State tone="off">sin reporte</State>
                  : cl.webCommandsStatus.state === 'running' ? <State tone="ok">en ejecución</State>
                    : cl.webCommandsStatus.state === 'failed' ? <State tone="err">con error</State> : <State tone="off">detenido</State>}</td>
                <td class="muted">{cl.webCommandsStatus ? <>{cl.webCommandsStatus.version} · <Ago d={cl.webCommandsStatus.reportedAt} /></> : 'En segundo plano'}</td></tr>
            </tbody>
          </table>

          <h2>Versiones asignadas <a class="small" href={`/panel/versions?clientId=${encodeURIComponent(clientId)}`}>ver en Versiones</a></h2>
          <table>
            <tbody>
              {assigned.length === 0 && <tr><td class="empty">Ninguna versión asignada.</td></tr>}
              {assigned.slice(0, 6).map((v) => (
                <tr data-href={`/panel/versions/${v._id}`}>
                  <td><a href={`/panel/versions/${v._id}`}><b>{v.number}</b></a> {v.number === cl.lastVersion && <span class="tag current">instalada</span>}
                    <span class="sub">{v.notes.split('\n')[0].slice(0, 60)}</span></td>
                  <td><span class={`tag ${v.state}`}>{STATE[v.state]}</span></td>
                  <td class="end muted"><Ago d={v.publishedAt ?? v.createdAt} /></td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>Últimas actualizaciones <a class="small" href={`/panel/reports?clientId=${encodeURIComponent(clientId)}`}>ver todas</a></h2>
          <table>
            <tbody>
              {recent.length === 0 && <tr><td class="empty">Sin reportes de actualización.</td></tr>}
              {recent.map((r) => (
                <tr>
                  <td>{r.fromVersion} → <b>{r.toVersion}</b>{r.component === 'launcher' && <> <span class="tag global">Launcher</span></>}
                    <span class="sub">{r.machine}{r.detail ? ` · ${r.detail}` : ''}</span></td>
                  <td><span class={`tag ${r.result}`}>{RESULT_LABEL[r.result] ?? r.result}</span></td>
                  <td class="end muted"><Ago d={r.createdAt} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div>
          <h2>Configuración</h2>
          <form method="post" action={clientHref(clientId)} class="box stack">
            <input type="hidden" name="back" value={clientHref(clientId)} />
            <div class="field"><label for="cl-name">Nombre o empresa</label><input id="cl-name" name="name" value={cl.name} maxlength={100} /></div>
            <div class="field"><label for="cl-owner">Titular (la persona dueña)</label>
              <select id="cl-owner" name="ownerId">
                <option value="">Sin titular</option>
                {ownerList.map((o) => <option value={o._id!.toHexString()} selected={o._id!.toHexString() === ownerId}>{o.name}</option>)}
              </select></div>
            <label class="option"><input type="checkbox" name="active" checked={cl.active} />
              <span><b>Activo</b>Recibe actualizaciones y puede usar los servicios.</span></label>
            <label class="option"><input type="checkbox" name="webAccess" checked={cl.webAccess === true} />
              <span><b>Acceso web</b>UPK Web puede usar la base de MongoDB de su sincronización.</span></label>
            <label class="option"><input type="checkbox" name="catalogAllowed" checked={cl.catalog?.allowed === true} />
              <span><b>Catálogo web</b>El negocio puede activarlo desde UPK Web (Más › Catálogo web).</span></label>
            <label class="option"><input type="checkbox" name="telemetry" checked={cl.telemetry !== false} />
              <span><b>Registrar equipos</b>Guarda qué PC y navegadores usan este cliente.</span></label>
            <div><button class="primary">Guardar cambios</button></div>
          </form>
          <p class="muted small">Cliente desde {formatDate(cl.createdAt)}.</p>
        </div>
      </div>
    </Layout>,
  )
})

clientsPages.post('/', async (c) => {
  const form = await c.req.parseBody()
  const clientId = String(form.clientId ?? '').trim()
  if (!isValidClientId(clientId)) {
    return redirectWith(c, '/panel/clients', 'error', 'Identificador inválido (2–60 caracteres: letras, números, . _ -)')
  }
  if (await clients().findOne({ clientId })) return redirectWith(c, '/panel/clients', 'error', `El cliente ${clientId} ya existe`)
  await clients().insertOne({
    clientId, name: String(form.name ?? '').trim().slice(0, 100), active: true,
    lastVersion: null, lastSeenAt: null, lastIp: null, createdAt: new Date(),
  })
  await clientRequests().deleteOne({ clientId })
  await audit(c.get('username'), 'client.create', clientId)
  return redirectWith(c, '/panel/clients', 'ok', `Cliente ${clientId} agregado.`)
})

/** Launcher con un cliente.id que no existía: se vuelve un cliente normal, sin versiones asignadas. */
clientsPages.post('/requests/approve', async (c) => {
  const clientId = String((await c.req.parseBody()).clientId ?? '')
  const request = await clientRequests().findOne({ clientId })
  if (!request) return redirectWith(c, '/panel/clients', 'error', 'Esa solicitud ya no existe')
  await clients().updateOne({ clientId }, {
    $setOnInsert: {
      clientId, name: '', active: true, lastVersion: request.version, lastSeenAt: request.lastSeenAt, lastIp: request.ip,
      createdAt: new Date(),
    },
  }, { upsert: true })
  await clientRequests().deleteOne({ clientId })
  await audit(c.get('username'), 'client.approve', `${clientId} (${request.machine || '?'}, ${request.ip ?? '?'})`)
  return redirectWith(c, '/panel/clients', 'ok', `Cliente ${clientId} aprobado. Ya puede asignarle su versión.`)
})

clientsPages.post('/requests/discard', async (c) => {
  const clientId = String((await c.req.parseBody()).clientId ?? '')
  const r = await clientRequests().deleteOne({ clientId })
  if (r.deletedCount) await audit(c.get('username'), 'client.discard', clientId)
  return redirectWith(c, '/panel/clients', 'ok', 'Solicitud descartada. Si ese equipo vuelve a consultar, aparecerá de nuevo.')
})

/** Equipos que usaron este cliente.id (registro de equipos). */
clientsPages.get('/:clientId/machines', async (c) => {
  const clientId = c.req.param('clientId')
  const cl = await clients().findOne({ clientId })
  if (!cl) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  const list = await clientMachines().find({ clientId }).sort({ lastSeenAt: -1 }).toArray()
  const since = new Date(Date.now() - 30 * 86_400_000)
  const recent = list.filter((m) => m.lastSeenAt >= since)
  const servers = recent.filter((m) => m.mode === 'servidor').length
  return c.html(
    <Layout title={`Equipos · ${clientLabel(cl)}`} username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <ClientHeader cl={cl} tab="machines" />
      {servers > 1 && <div class="msg err">{servers} equipos en modo servidor en los últimos 30 días: lo normal es uno. ¿Se copió el Launcher a otra PC?</div>}
      {cl.telemetry === false && <div class="msg warn">El registro de equipos está desactivado para este cliente.</div>}
      <div class="stats">
        <Stat icon="monitor" label="Equipos (30 días)" value={formatInt(recent.length)} hint={`${formatInt(list.length)} en total`} />
        <Stat icon="store" label="En modo servidor" value={formatInt(servers)} tone={servers > 1 ? 'err' : undefined} hint="Lo normal es uno" />
        <Stat text icon="clock" label="Último inicio" value={<Ago d={list[0]?.lastSeenAt} none="Nunca" />} hint={list[0]?.machine} />
      </div>
      <Help title="¿Qué es un equipo?">
        <p>Cada PC distinta (por su identificador de Windows, no por el nombre) que abrió el sistema con este <code>cliente.id</code>.
          Se registra en cada inicio del Launcher que consulta actualizaciones.</p>
      </Help>
      <table class="stack">
        <thead><tr><th>Equipo</th><th>Modo</th><th>App</th><th>Launcher</th><th>Último inicio</th><th>Primera vez</th><th class="num">Inicios</th></tr></thead>
        <tbody>
          {list.length === 0 && <tr><td colspan={7} class="empty">Sin equipos registrados.</td></tr>}
          {list.map((m) => (
            <tr>
              <td><b>{m.machine || '¿?'}</b><span class="sub">{m.lastIp ?? ''} · <code>{m.machineId.slice(0, 12)}</code></span></td>
              <td>{m.mode === 'servidor' ? <span class="tag global">servidor</span> : m.mode ? <span class="tag">{m.mode}</span> : '—'}</td>
              <td>{m.lastVersion}</td>
              <td>{m.launcherVersion ?? <span class="tag mandatory">antiguo</span>}</td>
              <td><State tone={m.lastSeenAt >= since ? 'ok' : 'off'}><Ago d={m.lastSeenAt} /></State></td>
              <td class="muted">{formatDate(m.firstSeenAt)}</td>
              <td class="num">{formatInt(m.starts)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {list.length > 0 && (
        <form method="post" action={`${machinesHref(clientId)}/clear`}
          onsubmit="return confirm('¿Borrar el registro de equipos de este cliente? Se volverá a llenar en los próximos inicios.')">
          <button class="danger">Borrar registro</button>
        </form>
      )}
    </Layout>,
  )
})

clientsPages.post('/:clientId/machines/clear', async (c) => {
  const clientId = c.req.param('clientId')
  const r = await clientMachines().deleteMany({ clientId })
  await audit(c.get('username'), 'client.machines.clear', `${clientId}: ${r.deletedCount}`)
  return redirectWith(c, `/panel/clients/${encodeURIComponent(clientId)}/machines`, 'ok', `Registro borrado (${r.deletedCount}).`)
})

/** Navegador que usó UPK Web (colección `webDevices` de la base del negocio; la escribe UPK Web, lib/webDevices.ts). */
interface WebDevice {
  _id: string
  device?: string
  userName?: string
  idNumber?: string
  firstSeenAt?: Date
  lastSeenAt?: Date
  lastLoginAt?: Date
  logins?: number
}

const USAGE_DAYS = 30
const SHORT_DAY = new Intl.DateTimeFormat('es-PE', { day: 'numeric', month: 'short' })

/** Usuario del negocio (copia `users` de UPK Sync). */
interface BusinessUser {
  id_local: number
  firstName?: string
  lastName?: string
}

/** Sesión abierta de UPK Web (`webSessions`; la escribe UPK Web, lib/sessionLimit.ts). */
interface WebSessionDoc {
  _id: string
  userId: number
  browserId: string | null
  loginMs: number
  lastSeenAt?: Date
}

/** Minutos de uso (1 por minuto con UPK Web abierta y a la vista) por navegador y día (`webUsage`, 90 días). */
interface WebUsage {
  browserId: string
  day: string
  minutes: number
}

function dayText(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function minutesText(m: number) {
  if (m < 60) return `${m} min`
  return `${Math.floor(m / 60)} h ${m % 60} min`
}

/**
 * Equipos web: cada navegador que inició sesión en UPK Web con este negocio, con su usuario y los minutos de uso
 * (se leen en vivo de la base del negocio). Desde aquí se cierran las sesiones, todas o las de un navegador.
 */
clientsPages.get('/:clientId/web', async (c) => {
  const clientId = c.req.param('clientId')
  const cl = await clients().findOne({ clientId })
  if (!cl) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  const base = webDevicesHref(clientId)
  const mongoUri = cl.syncService?.env?.UPK_MONGODB_URI?.trim()
  const mongoDb = cl.syncService?.env?.UPK_MONGODB_DB?.trim()
  const since = new Date(Date.now() - USAGE_DAYS * 86_400_000)
  let devices: WebDevice[] = []
  let usage: WebUsage[] = []
  let users: BusinessUser[] = []
  let openSessions: WebSessionDoc[] = []
  let readError = ''
  if (mongoUri && mongoDb) {
    try {
      await withClientDb(mongoUri, mongoDb, async (db) => {
        // Sesiones que cuentan para el límite: vigentes y no cerradas desde aquí (mismo criterio que UPK Web)
        const revokedAt = cl.webSessionsRevokedAt?.getTime()
        ;[users, openSessions] = await Promise.all([
          db.collection<BusinessUser>('users').find({},
            { projection: { _id: 0, id_local: 1, firstName: 1, lastName: 1 } }).limit(500).toArray(),
          db.collection<WebSessionDoc>('webSessions').find({
            expireAt: { $gt: new Date() },
            ...(revokedAt ? { loginMs: { $gte: revokedAt } } : {}),
            ...(cl.webRevokedBrowsers?.length ? { browserId: { $nin: cl.webRevokedBrowsers } } : {}),
          }).toArray(),
        ])
        ;[devices, usage] = await Promise.all([
          db.collection<WebDevice>('webDevices').find({}).sort({ lastSeenAt: -1 }).limit(200).toArray(),
          db.collection<WebUsage>('webUsage').find({ day: { $gte: dayText(since) } },
            { projection: { _id: 0, browserId: 1, day: 1, minutes: 1 } }).toArray(),
        ])
      })
    } catch (e) {
      readError = e instanceof Error ? e.message : String(e)
    }
  } else {
    readError = 'El cliente no tiene configurada la base de MongoDB de la sincronización.'
  }
  const week = dayText(new Date(Date.now() - 6 * 86_400_000))
  const perDevice = new Map<string, { week: number; month: number }>()
  const perDay = new Map<string, number>()
  for (const u of usage) {
    const t = perDevice.get(u.browserId) ?? { week: 0, month: 0 }
    t.month += u.minutes
    if (u.day >= week) t.week += u.minutes
    perDevice.set(u.browserId, t)
    perDay.set(u.day, (perDay.get(u.day) ?? 0) + u.minutes)
  }
  const total = [...perDevice.values()].reduce((s, t) => s + t.month, 0)
  const activeDevices = devices.filter((d) => d.lastSeenAt && d.lastSeenAt >= since).length
  const revoked = new Set(cl.webRevokedBrowsers ?? [])
  const days = Array.from({ length: USAGE_DAYS }, (_, i) => {
    const d = new Date(Date.now() - (USAGE_DAYS - 1 - i) * 86_400_000)
    const m = perDay.get(dayText(d)) ?? 0
    return { label: SHORT_DAY.format(d), value: m, text: minutesText(m) }
  })
  const topUse = Math.max(1, ...[...perDevice.values()].map((t) => t.month))
  const limit = webSessionLimit(cl)
  return c.html(
    <Layout title={`UPK Web · ${clientLabel(cl)}`} username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <ClientHeader cl={cl} tab="web" />
      {cl.webAccess !== true && <div class="msg warn">Sin acceso web: nadie puede entrar a UPK Web con este negocio. Se activa en <a href={clientHref(clientId)}>su resumen</a>.</div>}
      {cl.telemetry === false && <div class="msg warn">El registro de equipos está desactivado: no se anotan navegadores ni minutos de uso.</div>}
      {readError && <div class="msg err">No se pudo leer la base del negocio: {readError}</div>}
      <div class="stats">
        <Stat icon="user" label="Sesiones abiertas" value={<>{openSessions.length} <small>de {limit}</small></>} tone={openSessions.length > limit ? 'err' : undefined}
          meter={{ value: openSessions.length, max: limit, tone: openSessions.length > limit ? 'err' : undefined }} />
        <Stat icon="globe" label={`Navegadores (${USAGE_DAYS} días)`} value={formatInt(activeDevices)} hint={`${formatInt(devices.length)} registrados`} />
        <Stat icon="clock" label={`Uso (${USAGE_DAYS} días)`} value={minutesText(total)} hint="Con UPK Web abierta y a la vista" />
      </div>
      <Tabs items={[['navegadores', 'Navegadores', devices.length], ['sesiones', 'Sesiones y límite', openSessions.length], ['cerrar', 'Cerrar todo']]} />

      <TabPanel id="navegadores" first>
        {total > 0 && (
          <div class="box"><h3>Uso por día</h3>
            <Columns items={days} from={days[0].label} to={days[days.length - 1].label} /></div>
        )}
        <Help title="¿Qué cuenta como uso?"><p>Cada navegador que inició sesión en UPK Web con este negocio. Un minuto de uso = un minuto con
          UPK Web abierta y a la vista. Se registra con «Registrar equipos» activado en el resumen del cliente.</p></Help>
        <table class="stack">
          <thead><tr><th>Navegador</th><th>Usuario</th><th>Última vez</th><th>Uso 30 días</th><th class="num">7 días</th><th class="num">Inicios</th><th></th></tr></thead>
          <tbody>
            {devices.length === 0 && <tr><td colspan={7} class="empty">Sin navegadores registrados.</td></tr>}
            {devices.map((d) => {
              const t = perDevice.get(d._id) ?? { week: 0, month: 0 }
              const closed = revoked.has(d._id)
              return (
                <tr>
                  <td><b>{d.device || '¿?'}</b> {closed && <span class="tag failed">cerrado</span>}
                    <span class="sub"><code>{d._id.slice(0, 10)}</code> · desde {formatDate(d.firstSeenAt ?? null)}</span></td>
                  <td>{d.userName || '—'}<span class="sub">{d.idNumber ?? ''}</span></td>
                  <td><Ago d={d.lastSeenAt} /></td>
                  <td><div class="metercell"><span>{minutesText(t.month)}</span><Meter value={t.month} max={topUse} label={`${minutesText(t.month)} en 30 días`} /></div></td>
                  <td class="num">{minutesText(t.week)}</td>
                  <td class="num">{d.logins ?? 0}</td>
                  <td class="end">
                    <form method="post" action={`${base}/${closed ? 'allow' : 'revoke'}/${encodeURIComponent(d._id)}`}
                      onsubmit={closed ? undefined : "return confirm('¿Cerrar la sesión de este navegador? No podrá volver a entrar mientras siga cerrado.')"}>
                      <button class={closed ? '' : 'danger'}>{closed ? 'Permitir de nuevo' : 'Cerrar'}</button>
                    </form>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </TabPanel>

      <TabPanel id="sesiones"><SessionLimitSection base={base} cl={cl} users={users} sessions={openSessions} devices={devices} /></TabPanel>

      <TabPanel id="cerrar">
        <form method="post" action={`${base}/revoke-all`} class="box"
          onsubmit="return confirm('¿Cerrar todas las sesiones web de este negocio? Tendrán que volver a iniciar sesión.')">
          <h2>Cerrar todas las sesiones</h2>
          <p>Se cortan en 5 minutos como máximo. El acceso web sigue: pueden volver a entrar.
            {cl.webSessionsRevokedAt && <span class="muted"> Última vez: {formatDate(cl.webSessionsRevokedAt)}.</span>}</p>
          <p class="muted">Para que no vuelvan a entrar, desmarque «Acceso web» en <a href={clientHref(clientId)}>el resumen del cliente</a>.</p>
          <button class="danger">Cerrar todas las sesiones</button>
        </form>
      </TabPanel>
    </Layout>,
  )
})

/**
 * Límite de dispositivos con UPK Web abierta a la vez en el negocio (por defecto 3), sin importar el usuario, y las
 * sesiones que cuentan. UPK Web lo aplica en ≤ 5 min (caché de la conexión); al bajarlo cierra las sesiones más nuevas.
 */
function SessionLimitSection({ base, cl, users, sessions, devices }: {
  base: string
  cl: Client
  users: BusinessUser[]
  sessions: WebSessionDoc[]
  devices: WebDevice[]
}) {
  const limit = webSessionLimit(cl)
  const names = new Map(users.map((u) => [u.id_local, `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim()]))
  const deviceNames = new Map(devices.map((d) => [d._id, d.device]))
  const sorted = [...sessions].sort((x, y) => x.loginMs - y.loginMs || x._id.localeCompare(y._id))
  return (
    <>
      <h2>Sesiones abiertas {sorted.length > limit
        ? <span class="tag failed">{sorted.length} de {limit}</span>
        : <span class="tag">{sorted.length} de {limit}</span>}</h2>
      <p class="muted">Dispositivos con UPK Web abierta a la vez en este negocio, con cualquier usuario. Al iniciar sesión
        en uno más, se ve un aviso genérico de límite. Si se baja el límite, se cierran las sesiones más nuevas (en 5
        minutos como máximo). Para liberar un lugar, «Cerrar» su navegador en la pestaña Navegadores.</p>
      <table class="stack">
        <thead><tr><th>Usuario</th><th>Navegador</th><th>Inició sesión</th><th>Último uso</th><th></th></tr></thead>
        <tbody>
          {sorted.length === 0 && <tr><td colspan={5} class="empty">Sin sesiones abiertas.</td></tr>}
          {sorted.map((s, i) => (
            <tr>
              <td><b>{names.get(s.userId) || `#${s.userId}`}</b></td>
              <td>{(s.browserId && deviceNames.get(s.browserId)) || '¿?'}
                {s.browserId && <div class="muted"><code>{s.browserId.slice(0, 10)}</code></div>}</td>
              <td>{s.loginMs ? formatDate(new Date(s.loginMs)) : <span class="muted">antes del límite</span>}</td>
              <td><Ago d={s.lastSeenAt} /></td>
              <td>{i >= limit && <span class="tag failed">sobra</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <form method="post" action={`${base}/limit`} class="actions box">
        <label>Límite de dispositivos <input type="number" name="limit" min="1" max={String(MAX_WEB_SESSION_LIMIT)} required
          value={String(limit)} style="width:80px" /></label>
        <span class="muted">por negocio (por defecto 3)</span>
        <button>Guardar</button>
      </form>
    </>
  )
}

clientsPages.post('/:clientId/web/limit', async (c) => {
  const clientId = c.req.param('clientId')
  const form = await c.req.parseBody()
  const limit = parseSessionLimit(form.limit)
  if (limit === null) {
    return redirectWith(c, webDevicesHref(clientId), 'error', `El límite debe ser de 1 a ${MAX_WEB_SESSION_LIMIT}.`)
  }
  const r = await clients().updateOne({ clientId }, { $set: { webSessionLimit: limit }, $unset: { webUserSessionLimits: '' } })
  if (r.matchedCount === 0) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  await audit(c.get('username'), 'client.web.sessionLimit', `${clientId}: ${limit}`)
  return redirectWith(c, webDevicesHref(clientId), 'ok', 'Límite guardado: se aplica en 5 minutos como máximo.')
})

clientsPages.post('/:clientId/web/revoke-all', async (c) => {
  const clientId = c.req.param('clientId')
  const r = await clients().updateOne({ clientId }, { $set: { webSessionsRevokedAt: new Date() } })
  if (r.matchedCount === 0) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  await audit(c.get('username'), 'client.web.revokeAll', clientId)
  return redirectWith(c, webDevicesHref(clientId), 'ok', 'Sesiones cerradas: se cortan en 5 minutos como máximo.')
})

clientsPages.post('/:clientId/web/:action{revoke|allow}/:browserId', async (c) => {
  const clientId = c.req.param('clientId')
  const browserId = c.req.param('browserId')
  if (!/^[A-Za-z0-9_-]{16,40}$/.test(browserId)) return redirectWith(c, webDevicesHref(clientId), 'error', 'Navegador no válido')
  const revoke = c.req.param('action') === 'revoke'
  const r = await clients().updateOne({ clientId },
    revoke ? { $addToSet: { webRevokedBrowsers: browserId } } : { $pull: { webRevokedBrowsers: browserId } })
  if (r.matchedCount === 0) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  await audit(c.get('username'), revoke ? 'client.web.revoke' : 'client.web.allow', `${clientId}: ${browserId}`)
  return redirectWith(c, webDevicesHref(clientId), 'ok',
    revoke ? 'Navegador cerrado: su sesión se corta en 5 minutos como máximo.' : 'El navegador puede volver a iniciar sesión.')
})

/**
 * Catálogo web del cliente: dirección, dominio propio, mediaId y suspensión. Habilitarlo es la casilla «Catálogo web» de Clientes;
 * la configuración (marca, productos, pedidos) la hace el negocio en UPK Web.
 */
clientsPages.get('/:clientId/catalog', async (c) => {
  const clientId = c.req.param('clientId')
  const cl = await clients().findOne({ clientId })
  if (!cl) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  const cat = cl.catalog ?? {}
  const base = catalogHref(clientId)
  return c.html(
    <Layout title={`Catálogo · ${clientLabel(cl)}`} username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <ClientHeader cl={cl} tab="catalog" />
      {cat.suspendedReason
        ? <Banner tone="err" title="Suspendido por soporte">«{cat.suspendedReason}» · {formatDate(cat.suspendedAt ?? null)}{cat.suspendedBy ? ` · ${cat.suspendedBy}` : ''}</Banner>
        : cat.allowed
          ? <Banner tone="ok" title="Habilitado">El negocio lo activa, lo pausa y lo configura desde UPK Web (Más › Catálogo web).</Banner>
          : <Banner tone="off" title="Sin habilitar">Se habilita con la casilla «Catálogo web» en <a href={clientHref(clientId)}>el resumen del cliente</a>.</Banner>}
      {cat.allowed && !cl.webAccess && <div class="msg warn">Sin «Acceso web» el negocio no puede entrar a configurarlo.</div>}
      <div class="box">
        <dl class="facts" style="margin:0">
          <dt>Dirección</dt><dd>{cat.slug ? <code>/c/{cat.slug}</code> : <span class="muted">el negocio aún no la eligió</span>}
            {cat.slugChangedAt && <span class="muted"> · desde {formatDate(cat.slugChangedAt)}</span>}</dd>
          <dt>Identificador público</dt><dd>{cl.mediaId ? <code>{cl.mediaId}</code> : <span class="muted">se crea al primer inicio de sesión en UPK Web</span>}
            <div class="muted small">Prefijo de sus fotos y su catálogo (<code>mediaId</code>, nunca el cliente.id).</div></dd>
        </dl>
      </div>
      <form method="post" action={`${base}/domain`} class="box">
        <h2>Dominio propio</h2>
        <p class="muted">La tienda se ve en la raíz de su dominio, sin <code>/c/…</code>. Conéctelo primero en Cloudflare (Workers &amp; Pages ›
          upk-web › Custom domains), también con <code>www</code>: al guardarlo, el negocio ya ve el enlace nuevo en UPK Web.</p>
        <div class="actions"><input name="domain" value={cat.domain ?? ''} maxlength={120} style="flex:1 1 300px" aria-label="Dominio propio"
          placeholder="mitienda.com" autocapitalize="none" autocomplete="off" spellcheck={false} />
          <button class="primary">Guardar dominio</button></div>
        <p class="muted small">{cat.domain
          ? <>Desde {formatDate(cat.domainChangedAt ?? null)} · <a href={`https://${cat.domain}`} target="_blank" rel="noopener">abrir {cat.domain}</a>. Para quitarlo, deje el campo vacío.</>
          : 'Vacío = sin dominio propio.'}{!cat.slug && ' Funcionará cuando el negocio elija la dirección de su catálogo.'}</p>
      </form>
      {cat.domain && cat.slug && (
        <form method="post" action={`${base}/redirect`} class="actions box between"
          onsubmit={cat.domainRedirect ? undefined : `return confirm('¿Ya abrió ${cat.domain} y funciona? Desde ahora el enlace anterior llevará a ese dominio.')`}>
          <input type="hidden" name="on" value={cat.domainRedirect ? '0' : '1'} />
          <span>{cat.domainRedirect
            ? <><State tone="ok">Redirección encendida</State> <code>/c/{cat.slug}</code> lleva a <code>{cat.domain}</code>.</>
            : <><State tone="off">Redirección apagada</State> <code>/c/{cat.slug}</code> abre la tienda ahí mismo. Enciéndala cuando el dominio ya esté probado.</>}</span>
          <button class={cat.domainRedirect ? '' : 'primary'}>{cat.domainRedirect ? 'Apagar redirección' : 'Encender redirección'}</button>
        </form>
      )}
      {cat.slug && (
        <form method="post" action={`${base}/index`} class="actions box between">
          <input type="hidden" name="on" value={cat.indexed ? '0' : '1'} />
          <span>{cat.indexed
            ? <><State tone="ok">Aparece en Google</State> Se muestran la portada y los productos{cat.domain ? <> de <code>{cat.domain}</code></> : ''}. Google tarda días en agregarla.</>
            : <><State tone="off">No aparece en Google</State> Solo la ve quien tiene el enlace. Actívelo si el negocio quiere que la encuentren por internet.</>}</span>
          <button>{cat.indexed ? 'Ocultar de Google' : 'Permitir en Google'}</button>
        </form>
      )}
      {cat.suspendedReason ? (
        <form method="post" action={`${base}/resume`} class="actions box between">
          <span>Al quitar la suspensión, el negocio podrá volver a activarlo.</span>
          <button class="primary">Quitar la suspensión</button>
        </form>
      ) : (
        <form method="post" action={`${base}/suspend`} class="box"
          onsubmit="return confirm('¿Suspender el catálogo de este negocio? Sus clientes verán «Catálogo no disponible».')">
          <h2>Suspender el catálogo</h2>
          <p class="muted">El negocio ve el motivo y no puede reactivarlo; sus clientes ven «Catálogo no disponible».</p>
          <div class="actions"><input name="reason" required maxlength={160} style="flex:1 1 300px" aria-label="Motivo" placeholder="Motivo (lo ve el negocio, no sus clientes)" />
            <button class="danger">Suspender catálogo</button></div>
        </form>
      )}
    </Layout>,
  )
})

/** Pide a UPK Web que actualice la página pública del catálogo (sin esperar la respuesta). */
async function republishCatalog(clientId: string, retiredDomain?: string | null) {
  const cl = await clients().findOne({ clientId }, { projection: { clientId: 1, catalog: 1 } })
  if (cl) requestCatalogPublishLater(cl, retiredDomain)
}

/** Dominio propio (vacío = quitarlo). Cambiarlo apaga la redirección hasta probar el nuevo. */
clientsPages.post('/:clientId/catalog/domain', async (c) => {
  const clientId = c.req.param('clientId')
  const form = await c.req.parseBody()
  const base = catalogHref(clientId)
  if (!(await clients().findOne({ clientId }, { projection: { _id: 1 } }))) {
    return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  }
  const r = await setCatalogDomain(clientId, String(form.domain ?? ''))
  if (!r.ok) return redirectWith(c, base, 'error', r.message)
  if (r.domain !== r.previous) await audit(c.get('username'), 'client.catalog.domain', `${clientId}: ${r.previous ?? '-'} → ${r.domain ?? '-'}`)
  // También sin cambios: sirve para volver a pedir la publicación si la anterior falló
  await republishCatalog(clientId, r.domain !== r.previous ? r.previous : null)
  return redirectWith(c, base, 'ok', r.domain
    ? `Dominio guardado: la tienda se verá en ${r.domain} en un par de minutos, si ya está conectado en Cloudflare.`
    : 'Dominio quitado: la tienda queda en su dirección de siempre.')
})

/** Permitir o no que Google y otros buscadores muestren la tienda. */
clientsPages.post('/:clientId/catalog/index', async (c) => {
  const clientId = c.req.param('clientId')
  const on = String((await c.req.parseBody()).on ?? '') === '1'
  const r = await clients().updateOne({ clientId, 'catalog.slug': { $type: 'string' } }, { $set: { 'catalog.indexed': on } })
  if (!r.matchedCount) return redirectWith(c, catalogHref(clientId), 'error', 'Este cliente aún no tiene catálogo.')
  await audit(c.get('username'), 'client.catalog.index', `${clientId}: ${on ? 'permitido' : 'oculto'}`)
  await republishCatalog(clientId)
  return redirectWith(c, catalogHref(clientId), 'ok', on
    ? 'Permitido: Google puede tardar días en mostrar la tienda.'
    : 'Oculto: Google quitará la tienda cuando la vuelva a visitar (días o semanas).')
})

/** Interruptor de la redirección de /c/<slug> al dominio propio. */
clientsPages.post('/:clientId/catalog/redirect', async (c) => {
  const clientId = c.req.param('clientId')
  const on = String((await c.req.parseBody()).on ?? '') === '1'
  const r = await clients().updateOne({ clientId, 'catalog.domain': { $type: 'string' } }, { $set: { 'catalog.domainRedirect': on } })
  if (!r.matchedCount) return redirectWith(c, catalogHref(clientId), 'error', 'Este cliente no tiene dominio propio.')
  await audit(c.get('username'), 'client.catalog.redirect', `${clientId}: ${on ? 'encendida' : 'apagada'}`)
  await republishCatalog(clientId)
  return redirectWith(c, catalogHref(clientId), 'ok', on
    ? 'Redirección encendida: el enlace anterior llevará al dominio propio en un par de minutos.'
    : 'Redirección apagada: el enlace anterior volverá a abrir la tienda ahí mismo en un par de minutos.')
})

clientsPages.post('/:clientId/catalog/suspend', async (c) => {
  const clientId = c.req.param('clientId')
  const form = await c.req.parseBody()
  const reason = String(form.reason ?? '').trim().replace(/\s+/g, ' ').slice(0, 160)
  const base = catalogHref(clientId)
  if (!reason) return redirectWith(c, base, 'error', 'Escriba el motivo: el negocio lo verá en UPK Web.')
  const r = await clients().updateOne({ clientId }, {
    $set: { 'catalog.suspendedReason': reason, 'catalog.suspendedAt': new Date(), 'catalog.suspendedBy': c.get('username') },
  })
  if (!r.matchedCount) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  await audit(c.get('username'), 'client.catalog.suspend', `${clientId}: ${reason}`)
  await republishCatalog(clientId)
  return redirectWith(c, base, 'ok', 'Catálogo suspendido.')
})

clientsPages.post('/:clientId/catalog/resume', async (c) => {
  const clientId = c.req.param('clientId')
  const r = await clients().updateOne({ clientId }, {
    $set: { 'catalog.suspendedReason': null, 'catalog.suspendedAt': null, 'catalog.suspendedBy': null },
  })
  if (!r.matchedCount) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  await audit(c.get('username'), 'client.catalog.resume', clientId)
  await republishCatalog(clientId)
  return redirectWith(c, catalogHref(clientId), 'ok', 'Suspensión quitada.')
})

clientsPages.post('/:clientId', async (c) => {
  const clientId = c.req.param('clientId')
  const form = await c.req.parseBody()
  const back = String(form.back ?? '')
  const backTo = back.startsWith('/panel/') && !back.startsWith('//') ? back : '/panel/clients'
  const ownerValue = String(form.ownerId ?? '')
  const ownerId = ownerValue ? toObjectId(ownerValue) : null
  if (ownerValue && (!ownerId || !(await owners().findOne({ _id: ownerId })))) {
    return redirectWith(c, backTo, 'error', 'Titular no encontrado')
  }
  const changes = {
    name: String(form.name ?? '').trim().slice(0, 100), active: form.active === 'on', telemetry: form.telemetry === 'on',
    webAccess: form.webAccess === 'on', ownerId, 'catalog.allowed': form.catalogAllowed === 'on',
  }
  const result = await clients().updateOne({ clientId }, { $set: changes })
  if (!result.matchedCount) return redirectWith(c, backTo, 'error', 'Cliente no encontrado')
  await audit(c.get('username'), 'client.update',
    `${clientId}: activo=${changes.active}, equipos=${changes.telemetry}, web=${changes.webAccess}, catálogo=${changes['catalog.allowed']}, titular=${ownerId?.toHexString() ?? '-'}`)
  // Sin permiso, inactivo o sin acceso web: UPK Web retira la página pública (y la vuelve a poner al devolverlo)
  await republishCatalog(clientId)
  return redirectWith(c, backTo, 'ok', `Cliente ${clientId} guardado.`)
})
