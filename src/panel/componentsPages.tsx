import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { ObjectId } from 'mongodb'
import {
  audit, clients, componentPackages, componentReports, owners, SYNC_ENV_KEYS, type Client, type ComponentState,
  type ReportedComponent,
} from '../lib/db.js'
import { groupByOwner, ownerHref, syncHref } from './clientsPages.js'
import {
  SERVICE_POLL_SECONDS, cleanSyncEnv, registerComponentPackage, SYNC_MODE_LABEL, SYNC_MODES, syncMode, syncSettings, targetPackage,
  type SyncMode,
} from '../lib/components.js'
import type { SyncServiceSettings } from '../lib/db.js'
import { ValidationError } from '../lib/releases.js'
import { cleanDisabledCommands, currentRunner, runnerCandidates, setRunner, WEB_COMMAND_TYPES } from '../lib/webCommands.js'
import { MAX_JAR_BYTES, deleteVersionFile, fileStatus, receiveMultipart, UploadError } from '../lib/storage.js'
import { compareVersions } from '../lib/version.js'
import { config } from '../lib/config.js'
import { Layout, formatDate, formatSize } from './layout.js'
import { HealthTag, SyncHealthBox } from './syncHealthView.js'
import { readMongoHeartbeat } from '../lib/syncHealth.js'
import { errorMessage, query, redirectWith, toObjectId, type PanelEnv } from './helpers.js'

/**
 * Servicio de sincronización (UPK Sync): paquetes subidos y, por cliente, si debe estar instalado,
 * con qué configuración y qué reportó su Launcher. Lo aplica solo el Launcher en modo servidor.
 */
export const componentsPages = new Hono<PanelEnv>()

