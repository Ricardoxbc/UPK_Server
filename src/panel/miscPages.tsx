import { Hono, type Context } from 'hono'
import { generateToken, hashToken } from '../lib/auth.js'
import { apiTokens, audit, auditLog, clients, reports, versions, REPORT_RESULTS } from '../lib/db.js'
import { compareVersions } from '../lib/version.js'
import { AUDIT_AREA, AUDIT_LABEL, RESULT_LABEL } from './labels.js'
import { Layout, formatDate } from './layout.js'
import { clientHref } from './clientHeader.js'
import { Ago, FilterBar, Meter, PageHead, formatDay, formatInt, formatTime } from './ui.js'
import { query, redirectWith, toObjectId, type PanelEnv } from './helpers.js'

export const miscPages = new Hono<PanelEnv>()

// ---------- Historial de versiones globales ----------
miscPages.get('/global', async (c) => {
  const list = (await versions().find({ isGlobal: true }).toArray())
    .sort((a, b) => compareVersions(b.number, a.number) || b.createdAt.getTime() - a.createdAt.getTime())
  const installed = await clients().aggregate<{ _id: string; ids: string[] }>([
    { $match: { active: true } }, { $group: { _id: '$lastVersion', ids: { $push: '$clientId' } } },
  ]).toArray()
  const byVersion = new Map(installed.map((x) => [x._id, x.ids]))
  return c.html(
    <Layout title="Historial global" username={c.get('username')} active="/panel/global">
      <PageHead title="Historial de versiones globales" sub="Versiones generales de la app (marcadas como «global»), de la más nueva a la más antigua." />
      <table class="stack">
        <thead><tr><th>Versión</th><th>Notas</th><th>Estado</th><th>Ya la tienen</th><th>Subida</th></tr></thead>
        <tbody>
          {list.length === 0 && <tr><td colspan={5} class="empty">Aún no hay versiones globales.</td></tr>}
          {list.map((v, i) => {
            const have = (byVersion.get(v.number) ?? []).filter((id) => v.clientIds.includes(id))
            return (
              <tr data-href={`/panel/versions/${v._id}`}>
                <td><a href={`/panel/versions/${v._id}`}><b>{v.number}</b></a> {i === 0 && <span class="tag global">última global</span>}</td>
                <td class="muted">{v.notes.split('\n')[0].slice(0, 90)}</td>
                <td><span class={`tag ${v.state}`}>{v.state === 'published' ? 'publicada' : v.state === 'draft' ? 'borrador' : 'retirada'}</span></td>
                <td title={have.join(', ')}>{v.clientIds.length === 0 ? <span class="muted">sin asignar</span> : (
                  <div class="metercell"><span>{have.length} de {v.clientIds.length}</span>
                    <Meter value={have.length} max={v.clientIds.length} label={`${have.length} de ${v.clientIds.length} clientes`} /></div>)}</td>
                <td><Ago d={v.createdAt} /></td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </Layout>,
  )
})

// ---------- Reportes ----------
miscPages.get('/reports', async (c) => {
  const clientId = query(c, 'clientId')
  const result = REPORT_RESULTS.find((r) => r === query(c, 'result'))
  const base: Record<string, string> = clientId ? { clientId } : {}
  const [list, counted, registered] = await Promise.all([
    reports().find(result ? { ...base, result } : base).sort({ createdAt: -1 }).limit(300).toArray(),
    reports().aggregate<{ _id: string; n: number }>([{ $match: base }, { $group: { _id: '$result', n: { $sum: 1 } } }]).toArray(),
    clients().find({}, { projection: { clientId: 1, name: 1 } }).sort({ clientId: 1 }).toArray(),
  ])
  const counts = new Map(counted.map((x) => [x._id, x.n]))
  const total = counted.reduce((n, x) => n + x.n, 0)
  const names = new Map(registered.map((x) => [x.clientId, x.name || x.clientId]))
  const link = (r?: string) => {
    const p = new URLSearchParams({ ...base, ...(r ? { result: r } : {}) }).toString()
    return `/panel/reports${p ? `?${p}` : ''}`
  }
  return c.html(
    <Layout title="Reportes" username={c.get('username')} active="/panel/reports">
      <PageHead title="Reportes de actualización" sub="Qué pasó en cada equipo al actualizar la app o el Launcher. Se guardan 180 días; se muestran los últimos 300." />
      <div class="toolbar">
        <form method="get" class="actions">
          {result && <input type="hidden" name="result" value={result} />}
          <select name="clientId" aria-label="Cliente" onchange="this.form.submit()"><option value="">Todos los clientes</option>
            {registered.map((x) => <option value={x.clientId} selected={x.clientId === clientId}>{x.name || x.clientId}</option>)}</select>
          <noscript><button>Filtrar</button></noscript>
        </form>
        <a class={`chip${result ? '' : ' active'}`} href={link()}>Todos <span class="n">{formatInt(total)}</span></a>
        {REPORT_RESULTS.filter((r) => counts.has(r) || r === result).map((r) => (
          <a class={`chip${r === result ? ' active' : ''}`} href={link(r)}>{RESULT_LABEL[r].replace(/^./, (x) => x.toUpperCase())} <span class="n">{formatInt(counts.get(r) ?? 0)}</span></a>
        ))}
      </div>
      <table class="stack">
        <thead><tr><th>Cliente</th><th>Resultado</th><th>Versión</th><th>Detalle</th><th>Hora</th></tr></thead>
        <tbody>
          {list.length === 0 && <tr><td colspan={5} class="empty">Sin reportes.</td></tr>}
          {list.map((r, i) => {
            const day = formatDay(r.createdAt)
            return (
              <>
                {(i === 0 || formatDay(list[i - 1].createdAt) !== day) && <tr class="day"><td colspan={5}>{day}</td></tr>}
                <tr>
                  <td><a class="name" href={clientHref(r.clientId)}>{names.get(r.clientId) ?? r.clientId}</a><span class="sub">{r.machine}</span></td>
                  <td><span class={`tag ${r.result}`}>{RESULT_LABEL[r.result] ?? r.result}</span></td>
                  <td>{r.fromVersion} → <b>{r.toVersion}</b> {r.component === 'launcher' && <span class="tag global">Launcher</span>}</td>
                  <td class="muted">{r.detail || '—'}</td>
                  <td class="muted nowrap">{formatTime(r.createdAt)}</td>
                </tr>
              </>
            )
          })}
        </tbody>
      </table>
    </Layout>,
  )
})

// ---------- Auditoría ----------
miscPages.get('/audit', async (c) => {
  const list = await auditLog().find().sort({ createdAt: -1 }).limit(300).toArray()
  const area = (action: string) => action.split('.')[0]
  const areaLabel = (action: string) => AUDIT_AREA[area(action)] ?? area(action)
  const areas = new Map<string, number>()
  for (const a of list) areas.set(areaLabel(a.action), (areas.get(areaLabel(a.action)) ?? 0) + 1)
  const flag = (label: string) => label.replace(/\s+/g, '-')
  return c.html(
    <Layout title="Auditoría" username={c.get('username')} active="/panel/audit">
      <PageHead title="Auditoría" sub="Quién hizo qué en el panel. Se muestran los últimos 300 cambios." />
      <FilterBar table="#audit" placeholder="Buscar acción, cliente o usuario"
        flags={[['', 'Todo', list.length], ...[...areas.entries()].sort((a, b) => b[1] - a[1]).map(([label, n]): [string, string, number] => [flag(label), label, n])]} />
      <table id="audit" class="stack">
        <thead><tr><th>Acción</th><th>Detalle</th><th>Usuario</th><th>Fecha</th></tr></thead>
        <tbody>
          {list.length === 0 && <tr data-static><td colspan={4} class="empty">Sin registros.</td></tr>}
          {list.map((a) => (
            <tr data-flags={flag(areaLabel(a.action))} data-search={a.action}>
              <td><b title={a.action}>{AUDIT_LABEL[a.action] ?? a.action}</b><span class="sub">{areaLabel(a.action)}</span></td>
              <td class="muted" style="overflow-wrap:anywhere">{a.detail || '—'}</td><td>{a.username}</td><td><Ago d={a.createdAt} /></td></tr>
          ))}
        </tbody>
      </table>
    </Layout>,
  )
})

// ---------- Tokens de publicación ----------
async function tokensPage(c: Context<PanelEnv>, created?: { name: string; token: string }) {
  const list = await apiTokens().find().sort({ createdAt: -1 }).toArray()
  return c.html(
    <Layout title="Tokens" username={c.get('username')} active="/panel/tokens" ok={query(c, 'ok')} error={query(c, 'error')}>
      <PageHead title="Tokens de publicación" sub={<>Los usa <code>Firmador publicar</code> (variable <code>UPK_TOKEN</code>). Trátelos como contraseñas.</>} />
      {created && (
        <div class="box" style="margin-bottom:14px">
          <b>Token "{created.name}" creado.</b> Cópielo ahora: no se volverá a mostrar.
          <pre style="margin-top:8px"><code>{created.token}</code></pre>
        </div>
      )}
      <table class="stack">
        <thead><tr><th>Nombre</th><th>Creado</th><th>Último uso</th><th>Estado</th><th></th></tr></thead>
        <tbody>
          {list.map((t) => (
            <tr>
              <td><b>{t.name}</b></td><td>{formatDate(t.createdAt)}<span class="sub">por {t.createdBy}</span></td><td><Ago d={t.lastUsedAt} none="nunca" /></td>
              <td>{t.revoked ? <span class="tag retired">revocado</span> : <span class="tag published">activo</span>}</td>
              <td class="end">{!t.revoked && (
                <form class="inline" method="post" action={`/panel/tokens/${t._id}/revoke`} onsubmit="return confirm('¿Revocar este token?')">
                  <button class="danger">Revocar</button>
                </form>)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <form method="post" action="/panel/tokens" class="actions box">
        <input name="name" placeholder="Nombre (ej.: PC de desarrollo)" required size={30} />
        <button class="primary">Crear token</button>
      </form>
    </Layout>,
  )
}

miscPages.get('/tokens', (c) => tokensPage(c))

miscPages.post('/tokens', async (c) => {
  const name = String((await c.req.parseBody()).name ?? '').trim().slice(0, 60)
  if (!name) return redirectWith(c, '/panel/tokens', 'error', 'Indique un nombre')
  const token = generateToken()
  await apiTokens().insertOne({
    name, hash: hashToken(token), createdAt: new Date(), createdBy: c.get('username'), revoked: false, lastUsedAt: null,
  })
  await audit(c.get('username'), 'token.create', name)
  return tokensPage(c, { name, token })
})

miscPages.post('/tokens/:id/revoke', async (c) => {
  const id = toObjectId(c.req.param('id'))
  if (!id) return c.text('Id inválido', 400)
  const token = await apiTokens().findOneAndUpdate({ _id: id }, { $set: { revoked: true } })
  if (token) await audit(c.get('username'), 'token.revoke', token.name)
  return redirectWith(c, '/panel/tokens', 'ok', 'Token revocado.')
})
