import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import {
  backupCopies, backupDownloadUrl, BACKUP_MAX_MB_LIMIT, backupSettings, backupState, MIN_BACKUP_SERVICE,
} from '../lib/backups.js'
import { config } from '../lib/config.js'
import { audit, clients, componentReports, owners, type BackupCopy, type Client } from '../lib/db.js'
import { backupHref, ClientHeader, clientLabel } from './clientHeader.js'
import { query, redirectWith, type PanelEnv } from './helpers.js'
import { Layout } from './layout.js'
import { Ago, Avatar, Banner, Help, State, formatInt, formatSize } from './ui.js'

/** Respaldo diario de la base de un cliente (lib/backups.ts): estado, las dos copias y su configuración. */
export const backupPages = new Hono<PanelEnv>()

const findClient = (clientId: string) => clients().findOne({ clientId })

function CopyRow(props: { title: string; copy: BackupCopy; action?: string; slot?: string }) {
  const { copy } = props
  return (
    <tr>
      <td><b>{props.title}</b></td>
      <td><Ago d={copy.at} /></td>
      <td>{formatSize(copy.size)}<span class="sub">{formatSize(copy.rawSize)} sin comprimir</span></td>
      <td>{copy.database}<span class="sub">{formatInt(copy.tables)} tablas · {copy.machine}</span></td>
      <td>{props.action && (
        <form method="post" action={props.action}><input type="hidden" name="slot" value={props.slot} /><button>Descargar</button></form>
      )}</td>
    </tr>
  )
}

backupPages.get('/:clientId/backup', async (c) => {
  const cl = await findClient(c.req.param('clientId'))
  if (!cl) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  const owner = cl.ownerId ? await owners().findOne({ _id: cl.ownerId }) : null
  const base = backupHref(cl.clientId)
  const settings = backupSettings(cl)
  const state = backupState(cl)
  const copies = backupCopies(cl)
  const local = cl.backup?.local
  const history = await componentReports().find({ clientId: cl.clientId, component: 'backup' }).sort({ createdAt: -1 }).limit(10).toArray()
  return c.html(
    <Layout title={`Respaldo · ${clientLabel(cl)}`} username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <ClientHeader cl={cl} tab="backup" owner={owner} />
      {!config.backupStorage && <div class="msg warn">Falta configurar el almacenamiento (variables <code>BACKUP_R2_*</code>): las copias se
        quedan solo en el equipo del cliente.</div>}
      <Banner tone={state.tone} title={`Respaldo ${state.label}`}>
        {state.detail || <>Última copia en la nube: <Ago d={copies[0]?.copy.at} />.</>}
        {cl.backup?.error && <> <span class="muted">Desde <Ago d={cl.backup.error.since} />.</span></>}</Banner>

      <h2>Copias</h2>
      <table class="stack">
        <thead><tr><th>Copia</th><th>Fecha</th><th>Tamaño</th><th>Base</th><th></th></tr></thead>
        <tbody>
          {copies.length === 0 && !local && <tr><td colspan={5} class="empty">Todavía no hay copias.</td></tr>}
          {copies.map(({ slot, copy }, i) => <CopyRow title={i === 0 ? 'Más reciente' : 'Anterior'} copy={copy} slot={slot} action={`${base}/download`} />)}
          {local && <CopyRow title="En el equipo" copy={local} />}
        </tbody>
      </table>
      <div class="box actions" style="justify-content:space-between">
        <div class="muted">{cl.backup?.requestId
          ? <>Copia pedida <Ago d={cl.backup.requestedAt} />. Se hace en cuanto el equipo esté en línea.</>
          : 'Hace una copia en ~1 minuto si el equipo está en línea. También acepta una base mucho más pequeña que la anterior.'}</div>
        <form method="post" action={`${base}/now`}>
          <button disabled={!settings.enabled || !!cl.backup?.requestId}>Respaldar ahora</button>
        </form>
      </div>

      <h2>Configuración</h2>
      <form class="grid box" method="post" action={base}>
        <label>Respaldo automático</label>
        <div><label style="font-weight:normal"><input type="checkbox" name="enabled" value="1" checked={settings.enabled} /> Hacer una copia cada día</label>
          <div class="muted">Viene encendido en los negocios con UPK Web. Necesita UPK Sync {MIN_BACKUP_SERVICE} o posterior instalado.</div></div>
        <label>Hora</label>
        <div>
          <select name="hour">{Array.from({ length: 24 }, (_, h) => <option value={String(h)} selected={h === settings.hour}>{`${h % 12 || 12}:00 ${h < 12 ? 'a. m.' : 'p. m.'}`}</option>)}</select>
          <div class="muted">Hora del equipo. Si está apagado, la copia se hace al encenderlo.</div>
        </div>
        <label>Tamaño máximo (MB)</label>
        <div>
          <input type="number" name="maxMb" min="1" max={BACKUP_MAX_MB_LIMIT} value={settings.maxMb} required />
          <div class="muted">De la copia comprimida. Si lo supera, no se sube y se avisa en Inicio.</div>
        </div>
        <span></span><div><button class="primary">Guardar</button></div>
      </form>

      {history.length > 0 && <>
        <h2>Fallos y recuperaciones</h2>
        <table class="stack">
          <thead><tr><th>Fecha</th><th>Estado</th><th>Detalle</th></tr></thead>
          <tbody>{history.map((r) => (
            <tr><td><Ago d={r.createdAt} /></td><td><State tone={r.state === 'failed' ? 'err' : 'ok'}>{r.state === 'failed' ? 'falló' : 'bien'}</State></td>
              <td class="muted">{r.detail}</td></tr>
          ))}</tbody>
        </table></>}

      <Help title="¿Cómo funciona y cómo se restaura?">
        <p>UPK Sync copia <b>toda</b> la base una vez al día, sin cerrar la app. Se guardan dos copias en la nube que se reemplazan por
          turnos: la más reciente y una anterior, de entre 1 y 7 días. Si la base baja a menos de la mitad, no reemplaza la copia buena y avisa.</p>
        <p>Las copias <b>no están cifradas</b>: llevan los datos del negocio y de sus clientes. Guarde los archivos que descargue en un lugar seguro.</p>
        <p>Para restaurar: descomprima el <code>.sql.gz</code> (7-Zip), cree una base vacía e impórtelo en ella con HeidiSQL (<i>Archivo › Ejecutar
          archivo SQL</i>) o <code>mariadb -u root -p nombre_base &lt; copia.sql</code>. Restaure siempre en una base nueva y compruébela antes de
          reemplazar la actual.</p>
      </Help>
    </Layout>,
  )
})

