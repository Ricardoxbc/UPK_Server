import { syncSettings } from '../lib/components.js'
import { backupState } from '../lib/backups.js'
import type { Client, Owner } from '../lib/db.js'
import { HEALTH_LABEL, healthLevel, needsAttention } from '../lib/syncHealth.js'
import { Avatar } from './ui.js'

/** Direcciones de las páginas de un cliente. */
export const clientHref = (clientId: string) => `/panel/clients/${encodeURIComponent(clientId)}`
export const machinesHref = (clientId: string) => `${clientHref(clientId)}/machines`
/** Navegadores que usan UPK Web con este cliente. */
export const webDevicesHref = (clientId: string) => `${clientHref(clientId)}/web`
export const catalogHref = (clientId: string) => `${clientHref(clientId)}/catalog`
export const backupHref = (clientId: string) => `${clientHref(clientId)}/backup`
export const syncHref = (clientId: string) => `/panel/components/clients/${encodeURIComponent(clientId)}`
export const aiHref = (clientId: string) => `/panel/ai/clients/${encodeURIComponent(clientId)}`

/** Nombre para mostrar: el de la empresa o, si no tiene, el identificador. */
export const clientLabel = (cl: Pick<Client, 'clientId' | 'name'>) => cl.name || cl.clientId

export type ClientTab = 'summary' | 'sync' | 'backup' | 'machines' | 'web' | 'catalog' | 'ai'

/** Encabezado común de todas las páginas de un cliente: quién es y las pestañas para pasar de una a otra. */
export function ClientHeader(props: { cl: Client; tab: ClientTab; owner?: Owner | null }) {
  const { cl } = props
  const sync = syncSettings(cl)
  const health = healthLevel(sync).level
  const syncDot = !needsAttention(sync) ? null : health === 'stale' ? 'warn' : ''
  const backup = backupState(cl)
  const tabs: [ClientTab, string, string, string | null, string?][] = [
    ['summary', 'Resumen', clientHref(cl.clientId), null],
    ['sync', 'Sincronización', syncHref(cl.clientId), syncDot, HEALTH_LABEL[health]],
    ['backup', 'Respaldo', backupHref(cl.clientId), backup.attention ? '' : null, backup.label],
    ['machines', 'Equipos', machinesHref(cl.clientId), null],
    ['web', 'UPK Web', webDevicesHref(cl.clientId), null],
    ['catalog', 'Catálogo', catalogHref(cl.clientId), cl.catalog?.suspendedReason ? '' : null, 'suspendido'],
    ['ai', 'IA', aiHref(cl.clientId), null],
  ]
  return (
    <>
      <p class="crumbs"><a href="/panel/clients">Clientes</a>
        {props.owner && <> › <a href={`/panel/owners/${props.owner._id!.toHexString()}`}>{props.owner.name}</a></>} › {clientLabel(cl)}</p>
      <div class="head" style="margin-bottom:12px">
        <div class="who"><Avatar name={clientLabel(cl)} big />
          <div><h1>{clientLabel(cl)} {!cl.active && <span class="tag inactive">inactivo</span>}</h1><small>{cl.clientId}</small></div></div>
      </div>
      <nav class="ctabs" aria-label="Páginas del cliente">
        {tabs.map(([id, label, href, dot, title]) => (
          <a href={href} class={id === props.tab ? 'active' : ''} aria-current={id === props.tab ? 'page' : undefined}>
            {label}{dot !== null && <span class={`d ${dot}`} title={title} role="img" aria-label={title}></span>}</a>
        ))}
      </nav>
    </>
  )
}
