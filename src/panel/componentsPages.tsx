import { randomBytes } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { ObjectId } from 'mongodb'
import {
  audit, clients, componentPackages, componentReports, owners, SYNC_ENV_KEYS, type AppVersion, type Client, type ComponentState,
  type ComponentReport,
} from '../lib/db.js'
import { BackupsTable } from './backupPages.js'
import { ServerBackupBox } from './serverBackupView.js'
import { clientHref, ClientHeader, clientLabel, syncHref } from './clientHeader.js'
import { groupByOwner, ownerHref } from './clientsPages.js'
import {
  SERVICE_POLL_SECONDS, cleanSyncEnv, registerComponentPackage, SYNC_MODE_LABEL, SYNC_MODES, syncMode, syncSettings, targetPackage,
  webCommandsFor, type SyncMode,
} from '../lib/components.js'
import type { SyncServiceSettings } from '../lib/db.js'
import { ValidationError } from '../lib/releases.js'
import { cleanDisabledCommands, currentRunner, runnerCandidates, runnerFor, runnersFor, setClientRunner, setRunner, WEB_COMMAND_TYPES } from '../lib/webCommands.js'
import { MAX_JAR_BYTES, deleteVersionFile, fileStatus, receiveMultipart, UploadError } from '../lib/storage.js'
import { compareVersions } from '../lib/version.js'
import { config } from '../lib/config.js'
import { Layout, formatDate, formatSize } from './layout.js'
import { HealthState, SyncHealthBox } from './syncHealthView.js'
import { backupSetupProblem, runServerBackup, serverBackupRunning, serverBackupStatus } from '../lib/serverBackup.js'
import { healthLevel, needsAttention, readMongoHeartbeat } from '../lib/syncHealth.js'
import { Ago, Avatar, Banner, FilterBar, Help, PageHead, Stat, State, TabPanel, Tabs, formatInt, type Tone } from './ui.js'
import { errorMessage, query, redirectWith, toObjectId, type PanelEnv } from './helpers.js'

/**
 * Servicio de sincronización (UPK Sync): paquetes subidos y, por cliente, si debe estar instalado,
 * con qué configuración y qué reportó su Launcher. Lo aplica solo el Launcher en modo servidor.
 */
const runnerLabel = (v: AppVersion) =>
  `${v.number}${v.isGlobal ? ' · global' : ''} · protocolo ${v.webCommandsProtocol}${v.state === 'draft' ? ' · borrador' : ''}`

export const componentsPages = new Hono<PanelEnv>()

const COMPONENT_LABEL: Record<ComponentReport['component'], string> = {
  syncService: 'UPK Sync', webCommands: 'Órdenes web', backup: 'Respaldo',
}

const STATE_LABEL: Record<ComponentState, string> = {
  running: 'en ejecución', stopped: 'detenido', uninstalled: 'desinstalado', failed: 'con error',
}

const ENV_LABEL: Record<(typeof SYNC_ENV_KEYS)[number], [string, string]> = {
  UPK_MONGODB_URI: ['URI de MongoDB', 'mongodb://usuario:clave@host:puerto/base?authSource=base&tls=true'],
  UPK_MONGODB_DB: ['Base de MongoDB', 'mobile-conn'],
  UPK_WEBHOOK_URL: ['Webhook (opcional)', 'https://…/webhook/…'],
  SYNC_CRON: ['Frecuencia (cron, opcional)', '*/5 * * * *  (cada 5 minutos)'],
}

/** Un Launcher con otra clave consultó después del vínculo actual (o sin vínculo previo). */
function rejectedAfterBind(s: SyncServiceSettings): boolean {
  return !!s.lastRejected && (!s.boundAt || s.lastRejected.at > s.boundAt)
}

const STATE_TONE: Record<ComponentState, Tone> = { running: 'ok', stopped: 'warn', uninstalled: 'off', failed: 'err' }

function ComponentStateText(props: { state: ComponentState | undefined }) {
  if (!props.state) return <span class="muted">sin reporte</span>
  return <State tone={STATE_TONE[props.state]}>{STATE_LABEL[props.state]}</State>
}

/** «Respaldar ahora» del propio servidor: sigue en segundo plano (la primera vez sube también los archivos). */
componentsPages.post('/server-backup', async (c) => {
  const back = (kind: 'ok' | 'error', message: string) => c.redirect(`/panel/components?${kind}=${encodeURIComponent(message)}#respaldos`)
  const setup = backupSetupProblem()
  if (setup) return back('error', setup)
  if (serverBackupRunning()) return back('error', 'Ya hay una copia en curso')
  const force = (await c.req.parseBody()).force === '1'
  await audit(c.get('username'), 'server.backup.request', force ? 'Reemplazando las copias anteriores' : '')
  void runServerBackup(force)
  return back('ok', 'Copia del servidor en marcha. Recargue la página en un par de minutos.')
})

