import { apiAddress, hostOf } from '../lib/apiAddress.js'
import type { Client, ClientMachine } from '../lib/db.js'
import { compareVersions } from '../lib/version.js'
import { Ago, Help, State } from './ui.js'

/** Desde esta versión el Launcher prueba la dirección antes de guardarla y vuelve a la anterior si deja de responder. */
const SAFE_LAUNCHER = '1.4.0'

type Address = Awaited<ReturnType<typeof apiAddress>>

/** Pestaña «Dirección» de la página Launcher: dominio propio y qué clientes lo usan. */
export function ApiAddressPanel(props: { address: Address; currentHost: string; clients: Client[]; machines: ClientMachine[] }) {
  const { address } = props
  const host = address ? hostOf(address.url) : null
  return (
    <>
      <h2>Dominio propio</h2>
      <p class="muted">Los equipos buscan este servidor en <code>{address ? hostOf(address.previousUrl) : props.currentHost}</code>. Con un dominio suyo, cambiar
        de VPS es cambiar un registro DNS, sin entrar a ningún equipo.</p>
      <form method="post" action="/panel/launcher/address" class="box actions">
        <label>Dominio <input name="domain" required maxlength={110} size={34} placeholder="api.midominio.com" value={host ?? ''} /></label>
        <button class={host ? '' : 'primary'}>Comprobar y guardar</button>
        {address && <span class="muted">Comprobado <Ago d={address.updatedAt} /></span>}
      </form>
      {host && (
        <>
          <h2>Clientes que usan {host}</h2>
          <form method="post" action="/panel/launcher/address/clients" data-confirm-address={host}>
            <table class="stack">
              <thead><tr><th>Usa el dominio</th><th>Equipos (30 días)</th><th>UPK Sync</th><th>Launcher</th></tr></thead>
              <tbody>
                {props.clients.map((cl) => {
                  const own = props.machines.filter((m) => m.clientId === cl.clientId)
                  const moved = own.filter((m) => m.apiHost === host).length
                  const unsafe = own.filter((m) => compareVersions(m.launcherVersion, SAFE_LAUNCHER) < 0).length
                  const sync = cl.syncService?.lastContact
                  const syncMoved = sync?.apiHost === host
                  const done = cl.useOwnDomain ? moved === own.length : moved === 0
                  return (
                    <tr>
                      <td><label><input type="checkbox" name="clientIds" value={cl.clientId} checked={cl.useOwnDomain === true}
                        data-was={cl.useOwnDomain ? '1' : '0'} /> <b>{cl.clientId}</b></label>{!cl.active && <span class="tag inactive">inactivo</span>}</td>
                      <td>{own.length === 0 ? <span class="muted">ninguno</span>
                        : <State tone={done ? (cl.useOwnDomain ? 'ok' : 'off') : 'warn'}>{moved} de {own.length} en el dominio</State>}</td>
                      <td>{!sync ? <span class="muted">—</span>
                        : <State tone={syncMoved === !!cl.useOwnDomain ? (syncMoved ? 'ok' : 'off') : 'warn'}>{syncMoved ? 'en el dominio' : 'dirección de siempre'}</State>}</td>
                      <td>{unsafe > 0 ? <State tone="warn">{unsafe} menor que {SAFE_LAUNCHER}</State> : own.length ? <State tone="ok">listo</State> : <span class="muted">—</span>}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <div class="actions" style="margin-top:12px"><button class="primary">Guardar clientes</button></div>
          </form>
        </>
      )}
      <Help>
        <p>Cada equipo cambia <b>al abrir el sistema</b>, no al momento. Desmarcar a un cliente lo devuelve a la dirección de siempre, también al abrir.</p>
        <p>El Launcher {SAFE_LAUNCHER} prueba la dirección antes de guardarla y, si un día deja de responder, usa la anterior. Los menores la guardan
          sin probarla: actualícelos antes de marcarlos.</p>
        <p>No dé de baja la dirección de siempre: un equipo apagado semanas la necesita para enterarse del cambio.</p>
      </Help>
    </>
  )
}
