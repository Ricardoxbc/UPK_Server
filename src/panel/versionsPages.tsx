import { Hono } from 'hono'
import { audit, clients, versions } from '../lib/db.js'
import { MAX_JAR_BYTES, deleteVersionFile, fileStatus, receiveMultipart, UploadError, type FileStatus } from '../lib/storage.js'
import {
  clientVersionKinds, parseClientIds, registerVersion, validateTargets, ValidationError,
} from '../lib/releases.js'
import { compareVersions } from '../lib/version.js'
import { Ago, FilterBar, Help, Icon, Meter, PageHead, Stat, formatInt } from './ui.js'
import { clientHref } from './clientHeader.js'
import { ClientPicker, Layout, formatDate, formatSize } from './layout.js'
import { errorMessage, query, redirectWith, toObjectId, type PanelEnv } from './helpers.js'

export const versionsPages = new Hono<PanelEnv>()

const STATE_LABEL = { draft: 'borrador', published: 'publicada', retired: 'retirada' } as const

/** Aviso cuando el jar no está en disco (p. ej. DATA_DIR sin volumen persistente tras un redespliegue). */
function FileProblem(props: { status: FileStatus }) {
  if (props.status === 'ok') return null
  return <span class="tag failed">{props.status === 'missing' ? 'archivo faltante' : 'archivo dañado'}</span>
}

async function allClients() {
  const list = await clients().find().sort({ clientId: 1 }).toArray()
  return { list, kinds: await clientVersionKinds(list) }
}