// ---------- Resumen: paquetes y clientes ----------
componentsPages.get('/', async (c) => {
  const packages = (await componentPackages().find({ component: 'syncService' }).toArray())
    .sort((a, b) => compareVersions(b.number, a.number))
  const latest = packages[0]?.number
  const list = await clients().find().sort({ clientId: 1 }).toArray()
  const rows = groupByOwner(list, await owners().find().sort({ name: 1 }).toArray())
  const packageNumber = new Map(packages.map((p) => [String(p._id), p.number]))
  const runner = await currentRunner()
  const candidates = await runnerCandidates()
  const runners = await runnersFor(list)
  const withWeb = list.filter((cl) => webCommandsFor(cl, syncSettings(cl)).enabled)
  const isPinned = (cl: Client) => !!cl.webRunnerVersionId && !!runners.get(cl.clientId)?._id!.equals(cl.webRunnerVersionId)
  const followers = withWeb.filter((cl) => !isPinned(cl)).map((cl) => cl.clientId)
  const levels = new Map(list.map((cl) => [cl.clientId, healthLevel(syncSettings(cl)).level]))
  const flags = (cl: Client): string[] => {
    const s = syncSettings(cl)
    const level = levels.get(cl.clientId)!
    return [
      ...(s.enabled ? ['active'] : ['off']),
      ...(needsAttention(s) || rejectedAfterBind(s) ? ['problem'] : []),
      ...(s.enabled && level === 'offline' ? ['offline'] : []),
      ...(s.enabled && level === 'ok' ? ['ok'] : []),
    ]
  }
  const flagged = (flag: string) => list.filter((cl) => flags(cl).includes(flag)).length
  const enabled = flagged('active')
  const SyncRow = (props: { cl: Client; parent?: string }) => {
    const { cl } = props
    const s = syncSettings(cl)
    const wanted = s.packageId ? packageNumber.get(String(s.packageId)) ?? '¿?' : latest
    const outdated = s.installed && !!s.status && !!wanted && s.status.version !== wanted
    return (
      <tr class={props.parent ? 'member' : undefined} data-parent={props.parent} data-href={syncHref(cl.clientId)} data-flags={flags(cl).join(' ')}>
        <td><div class="who"><Avatar name={clientLabel(cl)} />
          <div><a class="name" href={syncHref(cl.clientId)}>{clientLabel(cl)}</a><small>{cl.clientId}</small></div></div></td>
        <td>{s.enabled || s.installed ? <HealthState s={s} /> : <State tone="off">no instalada</State>}
          {s.resetId && <span class="sub"><State tone="warn">reconstrucción pendiente</State></span>}</td>
        <td>{!s.status ? <span class="muted">{s.installed ? 'sin reporte' : '—'}</span>
          : <>{s.status.version} {s.status.state !== 'running' && <ComponentStateText state={s.status.state} />}
            <span class="sub">{outdated ? <State tone="warn">falta la {wanted}</State> : s.packageId ? 'versión fijada' : 'la más reciente'}</span></>}</td>
        <td>{cl.webCommandsStatus ? <><ComponentStateText state={cl.webCommandsStatus.state} /><span class="sub">{cl.webCommandsStatus.version}</span></> : <span class="muted">—</span>}</td>
        <td>{s.boundMachine ?? <span class="muted">—</span>}
          {rejectedAfterBind(s) ? <span class="sub"><State tone="warn">otro equipo rechazado</State></span>
            : s.lastContact && <span class="sub">contacto <Ago d={s.lastContact.at} /></span>}</td>
      </tr>
    )
  }
  return c.html(
    <Layout title="Sincronización" username={c.get('username')} active="/panel/components" ok={query(c, 'ok')} error={query(c, 'error')}>
      <PageHead title="Sincronización" sub="Copia de la base de cada negocio (MariaDB) a su MongoDB con el servicio UPK Sync." />
      <div class="stats">
        <Stat icon="sync" label="Con sincronización activa" value={<>{enabled} <small>de {list.length} clientes</small></>} />
        <Stat icon="check" label="Sincronizan bien" value={formatInt(flagged('ok'))} meter={{ value: flagged('ok'), max: enabled }}
          hint={flagged('offline') > 0 ? `${flagged('offline')} sin contacto ahora` : undefined} />
        <Stat icon="alert" label="Con problemas" value={formatInt(flagged('problem'))} tone={flagged('problem') > 0 ? 'err' : undefined}
          hint={flagged('problem') > 0 ? 'Fíltrelos en la lista' : 'Ninguno'} />
        <Stat text icon="package" label="Paquete más reciente" value={latest ?? 'Ninguno'} hint={packages[0] ? <>Subido <Ago d={packages[0].createdAt} /></> : undefined} />
      </div>
      <Tabs items={[['clientes', 'Clientes', list.length], ['respaldos', 'Respaldos'], ['ordenes', 'Órdenes web'], ['paquetes', 'Paquetes', packages.length]]} />

      <TabPanel id="clientes" first>
        <FilterBar table="#sync-clients" placeholder="Buscar cliente o equipo"
          flags={[['', 'Todos', list.length], ['problem', 'Con problemas', flagged('problem')], ['offline', 'Sin contacto', flagged('offline')], ['active', 'Activos', enabled], ['off', 'Sin sincronizar', flagged('off')]]} />
        <table id="sync-clients" class="stack">
          <thead><tr><th>Cliente</th><th>Sincronización</th><th>Servicio</th><th>Órdenes web</th><th>Equipo vinculado</th></tr></thead>
          <tbody>
            {rows.length === 0 && <tr data-static><td colspan={5} class="empty">Sin clientes.</td></tr>}
            {rows.map((r) => r.owner
              ? (
                <>
                  <tr class="group" data-group={String(r.owner._id)} data-open>
                    <td colspan={5}><a href={ownerHref(r.owner._id!)}><b>{r.owner.name}</b></a>{' '}
                      <span class="muted">Titular · {r.members.length === 0 ? 'sin clientes'
                        : `${r.members.filter((cl) => syncSettings(cl).enabled).length} de ${r.members.length} con sincronización activa`}</span></td>
                  </tr>
                  {r.members.map((cl) => <SyncRow cl={cl} parent={String(r.owner!._id)} />)}
                </>
              )
              : <SyncRow cl={r.client!} />)}
          </tbody>
        </table>
        <Help><p>Al activarlo para un cliente, el Launcher del <b>equipo servidor</b> (modo=servidor) lo instala en PM2
          al abrir el sistema, lo deja arrancando con Windows y reporta su estado. Al desactivarlo, lo desinstala.
          El primer Launcher que consulta queda <b>vinculado</b>; ningún otro equipo recibe la configuración.</p></Help>
      </TabPanel>

      <TabPanel id="ordenes">
      <h2>Órdenes de UPK Web en segundo plano</h2>
      <p class="muted">El Launcher del equipo servidor ejecuta, sin ventanas y en el PM2 de UPK Sync, el app.jar elegido aquí para
        aplicar lo que se hace en UPK Web. No reemplaza la app del cliente. Solo corre con <b>Acceso web</b> y la sincronización
        activos; un cliente marcado con <i>Usar el procesador de su app</i> no lo usa si su app lo trae.</p>
      <form class="grid box" method="post" action="/panel/components/web-runner"
        data-confirm={`Cambia la versión general del segundo plano para ${followers.length} cliente(s):\n\n${followers.join(', ') || 'ninguno'}\n\nLes llega a todos en ~1 minuto. ¿Continuar?`}>
        <label>Versión general</label>
        <div>
          <select name="versionId">
            <option value="" selected={!runner}>Ninguna (no se ejecuta en segundo plano)</option>
            {candidates.map((v) => (
              <option value={String(v._id)} selected={!!runner && runner._id!.equals(v._id!)}>{runnerLabel(v)}</option>
            ))}
          </select>
          <div class="muted">Solo aparecen las versiones cuyo jar trae el procesador. La reciben los
            clientes sin otra fijada abajo (cambia su procesador, no su app). {candidates.length === 0 && 'Ninguna versión subida trae el procesador todavía.'}</div>
        </div>
        <span></span><div><button class="primary">Guardar</button></div>
      </form>

      <h2>Versión por cliente</h2>
      <p class="muted">Pruebe aquí una versión nueva en uno o pocos clientes antes de ponerla como general.</p>
      <form method="post" action="/panel/components/web-runner/clients" data-confirm-runner>
        <table class="stack">
          <thead><tr><th>Cliente</th><th>Le toca</th><th>En su equipo</th></tr></thead>
          <tbody>
            {withWeb.length === 0 && <tr><td colspan={3} class="empty">Ningún cliente tiene las órdenes web activas.</td></tr>}
            {withWeb.map((cl) => {
              const wanted = runners.get(cl.clientId)
              const st = cl.webCommandsStatus
              return (
                <tr>
                  <td><label><input type="checkbox" name="clientIds" value={cl.clientId} /> <b>{cl.clientId}</b></label></td>
                  <td>{wanted?.number ?? 'ninguna'} {isPinned(cl) ? <span class="tag current">fijada</span>
                    : <span class="muted">general{cl.webRunnerVersionId ? ' (la fijada ya no está)' : ''}</span>}</td>
                  <td>{!st ? <span class="muted">sin reporte</span>
                    : st.state === 'uninstalled' ? <State tone="off">no lo usa</State>
                      : st.state === 'failed' ? <State tone="err">{st.version} con error</State>
                        : wanted && st.version !== wanted.number ? <State tone="warn">{st.version} → {wanted.number}</State>
                          : <State tone="ok">{st.version}</State>}
                    {st && <span class="sub"><Ago d={st.reportedAt} /></span>}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
        <div class="actions" style="margin-top:12px">
          <label>A los marcados <select name="versionId" required>
            <option value="">Elija…</option>
            <option value="general">La general{runner ? ` (${runner.number})` : ''}</option>
            {candidates.map((v) => <option value={String(v._id)}>{runnerLabel(v)}</option>)}
          </select></label>
          <button class="primary">Aplicar</button>
        </div>
      </form>
      <Help>
        <p>Para publicar sin riesgo: suba la versión, fíjela a su equipo de pruebas, después a uno o dos negocios y, cuando vaya bien, póngala
          como general. Quien la tenía fijada vuelve solo a seguir la general.</p>
        <p>Si falla en un cliente, fíjele la versión anterior: el Launcher también baja de versión. Una versión retirada o eliminada deja
          de estar fijada y el cliente pasa a la general.</p>
      </Help>

      </TabPanel>

      <TabPanel id="respaldos">
        <h2>Este servidor</h2>
        <ServerBackupBox state={await serverBackupStatus()} />
        <h2>Negocios</h2>
        <BackupsTable list={list} />
      </TabPanel>

      <TabPanel id="paquetes">
      <h2>Paquetes de UPK Sync</h2>
      <p class="muted">Se generan con <code>npm run pack</code> en el proyecto del servicio y se publican con
        <code>Firmador publicar-componente</code> (o desde el formulario de abajo con la firma de <code>Firmador firmar</code>).</p>
      <table class="stack">
        <thead><tr><th>Versión</th><th>Notas</th><th>Subido</th><th class="num">Tamaño</th><th></th></tr></thead>
        <tbody>
          {packages.length === 0 && <tr><td colspan={5} class="empty">No hay paquetes.</td></tr>}
          {await Promise.all(packages.map(async (p, i) => {
            const status = await fileStatus(p.path, p.size)
            return (
              <tr>
                <td><b>{p.number}</b> {i === 0 && <span class="tag published">más reciente</span>}
                  {status !== 'ok' && <span class="tag failed">{status === 'missing' ? 'archivo faltante' : 'archivo dañado'}</span>}</td>
                <td class="muted">{p.notes.split('\n')[0].slice(0, 80)}</td>
                <td><Ago d={p.createdAt} /><span class="sub">por {p.createdBy}</span></td>
                <td class="num">{formatSize(p.size)}</td>
                <td class="end">
                  <form method="post" action={`/panel/components/packages/${p._id}/delete`} class="inline"
                    onsubmit={`return confirm('¿Eliminar el paquete ${p.number}?')`}>
                    <button class="danger">Eliminar</button>
                  </form>
                </td>
              </tr>
            )
          }))}
        </tbody>
      </table>

      <h2>Subir paquete</h2>
      <form class="grid box" method="post" action="/panel/components/new" enctype="multipart/form-data">
        <input type="hidden" name="component" value="syncService" />
        <label>Versión</label><input name="version" placeholder="1.0.0" required pattern="\d+(\.\d+){1,3}" />
        <label>Firma (Base64)</label><textarea name="signature" rows={3} required></textarea>
        <label>SHA-256 (opcional)</label><input name="sha256" />
        <label>Notas</label><textarea name="notes" rows={2}></textarea>
        <label>Zip</label><input type="file" name="package" accept=".zip" required />
        <span></span><div><button class="primary">Subir</button> <span class="muted">máx. {MAX_JAR_BYTES / 1048576} MB</span></div>
      </form>
      </TabPanel>
    </Layout>,
  )
})

componentsPages.post('/new', async (c) => {
  try {
    const p = await registerComponentPackage(await receiveMultipart(c.env.incoming), c.get('username'))
    return redirectWith(c, '/panel/components', 'ok', `Paquete ${p.number} subido.`)
  } catch (e) {
    if (!(e instanceof ValidationError || e instanceof UploadError)) console.error('Error al subir paquete:', e)
    return redirectWith(c, '/panel/components', 'error', errorMessage(e))
  }
})

/** El formulario está en la pestaña «Órdenes web»: se vuelve a ella. */
const backToRunner = (c: Context<PanelEnv>, kind: 'ok' | 'error', message: string) =>
  c.redirect(`/panel/components?${kind}=${encodeURIComponent(message)}#ordenes`)

componentsPages.post('/web-runner/clients', async (c) => {
  const form = await c.req.parseBody({ all: true })
  const raw = String(form.versionId ?? '')
  const versionId = raw === 'general' ? null : toObjectId(raw)
  if (raw !== 'general' && !versionId) return backToRunner(c, 'error', 'Elija una versión')
  const ids = [...new Set([form.clientIds ?? []].flat().map(String))]
  try {
    const v = await setClientRunner(ids, versionId, c.get('username'))
    return backToRunner(c, 'ok', `${ids.join(', ')}: ${v ? `versión ${v.number}` : 'la versión general'}. Se aplica en ~1 minuto si el servicio está en línea.`)
  } catch (e) {
    return backToRunner(c, 'error', errorMessage(e))
  }
})

componentsPages.post('/web-runner', async (c) => {
  const form = await c.req.parseBody()
  const raw = String(form.versionId ?? '')
  const versionId = raw ? toObjectId(raw) : null
  if (raw && !versionId) return backToRunner(c, 'error', 'Versión no válida')
  try {
    const v = await setRunner(versionId, c.get('username'))
    return backToRunner(c, 'ok', v
      ? `Versión ${v.number} elegida para las órdenes web en segundo plano. Se aplica en ~1 minuto en los equipos con el servicio en línea.`
      : 'Sin versión: los Launcher detendrán el procesador en segundo plano.')
  } catch (e) {
    return backToRunner(c, 'error', errorMessage(e))
  }
})

componentsPages.post('/packages/:id/delete', async (c) => {
  const id = toObjectId(c.req.param('id'))
  const p = id ? await componentPackages().findOne({ _id: id }) : null
  if (!p) return redirectWith(c, '/panel/components', 'error', 'Paquete no encontrado')
  const pinned = await clients().find({ 'syncService.packageId': p._id }, { projection: { clientId: 1 } }).toArray()
  if (pinned.length > 0) {
    return redirectWith(c, '/panel/components', 'error',
      `No se puede eliminar: lo tienen fijado ${pinned.map((x) => x.clientId).join(', ')}`)
  }
  await componentPackages().deleteOne({ _id: p._id })
  await deleteVersionFile(p.path)
  await audit(c.get('username'), 'component.delete', `${p.component} ${p.number}`)
  return redirectWith(c, '/panel/components', 'ok', `Paquete ${p.number} eliminado.`)
})

// ---------- Configuración por cliente ----------
componentsPages.get('/clients/:clientId', async (c) => {
  const clientId = c.req.param('clientId')
  const cl = await clients().findOne({ clientId })
  if (!cl) return redirectWith(c, '/panel/components', 'error', 'Cliente no encontrado')
  const s = syncSettings(cl)
  const packages = (await componentPackages().find({ component: 'syncService' }).toArray())
    .sort((a, b) => compareVersions(b.number, a.number))
  const target = await targetPackage(s)
  const clientRunner = await runnerFor(cl)
  const history = await componentReports().find({ clientId }).sort({ createdAt: -1 }).limit(20).toArray()
  const base = `/panel/components/clients/${encodeURIComponent(clientId)}`
  const mode = syncMode(s)
  // Usuario de Mongo limitado a la base de este cliente: el script y la URI los arma panel.js en el
  // navegador con la base, la URI y la contraseña del formulario (la contraseña no se envía ni se guarda)
  const mongoUser = `upk_${clientId}`.replace(/[^A-Za-z0-9_-]/g, '_')
  const owner = cl.ownerId ? await owners().findOne({ _id: cl.ownerId }) : null
  // Latido en la base del cliente (conexión corta desde este servidor; sirve también con servicios < 1.8.0)
  const mongo = s.installed && s.env.UPK_MONGODB_URI
    ? await readMongoHeartbeat(s.env.UPK_MONGODB_URI, s.env.UPK_MONGODB_DB)
    : null
  return c.html(
    <Layout title={`Sincronización · ${clientLabel(cl)}`} username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <ClientHeader cl={cl} tab="sync" owner={owner} />
      {!cl.active && <div class="msg err">El cliente está inactivo: su Launcher desinstalará el servicio.</div>}
      {s.installed && !target && <div class="msg err">No hay paquetes subidos: no se instalará nada.</div>}
      {s.enabled && !s.env.UPK_MONGODB_URI && <div class="msg err">Falta la URI de MongoDB: el servicio usará la del registro o .env del equipo, si existe.</div>}
      {rejectedAfterBind(s) && s.lastRejected && <div class="msg err">Otro equipo rechazado: <b>{s.lastRejected.machine}</b>
        {s.lastRejected.ip ? ` (${s.lastRejected.ip})` : ''} consultó {formatDate(s.lastRejected.at)} con otra clave. Si ese es el
        equipo servidor (p. ej. se borró <code>launcher.properties</code> o se reinstaló), reinicie el vínculo en
        {' '}<a href="#mantenimiento">Mantenimiento</a> y vuelva a abrir el sistema allí.</div>}
      <Tabs items={[['estado', 'Estado'], ['configuracion', 'Configuración'], ['ordenes', 'Órdenes web'], ['mantenimiento', 'Mantenimiento'], ['historial', 'Historial', history.length]]} />

      <TabPanel id="estado" first>
        {s.installed
          ? <SyncHealthBox s={s} mongo={mongo} />
          : <Banner tone="off" title="No instalada">Actívela en la pestaña <a href="#configuracion">Configuración</a>: el Launcher del equipo
              servidor la instala al abrir el sistema.</Banner>}
      </TabPanel>

      <TabPanel id="configuracion">
      <form class="grid box" method="post" action={base}>
        <label>Servicio</label>
        <div>
          <select name="mode">
            {SYNC_MODES.map((m) => <option value={m} selected={m === mode}>{SYNC_MODE_LABEL[m]}</option>)}
          </select>
          <div class="muted"><b>Activo</b>: instalado y sincronizando. <b>Desactivado</b>: sigue instalado y atento al panel,
            pero se le quitan la URI de MongoDB y el webhook y no sincroniza. <b>Desinstalado</b>: se detiene y se borra.
            El servicio 1.4.0+ aplica los cambios en ~{SERVICE_POLL_SECONDS} s; si no está en línea (o está desinstalado),
            en el próximo inicio del sistema en el equipo servidor.</div>
        </div>
        <label>Versión</label>
        <select name="packageId">
          <option value="">La más reciente{packages[0] ? ` (hoy ${packages[0].number})` : ''}</option>
          {packages.map((p) => <option value={String(p._id)} selected={!!s.packageId && s.packageId.equals(p._id!)}>{p.number}</option>)}
        </select>
        {SYNC_ENV_KEYS.map((key) => (
          <>
            <label>{ENV_LABEL[key][0]}</label>
            <div>
              <input name={key} value={s.env[key] ?? ''} placeholder={ENV_LABEL[key][1]} autocomplete="off" spellcheck={false}
                style="width:100%" {...(key === 'SYNC_CRON' ? { 'data-cron': '' } : {})} />
              {key === 'SYNC_CRON' && <div class="muted" data-cron-text></div>}
              {key === 'UPK_MONGODB_URI' && <div class="msg warn" id="mongo-uri-warn" hidden style="margin:6px 0 0"></div>}
            </div>
            {key === 'UPK_MONGODB_DB' && (
              <>
                <label>Contraseña del usuario de MongoDB</label>
                <div>
                  <div class="actions">
                    <input id="mongo-pass" autocomplete="off" spellcheck={false} style="flex:1" placeholder="Solo para armar el script y la URI de abajo" />
                    <button type="button" id="mongo-pass-gen">Generar</button>
                  </div>
                  <div class="muted">No se envía ni se guarda: sirve para el script de <code>mongosh</code> y la URI resultante.
                    Si la URI ya es de <code>{mongoUser}</code>, se toma de ahí.</div>
                </div>
              </>
            )}
          </>
        ))}
        <span></span>
        <div class="muted">La conexión a MariaDB la toma el servicio de las preferencias de la app en ese equipo.
          Estos valores se escriben en el <code>.env</code> del servicio y tienen prioridad sobre el registro.</div>
        <span></span><div><button class="primary">Guardar</button></div>
      </form>
      {mode === 'disabled' && <div class="msg warn">Desactivado: el equipo no recibe la URI de MongoDB ni el webhook (siguen guardados aquí)
        y el servicio no sincroniza. Vuelva a <b>Activo</b> para reanudar.</div>}

      <h2>Webhook</h2>
      <div class="box actions" style="justify-content:space-between">
        <div class="muted">Envía un POST de prueba (<code>event: "test"</code>) al webhook <b>guardado</b>, desde este servidor.</div>
        <form method="post" action={`${base}/webhook-test`}>
          <button disabled={!s.env.UPK_WEBHOOK_URL}>Probar webhook</button>
        </form>
      </div>

      <h2>Usuario de MongoDB para este cliente</h2>
      <p class="muted">Un usuario que solo puede leer y escribir la base del cliente: si alguien saca la URI del equipo
        del cliente, no ve los datos de los demás. Ejecútelo en <code>mongosh</code> conectado como administrador y use la
        URI resultante en el formulario. Se actualiza al cambiar la base, la URI o la contraseña de arriba. En MongoDB Atlas:
        <i>Database Access → Add New Database User</i>, rol <code>readWrite</code> sobre la base.</p>
      <div data-mongo-helper data-user={mongoUser} data-default-db={clientId} data-public-host={config.mongoPublicHost ?? ''}>
        <div class="actions" style="justify-content:flex-end"><button type="button" data-copy="#mongo-script">Copiar script</button></div>
        <pre class="box" id="mongo-script" style="user-select:all;white-space:pre-wrap"></pre>
        <p class="muted">URI resultante, con TLS ({config.mongoPublicHost
          ? <>host <code>{config.mongoPublicHost}</code></>
          : <>toma el host de la URI de arriba; si no hay, <code>HOST</code>. Defina <code>MONGO_PUBLIC_HOST</code> para fijarlo</>}):</p>
        <div class="actions" style="justify-content:flex-end">
          <button type="button" data-copy="#mongo-uri">Copiar URI</button>
          <button type="button" id="mongo-uri-use">Usar en el formulario</button>
        </div>
        <pre class="box" id="mongo-uri" style="user-select:all;white-space:pre-wrap"></pre>
      </div>

      </TabPanel>

      <TabPanel id="mantenimiento">
      <h2>Equipo vinculado</h2>
      <div class="box actions" style="justify-content:space-between">
        <div>{s.keyHash
          ? <span><b>{s.boundMachine ?? '¿?'}</b> <span class="muted">desde {formatDate(s.boundAt)}</span></span>
          : <span class="muted">Ninguno: se vinculará el primer Launcher en modo servidor que consulte.</span>}</div>
        {s.keyHash && (
          <form method="post" action={`${base}/unbind`} onsubmit="return confirm('El próximo Launcher en modo servidor que consulte quedará vinculado. ¿Continuar?')">
            <button class="danger">Reiniciar vínculo</button>
          </form>
        )}
      </div>
      {s.lastContact && <p class="muted">Última consulta del equipo vinculado: <b>{formatDate(s.lastContact.at)}</b>
        {s.lastContact.source === 'service' ? ` por el servicio ${s.lastContact.serviceVersion ?? ''} (consulta cada minuto)` : ' por el Launcher'}
        {' '}desde {s.lastContact.machine}{s.lastContact.ip ? ` (${s.lastContact.ip})` : ''}. El estado del historial solo cambia cuando
        se aplica algo; si esta fecha no avanza, ni el servicio ni el Launcher en modo servidor están llegando.</p>}
      {!s.lastContact && s.keyHash && <p class="muted">El Launcher vinculado aún no consultó desde que se registran las consultas.</p>}
      <p class="muted">Reinicie el vínculo si reinstaló el equipo servidor o cambió de PC. Solo consulta el Launcher en
        <b>modo servidor</b>; los equipos en modo cliente nunca instalan el servicio.</p>

      <h2>Reconstruir la copia</h2>
      <div class="box actions" style="justify-content:space-between">
        <div>{s.resetId
          ? <span><span class="tag mandatory">reinicio pendiente</span> <span class="muted">pedido {formatDate(s.resetRequestedAt)}.
              Se aplica en ~1 minuto si el servicio (1.4.0+) está en línea; si no, en el próximo inicio del sistema.</span></span>
          : <span class="muted">{s.resetDoneAt ? `Último reinicio aplicado: ${formatDate(s.resetDoneAt)}` : 'Sin reinicios.'}</span>}</div>
        {s.resetId
          ? (
            <form method="post" action={`${base}/reset/cancel`}>
              <button>Cancelar reinicio</button>
            </form>
          )
          : (
            <form method="post" action={`${base}/reset`}
              onsubmit="return confirm('El servicio olvidará lo que ya envió, comparará todo MariaDB con MongoDB y corregirá las diferencias (sin tocar los campos del agente). ¿Continuar?')">
              <button class="danger">Reconstruir copia</button>
            </form>
          )}
      </div>
      <p class="muted">Borra <code>sync_state.db</code>, <code>-wal</code> y <code>-shm</code> en el equipo servidor. Con el servicio
        1.9.0+ el siguiente ciclo compara todo MariaDB con MongoDB: envía lo que falta, borra lo que sobra (con el tope de seguridad)
        y corrige los campos distintos, sin tocar los que agrega el agente. Con versiones anteriores solo reenvía todo (no borra
        sobrantes). Normalmente no hace falta: la verificación corre sola cada ciclo y cada noche.</p>

      </TabPanel>

      <TabPanel id="ordenes">
      <h2>Órdenes de UPK Web</h2>
      <div class="box">
        <p>{cl.webAccess === true && s.enabled
          ? <span>Acceso web <b>activo</b>.</span>
          : <span class="muted">Acceso web inactivo: se activa en <a href={clientHref(clientId)}>su resumen</a> (casilla <i>Acceso web</i>)
              y requiere la sincronización activa.</span>}
          {' '}Procesador en segundo plano: {cl.webCommandsStatus
            ? <span><ComponentStateText state={cl.webCommandsStatus.state} /> {cl.webCommandsStatus.version}
                <span class="muted"> · {formatDate(cl.webCommandsStatus.reportedAt)}</span></span>
            : <span class="muted">sin reporte (aún no se aplicó{cl.webCommandsProcessor === 'app' ? ' o su app lo trae' : ''})</span>}.
          {' '}Le toca la <b>{clientRunner?.number ?? 'ninguna'}</b>; se cambia en <a href="/panel/components#ordenes">Sincronización › Órdenes web</a>.</p>
        <form class="grid" method="post" action={`${base}/web-commands`}>
          <label>Órdenes desactivadas</label>
          <div>
            <textarea name="disabledCommands" rows={3} spellcheck={false} style="width:100%"
              placeholder="Categoria, CuentaPorCobrar:generic, Venta:return">{(cl.webDisabledCommands ?? []).join(', ')}</textarea>
            <div class="muted">Acciones que este negocio no puede hacer desde la web (p. ej. funciones bloqueadas en su versión
              personalizada): <code>Entidad</code> para todas las de esa entidad o <code>Entidad:tipo</code> para una sola. La app las
              rechaza sin tocar su base. Se aplica en ~1 minuto si el servicio está en línea.</div>
          </div>
          <label>Procesador</label>
          <div>
            <label style="font-weight:normal"><input type="checkbox" name="useAppProcessor" value="1"
              checked={cl.webCommandsProcessor === 'app'} /> Usar el procesador de su app</label>
            <div class="muted">Por defecto las órdenes las procesa la versión general elegida en Sincronización, en segundo
              plano (siempre activa y se actualiza sola); la app abierta le cede el trabajo. Marque esta casilla solo para
              versiones muy personalizadas cuyas ventas deban seguir la lógica de su propia app (necesita la app abierta).</div>
          </div>
          <span></span><div><button class="primary">Guardar</button></div>
        </form>
        <div class="muted" style="margin-top:12px;font-size:12.5px;line-height:1.8">
          <div>Órdenes disponibles (<code>Entidad</code> sola desactiva todas; pase el cursor por un tipo para ver qué hace):</div>
          {WEB_COMMAND_TYPES.map((e) => (
            <div><b title={e.label}>{e.entity}</b>: {e.types.map(([type, label]) => <><code title={label}>{type}</code>{' '}</>)}</div>
          ))}
        </div>
      </div>

      </TabPanel>

      <TabPanel id="historial">
      <h2>Reportes del Launcher y del servicio</h2>
      <table class="stack">
        <thead><tr><th>Fecha</th><th>Estado</th><th>Componente</th><th>Equipo</th><th>Detalle</th></tr></thead>
        <tbody>
          {history.length === 0 && <tr><td colspan={5} class="empty">Sin reportes.</td></tr>}
          {history.map((r) => (
            <tr>
              <td><Ago d={r.createdAt} /></td><td><ComponentStateText state={r.state} /></td>
              <td>{COMPONENT_LABEL[r.component] ?? r.component} {r.version}</td><td>{r.machine}</td><td class="muted"><pre>{r.detail}</pre></td>
            </tr>
          ))}
        </tbody>
      </table>
      </TabPanel>
    </Layout>,
  )
})

componentsPages.post('/clients/:clientId', async (c) => {
  const clientId = c.req.param('clientId')
  const base = `/panel/components/clients/${encodeURIComponent(clientId)}`
  const cl = await clients().findOne({ clientId })
  if (!cl) return redirectWith(c, '/panel/components', 'error', 'Cliente no encontrado')
  const form = await c.req.parseBody()
  let packageId: ObjectId | null = null
  if (form.packageId) {
    packageId = toObjectId(String(form.packageId))
    if (!packageId || !(await componentPackages().findOne({ _id: packageId }))) {
      return redirectWith(c, base, 'error', 'Paquete no encontrado')
    }
  }
  const mode = SYNC_MODES.includes(String(form.mode) as SyncMode) ? String(form.mode) as SyncMode : 'uninstalled'
  const env = cleanSyncEnv(form as Record<string, unknown>)
  await clients().updateOne({ clientId }, {
    $set: {
      'syncService.enabled': mode === 'active',
      'syncService.installed': mode !== 'uninstalled',
      'syncService.packageId': packageId,
      'syncService.env': env,
    },
  })
  // La auditoría nunca guarda la URI (lleva credenciales)
  await audit(c.get('username'), 'component.configure',
    `${clientId}: ${SYNC_MODE_LABEL[mode].toLowerCase()}, versión ${packageId ? String(packageId) : 'más reciente'}`)
  const when = 'Si el servicio (1.4.0+) está en línea se aplica en ~1 minuto; si no, en el próximo inicio del sistema en el equipo servidor.'
  return redirectWith(c, base, 'ok', {
    active: `Guardado: activo. ${when}`,
    disabled: `Guardado: desactivado (sin credenciales, sigue instalado). ${when}`,
    uninstalled: 'Guardado: desinstalado. El servicio se detiene y se borra en ~1 minuto si está en línea; si no, en el próximo inicio del sistema.',
  }[mode])
})

componentsPages.post('/clients/:clientId/web-commands', async (c) => {
  const clientId = c.req.param('clientId')
  const base = `/panel/components/clients/${encodeURIComponent(clientId)}`
  const form = await c.req.parseBody()
  let disabled: string[]
  try {
    disabled = cleanDisabledCommands(String(form.disabledCommands ?? ''))
  } catch (e) {
    return redirectWith(c, base, 'error', errorMessage(e))
  }
  const processor = form.useAppProcessor ? 'app' : 'background'
  const result = await clients().updateOne({ clientId }, { $set: { webDisabledCommands: disabled, webCommandsProcessor: processor } })
  if (!result.matchedCount) return redirectWith(c, '/panel/components', 'error', 'Cliente no encontrado')
  await audit(c.get('username'), 'webCommands.disabled',
    `${clientId}: ${disabled.join(', ') || 'ninguna'} · procesador ${processor === 'app' ? 'de la app' : 'en segundo plano'}`)
  const who = processor === 'app' ? 'Procesador: el de su app.' : 'Procesador: en segundo plano.'
  return redirectWith(c, base, 'ok', disabled.length
    ? `Órdenes desactivadas: ${disabled.join(', ')}. ${who} Se aplica en ~1 minuto si el servicio está en línea.`
    : `Ninguna orden desactivada. ${who} Se aplica en ~1 minuto si el servicio está en línea.`)
})

/** Prueba del webhook guardado: mismo formato que envía el servicio, con event "test". */
componentsPages.post('/clients/:clientId/webhook-test', async (c) => {
  const clientId = c.req.param('clientId')
  const base = `/panel/components/clients/${encodeURIComponent(clientId)}`
  const cl = await clients().findOne({ clientId })
  if (!cl) return redirectWith(c, '/panel/components', 'error', 'Cliente no encontrado')
  const s = syncSettings(cl)
  const url = s.env.UPK_WEBHOOK_URL
  if (!url) return redirectWith(c, base, 'error', 'No hay webhook guardado')
  if (!/^https?:\/\//i.test(url)) return redirectWith(c, base, 'error', 'El webhook debe empezar con http:// o https://')
  const started = Date.now()
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'UPK-Server/webhook-test' },
      body: JSON.stringify({
        event: 'test',
        timestamp: new Date().toISOString(),
        database: s.env.UPK_MONGODB_DB ?? '',
        clientId,
        summary: 'Prueba enviada desde el panel de UPK Server',
        changes: {
          categories: { upserts: 0, deletes: 0 }, products: { upserts: 0, deletes: 0 },
          productsKg: { upserts: 0, deletes: 0 }, repairedCategories: 0, totalUpserts: 0, totalDeletes: 0,
        },
        elapsedMs: 0,
      }),
      signal: AbortSignal.timeout(10000),
    })
    const body = (await res.text()).slice(0, 200)
    await audit(c.get('username'), 'component.webhook.test', `${clientId}: HTTP ${res.status}`)
    return redirectWith(c, base, res.ok ? 'ok' : 'error',
      `Webhook respondió HTTP ${res.status} en ${Date.now() - started} ms${body ? `: ${body}` : ''}`)
  } catch (e) {
    const msg = e instanceof Error ? (e.name === 'TimeoutError' ? 'sin respuesta en 10 s' : e.message) : String(e)
    return redirectWith(c, base, 'error', `No se pudo contactar el webhook: ${msg}`)
  }
})

componentsPages.post('/clients/:clientId/reset', async (c) => {
  const clientId = c.req.param('clientId')
  const base = `/panel/components/clients/${encodeURIComponent(clientId)}`
  const cl = await clients().findOne({ clientId })
  if (!cl) return redirectWith(c, '/panel/components', 'error', 'Cliente no encontrado')
  // Se guarda el objeto completo: el cliente puede no tener syncService todavía
  const s = syncSettings(cl)
  await clients().updateOne({ clientId },
    { $set: { 'syncService.resetId': randomBytes(8).toString('hex'), 'syncService.resetRequestedAt': new Date() } })
  await audit(c.get('username'), 'component.reset', clientId)
  return redirectWith(c, base, 'ok', s.enabled
    ? 'Reinicio pedido. Se aplica en ~1 minuto si el servicio (1.4.0+) está en línea; si no, en el próximo inicio del sistema.'
    : 'Reinicio pedido, pero el servicio está desactivado: se aplicará cuando lo active.')
})

componentsPages.post('/clients/:clientId/reset/cancel', async (c) => {
  const clientId = c.req.param('clientId')
  const base = `/panel/components/clients/${encodeURIComponent(clientId)}`
  const result = await clients().updateOne({ clientId }, { $set: { 'syncService.resetId': null, 'syncService.resetRequestedAt': null } })
  if (!result.matchedCount) return redirectWith(c, '/panel/components', 'error', 'Cliente no encontrado')
  await audit(c.get('username'), 'component.reset.cancel', clientId)
  return redirectWith(c, base, 'ok', 'Reinicio cancelado.')
})

componentsPages.post('/clients/:clientId/unbind', async (c) => {
  const clientId = c.req.param('clientId')
  const base = `/panel/components/clients/${encodeURIComponent(clientId)}`
  const result = await clients().updateOne({ clientId },
    { $set: {
      'syncService.keyHash': null, 'syncService.boundMachine': null, 'syncService.boundAt': null,
      'syncService.lastContact': null, 'syncService.lastRejected': null, 'syncService.health': null,
    } })
  if (!result.matchedCount) return redirectWith(c, '/panel/components', 'error', 'Cliente no encontrado')
  await audit(c.get('username'), 'component.unbind', clientId)
  return redirectWith(c, base, 'ok', 'Vínculo reiniciado.')
})