backupPages.post('/:clientId/backup', async (c) => {
  const cl = await findClient(c.req.param('clientId'))
  if (!cl) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  const base = backupHref(cl.clientId)
  const form = await c.req.parseBody()
  const hour = Number(form.hour)
  const maxMb = Number(form.maxMb)
  if (!form.hour || !Number.isInteger(hour) || hour < 0 || hour > 23) return redirectWith(c, base, 'error', 'Hora no válida')
  if (!Number.isInteger(maxMb) || maxMb < 1 || maxMb > BACKUP_MAX_MB_LIMIT) return redirectWith(c, base, 'error', `El tamaño debe estar entre 1 y ${BACKUP_MAX_MB_LIMIT} MB`)
  const enabled = form.enabled === '1'
  await clients().updateOne({ clientId: cl.clientId }, { $set: {
    'backup.enabled': enabled, 'backup.hour': hour, 'backup.maxMb': maxMb, ...(enabled ? {} : { 'backup.error': null, 'backup.requestId': null }),
  } })
  await audit(c.get('username'), 'client.backup.configure', `${cl.clientId}: ${enabled ? `a las ${hour}:00, hasta ${maxMb} MB` : 'apagado'}`)
  return redirectWith(c, base, 'ok', enabled ? 'Respaldo guardado.' : 'Respaldo apagado. Las copias que ya existen se conservan.')
})

backupPages.post('/:clientId/backup/now', async (c) => {
  const cl = await findClient(c.req.param('clientId'))
  if (!cl) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  const base = backupHref(cl.clientId)
  if (!backupSettings(cl).enabled) return redirectWith(c, base, 'error', 'El respaldo está apagado')
  await clients().updateOne({ clientId: cl.clientId }, { $set: { 'backup.requestId': randomBytes(8).toString('hex'), 'backup.requestedAt': new Date() } })
  await audit(c.get('username'), 'client.backup.request', cl.clientId)
  return redirectWith(c, base, 'ok', 'Copia pedida. Recargue la página en un par de minutos.')
})

/** La descarga va directo del almacenamiento al navegador, con una dirección que vence a los 5 minutos. */
backupPages.post('/:clientId/backup/download', async (c) => {
  const cl = await findClient(c.req.param('clientId'))
  if (!cl) return redirectWith(c, '/panel/clients', 'error', 'Cliente no encontrado')
  const form = await c.req.parseBody()
  const url = form.slot === 'a' || form.slot === 'b' ? backupDownloadUrl(cl, form.slot) : null
  if (!url) return redirectWith(c, backupHref(cl.clientId), 'error', 'Esa copia no está disponible')
  await audit(c.get('username'), 'client.backup.download', `${cl.clientId}: copia del ${cl.backup!.copies![form.slot as 'a' | 'b']!.at.toISOString().slice(0, 16)}`)
  return c.redirect(url, 303)
})

/** Estado del respaldo de todos los clientes (pestaña «Respaldos» de Sincronización). */
export function BackupsTable(props: { list: Client[] }) {
  const rows = props.list.filter((cl) => cl.active)
  return (
    <table class="stack">
      <thead><tr><th>Cliente</th><th>Respaldo</th><th>Última copia</th><th>Tamaño</th><th>Hora</th></tr></thead>
      <tbody>
        {rows.length === 0 && <tr><td colspan={5} class="empty">Sin clientes.</td></tr>}
        {rows.map((cl) => {
          const state = backupState(cl)
          const last = backupCopies(cl)[0]?.copy
          const settings = backupSettings(cl)
          return (
            <tr data-href={backupHref(cl.clientId)}>
              <td><div class="who"><Avatar name={clientLabel(cl)} /><div><a class="name" href={backupHref(cl.clientId)}>{clientLabel(cl)}</a><small>{cl.clientId}</small></div></div></td>
              <td><State tone={state.tone} title={state.detail}>{state.label}</State></td>
              <td><Ago d={last?.at} none={cl.backup?.local ? 'solo en el equipo' : '—'} /></td>
              <td>{last ? formatSize(last.size) : <span class="muted">—</span>}</td>
              <td>{settings.enabled ? `${settings.hour}:00` : <span class="muted">—</span>}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
