import { Hono } from 'hono'
import { audit } from '../lib/db.js'
import {
  checkCredentials, endSession, isSameOrigin, requireSession, secondStepAdmin, startSecondStep, startSession, useSecondFactor,
} from '../lib/auth.js'
import { clientIp } from '../routes/public.js'
import { Layout, PANEL_SCRIPT, STYLESHEET } from './layout.js'
import { query, redirectWith, type PanelEnv } from './helpers.js'
import { homePage } from './homePage.js'
import { versionsPages } from './versionsPages.js'
import { backupPages } from './backupPages.js'
import { clientsPages } from './clientsPages.js'
import { ownersPages } from './ownersPages.js'
import { miscPages } from './miscPages.js'
import { accountPages } from './accountPages.js'
import { componentsPages } from './componentsPages.js'
import { launcherPages } from './launcherPages.js'
import { supportDevicesPages } from './supportDevicesPages.js'
import { aiPages } from './aiPages.js'

export const panel = new Hono<PanelEnv>()

panel.get('/style.css', (c) => c.body(STYLESHEET, 200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'max-age=3600' }))
panel.get('/panel.js', (c) => c.body(PANEL_SCRIPT, 200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'max-age=3600' }))

// ---------- Login (límite simple de intentos por IP; en el código, también por usuario) ----------
const attempts = new Map<string, { count: number; since: number }>()
const WINDOW_MS = 15 * 60 * 1000

function isBlocked(ip: string): boolean {
  const a = attempts.get(ip)
  return !!a && Date.now() - a.since <= WINDOW_MS && a.count >= 10
}

function recordFailure(ip: string): void {
  const a = attempts.get(ip)
  if (!a || Date.now() - a.since > WINDOW_MS) attempts.set(ip, { count: 1, since: Date.now() })
  else a.count++
  if (attempts.size > 5000) attempts.clear()
}

panel.get('/login', (c) =>
  c.html(
    <Layout title="Ingresar" error={query(c, 'error')}>
      <div class="box" style="padding:26px">
        <div class="who" style="margin-bottom:18px"><span class="avatar big">UPK</span><div><h1>UPK Server</h1><small>Panel de administración</small></div></div>
        <form method="post" action="/panel/login" class="stack">
          <div class="field"><label for="username">Usuario</label><input id="username" name="username" autocomplete="username" required autofocus /></div>
          <div class="field"><label for="password">Clave</label><input id="password" name="password" type="password" autocomplete="current-password" required /></div>
          <button class="primary">Ingresar</button>
        </form>
      </div>
    </Layout>,
  ),
)

panel.post('/login', async (c) => {
  if (!isSameOrigin(c)) return c.text('Origen no permitido', 403)
  const ip = clientIp(c) ?? '?'
  if (isBlocked(ip)) return redirectWith(c, '/panel/login', 'error', 'Demasiados intentos. Espere 15 minutos.')
  const form = await c.req.parseBody()
  const username = String(form.username ?? '').trim()
  const admin = await checkCredentials(username, String(form.password ?? ''))
  if (!admin) {
    recordFailure(ip)
    return redirectWith(c, '/panel/login', 'error', 'Usuario o clave incorrectos')
  }
  if (admin.twoFactor) {
    await startSecondStep(c, admin)
    return c.redirect('/panel/login/code')
  }
  attempts.delete(ip)
  await startSession(c, admin.username)
  await audit(admin.username, 'session.login', ip)
  return c.redirect('/panel/home')
})

panel.get('/login/code', async (c) => {
  if (!(await secondStepAdmin(c))) return c.redirect('/panel/login')
  return c.html(
    <Layout title="Verificación" error={query(c, 'error')}>
      <div class="box" style="padding:26px">
        <h1>Verificación en dos pasos</h1>
        <p class="muted" style="margin-top:8px">Escriba el código de 6 dígitos de su aplicación de autenticación, o uno de sus códigos de recuperación.</p>
        <form method="post" action="/panel/login/code" class="actions">
          <input name="code" required autofocus autocomplete="one-time-code" maxlength={20} size={16} placeholder="123456" />
          <button class="primary">Continuar</button>
        </form>
        <p style="margin:14px 0 0"><a href="/panel/login">Volver</a></p>
      </div>
    </Layout>,
  )
})

panel.post('/login/code', async (c) => {
  if (!isSameOrigin(c)) return c.text('Origen no permitido', 403)
  const admin = await secondStepAdmin(c)
  if (!admin) return redirectWith(c, '/panel/login', 'error', 'Vuelva a escribir su usuario y clave')
  const ip = clientIp(c) ?? '?'
  // Solo llega aquí quien ya sabe la clave: contar por usuario no permite a un extraño bloquear al dueño
  const userKey = `code:${admin.username}`
  if (isBlocked(ip) || isBlocked(userKey)) return redirectWith(c, '/panel/login', 'error', 'Demasiados intentos. Espere 15 minutos.')
  const used = await useSecondFactor(admin, String((await c.req.parseBody()).code ?? '').slice(0, 40))
  if (!used) {
    recordFailure(ip)
    recordFailure(userKey)
    if (isBlocked(userKey)) await audit(admin.username, 'session.2fa.blocked', ip)
    return redirectWith(c, '/panel/login/code', 'error', 'Código incorrecto o ya usado')
  }
  attempts.delete(ip)
  attempts.delete(userKey)
  await startSession(c, admin.username)
  await audit(admin.username, 'session.login', used === 'recovery' ? `${ip} (código de recuperación)` : ip)
  return used === 'recovery'
    ? redirectWith(c, '/panel/account', 'ok', 'Entró con un código de recuperación; ese ya no vale. Revise cuántos le quedan.')
    : c.redirect('/panel/home')
})

panel.post('/logout', (c) => {
  endSession(c)
  return c.redirect('/panel/login')
})

// ---------- Todo lo demás exige sesión ----------
panel.use('*', requireSession)
panel.get('/', (c) => c.redirect('/panel/home'))
panel.route('/', homePage)
panel.route('/versions', versionsPages)
panel.route('/clients', clientsPages)
panel.route('/clients', backupPages)
panel.route('/owners', ownersPages)
panel.route('/components', componentsPages)
panel.route('/launcher', launcherPages)
panel.route('/support-devices', supportDevicesPages)
panel.route('/ai', aiPages)
panel.route('/account', accountPages)
panel.route('/', miscPages)
