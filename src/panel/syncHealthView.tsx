import type { SyncServiceSettings, SyncVerification } from '../lib/db.js'
import { HEALTH_LABEL, healthLevel, needsAttention, type HealthLevel, type MongoHeartbeat } from '../lib/syncHealth.js'
import { Ago, Banner, Help, Stat, State, formatDate, formatInt, type Tone } from './ui.js'

const HEALTH_TONE: Record<HealthLevel, Tone> = {
  ok: 'ok', error: 'err', stale: 'warn', offline: 'err', pending: 'warn', inactive: 'off', none: 'off',
}
const HEALTH_TITLE: Record<HealthLevel, string> = {
  ok: 'Sincroniza bien', error: 'Con error', stale: 'Sin ciclos recientes', offline: 'Sin contacto con el equipo',
  pending: 'Esperando el primer ciclo', inactive: 'Desactivado', none: 'Sin datos del servicio',
}

/** Color del estado; sin contacto desde hace poco (equipo apagado) es gris, no rojo. */
function healthTone(s: SyncServiceSettings): Tone {
  const { level } = healthLevel(s)
  return level === 'offline' && !needsAttention(s) ? 'off' : HEALTH_TONE[level]
}

/** Fecha con "hace …" al lado. */
function When(props: { d: Date | null | undefined }) {
  if (!props.d) return <span class="muted">nunca</span>
  return <span>{formatDate(props.d)} <span class="muted">(<Ago d={props.d} />)</span></span>
}

/** Estado de la sincronización con el último ciclo (listas de Clientes y Sincronización). */
export function HealthState(props: { s: SyncServiceSettings }) {
  const { level, reason } = healthLevel(props.s)
  const last = props.s.health?.lastRunAt
  return (
    <>
      <State tone={healthTone(props.s)} title={reason}>{HEALTH_LABEL[level]}</State>
      {last && level !== 'inactive' && <span class="sub">último ciclo <Ago d={last} /></span>}
    </>
  )
}

