import { Hono } from 'hono'
import { aiMonthly, currentMonth, getAiSettings } from '../lib/ai.js'
import { backupState } from '../lib/backups.js'
import { serverBackupStatus, serverBackupSummary } from '../lib/serverBackup.js'
import { syncSettings } from '../lib/components.js'
import { auditLog, clientRequests, clients, identifications, reports, versions, type Client } from '../lib/db.js'
import { currentLauncher } from '../lib/launcher.js'
import { fileStatus } from '../lib/storage.js'
import { healthLevel, healthProblem, isFailing, lastSignal, needsAttention } from '../lib/syncHealth.js'
import { compareVersions } from '../lib/version.js'
import { aiHref, backupHref, catalogHref, clientHref, clientLabel, machinesHref, syncHref, webDevicesHref } from './clientHeader.js'
import { hasPendingVersion, loadClientStats } from './clientsPages.js'
import { query, redirectWith, type PanelEnv } from './helpers.js'
import { AUDIT_LABEL } from './labels.js'
import { Layout } from './layout.js'
import { HealthState } from './syncHealthView.js'
import {
  Ago, Avatar, BarList, FilterBar, Icon, PageHead, Stat, State, formatInt, formatUsd, plural, type IconName,
} from './ui.js'

/** Inicio: qué necesita atención hoy y el estado de cada cliente en una sola tabla. */
export const homePage = new Hono<PanelEnv>()

const DAY_MS = 86_400_000
interface Issue {
  tone: 'err' | 'warn'
  icon: IconName
  title: string
  detail: string
  href: string
  action: string
}

/** Problemas de un cliente, del más grave al menos. */
function clientIssues(cl: Client, servers: number): Issue[] {
  const issues: Issue[] = []
  const name = clientLabel(cl)
  const s = syncSettings(cl)
  if (s.enabled) {
    const { level, reason } = healthLevel(s)
    const href = syncHref(cl.clientId)
    if (isFailing(s)) {
      issues.push({ tone: 'err', icon: 'sync', title: `${name}: la sincronización falla`, detail: healthProblem(s.health!) ?? reason, href, action: 'Ver error' })
    } else if (level === 'offline' && needsAttention(s)) {
      const days = Math.floor((Date.now() - lastSignal(s)) / DAY_MS)
      issues.push({ tone: 'err', icon: 'monitor', title: lastSignal(s) ? `${name}: sin contacto hace ${plural(days, 'día')}` : `${name}: nunca tuvo contacto`, detail: 'El servicio está detenido, el equipo apagado o sin internet.', href, action: 'Ver estado' })
    } else if (level === 'stale') {
      issues.push({ tone: 'warn', icon: 'clock', title: `${name}: sin copiar datos`, detail: reason, href, action: 'Ver estado' })
    }
    if (!s.env.UPK_MONGODB_URI) {
      issues.push({ tone: 'warn', icon: 'sync', title: `${name}: falta la URI de MongoDB`, detail: 'La sincronización está activa sin destino guardado.', href: `${href}#configuracion`, action: 'Configurar' })
    }
  }
  if (s.lastRejected && (!s.boundAt || s.lastRejected.at > s.boundAt)) {
    issues.push({
      tone: 'warn', icon: 'shield', title: `${name}: otro equipo intentó sincronizar`,
      detail: `${s.lastRejected.machine} consultó con otra clave y fue rechazado.`, href: `${syncHref(cl.clientId)}#mantenimiento`, action: 'Revisar',
    })
  }
  const backup = backupState(cl)
  if (backup.attention) {
    issues.push({ tone: 'err', icon: 'shield', title: `${name}: respaldo ${backup.label}`, detail: backup.detail, href: backupHref(cl.clientId), action: 'Ver respaldo' })
  }
  if (servers > 1) {
    issues.push({ tone: 'warn', icon: 'monitor', title: `${name}: ${servers} equipos en modo servidor`, detail: 'Lo normal es uno: puede ser una copia del Launcher en otra PC.', href: machinesHref(cl.clientId), action: 'Ver equipos' })
  }
  return issues
}

