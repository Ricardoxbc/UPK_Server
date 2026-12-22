import { Hono, type Context } from 'hono'
import { raw } from 'hono/html'
import { checkCredentials, hashPassword, revokeSessions, startSession, useSecondFactor } from '../lib/auth.js'
import { admins, audit } from '../lib/db.js'
import { hashRecoveryCode, matchTotp, newRecoveryCodes, newTotpSecret, totpQr } from '../lib/totp.js'
import { Layout, formatDate } from './layout.js'
import { PageHead, TabPanel, Tabs } from './ui.js'
import { query, redirectWith, type PanelEnv } from './helpers.js'

/** Cuenta: clave, verificación en dos pasos, sesiones y administradores. */
export const accountPages = new Hono<PanelEnv>()

const HOME = '/panel/account'
/** El QR sin confirmar vale 15 minutos. */
const PENDING_MS = 15 * 60 * 1000

/** Cierra las demás sesiones del administrador y deja abierta la de este navegador. */
async function keepOnlyThisSession(c: Context<PanelEnv>): Promise<void> {
  await revokeSessions(c.get('username'))
  await startSession(c, c.get('username'))
}

accountPages.get('/', async (c) => {
  const list = await admins().find({}, { projection: { username: 1, createdAt: 1, 'twoFactor.enabledAt': 1, 'twoFactor.recoveryHashes': 1 } }).toArray()
  const me = list.find((a) => a.username === c.get('username'))
  const two = me?.twoFactor
  return c.html(
    <Layout title="Cuenta" username={c.get('username')} active={HOME} ok={query(c, 'ok')} error={query(c, 'error')}>
      <PageHead title="Cuenta" sub={`Sesión de ${c.get('username')}.`} />
      <Tabs items={[['seguridad', 'Seguridad'], ['administradores', 'Administradores', list.length]]} />

      <TabPanel id="seguridad" first>
      <h2>Verificación en dos pasos</h2>
      {two ? (
        <div class="box">
          <p><span class="tag ok">activada</span> desde {formatDate(two.enabledAt)}. Al entrar se pide, además de la clave, el
            código de su teléfono. Le quedan <b>{two.recoveryHashes.length}</b> códigos de recuperación.</p>
          {two.recoveryHashes.length < 3 && <div class="msg warn">Le quedan pocos códigos de recuperación: desactívela y actívela de nuevo para obtener otros.</div>}
          <form method="post" action={`${HOME}/2fa/disable`} class="actions">
            <input type="password" name="password" required placeholder="Clave actual" autocomplete="current-password" />
            <input name="code" required placeholder="Código" size={12} maxlength={20} autocomplete="one-time-code" />
            <button class="danger">Desactivar</button>
          </form>
        </div>
      ) : (
        <div class="box">
          <div class="msg warn">Este panel da acceso a las bases de todos los clientes y hoy solo pide su clave. Active el segundo paso.</div>
          <p class="muted">Necesita una aplicación de autenticación en su teléfono (Google Authenticator, Microsoft Authenticator, Aegis…).</p>
          <form method="post" action={`${HOME}/2fa/start`} class="actions">
            <input type="password" name="password" required placeholder="Clave actual" autocomplete="current-password" />
            <button class="primary">Activar</button>
          </form>
        </div>
      )}

      <h2>Cambiar mi clave</h2>
      <p class="muted">Al cambiarla se cierran sus sesiones en los demás navegadores.</p>
      <form method="post" action={`${HOME}/password`} class="grid box">
        <label>Clave actual</label><input type="password" name="current" required autocomplete="current-password" />
        <label>Nueva clave</label><input type="password" name="next" required minlength={10} autocomplete="new-password" />
        <span></span><div><button class="primary">Cambiar clave</button></div>
      </form>

      <h2>Sesiones</h2>
      <form method="post" action={`${HOME}/sessions/revoke`} class="actions box">
        <span class="muted">Si dejó el panel abierto en otro equipo:</span>
        <button>Cerrar mis otras sesiones</button>
      </form>

      </TabPanel>

      <TabPanel id="administradores">
      <h2>Administradores</h2>
      <table>
        <thead><tr><th>Usuario</th><th>Creado</th><th>Dos pasos</th></tr></thead>
        <tbody>{list.map((a) => (
          <tr><td>{a.username}</td><td class="muted">{formatDate(a.createdAt)}</td>
            <td>{a.twoFactor ? <span class="tag ok">sí</span> : <span class="tag paused">no</span>}</td></tr>
        ))}</tbody>
      </table>
      <form method="post" action={`${HOME}/admins`} class="grid box">
        <label>Usuario</label><input name="username" required pattern="[A-Za-z0-9._\-]{3,30}" />
        <label>Clave</label><input type="password" name="password" required minlength={10} autocomplete="new-password" />
        <span></span><div><button>Agregar administrador</button></div>
      </form>
      </TabPanel>
    </Layout>,
  )
})

// ---------- Dos pasos ----------