/** Verificación con MongoDB (servicio 1.9.0+): faltantes, sobrantes y campos corregidos por tabla. */
function VerificationBox(props: { v: SyncVerification | null }) {
  const v = props.v
  const rows = v?.tables.filter((t) => t.fixedAt || t.blocked > 0) ?? []
  const blocked = rows.filter((t) => t.blocked > 0)
  return (
    <>
      <h2>Verificación con MongoDB</h2>
      {!v ? (
        <p class="muted">El servicio no la envía (versión anterior a 1.9.0).</p>
      ) : (
        <>
          <p class="muted">Última revisión completa: <When d={v.lastFullAt} />.</p>
          <Help title="¿Qué revisa?"><p>Cada ciclo compara los registros de MariaDB con los de MongoDB: envía los que faltan y borra los que
            sobran. Cada noche (y tras <i>Reconstruir copia</i>) compara también los campos y corrige los distintos, sin tocar
            los que agrega el agente (<code>images</code>, <code>emoji</code>…).</p></Help>
          {blocked.length > 0 && <div class="msg warn">Sobrantes retenidos por seguridad en{' '}
            {blocked.map((t) => `${t.table} (${t.blocked})`).join(', ')}: son demasiados para borrarlos solos. Revise que la URI
            y la base de MariaDB sean las correctas. Si lo son y esos documentos deben irse, hay que borrarlos a mano en MongoDB
            (<i>Reconstruir copia</i> respeta el mismo tope).</div>}
          {rows.length === 0 ? (
            <p><State tone="ok">sin desfases</State> <span class="muted">desde que inició el servicio.</span></p>
          ) : (
            <table>
              <thead><tr><th>Tabla</th><th>Última corrección</th><th class="num">Faltaban</th><th class="num">Sobraban</th><th class="num">Corregidos</th><th class="num">Retenidos</th></tr></thead>
              <tbody>
                {rows.map((t) => (
                  <tr>
                    <td><code>{t.table}</code></td>
                    <td><When d={t.fixedAt} /></td>
                    <td class="num">{t.missing}</td><td class="num">{t.orphans}</td><td class="num">{t.corrected}</td>
                    <td class="num">{t.blocked > 0 ? <b>{t.blocked}</b> : 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </>
  )
}

/** Estado de la sincronización en la página del cliente: primero el resumen, después las tablas y los datos técnicos. */
export function SyncHealthBox(props: {
  s: SyncServiceSettings
  mongo: { heartbeat: MongoHeartbeat | null } | { error: string } | null
}) {
  const { s } = props
  const h = s.health
  const { level, reason } = healthLevel(s)
  const failed = h?.tables.filter((t) => t.error) ?? []
  // Las tablas con error van primero
  const tables = [...failed, ...(h?.tables.filter((t) => !t.error) ?? [])]
  const skewMin = h ? Math.round(h.clockSkewMs / 60000) : 0
  return (
    <>
      <Banner tone={healthTone(s)} title={HEALTH_TITLE[level]}>
        {level === 'error'
          ? failed.length > 0 && !h?.error
            ? `${failed.length === 1 ? 'Falla 1 tabla' : `Fallan ${failed.length} tablas`} (${failed.map((t) => t.table).join(', ')}); las demás se copian.`
            : 'El ciclo no pudo ejecutarse.'
          : reason || (h?.lastRunAt ? <>El último ciclo terminó sin errores <Ago d={h.lastRunAt} />.</> : '')}
      </Banner>
      {h?.error && <div class="msg err"><pre>{h.error}</pre></div>}

      <div class="stats">
        <Stat text icon="monitor" label="Servicio en línea"
          value={<Ago d={s.lastContact?.source === 'service' ? s.lastContact.at : null} none="Nunca" />}
          hint={s.lastContact && s.lastContact.source !== 'service' ? <>Solo el Launcher: <Ago d={s.lastContact.at} /></> : 'Consulta cada minuto'} />
        {h && (
          <>
            <Stat text icon="sync" label="Último ciclo" value={<Ago d={h.lastRunAt} none="Nunca" />}
              hint={h.lastDurationMs !== null ? `Duró ${(h.lastDurationMs / 1000).toFixed(1)} s` : undefined} />
            <Stat text icon="check" label="Último ciclo sin errores" value={<Ago d={h.lastOkAt} none="Nunca" />} tone={h.consecutiveFailures > 0 ? 'err' : undefined}
              hint={h.consecutiveFailures > 0 ? `${formatInt(h.consecutiveFailures)} ciclos seguidos con error` : h.lastErrorAt ? <>Último error: <Ago d={h.lastErrorAt} /></> : 'Sin errores registrados'} />
            <Stat text icon="history" label="Últimos cambios enviados" value={<Ago d={h.lastChangeAt} none="Ninguno" />} hint={h.lastChanges ?? 'Desde que inició el servicio'} />
          </>
        )}
      </div>

      {h && Math.abs(skewMin) >= 2 && <div class="msg warn">El reloj del equipo está desfasado {Math.abs(skewMin)} min
        ({skewMin > 0 ? 'atrasado' : 'adelantado'}). Las fechas de arriba ya están corregidas, pero un reloj desfasado puede
        hacer que no se copien al instante los cambios de las órdenes de UPK Web.</div>}
      {h?.watcherError && <div class="msg warn">No se pudieron revisar las órdenes de UPK Web: {h.watcherError}</div>}
      {h && h.warnings.length > 0 && <div class="msg warn">Avisos del último ciclo:<ul>{h.warnings.map((w) => <li>{w}</li>)}</ul></div>}

      {h && tables.length > 0 && (
        <>
          <h2>Tablas del último ciclo</h2>
          <table>
            <thead><tr><th>Tabla</th><th>Estado</th><th class="num">Filas</th><th class="num">Enviados</th><th class="num">Borrados</th><th class="num">Tiempo</th></tr></thead>
            <tbody>
              {tables.map((t) => (
                <tr>
                  <td><b>{t.table}</b></td>
                  <td>{t.error ? <><State tone="err">error</State><pre class="muted small">{t.error}</pre></> : <State tone="ok">copiada</State>}</td>
                  <td class="num">{t.rows === null ? '—' : formatInt(t.rows)}</td>
                  <td class={`num ${t.upserts ? '' : 'muted'}`}>{formatInt(t.upserts)}</td>
                  <td class={`num ${t.deletes ? '' : 'muted'}`}>{formatInt(t.deletes)}</td>
                  <td class="num muted">{formatInt(t.ms)} ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {h && <VerificationBox v={h.verification} />}

      <h2>Datos técnicos</h2>
      {h && (
        <details class="fold">
          <summary>Origen, destino y versión del servicio</summary>
          <div><dl class="facts">
            <dt>Origen (MariaDB)</dt><dd>{h.target ? <code>{h.target.mariaUser}@{h.target.mariaHost}/{h.target.mariaDb}</code> : '—'}</dd>
            <dt>Destino (MongoDB)</dt><dd>{h.target ? <><code>{h.target.mongoHost || '?'}/{h.target.mongoDb}</code>{h.target.webhook ? ' · con webhook' : ''}</> : '—'}</dd>
            <dt>Servicio</dt><dd>{h.serviceVersion} en <b>{h.machine}</b> <span class="muted">· iniciado {formatDate(h.startedAt)}</span></dd>
            <dt>Frecuencia (cron)</dt><dd><code>{h.cron}</code></dd>
            <dt>Último error</dt><dd><When d={h.lastErrorAt} /></dd>
            <dt>Estado recibido</dt><dd><When d={h.receivedAt} /></dd>
          </dl></div>
        </details>
      )}
      <details class="fold" open={!!props.mongo && ('error' in props.mongo || !props.mongo.heartbeat || !!props.mongo.heartbeat.lastError)}>
        <summary>Latido en la base MongoDB del cliente</summary>
        <div>
          <p class="muted">Lo escribe el servicio en <code>heartbeats</code> al terminar cada ciclo (también las versiones anteriores
            a 1.8.0). Si el servicio no logra conectarse a MongoDB, no se actualiza.</p>
          {!props.mongo && <p class="muted">Sin URI de MongoDB guardada: no se puede leer.</p>}
          {props.mongo && 'error' in props.mongo && <div class="msg warn">No se pudo leer desde este servidor: {props.mongo.error}</div>}
          {props.mongo && 'heartbeat' in props.mongo && !props.mongo.heartbeat
            && <div class="msg warn">La base no tiene latido: el servicio nunca terminó un ciclo contra esta base (¿otra URI o base?).</div>}
          {props.mongo && 'heartbeat' in props.mongo && props.mongo.heartbeat && (() => {
            // Un ciclo sin errores borra lastError: si está, es el del último ciclo
            const b = props.mongo.heartbeat
            return (
              <dl class="facts">
                <dt>Última sincronización</dt><dd><When d={b.lastSyncAt} /></dd>
                <dt>Error del último ciclo</dt>
                <dd>{b.lastError
                  ? <><When d={b.lastErrorAt} /> <span class="tag failed">vigente</span><pre>{b.lastError}</pre></>
                  : <span class="muted">ninguno</span>}</dd>
                {b.failedTables.length > 0 && <><dt>Tablas con error</dt><dd>{b.failedTables.join(', ')}</dd></>}
                <dt>Equipo</dt><dd>{b.machine ?? '?'} <span class="muted">· servicio {b.version ?? '?'}</span></dd>
              </dl>
            )
          })()}
        </div>
      </details>
    </>
  )
}
