import { Hono } from 'hono'
import type { ObjectId } from 'mongodb'
import {
  audit, clientMachines, clients, identifications, owners, versions, type Client, type IdentifyResult, type Owner,
} from '../lib/db.js'
import { clientVersionKinds, type ClientVersionKind } from '../lib/releases.js'
import { compareVersions, isValidClientId } from '../lib/version.js'
import { KindTag, Layout, formatDate } from './layout.js'
import { query, redirectWith, toObjectId, type PanelEnv } from './helpers.js'
import { requestCatalogPublishLater } from '../lib/catalogPublisher.js'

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
  machines: Map<string, { total: number; servers: number }>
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
  const machines = new Map<string, { total: number; servers: number }>()
  const found = await clientMachines()
    .find({ clientId: { $in: ids }, lastSeenAt: { $gte: since } }, { projection: { clientId: 1, mode: 1 } }).toArray()
  for (const m of found) {
    const st = machines.get(m.clientId) ?? { total: 0, servers: 0 }
    st.total++
    if (m.mode === 'servidor') st.servers++
    machines.set(m.clientId, st)
  }
  return { kinds, offered, machines }
}

const hasPendingVersion = (cl: Client, stats: ClientStats) => {
  const next = stats.offered.get(cl.clientId)
  return !!next && compareVersions(next, cl.lastVersion) > 0
}

export const ownerHref = (id: ObjectId) => `/panel/owners/${id.toHexString()}`
export const syncHref = (clientId: string) => `/panel/components/clients/${encodeURIComponent(clientId)}`
export const catalogHref = (clientId: string) => `/panel/clients/${encodeURIComponent(clientId)}/catalog`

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

/** Fila de un cliente con su formulario; back = página a la que vuelve al guardar. */
export function ClientRow(props: { cl: Client; stats: ClientStats; owners: Owner[]; back: string }) {
  const { cl, stats } = props
  const next = stats.offered.get(cl.clientId)
  const machines = stats.machines.get(cl.clientId)
  const ownerId = cl.ownerId?.toHexString() ?? ''
  return (
    <tr>
      <td><b>{cl.clientId}</b><div class="muted">{cl.name}</div>{!cl.active && <span class="tag inactive">inactivo</span>}
        <div><a href={syncHref(cl.clientId)}>sincronización</a>
          {cl.catalog?.allowed === true && <> · <a href={catalogHref(cl.clientId)}>catálogo</a></>}</div>
        {cl.catalog?.suspendedReason && <span class="tag failed">catálogo suspendido</span>}</td>
      <td>{cl.lastVersion ?? '—'} <KindTag kind={stats.kinds.get(cl.clientId) ?? 'unknown'} /></td>
      <td>{next ?? <span class="muted">ninguna</span>}{hasPendingVersion(cl, stats) && <span class="tag mandatory">pendiente</span>}
        <div><a href={`/panel/versions?clientId=${encodeURIComponent(cl.clientId)}`}>ver versiones</a></div></td>
      <td>{formatDate(cl.lastSeenAt)}<div class="muted">{cl.lastIp ?? ''}</div></td>
      <td>{cl.telemetry === false
        ? <span class="muted">desactivado</span>
        : <a href={`/panel/clients/${encodeURIComponent(cl.clientId)}/machines`}>{machines?.total ?? 0} equipo(s)</a>}
        {(machines?.servers ?? 0) > 1 && <div><span class="tag failed">{machines!.servers} en modo servidor</span></div>}</td>
      <td>
        <form method="post" action={`/panel/clients/${encodeURIComponent(cl.clientId)}`} class="actions">
          <input type="hidden" name="back" value={props.back} />
          <input name="name" value={cl.name} placeholder="Nombre / empresa" size={20} />
          <select name="ownerId" title="Titular: la persona dueña de este cliente">
            <option value="">Sin titular</option>
            {props.owners.map((o) => <option value={o._id!.toHexString()} selected={o._id!.toHexString() === ownerId}>{o.name}</option>)}
          </select>
          <label><input type="checkbox" name="active" checked={cl.active} /> Activo</label>
          <label title="Guardar qué equipos usan este cliente.id"><input type="checkbox" name="telemetry" checked={cl.telemetry !== false} /> Registrar equipos</label>
          <label title="UPK Web puede usar la base de MongoDB de la sincronización de este cliente"><input type="checkbox" name="webAccess" checked={cl.webAccess === true} /> Acceso web</label>
          <label title="El negocio puede activar su catálogo web desde UPK Web (Más › Catálogo web)"><input type="checkbox" name="catalogAllowed" checked={cl.catalog?.allowed === true} /> Catálogo web</label>
          <button>Guardar</button>
        </form>
      </td>
    </tr>
  )
}

