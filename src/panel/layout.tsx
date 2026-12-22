import { createHash } from 'node:crypto'
import type { Child } from 'hono/jsx'
import { syncSettings } from '../lib/components.js'
import { clientRequests, clients, type Client } from '../lib/db.js'
import type { ClientVersionKind } from '../lib/releases.js'
import { isFailing } from '../lib/syncHealth.js'
import { PANEL_SCRIPT } from './script.js'
import { STYLESHEET } from './styles.js'
import { FilterBar, Icon, type IconName } from './ui.js'

export { PANEL_SCRIPT, STYLESHEET }
export { formatDate, formatSize } from './ui.js'

/** Cambia sola con el contenido: el navegador guarda los archivos una hora y no hay que subir un ?v= a mano. */
const ASSETS = createHash('sha256').update(STYLESHEET).update(PANEL_SCRIPT).digest('hex').slice(0, 10)

const MENU: { group: string; items: [href: string, label: string, icon: IconName][] }[] = [
  { group: '', items: [['/panel/home', 'Inicio', 'home']] },
  { group: 'Clientes', items: [['/panel/clients', 'Clientes', 'users'], ['/panel/components', 'Sincronización', 'sync'], ['/panel/ai', 'IA', 'sparkles']] },
  { group: 'Distribución', items: [['/panel/versions', 'Versiones', 'package'], ['/panel/global', 'Historial global', 'history'], ['/panel/launcher', 'Launcher', 'rocket']] },
  { group: 'Registro', items: [['/panel/reports', 'Reportes', 'report'], ['/panel/audit', 'Auditoría', 'shield']] },
  { group: 'Ajustes', items: [['/panel/tokens', 'Tokens', 'key'], ['/panel/support-devices', 'Dispositivos de soporte', 'phone'], ['/panel/account', 'Cuenta', 'user']] },
]

/** Menú lateral: avisa cuántos clientes hay por aprobar o con la sincronización fallando y salta a cualquier cliente. */
async function Sidebar(props: { username: string; active?: string }) {
  const [list, requests] = await Promise.all([
    clients().find({}, { projection: { clientId: 1, name: 1, active: 1, syncService: 1 } }).sort({ clientId: 1 }).toArray(),
    clientRequests().countDocuments(),
  ])
  const failing = list.filter((cl) => cl.active && isFailing(syncSettings(cl))).length
  const counts: Record<string, [n: number, title: string, tone: string]> = {
    '/panel/clients': [requests, `${requests} por aprobar`, 'warn'],
    '/panel/components': [failing, `${failing} con error`, ''],
  }
  return (
    <aside class="side">
      <div class="brand"><a href="/panel/home"><i>UPK</i>UPK Server</a>
        <form method="post" action="/panel/logout"><button>Salir</button></form></div>
      <form class="jump" method="get" action="/panel/find">
        <Icon name="search" />
        <input name="q" list="client-list" placeholder="Ir a un cliente…" aria-label="Ir a un cliente" autocomplete="off" />
        <datalist id="client-list">{list.map((cl) => <option value={cl.clientId}>{cl.name}</option>)}</datalist>
      </form>
      <nav>
        {MENU.map((g) => (
          <>
            {g.group && <div class="group">{g.group}</div>}
            {g.items.map(([href, label, icon]) => {
              const [n, title, tone] = counts[href] ?? [0, '', '']
              return (
                <a href={href} class={props.active === href ? 'active' : ''} aria-current={props.active === href ? 'page' : undefined}>
                  <Icon name={icon} /><span class="label">{label}</span>{n > 0 && <span class={`count ${tone}`} title={title}>{n}</span>}</a>
              )
            })}
          </>
        ))}
      </nav>
      <div class="side-foot">
        <span title={props.username}>{props.username}</span>
        <form class="inline" method="post" action="/panel/logout"><button>Salir</button></form>
      </div>
    </aside>
  )
}

export function Layout(props: {
  title: string
  username?: string
  active?: string
  ok?: string
  error?: string
  children?: Child
}) {
  const body = (
    <>
      {props.ok && <div class="msg ok" role="status">{props.ok}</div>}
      {props.error && <div class="msg err" role="alert">{props.error}</div>}
      {props.children}
    </>
  )
  return (
    <html lang="es">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>{props.title} · UPK Server</title>
        <link rel="stylesheet" href={`/panel/style.css?v=${ASSETS}`} />
        <script src={`/panel/panel.js?v=${ASSETS}`} defer></script>
      </head>
      <body>
        {props.username ? (
          <div class="shell">
            <Sidebar username={props.username} active={props.active} />
            <div class="content"><main>{body}</main></div>
          </div>
        ) : (
          <main class="center"><div style="width:100%;max-width:380px">{body}</div></main>
        )}
      </body>
    </html>
  )
}

const KIND_LABEL: Record<ClientVersionKind, string> = { global: 'global', custom: 'personalizada', unknown: 'sin registrar' }

export function KindTag(props: { kind: ClientVersionKind }) {
  return <span class={`tag ${props.kind}`}>{KIND_LABEL[props.kind]}</span>
}

/**
 * Lista de clientes con casillas para elegir a quién se asigna una versión. Muestra la versión
 * que tiene cada uno y si es global o personalizada, para no pisar versiones específicas por error.
 * Por defecto no hay nada marcado.
 */
export function ClientPicker(props: { clients: Client[]; kinds: Map<string, ClientVersionKind>; selected: string[] }) {
  return (
    <div data-picker>
      <div class="actions" style="margin-bottom:6px">
        <button type="button" data-select="global">Marcar los que están en versión global</button>
        <button type="button" data-select="all">Marcar todos</button>
        <button type="button" data-select="none">Desmarcar todos</button>
        <span class="muted" data-count></span>
      </div>
      <FilterBar table="#client-picker" placeholder="Buscar cliente" />
      <div class="picker">
        <table id="client-picker">
          <thead><tr><th></th><th>Cliente</th><th>Nombre</th><th>Versión actual</th><th>Tipo</th></tr></thead>
          <tbody>
            {props.clients.length === 0 && (
              <tr><td colspan={5} class="muted">No hay clientes. Agréguelos en Clientes.</td></tr>
            )}
            {props.clients.map((c) => {
              const kind = props.kinds.get(c.clientId) ?? 'unknown'
              return (
                <tr>
                  <td><input type="checkbox" name="clientIds" value={c.clientId} id={`cl-${c.clientId}`}
                    data-kind={kind} checked={props.selected.includes(c.clientId)} /></td>
                  <td><label for={`cl-${c.clientId}`}><b>{c.clientId}</b></label></td>
                  <td>{c.name}{!c.active && <span class="tag inactive">inactivo</span>}</td>
                  <td>{c.lastVersion ?? '—'}</td>
                  <td><KindTag kind={kind} /></td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