homePage.get('/home', async (c) => {
  const month = currentMonth()
  const weekAgo = new Date(Date.now() - 7 * DAY_MS)
  const [all, requests, rejected, failedUpdates, published, launcher, ai, monthly, activity] = await Promise.all([
    clients().find().sort({ name: 1, clientId: 1 }).toArray(),
    clientRequests().find().sort({ lastSeenAt: -1 }).toArray(),
    identifications().countDocuments({ result: { $ne: 'ok' }, createdAt: { $gte: weekAgo } }),
    reports().find({ result: { $in: ['failed', 'reverted'] }, component: { $ne: 'launcher' }, createdAt: { $gte: weekAgo } }).sort({ createdAt: -1 }).toArray(),
    versions().find({ state: 'published' }, { projection: { number: 1, path: 1, size: 1 } }).toArray(),
    currentLauncher(),
    getAiSettings(),
    aiMonthly().find({ month }).toArray(),
    auditLog().find().sort({ createdAt: -1 }).limit(8).toArray(),
  ])
  const list = all.filter((cl) => cl.active)
  const stats = await loadClientStats(all)
  const cost = monthly.find((m) => m.clientId === '*')?.costUsd ?? 0
  const credits = new Map(monthly.map((m) => [m.clientId, m.credits]))

  // ---------- Lo que necesita atención ----------
  const issues: Issue[] = []
  if (requests.length > 0) {
    issues.push({
      tone: 'warn', icon: 'users', title: requests.length === 1 ? 'Un cliente por aprobar' : `${requests.length} clientes por aprobar`,
      detail: requests.slice(0, 5).map((r) => r.clientId).join(', '), href: '/panel/clients#por-aprobar', action: 'Revisar',
    })
  }
  const serverBackup = serverBackupSummary(await serverBackupStatus())
  if (serverBackup.attention) {
    issues.push({ tone: serverBackup.tone === 'err' ? 'err' : 'warn', icon: 'shield', title: `Respaldo del servidor ${serverBackup.label}`, detail: serverBackup.detail, href: '/panel/components#respaldos', action: 'Ver respaldo' })
  }
  for (const v of published) {
    const status = await fileStatus(v.path, v.size)
    if (status !== 'ok') issues.push({ tone: 'err', icon: 'package', title: `Versión ${v.number}: ${status === 'missing' ? 'falta el archivo' : 'archivo dañado'}`, detail: 'Sus clientes no pueden descargarla. Vuelva a subirla.', href: `/panel/versions/${v._id}`, action: 'Ver versión' })
  }
  if (launcher?.path && (await fileStatus(launcher.path, launcher.size)) !== 'ok') {
    issues.push({ tone: 'err', icon: 'rocket', title: `Launcher ${launcher.number}: falta el archivo o está dañado`, detail: 'Vuelva a subirlo con un número mayor.', href: '/panel/launcher', action: 'Ver Launcher' })
  }
  for (const cl of list) issues.push(...clientIssues(cl, stats.machines.get(cl.clientId)?.servers ?? 0))
  // Actualizaciones fallidas cuyo cliente sigue sin esa versión (si después se instaló, ya no importa)
  const seen = new Set<string>()
  for (const r of failedUpdates) {
    const cl = list.find((x) => x.clientId === r.clientId)
    if (!cl || seen.has(r.clientId) || compareVersions(cl.lastVersion, r.toVersion) >= 0) continue
    seen.add(r.clientId)
    issues.push({ tone: 'warn', icon: 'package', title: `${clientLabel(cl)}: no pudo instalar la ${r.toVersion}`, detail: r.detail || `Sigue en la ${cl.lastVersion ?? '?'}.`, href: `/panel/reports?clientId=${encodeURIComponent(r.clientId)}`, action: 'Ver reportes' })
  }
  if (rejected > 0) {
    issues.push({ tone: 'warn', icon: 'key', title: plural(rejected, 'identificación rechazada', 'identificaciones rechazadas'), detail: 'Alguien escribió un ID ajeno o equivocado en los últimos 7 días.', href: '/panel/clients#identificaciones', action: 'Revisar' })
  }
  if (ai?.enabled && ai.monthlyBudgetUsd > 0 && cost >= ai.monthlyBudgetUsd * 0.8) {
    const reached = cost >= ai.monthlyBudgetUsd
    issues.push({ tone: reached ? 'err' : 'warn', icon: 'sparkles', title: reached ? 'IA detenida: se alcanzó el tope del mes' : 'El gasto de IA pasó el 80 % del tope', detail: `${formatUsd(cost)} de ${formatUsd(ai.monthlyBudgetUsd)}`, href: '/panel/ai', action: 'Ver IA' })
  }
  issues.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === 'err' ? -1 : 1))

  // ---------- Cifras ----------
  const pending = list.filter((cl) => hasPendingVersion(cl, stats)).length
  const synced = list.filter((cl) => syncSettings(cl).enabled)
  const healthy = synced.filter((cl) => healthLevel(syncSettings(cl)).level === 'ok').length
  const syncIssues = synced.filter((cl) => needsAttention(syncSettings(cl))).length
  const offline = synced.filter((cl) => healthLevel(syncSettings(cl)).level === 'offline' && !needsAttention(syncSettings(cl))).length
  const contacted = list.filter((cl) => cl.lastSeenAt && Date.now() - cl.lastSeenAt.getTime() < DAY_MS).length
  const byVersion = new Map<string, string[]>()
  for (const cl of list) {
    const v = cl.lastVersion ?? 'Sin instalar'
    byVersion.set(v, [...(byVersion.get(v) ?? []), clientLabel(cl)])
  }
  const versionRows = [...byVersion.entries()].sort((a, b) => (a[0] === 'Sin instalar' ? 1 : b[0] === 'Sin instalar' ? -1 : compareVersions(b[0], a[0])))
  const problemIds = new Set(list.filter((cl) => clientIssues(cl, stats.machines.get(cl.clientId)?.servers ?? 0).length > 0).map((cl) => cl.clientId))

  return c.html(
    <Layout title="Inicio" username={c.get('username')} active="/panel/home" ok={query(c, 'ok')} error={query(c, 'error')}>
      <PageHead title="Inicio" sub="Lo que necesita atención y el estado de cada cliente.">
        <a class="btn" href="/panel/clients#agregar"><Icon name="plus" />Agregar cliente</a>
        <a class="btn primary" href="/panel/versions/new"><Icon name="package" />Subir versión</a>
      </PageHead>

      <div class="stats">
        <Stat icon="users" label="Clientes activos" href="/panel/clients" value={formatInt(list.length)} hint={`${formatInt(contacted)} con contacto en 24 horas`} />
        <Stat icon="package" label="Con la última versión" href="/panel/clients" value={<>{list.length - pending} <small>de {list.length}</small></>}
          meter={{ value: list.length - pending, max: list.length }} hint={pending > 0 ? `${pending} por actualizar` : 'Todos al día'} />
        <Stat icon="sync" label="Sincronizan bien" href="/panel/components" value={<>{healthy} <small>de {synced.length}</small></>}
          meter={{ value: healthy, max: synced.length }} hint={[syncIssues > 0 && `${syncIssues} con problemas`, offline > 0 && `${offline} sin contacto ahora`].filter(Boolean).join(' · ') || 'Todas en orden'} />
        <Stat icon="sparkles" label="Gasto de IA del mes" href="/panel/ai" value={formatUsd(cost)}
          meter={ai && ai.monthlyBudgetUsd > 0 ? { value: cost, max: ai.monthlyBudgetUsd, tone: cost >= ai.monthlyBudgetUsd ? 'err' : cost >= ai.monthlyBudgetUsd * 0.8 ? 'warn' : undefined } : undefined}
          hint={ai ? `Tope: ${formatUsd(ai.monthlyBudgetUsd)}` : 'Sin configurar'} />
      </div>

      <h2>Necesita atención {issues.length > 0 && <span class="tag">{issues.length}</span>}</h2>
      {issues.length === 0
        ? <div class="box allgood"><span class="mark"><Icon name="check" /></span><div><b>Todo en orden</b><div class="muted">Ningún cliente con problemas ni solicitudes pendientes.</div></div></div>
        : (
          <ul class="issues">
            {issues.map((i) => (
              <li class={i.tone}><span class="mark"><Icon name={i.icon} /></span>
                <div class="txt"><b>{i.title}</b><div>{i.detail.slice(0, 220)}</div></div>
                <a class="btn" href={i.href}>{i.action}</a></li>
            ))}
          </ul>
        )}

      <h2>Estado de los clientes</h2>
      <FilterBar table="#overview" placeholder="Buscar cliente"
        flags={[['', 'Todos', list.length], ['problem', 'Con problemas', problemIds.size], ['pending', 'Por actualizar', pending]]} />
      <table id="overview" class="stack">
        <thead><tr><th>Cliente</th><th>Versión</th><th>Sincronización</th><th>UPK Web</th><th>Catálogo</th><th>IA</th><th>Contacto</th></tr></thead>
        <tbody>
          {list.length === 0 && <tr data-static><td colspan={7} class="empty">Sin clientes activos.</td></tr>}
          {list.map((cl) => {
            const s = syncSettings(cl)
            const behind = hasPendingVersion(cl, stats)
            return (
              <tr data-href={clientHref(cl.clientId)} data-flags={`${problemIds.has(cl.clientId) ? 'problem ' : ''}${behind ? 'pending' : ''}`}>
                <td><div class="who"><Avatar name={clientLabel(cl)} /><div><a class="name" href={clientHref(cl.clientId)}>{clientLabel(cl)}</a><small>{cl.clientId}</small></div></div></td>
                <td>{!cl.lastVersion ? <State tone="off">sin instalar</State>
                  : behind ? <><State tone="warn">{cl.lastVersion}</State><span class="sub">falta la {stats.offered.get(cl.clientId)}</span></>
                    : <State tone="ok">{cl.lastVersion}</State>}</td>
                <td>{s.enabled ? <HealthState s={s} /> : <State tone="off">no usa</State>}</td>
                <td><a href={webDevicesHref(cl.clientId)} class="plain">{cl.webAccess === true ? <State tone="ok">sí</State> : <State tone="off">no</State>}</a></td>
                <td><a href={catalogHref(cl.clientId)} class="plain">{cl.catalog?.suspendedReason ? <State tone="err">suspendido</State> : cl.catalog?.allowed ? <State tone="ok">sí</State> : <State tone="off">no</State>}</a></td>
                <td><a href={aiHref(cl.clientId)} class="plain">{cl.ai?.enabled
                  ? <State tone={(credits.get(cl.clientId) ?? 0) > cl.ai.monthlyCredits ? 'warn' : 'ok'} title="Créditos usados este mes">{formatInt(credits.get(cl.clientId) ?? 0)} / {formatInt(cl.ai.monthlyCredits)}</State>
                  : <State tone="off">no</State>}</a></td>
                <td><Ago d={cl.lastSeenAt} none="nunca" /></td>
              </tr>
            )
          })}
        </tbody>
      </table>

      <div class="cols" style="margin-top:28px">
        <div><h2>Versiones instaladas</h2>
          <div class="box">
            {versionRows.length === 0 ? <p class="muted">Sin datos.</p>
              : <BarList items={versionRows.map(([v, names]) => ({ label: v, value: names.length, dim: v === 'Sin instalar', title: names.join(', ') }))} />}
            <p class="muted small" style="margin-top:10px">Clientes activos por versión. Pase el cursor por una barra para ver cuáles.</p>
          </div></div>
        <div><h2>Actividad reciente <a class="small" href="/panel/audit">ver todo</a></h2>
          <div class="box"><ul class="feed">
            {activity.length === 0 && <li class="muted">Sin actividad.</li>}
            {activity.map((a) => (
              <li><div>{AUDIT_LABEL[a.action] ?? a.action}<div class="muted">{a.detail.slice(0, 90)}</div></div><span class="muted"><Ago d={a.createdAt} /></span></li>
            ))}
          </ul></div></div>
      </div>
    </Layout>,
  )
})

/** «Ir a un cliente» del menú: con el ID exacto abre su ficha; si no, la lista ya filtrada. */
homePage.get('/find', async (c) => {
  const q = (query(c, 'q') ?? '').trim().slice(0, 100)
  if (!q) return c.redirect('/panel/clients')
  const matches = await clients().find({}, { projection: { clientId: 1, name: 1 } }).toArray()
  const same = (a: string) => a.toLowerCase() === q.toLowerCase()
  const exact = matches.find((x) => same(x.clientId)) ?? matches.find((x) => same(x.name))
  if (exact) return c.redirect(clientHref(exact.clientId))
  const near = matches.filter((x) => `${x.clientId} ${x.name}`.toLowerCase().includes(q.toLowerCase()))
  if (near.length === 1) return c.redirect(clientHref(near[0].clientId))
  if (near.length === 0) return redirectWith(c, '/panel/clients', 'error', `Ningún cliente coincide con «${q}»`)
  return c.redirect(`/panel/clients?q=${encodeURIComponent(q)}`)
})