/** Fila de un titular en la lista: el resumen de sus clientes y el enlace a su página. */
function OwnerRow(props: { owner: Owner; list: Client[]; stats: ClientStats }) {
  const { owner, list, stats } = props
  const href = ownerHref(owner._id!)
  const installed = list.map((c) => c.lastVersion).filter((v): v is string => !!v)
  const lowest = installed.reduce<string | null>((min, v) => (!min || compareVersions(v, min) < 0 ? v : min), null)
  const highest = installed.reduce<string | null>((max, v) => (!max || compareVersions(v, max) > 0 ? v : max), null)
  const seen = list.map((c) => c.lastSeenAt).filter((d): d is Date => !!d)
  const latest = seen.length ? new Date(Math.max(...seen.map((d) => d.getTime()))) : null
  const oldest = seen.length ? new Date(Math.min(...seen.map((d) => d.getTime()))) : null
  const pending = list.filter((c) => hasPendingVersion(c, stats)).length
  const inactive = list.filter((c) => !c.active).length
  const machines = list.reduce((n, c) => n + (stats.machines.get(c.clientId)?.total ?? 0), 0)
  const copied = list.filter((c) => (stats.machines.get(c.clientId)?.servers ?? 0) > 1).length
  return (
    <tr>
      <td><a href={href}><b>{owner.name}</b></a> <span class="tag">titular</span>
        <div class="muted">{list.length === 0 ? 'Sin clientes' : list.map((c) => c.clientId).join(', ')}</div>
        {inactive > 0 && <span class="tag inactive">{inactive} inactivo(s)</span>}</td>
      <td>{!lowest ? '—' : lowest === highest ? lowest : `${lowest} – ${highest}`}</td>
      <td>{pending > 0 ? <span class="tag mandatory">{pending} pendiente(s)</span> : <span class="muted">al día</span>}</td>
      <td>{formatDate(latest)}{oldest && latest && oldest.getTime() !== latest.getTime() &&
        <div class="muted">el más antiguo: {formatDate(oldest)}</div>}</td>
      <td>{machines} equipo(s){copied > 0 && <div><span class="tag failed">{copied} con varios servidores</span></div>}</td>
      <td><a href={href}>{list.length} {list.length === 1 ? 'cliente' : 'clientes'} →</a></td>
    </tr>
  )
}