const COMPONENT_LABEL: Record<ReportedComponent, string> = {
  syncService: 'UPK Sync', webCommands: 'Órdenes web',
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

function StateTag(props: { state: ComponentState | undefined }) {
  if (!props.state) return <span class="muted">sin reporte</span>
  return <span class={`tag ${props.state}`}>{STATE_LABEL[props.state]}</span>
}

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
  const SyncRow = (props: { cl: Client; member?: boolean }) => {
    const { cl } = props
    const s = syncSettings(cl)
    const wanted = s.packageId ? packageNumber.get(String(s.packageId)) ?? '¿?' : latest
    return (
      <tr class={props.member ? 'member' : undefined}>
        <td><b>{cl.clientId}</b><div class="muted">{cl.name}</div></td>
        <td>{s.enabled ? <span>activo <span class="muted">({wanted ?? 'sin paquete'}{s.packageId ? '' : ', la más reciente'})</span></span>
          : <span class="muted">{s.installed ? 'desactivado (instalado)' : 'desinstalado'}</span>}</td>
        <td><StateTag state={s.status?.state} /> {s.status?.version}
          {s.resetId && <span class="tag mandatory">reinicio pendiente</span>}
          <div class="muted">{s.status ? formatDate(s.status.reportedAt) : ''}</div>
          {cl.webCommandsStatus && <div class="muted">Órdenes web en segundo plano: <StateTag state={cl.webCommandsStatus.state} /> {cl.webCommandsStatus.version}</div>}</td>
        <td>{s.installed ? <HealthTag s={s} /> : <span class="muted">—</span>}</td>
        <td>{s.boundMachine ?? <span class="muted">—</span>}
          {rejectedAfterBind(s) && <div><span class="tag mandatory">equipo rechazado</span></div>}
          {s.lastContact && <div class="muted">{s.lastContact.source === 'service' ? 'servicio' : 'Launcher'}: {formatDate(s.lastContact.at)}</div>}</td>
        <td><a href={syncHref(cl.clientId)}>Configurar</a></td>
      </tr>
    )
  }
  return c.html(
    <Layout title="Sincronización" username={c.get('username')} active="/panel/components" ok={query(c, 'ok')} error={query(c, 'error')}>
      <h1>Servicio de sincronización (UPK Sync)</h1>
      <p class="muted">Al activarlo para un cliente, el Launcher del <b>equipo servidor</b> (modo=servidor) lo instala en PM2
        al abrir el sistema, lo deja arrancando con Windows y reporta su estado. Al desactivarlo, lo desinstala.
        El primer Launcher que consulta queda <b>vinculado</b>; ningún otro equipo recibe la configuración.</p>

      <h2>Clientes</h2>
      <table>
        <thead><tr><th>Cliente</th><th>Deseado</th><th>Estado reportado</th><th>Sincronización</th><th>Equipo vinculado</th><th></th></tr></thead>
        <tbody>
          {rows.length === 0 && <tr><td colspan={6} class="muted">Sin clientes.</td></tr>}
          {rows.map((r) => r.owner
            ? (
              <>
                <tr class="group">
                  <td colspan={6}><a href={ownerHref(r.owner._id!)}><b>{r.owner.name}</b></a> <span class="tag">titular</span>{' '}
                    <span class="muted">{r.members.length === 0 ? 'sin clientes'
                      : `${r.members.filter((cl) => syncSettings(cl).enabled).length} de ${r.members.length} con sincronización activa`}</span></td>
                </tr>
                {r.members.map((cl) => <SyncRow cl={cl} member />)}
              </>
            )
            : <SyncRow cl={r.client!} />)}
        </tbody>
      </table>

      <h2>Órdenes de UPK Web en segundo plano</h2>
      <p class="muted">Para clientes cuya app <b>no trae</b> el procesador de órdenes web (versiones viejas o personalizadas):
        el Launcher del equipo servidor ejecuta, sin ventanas y en el PM2 de UPK Sync, el app.jar de la versión general elegida
        aquí. No reemplaza la app del cliente. Solo corre con <b>Acceso web</b> y la sincronización activos; si la app del
        cliente ya trae el procesador (manifest <code>UPK-Web-Commands</code>), el Launcher no lo usa.</p>
      <form class="grid box" method="post" action="/panel/components/web-runner"
        onsubmit="return confirm('Los Launcher de todos los clientes con órdenes web cuya app no trae el procesador descargarán y ejecutarán esta versión en segundo plano. ¿Continuar?')">
        <label>Versión general</label>
        <div>
          <select name="versionId">
            <option value="" selected={!runner}>Ninguna (no se ejecuta en segundo plano)</option>
            {candidates.map((v) => (
              <option value={String(v._id)} selected={!!runner && runner._id!.equals(v._id!)}>
                {v.number}{v.isGlobal ? ' · global' : ''} · protocolo {v.webCommandsProtocol}{v.state === 'draft' ? ' · borrador' : ''}
              </option>
            ))}
          </select>
          <div class="muted">Solo aparecen las versiones cuyo jar trae el procesador. Elegir otra actualiza el procesador de
            todos esos clientes (no su app). {candidates.length === 0 && 'Ninguna versión subida trae el procesador todavía.'}</div>
        </div>
        <span></span><div><button class="primary">Guardar</button></div>
      </form>

      <h2>Paquetes</h2>
      <p class="muted">Se generan con <code>npm run pack</code> en el proyecto del servicio y se publican con
        <code>Firmador publicar-componente</code> (o desde el formulario de abajo con la firma de <code>Firmador firmar</code>).</p>
      <table>
        <thead><tr><th>Versión</th><th>Tamaño</th><th>Subido</th><th>Notas</th><th></th></tr></thead>
        <tbody>
          {packages.length === 0 && <tr><td colspan={5} class="muted">No hay paquetes.</td></tr>}
          {await Promise.all(packages.map(async (p, i) => {
            const status = await fileStatus(p.path, p.size)
            return (
              <tr>
                <td><b>{p.number}</b> {i === 0 && <span class="tag published">más reciente</span>}
                  {status !== 'ok' && <span class="tag failed">{status === 'missing' ? 'archivo faltante' : 'archivo dañado'}</span>}</td>
                <td class="num">{formatSize(p.size)}</td>
                <td>{formatDate(p.createdAt)}<div class="muted">por {p.createdBy}</div></td>
                <td class="muted">{p.notes.split('\n')[0].slice(0, 80)}</td>
                <td>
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

componentsPages.post('/web-runner', async (c) => {
  const form = await c.req.parseBody()
  const raw = String(form.versionId ?? '')
  const versionId = raw ? toObjectId(raw) : null
  if (raw && !versionId) return redirectWith(c, '/panel/components', 'error', 'Versión no válida')
  try {
    const v = await setRunner(versionId, c.get('username'))
    return redirectWith(c, '/panel/components', 'ok', v
      ? `Versión ${v.number} elegida para las órdenes web en segundo plano. Se aplica en ~1 minuto en los equipos con el servicio en línea.`
      : 'Sin versión: los Launcher detendrán el procesador en segundo plano.')
  } catch (e) {
    return redirectWith(c, '/panel/components', 'error', errorMessage(e))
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
    <Layout title={`Sincronización · ${clientId}`} username={c.get('username')} active="/panel/components" ok={query(c, 'ok')} error={query(c, 'error')}>
      <p class="actions"><a href="/panel/components">← Sincronización</a>
        {owner && <a href={ownerHref(owner._id!)}>Titular: {owner.name}</a>}
        <a href="/panel/clients">Clientes</a></p>
      <h1>{clientId} <span class="muted">{cl.name}</span></h1>
      {!cl.active && <div class="msg err">El cliente está inactivo: su Launcher desinstalará el servicio.</div>}

      {s.installed && (
        <>
          <h2>Sincronización de datos</h2>
          <SyncHealthBox s={s} mongo={mongo} />
        </>
      )}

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
      {s.installed && !target && <div class="msg err">No hay paquetes subidos: no se instalará nada.</div>}
      {s.enabled && !s.env.UPK_MONGODB_URI && <div class="msg err">Falta la URI de MongoDB: el servicio usará la del registro o .env del equipo, si existe.</div>}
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
        {' '}desde {s.lastContact.machine}{s.lastContact.ip ? ` (${s.lastContact.ip})` : ''}. El estado de abajo solo cambia cuando
        se aplica algo; si esta fecha no avanza, ni el servicio ni el Launcher en modo servidor están llegando.</p>}
      {!s.lastContact && s.keyHash && <p class="muted">El Launcher vinculado aún no consultó desde que se registran las consultas.</p>}
      {rejectedAfterBind(s) && s.lastRejected && <div class="msg err">Rechazado: <b>{s.lastRejected.machine}</b>
        {s.lastRejected.ip ? ` (${s.lastRejected.ip})` : ''} consultó {formatDate(s.lastRejected.at)} con otra clave. Si ese es el
        equipo servidor (p. ej. se borró <code>launcher.properties</code> o se reinstaló), reinicie el vínculo y vuelva a abrir el
        sistema allí.</div>}
      <p class="muted">Reinicie el vínculo si reinstaló el equipo servidor o cambió de PC. Solo consulta el Launcher en
        <b>modo servidor</b>; los equipos en modo cliente nunca instalan el servicio.</p>

      <h2>Estado de la sincronización</h2>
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

      <h2>Órdenes de UPK Web</h2>
      <div class="box">
        <p>{cl.webAccess === true && s.enabled
          ? <span>Acceso web <b>activo</b>.</span>
          : <span class="muted">Acceso web inactivo: se activa en <a href="/panel/clients">Clientes</a> (casilla <i>Acceso web</i>)
              y requiere la sincronización activa.</span>}
          {' '}Procesador en segundo plano: {cl.webCommandsStatus
            ? <span><StateTag state={cl.webCommandsStatus.state} /> {cl.webCommandsStatus.version}
                <span class="muted"> · {formatDate(cl.webCommandsStatus.reportedAt)}</span></span>
            : <span class="muted">sin reporte (aún no se aplicó{cl.webCommandsProcessor === 'app' ? ' o su app lo trae' : ''})</span>}</p>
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

      <h2>Reportes del Launcher y del servicio</h2>
      <table>
        <thead><tr><th>Fecha</th><th>Componente</th><th>Equipo</th><th>Estado</th><th>Versión</th><th>Detalle</th></tr></thead>
        <tbody>
          {history.length === 0 && <tr><td colspan={6} class="muted">Sin reportes.</td></tr>}
          {history.map((r) => (
            <tr>
              <td>{formatDate(r.createdAt)}</td><td>{COMPONENT_LABEL[r.component] ?? r.component}</td><td>{r.machine}</td><td><StateTag state={r.state} /></td>
              <td>{r.version}</td><td class="muted"><pre>{r.detail}</pre></td>
            </tr>
          ))}
        </tbody>
      </table>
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
