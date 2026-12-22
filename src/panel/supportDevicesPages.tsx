import { Hono, type Context } from 'hono'
import { config } from '../lib/config.js'
import { audit, supportDevices, supportRejections, type SupportDevice } from '../lib/db.js'
import { createSupportDevice, renewEnrollment } from '../lib/supportDevices.js'
import { Layout, formatDate } from './layout.js'
import { Ago, Help, PageHead } from './ui.js'
import { query, redirectWith, toObjectId, type PanelEnv } from './helpers.js'

/**
 * Dispositivos de soporte (lib/supportDevices.ts): navegadores desde los que el usuario de soporte (admin de
 * desarrollo) puede entrar a UPK Web.
 */
export const supportDevicesPages = new Hono<PanelEnv>()

const REASON_LABEL: Record<string, string> = {
  no_device: 'dispositivo no registrado', unknown_device: 'registro inválido', revoked: 'dispositivo quitado',
}

function deviceState(d: SupportDevice) {
  if (d.revokedAt) return <span class="tag retired">quitado</span>
  if (d.keyHash) return <span class="tag published">activo</span>
  if (d.enrollExpiresAt && d.enrollExpiresAt > new Date()) return <span class="tag draft">enlace pendiente</span>
  return <span class="tag draft">enlace vencido</span>
}

/** Enlace de registro: el token va después de # para que no quede en los registros de Vercel ni en el Referer. */
const enrollUrl = (token: string) => `${config.webAppUrl ?? ''}/dispositivo#t=${token}`

async function page(c: Context<PanelEnv>, created?: { device: SupportDevice; token: string }) {
  const list = await supportDevices().find().sort({ revokedAt: 1, createdAt: -1 }).toArray()
  const rejections = await supportRejections().find().sort({ createdAt: -1 }).limit(50).toArray()
  return c.html(
    <Layout title="Dispositivos de soporte" username={c.get('username')} active="/panel/support-devices" ok={query(c, 'ok')} error={query(c, 'error')}>
      <PageHead title="Dispositivos de soporte" sub="Los únicos navegadores desde los que el usuario de soporte puede entrar a UPK Web." />
      <Help><p>El usuario de soporte (cédula {config.supportIdNumbers.join(', ') || '—'}, el administrador de desarrollo de las
        versiones viejas de la app) solo puede entrar a UPK Web desde estos navegadores, en cualquier negocio. Desde
        cualquier otro se rechaza con el mismo mensaje que una clave incorrecta. Al quitar un dispositivo, sus sesiones
        se cierran en menos de un minuto.</p></Help>
      {created && (
        <div class="box" style="margin-bottom:14px">
          <b>Enlace para «{created.device.name}».</b> Ábralo en ese navegador antes de 15 minutos (sirve una sola vez; no
          se volverá a mostrar). En iPhone, si usa UPK Web instalada en la pantalla de inicio, ábralo desde dentro de la app.
          <div class="copy" style="margin-top:8px">
            <input id="enroll-link" readonly value={enrollUrl(created.token)} />
            <button type="button" data-copy="#enroll-link">Copiar</button>
          </div>
          {!config.webAppUrl && <p class="muted">Falta WEB_APP_URL: anteponga la dirección de UPK Web al enlace.</p>}
        </div>
      )}
      <table class="stack">
        <thead><tr><th>Nombre</th><th>Estado</th><th>Creado</th><th>Registrado</th><th>Último uso</th><th></th></tr></thead>
        <tbody>
          {list.length === 0 && <tr><td colspan={6} class="empty">Aún no hay dispositivos: el usuario de soporte no puede entrar a UPK Web.</td></tr>}
          {list.map((d) => (
            <tr>
              <td><b>{d.name}</b>{d.enrolledUserAgent && <div class="muted">{d.enrolledUserAgent.slice(0, 90)}</div>}</td>
              <td>{deviceState(d)}{d.revokedAt && <div class="muted">{formatDate(d.revokedAt)} por {d.revokedBy}</div>}</td>
              <td>{formatDate(d.createdAt)}<span class="sub">por {d.createdBy}</span></td>
              <td>{formatDate(d.enrolledAt)}</td>
              <td><Ago d={d.lastUsedAt} none="nunca" />{d.lastClientId && <div class="muted">{d.lastClientId}{d.lastIp ? ` · ${d.lastIp}` : ''}</div>}</td>
              <td>{!d.revokedAt && (
                <div class="actions">
                  <form class="inline" method="post" action={`/panel/support-devices/${d._id}/link`}
                    onsubmit={d.keyHash ? "return confirm('El navegador registrado dejará de valer hasta que abra el nuevo enlace. ¿Continuar?')" : undefined}>
                    <button>Nuevo enlace</button>
                  </form>
                  <form class="inline" method="post" action={`/panel/support-devices/${d._id}/revoke`}
                    onsubmit="return confirm('¿Quitar este dispositivo? Sus sesiones en UPK Web se cerrarán.')">
                    <button class="danger">Quitar</button>
                  </form>
                </div>)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <form method="post" action="/panel/support-devices" class="actions box">
        <input name="name" placeholder="Nombre (ej.: Teléfono de Ricardo)" required size={32} maxlength={60} />
        <button class="primary">Agregar dispositivo</button>
      </form>

      <h2>Intentos rechazados</h2>
      <p class="muted">Inicios de sesión del usuario de soporte desde navegadores no registrados (últimos 50 · se guardan 180 días).</p>
      <table class="stack">
        <thead><tr><th>Negocio</th><th>Motivo</th><th>IP</th><th>Navegador</th><th>Fecha</th></tr></thead>
        <tbody>
          {rejections.length === 0 && <tr><td colspan={5} class="empty">Sin intentos rechazados.</td></tr>}
          {rejections.map((r) => (
            <tr>
              <td><b>{r.clientId}</b></td>
              <td>{REASON_LABEL[r.reason] ?? r.reason}{r.deviceName ? ` («${r.deviceName}»)` : ''}</td>
              <td>{r.ip ?? '—'}</td><td class="muted">{r.userAgent?.slice(0, 90) ?? '—'}</td><td><Ago d={r.createdAt} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </Layout>,
  )
}

supportDevicesPages.get('/', (c) => page(c))

supportDevicesPages.post('/', async (c) => {
  const name = String((await c.req.parseBody()).name ?? '').trim().slice(0, 60)
  if (!name) return redirectWith(c, '/panel/support-devices', 'error', 'Indique un nombre')
  const created = await createSupportDevice(name, c.get('username'))
  await audit(c.get('username'), 'supportDevice.create', name)
  return page(c, created)
})

supportDevicesPages.post('/:id/link', async (c) => {
  const id = toObjectId(c.req.param('id'))
  if (!id) return c.text('Id inválido', 400)
  const renewed = await renewEnrollment(id)
  if (!renewed) return redirectWith(c, '/panel/support-devices', 'error', 'El dispositivo no existe o ya se quitó.')
  await audit(c.get('username'), 'supportDevice.link', renewed.device.name)
  return page(c, renewed)
})

supportDevicesPages.post('/:id/revoke', async (c) => {
  const id = toObjectId(c.req.param('id'))
  if (!id) return c.text('Id inválido', 400)
  const device = await supportDevices().findOneAndUpdate(
    { _id: id, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedBy: c.get('username'), enrollTokenHash: null, enrollExpiresAt: null } },
  )
  if (device) await audit(c.get('username'), 'supportDevice.revoke', device.name)
  return redirectWith(c, '/panel/support-devices', 'ok', 'Dispositivo quitado.')
})