clientsPages.get('/', async (c) => {
  const list = await clients().find().sort({ clientId: 1 }).toArray()
  const ownerList = await owners().find().sort({ name: 1 }).toArray()
  const stats = await loadClientStats(list)
  // Los clientes con titular se muestran dentro de su titular; el resto, sueltos, ordenados todos juntos
  const rows = groupByOwner(list, ownerList)
  const idents = await identifications().find().sort({ createdAt: -1 }).limit(30).toArray()
  const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000)
  const rejected = idents.filter((i) => i.result !== 'ok' && i.createdAt >= weekAgo).length
  return c.html(
    <Layout title="Clientes" username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <h1>Clientes</h1>
      <p class="muted">El identificador es el <code>cliente.id</code> del <code>launcher.properties</code> de cada instalación.
        Se registran solos cuando su Launcher consulta, o puede agregarlos aquí antes de instalar.
        Un cliente inactivo no recibe actualizaciones. Los clientes de una misma persona (varias empresas o servidores)
        se agrupan en su <b>titular</b>.</p>
      <table>
        <thead><tr><th>Cliente</th><th>Instalada</th><th>Disponible</th><th>Último contacto</th><th>Equipos (30 días)</th><th>Configuración</th></tr></thead>
        <tbody>
          {rows.length === 0 && <tr><td colspan={6} class="muted">Sin clientes todavía.</td></tr>}
          {rows.map((r) => r.owner
            ? <OwnerRow owner={r.owner} list={r.members} stats={stats} />
            : <ClientRow cl={r.client!} stats={stats} owners={ownerList} back="/panel/clients" />)}
        </tbody>
      </table>      

      <h2>Agregar cliente</h2>
      <form method="post" action="/panel/clients" class="actions box">
        <input name="clientId" placeholder="cliente.id exacto" required pattern="[A-Za-z0-9._\-]{2,60}" />
        <input name="name" placeholder="Nombre / empresa" size={30} />
        <button class="primary">Agregar</button>
      </form>

      <h2>Agregar titular</h2>
      <p class="muted">Una persona con varios clientes (por ejemplo, una empresa por servidor). Después elija el titular en
        cada cliente, o agréguelos desde la página del titular.</p>
      <form method="post" action="/panel/owners" class="actions box">
        <input name="name" placeholder="Nombre de la persona" required size={30} />
        <input name="phone" placeholder="Teléfono (opcional)" size={18} />
        <button class="primary">Agregar titular</button>
      </form>

      <h2 id="identificaciones">Identificaciones</h2>
      <p class="muted">Cuando un equipo no tiene <code>launcher.properties</code> (instalación copiada o archivo borrado), el Launcher
        pide el ID del cliente y la versión. Se acepta solo si el cliente existe, está activo y la versión es exactamente la
        columna <b>Disponible</b> (sin versiones publicadas: la <b>Instalada</b>). Revise los rechazos: alguien escribió un ID
        ajeno o equivocado.</p>
      {rejected > 0 && <div class="msg err">{rejected} identificación(es) rechazada(s) en los últimos 7 días.</div>}
      <table>
        <thead><tr><th>Fecha</th><th>ID escrito</th><th>Versión escrita</th><th>Equipo</th><th>Resultado</th></tr></thead>
        <tbody>
          {idents.length === 0 && <tr><td colspan={5} class="muted">Sin identificaciones.</td></tr>}
          {idents.map((i) => (
            <tr>
              <td>{formatDate(i.createdAt)}</td>
              <td><b>{i.clientId}</b></td>
              <td>{i.version}</td>
              <td>{i.machine || '—'}<div class="muted">{i.ip ?? ''}{i.hasApp ? '' : ' · sin app.jar'}</div></td>
              <td><span class={`tag ${IDENTIFY_LABEL[i.result][1]}`}>{IDENTIFY_LABEL[i.result][0]}</span></td>
            </tr>
          ))}
        </tbody>
      </table>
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
  await audit(c.get('username'), 'client.create', clientId)
  return redirectWith(c, '/panel/clients', 'ok', `Cliente ${clientId} agregado.`)
})