function setupPage(c: Context<PanelEnv>, secret: string, error?: string) {
  c.header('Cache-Control', 'no-store')
  return c.html(
    <Layout title="Activar dos pasos" username={c.get('username')} active={HOME} error={error}>
      <p class="crumbs"><a href={HOME}>Cuenta</a> › Dos pasos</p>
      <PageHead title="Activar la verificación en dos pasos" />
      <div class="box">
        <p><b>1.</b> Escanee este código con su aplicación de autenticación.</p>
        <div style="background:#fff;display:inline-block;border-radius:10px;line-height:0">{raw(totpQr(c.get('username'), secret))}</div>
        <p class="muted" style="margin-top:12px">¿No puede escanearlo? Agregue la clave a mano: <code>{secret.match(/.{1,4}/g)!.join(' ')}</code></p>
        <p><b>2.</b> Escriba el código de 6 dígitos que muestra.</p>
        <form method="post" action={`${HOME}/2fa/confirm`} class="actions">
          <input name="code" required autofocus inputmode="numeric" maxlength={7} size={12} placeholder="123456" autocomplete="one-time-code" />
          <button class="primary">Confirmar</button>
        </form>
      </div>
    </Layout>,
  )
}

accountPages.post('/2fa/start', async (c) => {
  const username = c.get('username')
  const admin = await checkCredentials(username, String((await c.req.parseBody()).password ?? ''))
  if (!admin) return redirectWith(c, HOME, 'error', 'La clave actual no es correcta')
  if (admin.twoFactor) return redirectWith(c, HOME, 'error', 'La verificación en dos pasos ya está activada')
  const secret = newTotpSecret()
  await admins().updateOne({ username }, { $set: { twoFactorPending: { secret, createdAt: new Date() } } })
  return setupPage(c, secret)
})

accountPages.post('/2fa/confirm', async (c) => {
  const username = c.get('username')
  const code = String((await c.req.parseBody()).code ?? '').replace(/\s+/g, '')
  const admin = await admins().findOne({ username })
  const pending = admin?.twoFactorPending
  if (!admin || admin.twoFactor || !pending || Date.now() - pending.createdAt.getTime() > PENDING_MS) {
    return redirectWith(c, HOME, 'error', 'La activación venció. Empiece de nuevo.')
  }
  const step = matchTotp(pending.secret, code)
  if (step === null) return setupPage(c, pending.secret, 'Ese código no coincide. Revise que la hora del teléfono sea automática y pruebe con el siguiente.')
  const codes = newRecoveryCodes()
  await admins().updateOne({ username, 'twoFactorPending.secret': pending.secret }, {
    $set: { twoFactor: { secret: pending.secret, lastStep: step, recoveryHashes: codes.map(hashRecoveryCode), enabledAt: new Date() } },
    $unset: { twoFactorPending: '' },
  })
  await keepOnlyThisSession(c)
  await audit(username, 'account.2fa.enable')
  c.header('Cache-Control', 'no-store')
  return c.html(
    <Layout title="Códigos de recuperación" username={username} active={HOME} ok="Verificación en dos pasos activada.">
      <PageHead title="Guarde sus códigos de recuperación" />
      <div class="box">
        <p>Si pierde el teléfono, cada uno sirve <b>una vez</b> en lugar del código. No se vuelven a mostrar: guárdelos fuera del
          teléfono.</p>
        <pre style="font-size:16px;line-height:1.9">{codes.join('\n')}</pre>
        <p style="margin:14px 0 0"><a href={HOME}>Ya los guardé</a></p>
      </div>
    </Layout>,
  )
})

accountPages.post('/2fa/disable', async (c) => {
  const form = await c.req.parseBody()
  const username = c.get('username')
  const admin = await checkCredentials(username, String(form.password ?? ''))
  if (!admin || !(await useSecondFactor(admin, String(form.code ?? '').slice(0, 40)))) {
    return redirectWith(c, HOME, 'error', 'La clave o el código no son correctos')
  }
  await admins().updateOne({ username }, { $unset: { twoFactor: '', twoFactorPending: '' } })
  await keepOnlyThisSession(c)
  await audit(username, 'account.2fa.disable')
  return redirectWith(c, HOME, 'ok', 'Verificación en dos pasos desactivada.')
})

// ---------- Clave, sesiones y administradores ----------

accountPages.post('/password', async (c) => {
  const form = await c.req.parseBody()
  const username = c.get('username')
  const next = String(form.next ?? '')
  if (!(await checkCredentials(username, String(form.current ?? '')))) {
    return redirectWith(c, HOME, 'error', 'La clave actual no es correcta')
  }
  if (next.length < 10) return redirectWith(c, HOME, 'error', 'La nueva clave debe tener al menos 10 caracteres')
  await admins().updateOne({ username }, { $set: { passwordHash: await hashPassword(next) } })
  await keepOnlyThisSession(c)
  await audit(username, 'account.password')
  return redirectWith(c, HOME, 'ok', 'Clave cambiada. Se cerraron sus otras sesiones.')
})

accountPages.post('/sessions/revoke', async (c) => {
  await keepOnlyThisSession(c)
  await audit(c.get('username'), 'account.sessions.revoke')
  return redirectWith(c, HOME, 'ok', 'Se cerraron sus otras sesiones.')
})

accountPages.post('/admins', async (c) => {
  const form = await c.req.parseBody()
  const username = String(form.username ?? '').trim()
  const password = String(form.password ?? '')
  if (!/^[A-Za-z0-9._-]{3,30}$/.test(username) || password.length < 10) {
    return redirectWith(c, HOME, 'error', 'Usuario (3–30 caracteres) y clave (mín. 10) requeridos')
  }
  if (await admins().findOne({ username })) return redirectWith(c, HOME, 'error', 'Ese usuario ya existe')
  await admins().insertOne({ username, passwordHash: await hashPassword(password), createdAt: new Date() })
  await audit(c.get('username'), 'admin.create', username)
  return redirectWith(c, HOME, 'ok', `Administrador ${username} creado.`)
})
