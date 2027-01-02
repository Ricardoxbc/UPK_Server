import { backupSetupProblem, serverBackupRunning, serverBackupSummary, type serverBackupStatus } from '../lib/serverBackup.js'
import { Ago, Banner, Help, State, formatInt, formatSize, plural } from './ui.js'

/** Respaldo del propio UPK Server (lib/serverBackup.ts), en Sincronización › Respaldos. */
export function ServerBackupBox(props: { state: Awaited<ReturnType<typeof serverBackupStatus>> }) {
  const { state } = props
  const summary = serverBackupSummary(state)
  const copies = state?.copies ?? []
  const files = state?.files ?? []
  return (
    <>
      <Banner tone={summary.tone} title={`Respaldo del servidor ${serverBackupRunning() ? 'en curso' : summary.label}`}>
        {summary.detail || <>Última copia: <Ago d={copies[0]?.at} />.</>}
        {state?.error && <> <span class="muted">Desde <Ago d={state.error.since} />.</span></>}</Banner>
      {copies.length > 0 && (
        <table class="stack">
          <thead><tr><th>Copia</th><th>Contenido</th><th>Tamaño</th><th>Bases de negocios</th></tr></thead>
          <tbody>{copies.map((copy) => (
            <tr><td><Ago d={copy.at} /></td><td>{plural(copy.clients, 'cliente')}<span class="sub">{formatInt(copy.documents)} documentos</span></td>
              <td>{formatSize(copy.size)}</td>
              <td>{formatInt(copy.databases.length)} {copy.failed.length > 0 && <State tone="warn" title={copy.failed.map((f) => `${f.clientId}: ${f.message}`).join('\n')}>faltan {copy.failed.length}</State>}</td></tr>
          ))}</tbody>
        </table>)}
      <div class="box actions" style="justify-content:space-between">
        <div class="muted">Cada madrugada. {files.length > 0 && <>Además, {plural(files.length, 'archivo')} de versiones ({formatSize(files.reduce((s, f) => s + f.size, 0))}).</>}</div>
        <form method="post" action="/panel/components/server-backup">
          {state?.error?.guarded && <button class="danger" name="force" value="1" disabled={serverBackupRunning()}
            onclick="return confirm('¿Reemplazar las copias guardadas con los datos de este servidor? Si acaba de instalarlo, restaure primero.')">Reemplazar de todos modos</button>}{' '}
          <button disabled={!!backupSetupProblem() || serverBackupRunning()}>Respaldar ahora</button>
        </form>
      </div>
      <Help title="¿Qué incluye y cómo se usa si se pierde el VPS?">
        <p>Incluye toda la base de UPK Server, los archivos que se entregan hoy y, de cada negocio, lo que solo existe en la nube: catálogo,
          pedidos, ajustes de la web y productos. Las ventas y lo demás lo vuelve a enviar cada equipo desde su propia base.</p>
        <p><b>No incluye</b> las variables de entorno, la clave privada de firma ni los agentes de n8n: guárdelos aparte.</p>
        <p>La copia va <b>cifrada</b> con <code>BACKUP_ENCRYPTION_KEY</code>. Guarde esa clave fuera del VPS y de la cuenta de Cloudflare: sin
          ella las copias no sirven, y si la cambia, este servidor deja de respaldar para no mezclar copias con dos claves.</p>
        <p>Se guardan 7 copias, una por día de la semana. Para restaurar en otro servidor: <code>npm run restore</code> (README, «Si se pierde el VPS»).</p>
      </Help>
    </>
  )
}