// ---------- Lista ----------
versionsPages.get('/', async (c) => {
  const clientFilter = query(c, 'clientId')
  const list = (await versions().find(clientFilter ? { clientIds: clientFilter } : {}).toArray())
    .sort((a, b) => compareVersions(b.number, a.number) || b.createdAt.getTime() - a.createdAt.getTime())
  const statuses = new Map(await Promise.all(list.map(async (v) => [String(v._id), await fileStatus(v.path, v.size)] as const)))
  const registered = await clients().find({}, { projection: { clientId: 1, name: 1, lastVersion: 1 } }).sort({ clientId: 1 }).toArray()
  const installed = new Map(registered.map((x) => [x.clientId, x.lastVersion]))
  const count = (state: string) => list.filter((v) => v.state === state).length
  return c.html(
    <Layout title="Versiones" username={c.get('username')} active="/panel/versions" ok={query(c, 'ok')} error={query(c, 'error')}>
      <PageHead title="Versiones" sub="Cada versión existe solo para los clientes asignados.">
        <a class="btn primary" href="/panel/versions/new"><Icon name="plus" />Subir versión</a>
      </PageHead>
      <FilterBar table="#versions" placeholder="Buscar versión, nota o cliente"
        flags={[['', 'Todas', list.length], ['published', 'Publicadas', count('published')], ['draft', 'Borradores', count('draft')],
          ['retired', 'Retiradas', count('retired')], ['global', 'Globales', list.filter((v) => v.isGlobal).length]]}>
        <form method="get" class="actions">
          <select name="clientId" aria-label="Cliente" onchange="this.form.submit()"><option value="">Todos los clientes</option>
            {registered.map((x) => <option value={x.clientId} selected={x.clientId === clientFilter}>{x.name || x.clientId}</option>)}</select>
          <noscript><button>Filtrar</button></noscript>
        </form>
      </FilterBar>
      <table id="versions" class="stack">
        <thead><tr><th>Versión</th><th>Estado</th><th>Clientes</th><th>Ya la tienen</th><th>Publicada</th></tr></thead>
        <tbody>
          {list.length === 0 && <tr data-static><td colspan={5} class="empty">No hay versiones.</td></tr>}
          {list.map((v) => {
            const have = v.clientIds.filter((id) => installed.get(id) === v.number)
            return (
              <tr data-href={`/panel/versions/${v._id}`} data-search={v.clientIds.join(' ')} data-flags={`${v.state}${v.isGlobal ? ' global' : ''}`}>
                <td>
                  <a href={`/panel/versions/${v._id}`}><b>{v.number}</b></a> {v.isGlobal && <span class="tag global">global</span>}
                  <FileProblem status={statuses.get(String(v._id)) ?? 'ok'} />
                  {v.mandatory && <span class="tag mandatory">obligatoria</span>}
                  <span class="sub">{v.notes.split('\n')[0].slice(0, 70)}</span>
                </td>
                <td><span class={`tag ${v.state}`}>{STATE_LABEL[v.state]}</span></td>
                <td style="max-width:330px" title={v.clientIds.join(', ')}>
                  {v.clientIds.length === 0 ? <span class="muted">ninguno</span> : v.clientIds.slice(0, 3).map((id) => <span class="tag">{id}</span>)}
                  {v.clientIds.length > 3 && <span class="muted">y {v.clientIds.length - 3} más</span>}
                </td>
                <td>{v.clientIds.length === 0 ? <span class="muted">—</span> : (
                  <div class="metercell"><span>{have.length} de {v.clientIds.length}</span>
                    <Meter value={have.length} max={v.clientIds.length} label={`${have.length} de ${v.clientIds.length} clientes la tienen instalada`} /></div>)}</td>
                <td><Ago d={v.publishedAt} none="sin publicar" /><span class="sub">por {v.createdBy} · {formatSize(v.size)}</span></td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <Help title="¿Cuál recibe cada cliente?"><p>Cada versión existe <b>solo para los clientes asignados</b>: un cliente recibe la mayor versión
        publicada que tenga asignada. Las obligatorias se descargan sin preguntar.</p></Help>
    </Layout>,
  )
})

// ---------- Subir ----------
versionsPages.get('/new', async (c) => {
  const { list, kinds } = await allClients()
  return c.html(
    <Layout title="Subir versión" username={c.get('username')} active="/panel/versions" error={query(c, 'error')}>
      <p class="crumbs"><a href="/panel/versions">Versiones</a> › Subir</p>
      <PageHead title="Subir versión" sub="Lo normal es publicar desde la PC de desarrollo con «Firmador publicar»." />
      <Help title="¿De dónde saco la firma?"><p>El nombre del archivo no importa (se guarda como app.jar). Obtenga la firma con{' '}
        <code>java -cp Launcher.jar com.upksoft.launcher.tools.Firmador firmar app.jar private_key.b64</code>, que imprime
        {' '}<code>sha256</code> y <code>firma</code>.</p></Help>
      <form class="grid box" method="post" action="/panel/versions/new" enctype="multipart/form-data" data-confirm-clients>
        <label>Versión</label><input name="version" placeholder="1.5.0 o 1.5.0-cliente" required maxlength={40} pattern="\d+(\.\d+){1,3}(-[A-Za-z0-9]+)*" />
        <label>Firma (Base64)</label><textarea name="signature" rows={3} required></textarea>
        <label>SHA-256 (opcional)</label><input name="sha256" placeholder="si lo pega, se compara con el del archivo" />
        <label>Notas</label><textarea name="notes" rows={3} placeholder="Novedades que verá el usuario"></textarea>
        <label>Opciones</label>
        <div class="actions">
          <label><input type="checkbox" name="isGlobal" /> Última versión <b>global</b> (historial)</label>
          <label><input type="checkbox" name="mandatory" /> Obligatoria</label>
          <label><input type="checkbox" name="publish" /> Publicar al subir</label>
        </div>
        <label>Clientes</label>
        <ClientPicker clients={list} kinds={kinds} selected={[]} />
        <label>Jar</label><input type="file" name="jar" accept=".jar" required />
        <span></span><div><button class="primary">Subir</button> <span class="muted">máx. {MAX_JAR_BYTES / 1048576} MB</span></div>
      </form>
    </Layout>,
  )
})

versionsPages.post('/new', async (c) => {
  try {
    const v = await registerVersion(await receiveMultipart(c.env.incoming), c.get('username'))
    return redirectWith(c, `/panel/versions/${v._id}`, 'ok', `Versión ${v.number} subida (${STATE_LABEL[v.state]}).`)
  } catch (e) {
    if (!(e instanceof ValidationError || e instanceof UploadError)) console.error('Error al subir versión:', e)
    return redirectWith(c, '/panel/versions/new', 'error', errorMessage(e))
  }
})

// ---------- Detalle / gestión ----------
versionsPages.get('/:id', async (c) => {
  const id = toObjectId(c.req.param('id'))
  const v = id ? await versions().findOne({ _id: id }) : null
  if (!v) return redirectWith(c, '/panel/versions', 'error', 'Versión no encontrada')
  const status = await fileStatus(v.path, v.size)
  const { list, kinds } = await allClients()
  const base = `/panel/versions/${v._id}`
  const have = list.filter((x) => v.clientIds.includes(x.clientId) && x.lastVersion === v.number).map((x) => x.clientId)
  const missing = v.clientIds.filter((id) => !have.includes(id))
  return c.html(
    <Layout title={`Versión ${v.number}`} username={c.get('username')} active="/panel/versions" ok={query(c, 'ok')} error={query(c, 'error')}>
      <p class="crumbs"><a href="/panel/versions">Versiones</a> › {v.number}</p>
      <PageHead title={<>Versión {v.number} <span class={`tag ${v.state}`}>{STATE_LABEL[v.state]}</span>
        {v.isGlobal && <span class="tag global">global</span>}{v.mandatory && <span class="tag mandatory">obligatoria</span>}</>}
        sub={v.notes.split('\n')[0].slice(0, 160)}>
        {v.state !== 'published'
          ? <form class="inline" method="post" action={`${base}/state`}
              onsubmit={`return confirm('¿Publicar ${v.number} SOLO para: ${v.clientIds.join(', ')}?')`}>
              <input type="hidden" name="state" value="published" />
              <button class="primary">Publicar para {v.clientIds.length} cliente(s)</button></form>
          : <form class="inline" method="post" action={`${base}/state`} onsubmit="return confirm('¿Retirar? Dejará de ofrecerse a sus clientes.')">
              <input type="hidden" name="state" value="retired" /><button class="danger">Retirar</button></form>}
        {v.state !== 'published'
          ? <form class="inline" method="post" action={`${base}/delete`} onsubmit="return confirm('¿Eliminar la versión y su archivo? No se puede deshacer.')">
              <button class="danger">Eliminar</button></form>
          // Atajo: retirar y eliminar en un paso (dejará de ofrecerse y se borra el archivo)
          : <form class="inline" method="post" action={`${base}/delete`}
              onsubmit={`return confirm('¿Retirar y eliminar ${v.number}? Dejará de ofrecerse a ${v.clientIds.length} cliente(s) y se borrará su archivo. No se puede deshacer.')`}>
              <input type="hidden" name="retire" value="1" />
              <button class="danger">Retirar y eliminar</button></form>}
      </PageHead>
      {status !== 'ok' && (
        <div class="msg err">El archivo de esta versión {status === 'missing' ? 'no está' : 'está dañado'} en el disco del
          servidor: los clientes reciben error 500 al descargarla. Suele pasar si <code>DATA_DIR</code> no está en un volumen
          persistente y se redesplegó. Retírela y vuelva a subirla.</div>
      )}
      <div class="stats">
        <Stat icon="users" label="Clientes asignados" value={formatInt(v.clientIds.length)} />
        <Stat icon="check" label="Ya la tienen" value={<>{have.length} <small>de {v.clientIds.length}</small></>} meter={{ value: have.length, max: v.clientIds.length }} />
        <Stat text icon="clock" label="Publicada" value={<Ago d={v.publishedAt} none="Sin publicar" />} hint={`Subida ${formatDate(v.createdAt)} por ${v.createdBy}`} />
        <Stat text icon="package" label="Tamaño" value={formatSize(v.size)} hint={<span title={v.sha256}>SHA-256 {v.sha256.slice(0, 12)}…</span>} />
      </div>
      {v.state === 'published' && missing.length > 0 && (
        <p>Faltan por actualizar ({missing.length}): {missing.map((id) => <a class="tag" href={clientHref(id)}>{id}</a>)}</p>
      )}

      <h2>Datos</h2>
      <form class="grid box" method="post" action={`${base}/details`}>
        <label>Notas</label><textarea name="notes" rows={4}>{v.notes}</textarea>
        <label>Opciones</label>
        <div class="actions">
          <label><input type="checkbox" name="isGlobal" checked={v.isGlobal} /> Versión <b>global</b></label>
          <label><input type="checkbox" name="mandatory" checked={v.mandatory} /> Obligatoria</label>
        </div>
        <span></span><div><button>Guardar datos</button></div>
      </form>

      <h2>Clientes que reciben esta versión</h2>
      <form method="post" action={`${base}/clients`} data-confirm-clients {...(v.state === 'published' ? { 'data-published': '' } : {})}>
        <ClientPicker clients={list} kinds={kinds} selected={v.clientIds} />
        <p style="margin-top:12px"><button class="primary">Guardar clientes</button></p>
      </form>
    </Layout>,
  )
})

versionsPages.post('/:id/state', async (c) => {
  const id = toObjectId(c.req.param('id'))
  const v = id ? await versions().findOne({ _id: id }) : null
  if (!v) return redirectWith(c, '/panel/versions', 'error', 'Versión no encontrada')
  const state = String((await c.req.parseBody()).state)
  const back = `/panel/versions/${v._id}`
  if (state !== 'published' && state !== 'retired') return redirectWith(c, back, 'error', 'Estado inválido')
  if (state === 'published' && v.clientIds.length === 0) {
    return redirectWith(c, back, 'error', 'Asigne al menos un cliente antes de publicar')
  }
  await versions().updateOne({ _id: v._id }, { $set: { state, ...(state === 'published' ? { publishedAt: new Date() } : {}) } })
  await audit(c.get('username'), state === 'published' ? 'version.publish' : 'version.retire', `${v.number} → ${v.clientIds.join(', ')}`)
  return redirectWith(c, back, 'ok', `Versión ${v.number} ${STATE_LABEL[state]}.`)
})

versionsPages.post('/:id/details', async (c) => {
  const id = toObjectId(c.req.param('id'))
  const v = id ? await versions().findOne({ _id: id }) : null
  if (!v) return redirectWith(c, '/panel/versions', 'error', 'Versión no encontrada')
  const form = await c.req.parseBody()
  const changes = {
    notes: String(form.notes ?? '').trim().slice(0, 4000),
    isGlobal: form.isGlobal === 'on',
    mandatory: form.mandatory === 'on',
  }
  await versions().updateOne({ _id: v._id }, { $set: changes })
  await audit(c.get('username'), 'version.details', `${v.number}: global=${changes.isGlobal}, obligatoria=${changes.mandatory}`)
  return redirectWith(c, `/panel/versions/${v._id}`, 'ok', 'Datos guardados.')
})

versionsPages.post('/:id/clients', async (c) => {
  const id = toObjectId(c.req.param('id'))
  const v = id ? await versions().findOne({ _id: id }) : null
  if (!v) return redirectWith(c, '/panel/versions', 'error', 'Versión no encontrada')
  const back = `/panel/versions/${v._id}`
  const form = await c.req.parseBody({ all: true })
  const raw = form.clientIds
  const clientIds = parseClientIds(Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [])
  if (v.state === 'published' && clientIds.length === 0) {
    return redirectWith(c, back, 'error', 'Una versión publicada debe tener al menos un cliente (o retírela)')
  }
  try {
    await validateTargets(v.number, clientIds, v._id)
  } catch (e) {
    return redirectWith(c, back, 'error', errorMessage(e))
  }
  await versions().updateOne({ _id: v._id }, { $set: { clientIds } })
  const added = clientIds.filter((x) => !v.clientIds.includes(x))
  const removed = v.clientIds.filter((x) => !clientIds.includes(x))
  await audit(c.get('username'), 'version.clients',
    `${v.number}: +[${added.join(', ')}] -[${removed.join(', ')}]`)
  return redirectWith(c, back, 'ok', `Clientes guardados (${clientIds.length}).`)
})

versionsPages.post('/:id/delete', async (c) => {
  const id = toObjectId(c.req.param('id'))
  const v = id ? await versions().findOne({ _id: id }) : null
  if (!v) return redirectWith(c, '/panel/versions', 'error', 'Versión no encontrada')
  // Una publicada solo se elimina con el botón "Retirar y eliminar" (retire=1), que pide confirmación aparte
  const retire = String((await c.req.parseBody()).retire ?? '') === '1'
  if (v.state === 'published' && !retire) {
    return redirectWith(c, `/panel/versions/${v._id}`, 'error', 'Retire la versión antes de eliminarla')
  }
  await versions().deleteOne({ _id: v._id })
  await deleteVersionFile(v.path)
  await audit(c.get('username'), v.state === 'published' ? 'version.retire+delete' : 'version.delete',
    `${v.number}${v.state === 'published' ? ` → ${v.clientIds.join(', ')}` : ''}`)
  return redirectWith(c, '/panel/versions', 'ok', `Versión ${v.number} eliminada.`)
})