/** Equipos que usaron este cliente.id (registro de equipos). */
clientsPages.get('/:clientId/machines', async (c) => {
  const clientId = c.req.param('clientId')
  const cl = await clients().findOne({ clientId })
  if (!cl) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  const list = await clientMachines().find({ clientId }).sort({ lastSeenAt: -1 }).toArray()
  const servers = list.filter((m) => m.mode === 'servidor').length
  const base = `/panel/clients/${encodeURIComponent(clientId)}/machines`
  return c.html(
    <Layout title={`Equipos · ${clientId}`} username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <p><a href="/panel/clients">← Clientes</a></p>
      <h1>{clientId} <span class="muted">{cl.name}</span></h1>
      <p class="muted">Cada PC distinta (por su identificador de Windows, no por el nombre) que abrió el sistema con este
        <code>cliente.id</code>. Se registra en cada inicio del Launcher que consulta actualizaciones.
        {cl.telemetry === false && <b> El registro está desactivado para este cliente.</b>}</p>
      {servers > 1 && <div class="msg err">{servers} equipos en modo servidor: lo normal es uno. ¿Se copió el Launcher a otra PC?</div>}
      <table>
        <thead><tr><th>Equipo</th><th>Modo</th><th>Primera vez</th><th>Última vez</th><th>Versión</th><th>Inicios</th></tr></thead>
        <tbody>
          {list.length === 0 && <tr><td colspan={6} class="muted">Sin equipos registrados.</td></tr>}
          {list.map((m) => (
            <tr>
              <td><b>{m.machine || '¿?'}</b><div class="muted"><code>{m.machineId.slice(0, 12)}</code> · {m.lastIp ?? ''}</div></td>
              <td>{m.mode || '—'}</td>
              <td>{formatDate(m.firstSeenAt)}</td>
              <td>{formatDate(m.lastSeenAt)}</td>
              <td>{m.lastVersion}</td>
              <td class="num">{m.starts}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {list.length > 0 && (
        <form method="post" action={`${base}/clear`} style="margin-top:12px"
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

/**
 * Catálogo web del cliente: dirección, mediaId y suspensión. Habilitarlo es la casilla «Catálogo web» de Clientes;
 * la configuración (marca, productos, pedidos) la hace el negocio en UPK Web.
 */
clientsPages.get('/:clientId/catalog', async (c) => {
  const clientId = c.req.param('clientId')
  const cl = await clients().findOne({ clientId })
  if (!cl) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  const cat = cl.catalog ?? {}
  const base = catalogHref(clientId)
  const state = cat.suspendedReason
    ? <span class="tag failed">suspendido por soporte</span>
    : cat.allowed
      ? <span class="tag updated">habilitado</span>
      : <span class="tag inactive">sin habilitar</span>
  return c.html(
    <Layout title={`Catálogo · ${clientId}`} username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <p><a href="/panel/clients">← Clientes</a></p>
      <h1>{clientId} <span class="muted">{cl.name}</span></h1>
      <h2>Catálogo web {state}</h2>
      <p class="muted">El negocio lo activa, lo pausa y lo configura desde UPK Web (Más › Catálogo web) si está habilitado
        aquí. Al suspenderlo, el negocio ve el motivo y no puede reactivarlo; sus clientes ven «Catálogo no disponible».</p>
      <table>
        <tbody>
          <tr><th>Habilitado</th><td>{cat.allowed ? 'Sí' : 'No'} <span class="muted">(casilla «Catálogo web» en Clientes)</span>
            {!cl.webAccess && <div><span class="tag failed">sin acceso web</span> <span class="muted">sin «Acceso web» el negocio no puede entrar a configurarlo</span></div>}</td></tr>
          <tr><th>Dirección</th><td>{cat.slug ? <code>/c/{cat.slug}</code> : <span class="muted">el negocio aún no la eligió</span>}
            {cat.slugChangedAt && <span class="muted"> · {formatDate(cat.slugChangedAt)}</span>}</td></tr>
          <tr><th>mediaId</th><td>{cl.mediaId ? <code>{cl.mediaId}</code> : <span class="muted">se crea al primer inicio de sesión en UPK Web</span>}
            <div class="muted">Prefijo público de sus fotos y su catálogo (nunca el cliente.id).</div></td></tr>
          {cat.suspendedReason && <tr><th>Suspendido</th><td>«{cat.suspendedReason}»
            <div class="muted">{formatDate(cat.suspendedAt ?? null)}{cat.suspendedBy ? ` · ${cat.suspendedBy}` : ''}</div></td></tr>}
        </tbody>
      </table>
      {cat.suspendedReason ? (
        <form method="post" action={`${base}/resume`} class="actions box" style="margin-top:12px">
          <span>El negocio podrá volver a activarlo.</span>
          <button class="primary">Quitar la suspensión</button>
        </form>
      ) : (
        <form method="post" action={`${base}/suspend`} class="actions box" style="margin-top:12px"
          onsubmit="return confirm('¿Suspender el catálogo de este negocio? Sus clientes verán «Catálogo no disponible».')">
          <input name="reason" required maxlength={160} size={40} placeholder="Motivo (lo ve el negocio, no sus clientes)" />
          <button class="danger">Suspender catálogo</button>
        </form>
      )}
    </Layout>,
  )
})

/** Pide a UPK Web que actualice la página pública del catálogo (sin esperar la respuesta). */
async function republishCatalog(clientId: string) {
  const cl = await clients().findOne({ clientId }, { projection: { clientId: 1, catalog: 1 } })
  if (cl) requestCatalogPublishLater(cl)
}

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
