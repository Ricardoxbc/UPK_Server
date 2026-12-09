import type { SyncServiceSettings, SyncVerification } from '../lib/db.js'
import { ago, HEALTH_LABEL, HEALTH_TAG, healthLevel, type MongoHeartbeat } from '../lib/syncHealth.js'
import { formatDate } from './layout.js'

/** Fecha con "hace …" al lado. */
function When(props: { d: Date | null | undefined }) {
  if (!props.d) return <span class="muted">nunca</span>
  return <span>{formatDate(props.d)} <span class="muted">({ago(props.d)})</span></span>
}

/** Etiqueta del estado de la sincronización (lista de Sincronización). */
export function HealthTag(props: { s: SyncServiceSettings }) {
  const { level, reason } = healthLevel(props.s)
  if (level === 'none') return <span class="muted" title={reason}>{HEALTH_LABEL.none}</span>
  const h = props.s.health!
  return (
    <span title={reason}>
      <span class={`tag ${HEALTH_TAG[level]}`}>{HEALTH_LABEL[level]}</span>
      {h.lastRunAt && <div class="muted">último ciclo {ago(h.lastRunAt)}</div>}
    </span>
  )
}

/** Verificación con MongoDB (servicio 1.9.0+): faltantes, sobrantes y campos corregidos por tabla. */
function VerificationBox(props: { v: SyncVerification | null }) {
  const v = props.v
  const rows = v?.tables.filter((t) => t.fixedAt || t.blocked > 0) ?? []
  const blocked = rows.filter((t) => t.blocked > 0)
  return (
    <>
      <h3>Verificación con MongoDB</h3>
      {!v ? (
        <p class="muted">El servicio no la envía (versión anterior a 1.9.0).</p>
      ) : (
        <>
          <p class="muted">Cada ciclo compara los registros de MariaDB con los de MongoDB: envía los que faltan y borra los que
            sobran. Cada noche (y tras <i>Reconstruir copia</i>) compara también los campos y corrige los distintos, sin tocar
            los que agrega el agente (<code>images</code>, <code>emoji</code>…). Última revisión completa: <When d={v.lastFullAt} />.</p>
          {blocked.length > 0 && <div class="msg warn">Sobrantes retenidos por seguridad en{' '}
            {blocked.map((t) => `${t.table} (${t.blocked})`).join(', ')}: son demasiados para borrarlos solos. Revise que la URI
            y la base de MariaDB sean las correctas. Si lo son y esos documentos deben irse, hay que borrarlos a mano en MongoDB
            (<i>Reconstruir copia</i> respeta el mismo tope).</div>}
          {rows.length === 0 ? (
            <p><span class="tag ok">sin desfases</span> <span class="muted">desde que inició el servicio.</span></p>
          ) : (
            <table>
              <thead><tr><th>Tabla</th><th>Última corrección</th><th>Faltaban</th><th>Sobraban</th><th>Corregidos</th><th>Retenidos</th></tr></thead>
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

/** Sección "Sincronización de datos" de la página del cliente. */
export function SyncHealthBox(props: {
  s: SyncServiceSettings
  mongo: { heartbeat: MongoHeartbeat | null } | { error: string } | null
}) {
  const { s } = props
  const h = s.health
  const { level, reason } = healthLevel(s)
  const failed = h?.tables.filter((t) => t.error) ?? []
  const skewMin = h ? Math.round(h.clockSkewMs / 60000) : 0
  return (
    <div class="box">
      <p><span class={`tag ${HEALTH_TAG[level]}`}>{HEALTH_LABEL[level]}</span>{' '}
        {level === 'error'
          ? <b>{failed.length > 0 && !h?.error ? `Fallan ${failed.length} tabla(s); las demás se copian.` : 'El ciclo no pudo ejecutarse.'}</b>
          : <span class="muted">{reason}</span>}</p>
      {h?.error && <div class="msg err"><pre>{h.error}</pre></div>}

      <dl class="facts">
        <dt>Último contacto del servicio</dt>
        <dd>{s.lastContact?.source === 'service'
          ? <><When d={s.lastContact.at} /> <span class="muted">· consulta cada minuto</span></>
          : <span class="muted">{s.lastContact ? `solo el Launcher (${formatDate(s.lastContact.at)})` : 'nunca'}</span>}</dd>
        {h && (
          <>
            <dt>Último ciclo</dt>
            <dd><When d={h.lastRunAt} />{h.lastDurationMs !== null && <span class="muted"> · {(h.lastDurationMs / 1000).toFixed(1)} s</span>}</dd>
            <dt>Último ciclo sin errores</dt><dd><When d={h.lastOkAt} /></dd>
            <dt>Último error</dt>
            <dd><When d={h.lastErrorAt} />{h.consecutiveFailures > 0 && <> · <b>{h.consecutiveFailures} ciclo(s) seguidos con error</b></>}</dd>
            <dt>Últimos cambios enviados</dt>
            <dd>{h.lastChanges ? <><When d={h.lastChangeAt} /><div class="muted">{h.lastChanges}</div></> : <span class="muted">ninguno desde que inició</span>}</dd>
            <dt>Origen → destino</dt>
            <dd>{h.target
              ? <>MariaDB <code>{h.target.mariaUser}@{h.target.mariaHost}/{h.target.mariaDb}</code> → MongoDB{' '}
                  <code>{h.target.mongoHost || '?'}/{h.target.mongoDb}</code>{h.target.webhook ? ' · con webhook' : ''}</>
              : <span class="muted">—</span>}</dd>
            <dt>Servicio</dt>
            <dd>{h.serviceVersion} en <b>{h.machine}</b> <span class="muted">· cron <code>{h.cron}</code> · iniciado {formatDate(h.startedAt)}
              · estado recibido {ago(h.receivedAt)}</span></dd>
          </>
        )}
      </dl>
      {h && Math.abs(skewMin) >= 2 && <div class="msg warn">El reloj del equipo está desfasado {Math.abs(skewMin)} min
        ({skewMin > 0 ? 'atrasado' : 'adelantado'}). Las fechas de arriba ya están corregidas, pero un reloj desfasado puede
        hacer que no se copien al instante los cambios de las órdenes de UPK Web.</div>}
      {h?.watcherError && <div class="msg warn">No se pudieron revisar las órdenes de UPK Web: {h.watcherError}</div>}
      {h && h.warnings.length > 0 && <div class="msg warn">Avisos del último ciclo:<ul>{h.warnings.map((w) => <li>{w}</li>)}</ul></div>}

      {h && h.tables.length > 0 && (
        <table>
          <thead><tr><th>Tabla</th><th>Filas</th><th>Enviados</th><th>Borrados</th><th>ms</th><th>Error</th></tr></thead>
          <tbody>
            {h.tables.map((t) => (
              <tr>
                <td><code>{t.table}</code></td>
                <td class="num">{t.rows ?? '—'}</td><td class="num">{t.upserts}</td><td class="num">{t.deletes}</td><td class="num">{t.ms}</td>
                <td>{t.error ? <span class="tag failed" title={t.error}>error</span> : <span class="muted">—</span>}
                  {t.error && <pre class="muted">{t.error}</pre>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {h && <VerificationBox v={h.verification} />}

      <h3>Latido en la base MongoDB del cliente</h3>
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
  )
}
