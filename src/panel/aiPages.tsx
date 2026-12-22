import { Hono, type Context } from 'hono'
import { config } from '../lib/config.js'
import { audit, clients, type Client } from '../lib/db.js'
import {
  AI_FEATURES, aiMonthly, aiUsage, clientAiProblem, currentMonth, expireReservations, FEATURE_INFO, featureProblem, getAiSettings,
  overageByMonth, parseFeature, saveAiSettings, serialCreditsOf, SUGGESTED_FEATURES,
  type AiFeature, type AiFeatureSettings, type AiMonthly, type AiSettings, type ClientAiSettings,
} from '../lib/ai.js'
import { ClientHeader, aiHref, clientHref, clientLabel } from './clientHeader.js'
import { Layout } from './layout.js'
import { Ago, Avatar, BarList, Columns, FilterBar, Help, Meter, PageHead, Stat, State, TabPanel, Tabs, formatUsd as usd } from './ui.js'
import { query, redirectWith, type PanelEnv } from './helpers.js'

/**
 * Funciones de IA de UPK Web (lib/ai.ts): ajustes globales (modelos, créditos por uso, tope de gasto), configuración por
 * cliente (sin valores por defecto), asignación a varios clientes y uso del mes.
 */
export const aiPages = new Hono<PanelEnv>()

const int = (n: number) => n.toLocaleString('es-VE')

const MONTH_NAME = new Intl.DateTimeFormat('es-VE', { month: 'long', year: 'numeric', timeZone: 'UTC' })
/** «AAAA-MM» → «diciembre de 2026». */
const monthName = (month: string) => MONTH_NAME.format(new Date(`${month}-15T00:00:00Z`))

type Form = Record<string, string | File | (string | File)[]>
const one = (f: Form, k: string) => {
  const v = f[k]
  return typeof v === 'string' ? v.trim() : Array.isArray(v) && typeof v[0] === 'string' ? v[0].trim() : ''
}
const many = (f: Form, k: string) => {
  const v = f[k]
  return (Array.isArray(v) ? v : v === undefined ? [] : [v]).filter((x): x is string => typeof x === 'string')
}
/** Número del formulario; vacío o inválido = NaN (así «sin valor por defecto» no se confunde con 0). */
const num = (f: Form, k: string) => {
  const s = one(f, k).replace(',', '.')
  return s === '' ? NaN : Number(s)
}

// ---------------------------------------------------------------- formulario de cliente (compartido)

function ClientAiFields(props: { value?: ClientAiSettings; settings: AiSettings | null }) {
  const v = props.value
  return (
    <>
      <label>IA activada</label>
      <div><input type="checkbox" name="enabled" value="1" checked={v?.enabled} /> <span class="muted">Sin marcar, el cliente no ve ninguna función de IA.</span></div>
      <label>Funciones</label>
      <div>
        {AI_FEATURES.map((f) => {
          const global = props.settings?.features[f]
          return (
            <div><label style="cursor:pointer"><input type="checkbox" name="features" value={f} checked={v?.features.includes(f)} />{' '}
              {FEATURE_INFO[f].label}{' '}
              <span class="muted">{global?.enabled ? `${global.credits} crédito(s) por uso` : '(apagada en Ajustes globales)'}</span></label></div>
          )
        })}
      </div>
      <label>Créditos del plan / mes</label>
      <div><input name="monthlyCredits" type="number" min="0" max="100000" step="1" required value={v ? String(v.monthlyCredits) : ''} placeholder="ej.: 100" /></div>
      <label>Excedente</label>
      <div>
        <label style="cursor:pointer"><input type="checkbox" name="overageAllowed" value="1" checked={v?.overageAllowed} /> Permitir pasar del plan (se cobra aparte)</label>
        <div style="margin-top:6px">Máximo extra por mes: <input name="overageMaxCredits" type="number" min="0" max="100000" step="1" required
          value={v ? String(v.overageMaxCredits) : ''} placeholder="ej.: 200" style="width:120px" /> créditos</div>
      </div>
      <label>Tope diario</label>
      <div><input name="dailyMaxCredits" type="number" min="1" max="100000" step="1" value={v?.dailyMaxCredits != null ? String(v.dailyMaxCredits) : ''}
        placeholder="vacío = sin tope" style="width:160px" /> <span class="muted">créditos por día (protección ante abuso)</span></div>
    </>
  )
}

function readClientAi(f: Form, username: string): ClientAiSettings | string {
  const value = {
    enabled: one(f, 'enabled') === '1',
    features: [...new Set(many(f, 'features').map(parseFeature).filter((x): x is AiFeature => !!x))],
    monthlyCredits: num(f, 'monthlyCredits'),
    overageAllowed: one(f, 'overageAllowed') === '1',
    overageMaxCredits: num(f, 'overageMaxCredits'),
    dailyMaxCredits: one(f, 'dailyMaxCredits') === '' ? null : num(f, 'dailyMaxCredits'),
  }
  const problem = clientAiProblem(value)
  if (problem) return problem
  return { ...value, updatedAt: new Date(), updatedBy: username }
}

function aiSummary(ai?: ClientAiSettings) {
  if (!ai) return <State tone="off">sin configurar</State>
  if (!ai.enabled) return <State tone="off">desactivada</State>
  return (
    <>
      <State tone="ok">{int(ai.monthlyCredits)} créditos al mes</State>
      <span class="sub" title={ai.features.map((f) => FEATURE_INFO[f].label).join(', ')}>{ai.features.length} de {AI_FEATURES.length} funciones · {
        ai.overageAllowed ? `excedente hasta ${int(ai.overageMaxCredits)}` : 'sin excedente'}</span>
    </>
  )
}

// ---------------------------------------------------------------- página principal

aiPages.get('/', async (c) => {
  await expireReservations()
  const settings = await getAiSettings()
  const month = currentMonth()
  const [list, monthly, history] = await Promise.all([
    clients().find({}, { projection: { clientId: 1, name: 1, active: 1, webAccess: 1, ai: 1 } }).sort({ clientId: 1 }).toArray(),
    aiMonthly().find({ month }).toArray(),
    aiMonthly().find({ clientId: '*' }).sort({ month: -1 }).limit(6).toArray(),
  ])
  const byClient = new Map(monthly.map((m) => [m.clientId, m]))
  const overage = await overageByMonth([month, ...history.map((h) => h.month)])
  const global = byClient.get('*')
  const globalOverage = overage.get(month) ?? 0
  // Una función agregada después de guardar los ajustes aparece con lo sugerido, apagada
  const features = settings
    ? Object.fromEntries(AI_FEATURES.map((f) => [f, settings.features[f] ?? { ...SUGGESTED_FEATURES[f], enabled: false }])) as Record<AiFeature, AiFeatureSettings>
    : SUGGESTED_FEATURES
  const creditPrice = settings?.creditPriceUsd ?? 0
  // Quien más créditos usó este mes, primero
  const credits = (cl: { clientId: string }) => byClient.get(cl.clientId)?.credits ?? 0
  const used = list.filter((cl) => byClient.has(cl.clientId) || cl.ai).sort((a, b) => credits(b) - credits(a))
  const spent = global?.costUsd ?? 0
  const budget = settings?.monthlyBudgetUsd ?? 0

  return c.html(
    <Layout title="IA" username={c.get('username')} active="/panel/ai" ok={query(c, 'ok')} error={query(c, 'error')}>
      <PageHead title="Funciones de IA" sub={`Quién puede usar qué, cuánto lleva usado en ${monthName(month)} y el tope de gasto.`}>
        {settings?.enabled ? <State tone="ok">IA encendida</State> : <State tone="err">IA apagada para todos</State>}
      </PageHead>

      <div class="stats">
        <Stat icon="sparkles" label="Gasto del mes" value={usd(spent)}
          meter={budget > 0 ? { value: spent, max: budget, tone: spent >= budget ? 'err' : spent >= budget * 0.8 ? 'warn' : undefined } : undefined}
          hint={settings ? `${budget > 0 ? Math.round((spent / budget) * 100) : 0} % del tope de ${usd(budget)}` : 'Sin tope configurado'} />
        <Stat icon="report" label="Usos del mes" value={int(global?.calls ?? 0)} hint={global?.failed ? `${int(global.failed)} fallidos` : 'Ninguno fallido'} />
        <Stat icon="check" label="Créditos usados" value={int(global?.credits ?? 0)} hint={`${used.length} cliente(s) con IA`} />
        <Stat icon="plus" label="Excedente por cobrar" value={usd(globalOverage * creditPrice)} hint={`${int(globalOverage)} créditos extra`} />
      </div>
      {settings && global && global.costUsd >= settings.monthlyBudgetUsd * 0.8 && (
        <div class={`msg ${global.costUsd >= settings.monthlyBudgetUsd ? 'err' : 'warn'}`}>
          {global.costUsd >= settings.monthlyBudgetUsd
            ? 'Se alcanzó el tope de gasto del mes: la IA está detenida para todos los clientes hasta el mes próximo o hasta subir el tope.'
            : 'El gasto del mes pasó el 80 % del tope.'}
        </div>
      )}

      <Tabs items={[['uso', 'Uso por cliente', used.length], ['meses', 'Últimos meses'], ['asignar', 'Asignar a clientes'], ['ajustes', 'Ajustes globales']]} />

      <TabPanel id="uso" first>
      <FilterBar table="#ai-clients" placeholder="Buscar cliente" />
      <table id="ai-clients" class="stack">
        <thead><tr><th>Cliente</th><th>Configuración</th><th>Créditos usados</th><th class="num">Por cobrar</th><th class="num">Gasto real</th><th class="num">Usos</th></tr></thead>
        <tbody>
          {used.length === 0 && <tr data-static><td colspan={6} class="empty">Ningún cliente tiene IA configurada.</td></tr>}
          {used.map((cl) => {
            const m = byClient.get(cl.clientId)
            const max = cl.ai?.monthlyCredits ?? 0
            return (
              <tr data-href={aiHref(cl.clientId)}>
                <td><div class="who"><Avatar name={clientLabel(cl)} /><div><a class="name" href={aiHref(cl.clientId)}>{clientLabel(cl)}</a>
                  <small>{cl.clientId}{!cl.active && ' · inactivo'}{cl.webAccess !== true && ' · sin acceso web'}</small></div></div></td>
                <td>{aiSummary(cl.ai)}</td>
                <td><div class="metercell"><span>{int(m?.credits ?? 0)}{cl.ai ? <span class="muted"> de {int(max)}</span> : ''}</span>
                  {cl.ai && <Meter value={m?.credits ?? 0} max={max} tone={(m?.credits ?? 0) > max ? 'err' : (m?.credits ?? 0) >= max * 0.8 ? 'warn' : undefined}
                    label={`${int(m?.credits ?? 0)} de ${int(max)} créditos`} />}</div></td>
                <td class="num">{m?.overageCredits ? <><b>{usd(m.overageCredits * creditPrice)}</b><span class="sub">{int(m.overageCredits)} extra</span></> : <span class="muted">—</span>}</td>
                <td class="num">{usd(m?.costUsd ?? 0)}</td>
                <td class="num">{int(m?.calls ?? 0)}{m?.failed ? <span class="sub">{m.failed} fallidos</span> : ''}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <Help><p>UPK Web llama a Replicate (imágenes) y OpenRouter (textos) con sus propias claves (<code>REPLICATE_API_TOKEN</code>,{' '}
        <code>OPENROUTER_API_KEY</code> en Vercel): los clientes nunca las ven y las imágenes no pasan por este servidor. Aquí se
        decide quién puede usar qué, cuántos créditos cuesta cada uso y el tope de gasto. Sin configuración, nadie tiene IA.</p></Help>
      </TabPanel>

      <TabPanel id="asignar">
      <h2>Asignar configuración a varios clientes</h2>
      <p class="muted">Reemplaza la configuración de IA de los clientes marcados (el uso del mes se conserva). Se pide confirmación con la lista exacta.</p>
      <form method="post" action="/panel/ai/assign" class="grid box" data-confirm-assign>
        <ClientAiFields settings={settings} />
        <label>Clientes</label>
        <div class="picker">
          <table>
            <thead><tr><th></th><th>Cliente</th><th>Nombre</th><th>IA hoy</th></tr></thead>
            <tbody>
              {list.map((cl) => (
                <tr>
                  <td><input type="checkbox" name="clientIds" value={cl.clientId} id={`ai-${cl.clientId}`} /></td>
                  <td><label for={`ai-${cl.clientId}`}><b>{cl.clientId}</b></label></td>
                  <td>{cl.name}{!cl.active && <span class="tag inactive">inactivo</span>}{cl.webAccess !== true && <span class="tag">sin acceso web</span>}</td>
                  <td>{aiSummary(cl.ai)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <span></span><div><button class="primary">Asignar a los marcados</button></div>
      </form>

      </TabPanel>

      <TabPanel id="ajustes">
      <h2>Ajustes globales</h2>
      {!settings && <div class="msg warn">Aún no hay ajustes guardados: el formulario trae valores sugeridos. Revise los precios en la página de cada modelo antes de guardar.</div>}
      <form method="post" action="/panel/ai/settings" class="grid box">
        <label>IA activada</label>
        <div><input type="checkbox" name="enabled" value="1" checked={settings?.enabled} /> <span class="muted">Interruptor general: sin marcar, nadie usa IA.</span></div>
        <label>Tope de gasto / mes</label>
        <div><input name="monthlyBudgetUsd" type="number" min="0" step="0.01" required value={settings ? String(settings.monthlyBudgetUsd) : ''} placeholder="ej.: 20" /> USD
          <span class="muted"> (suma de todos los clientes; al llegar se detiene toda la IA)</span></div>
        <label>Precio del crédito extra</label>
        <div><input name="creditPriceUsd" type="number" min="0" step="0.001" required value={settings ? String(settings.creditPriceUsd) : ''} placeholder="ej.: 0.05" /> USD
          <span class="muted"> (para calcular lo que se cobra del excedente)</span></div>
        <label>Usos por minuto</label>
        <div><input name="perMinuteLimit" type="number" min="1" max="600" step="1" required value={settings ? String(settings.perMinuteLimit) : ''} placeholder="ej.: 20" />
          <span class="muted"> por cliente</span></div>
        {AI_FEATURES.map((f) => <FeatureFields feature={f} value={features[f]} />)}
        <span></span><div><button class="primary">Guardar ajustes</button></div>
      </form>

      </TabPanel>

      <TabPanel id="meses">
      {history.length > 1 && (
        <div class="box"><h3>Gasto real por mes</h3>
          <BarList items={history.map((m) => ({ label: monthName(m.month), value: m.costUsd, text: usd(m.costUsd) }))} /></div>
      )}
      <table>
        <thead><tr><th>Mes</th><th class="num">Usos</th><th class="num">Créditos</th><th class="num">Excedente</th><th class="num">Gasto real</th></tr></thead>
        <tbody>
          {history.length === 0 && <tr><td colspan={5} class="empty">Sin uso todavía.</td></tr>}
          {history.map((m) => (
            <tr><td>{monthName(m.month)}</td><td class="num">{int(m.calls)}</td><td class="num">{int(m.credits)}</td><td class="num">{int(overage.get(m.month) ?? 0)}</td><td class="num">{usd(m.costUsd)}</td></tr>
          ))}
        </tbody>
      </table>
      </TabPanel>
    </Layout>,
  )
})

function FeatureFields(props: { feature: AiFeature; value: AiFeatureSettings }) {
  const f = props.feature
  const v = props.value
  const info = FEATURE_INFO[f]
  const replicate = info.provider === 'replicate'
  return (
    <>
      <label>{info.label}</label>
      <div class="box" style="padding:12px 14px">
        <div style="margin-bottom:8px"><label style="cursor:pointer"><input type="checkbox" name={`${f}.enabled`} value="1" checked={v.enabled} /> Activa</label>{' '}
          <span class="muted">· {replicate ? 'Replicate' : 'OpenRouter'} · {info.description}</span></div>
        <div class="actions">
          <input name={`${f}.model`} value={v.model} placeholder={SUGGESTED_FEATURES[f].model} size={30} title="Modelo" />
          <span>Créditos <input name={`${f}.credits`} type="number" min="1" max="1000" step="1" value={String(v.credits)} style="width:80px" /></span>
          <span>Costo aprox. <input name={`${f}.estimatedCostUsd`} type="number" min="0" max="5" step="0.0001" value={String(v.estimatedCostUsd)} style="width:100px" /> USD</span>
          {f === 'readInvoice' && (
            <span title="Se suman cuando el usuario marca «Leer también los seriales»">Seriales + <input name={`${f}.serialCredits`} type="number" min="0" max="100" step="1" value={String(serialCreditsOf(v))} style="width:64px" /> créditos</span>
          )}
        </div>
        {replicate && (
          <div style="margin-top:8px"><span class="muted">Entrada del modelo (JSON con {'{{image}}'} y {'{{prompt}}'}):</span>
            <input name={`${f}.input`} value={v.input} style="width:100%;font-family:ui-monospace,Consolas,monospace;font-size:12.5px" /></div>
        )}
        {(f === 'enhancePhoto' || f === 'readInvoice' || v.prompt) && (
          <div style="margin-top:8px"><span class="muted">Instrucción:</span><textarea name={`${f}.prompt`} rows={2}>{v.prompt}</textarea></div>
        )}
      </div>
    </>
  )
}

aiPages.post('/settings', async (c) => {
  const f = await c.req.parseBody({ all: true }) as Form
  const features = {} as Record<AiFeature, AiFeatureSettings>
  for (const feature of AI_FEATURES) {
    const value: AiFeatureSettings = {
      enabled: one(f, `${feature}.enabled`) === '1',
      model: one(f, `${feature}.model`),
      credits: num(f, `${feature}.credits`),
      estimatedCostUsd: num(f, `${feature}.estimatedCostUsd`),
      input: one(f, `${feature}.input`),
      prompt: one(f, `${feature}.prompt`),
      ...(feature === 'readInvoice' ? { serialCredits: num(f, `${feature}.serialCredits`) } : {}),
    }
    const problem = featureProblem(feature, value)
    if (problem) return redirectWith(c, '/panel/ai', 'error', problem)
    features[feature] = value
  }
  const budget = num(f, 'monthlyBudgetUsd')
  const price = num(f, 'creditPriceUsd')
  const perMinute = num(f, 'perMinuteLimit')
  if (!(budget >= 0 && budget <= 100000)) return redirectWith(c, '/panel/ai', 'error', 'Indique el tope de gasto del mes (USD).')
  if (!(price >= 0 && price <= 100)) return redirectWith(c, '/panel/ai', 'error', 'Indique el precio del crédito extra (USD).')
  if (!Number.isInteger(perMinute) || perMinute < 1 || perMinute > 600) return redirectWith(c, '/panel/ai', 'error', 'Usos por minuto: un entero de 1 a 600.')
  const enabled = one(f, 'enabled') === '1'
  await saveAiSettings({
    enabled, monthlyBudgetUsd: budget, creditPriceUsd: price, perMinuteLimit: perMinute, features,
    updatedAt: new Date(), updatedBy: c.get('username'),
  })
  await audit(c.get('username'), 'ai.settings', `enabled=${enabled} budget=${budget} ` +
    AI_FEATURES.filter((x) => features[x].enabled).map((x) => `${x}:${features[x].model}/${features[x].credits}`).join(' '))
  return redirectWith(c, '/panel/ai', 'ok', 'Ajustes de IA guardados.')
})

aiPages.post('/assign', async (c) => {
  const f = await c.req.parseBody({ all: true }) as Form
  const value = readClientAi(f, c.get('username'))
  if (typeof value === 'string') return redirectWith(c, '/panel/ai', 'error', value)
  const ids = [...new Set(many(f, 'clientIds').map((x) => x.trim()).filter(Boolean))]
  if (ids.length === 0) return redirectWith(c, '/panel/ai', 'error', 'Marque al menos un cliente.')
  // Solo clientes registrados
  const found = await clients().find({ clientId: { $in: ids } }, { projection: { clientId: 1 } }).toArray()
  const valid = found.map((x) => x.clientId)
  if (valid.length !== ids.length) return redirectWith(c, '/panel/ai', 'error', 'Algún cliente marcado ya no existe. Recargue la página.')
  await clients().updateMany({ clientId: { $in: valid } }, { $set: { ai: value } })
  await audit(c.get('username'), 'ai.assign', `${valid.join(',')} enabled=${value.enabled} credits=${value.monthlyCredits} ` +
    `overage=${value.overageAllowed ? value.overageMaxCredits : 'no'} features=${value.features.join(',')}`)
  return redirectWith(c, '/panel/ai', 'ok', `Configuración de IA asignada a ${valid.length} cliente(s): ${valid.join(', ')}.`)
})

// ---------------------------------------------------------------- página de un cliente

async function clientPage(c: Context<PanelEnv>, client: Client) {
  const settings = await getAiSettings()
  const month = currentMonth()
  const [history, recent] = await Promise.all([
    aiMonthly().find({ clientId: client.clientId }).sort({ month: -1 }).limit(12).toArray(),
    aiUsage().find({ clientId: client.clientId }).sort({ createdAt: -1 }).limit(50).toArray(),
  ])
  const current = history.find((m) => m.month === month) as AiMonthly | undefined
  const price = settings?.creditPriceUsd ?? 0
  const credits = current?.credits ?? 0
  const plan = client.ai?.monthlyCredits ?? 0
  // Todos los días del mes hasta hoy (o hasta el último con uso)
  const lastDay = Math.max(1, Number(new Intl.DateTimeFormat('en', { timeZone: config.push.timeZone, day: 'numeric' }).format(new Date())), ...Object.keys(current?.days ?? {}).map(Number))
  const shortMonth = monthName(month).split(' ')[0]
  const days = Array.from({ length: lastDay }, (_, i) => {
    const n = current?.days?.[String(i + 1).padStart(2, '0')] ?? 0
    return { label: `${i + 1} de ${shortMonth}`, value: n, text: int(n) }
  })
  const byFeature = Object.entries(current?.byFeature ?? {})
    .map(([k, v]) => ({ label: FEATURE_INFO[k as AiFeature]?.label ?? k, value: v!.credits, title: `${int(v!.calls)} usos` }))
    .sort((x, y) => y.value - x.value)
  const STATUS: Record<string, string> = { reserved: 'en curso', succeeded: 'correcto', failed: 'fallido', expired: 'sin confirmar' }
  return c.html(
    <Layout title={`IA · ${clientLabel(client)}`} username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <ClientHeader cl={client} tab="ai" />
      {(!client.active || client.webAccess !== true) && (
        <div class="msg warn">El cliente {!client.active ? 'está inactivo' : 'no tiene acceso web'}: no puede usar IA aunque esté configurada. <a href={clientHref(client.clientId)}>Ver su resumen</a></div>
      )}
      {!settings?.enabled && <div class="msg warn">La IA está apagada en los ajustes globales.</div>}
      <div class="stats">
        <Stat icon="sparkles" label="Créditos del mes" value={<>{int(credits)}{plan > 0 && <small> de {int(plan)}</small>}</>}
          meter={plan > 0 ? { value: credits, max: plan, tone: credits > plan ? 'err' : credits >= plan * 0.8 ? 'warn' : undefined } : undefined} hint={monthName(month)} />
        <Stat icon="plus" label="Excedente por cobrar" value={usd((current?.overageCredits ?? 0) * price)} hint={`${int(current?.overageCredits ?? 0)} créditos extra`} />
        <Stat icon="package" label="Gasto real del mes" value={usd(current?.costUsd ?? 0)} />
        <Stat icon="report" label="Usos del mes" value={int(current?.calls ?? 0)} hint={current?.failed ? `${current.failed} fallidos` : 'Ninguno fallido'} />
      </div>
      <Tabs items={[['uso', 'Uso'], ['configuracion', 'Configuración'], ['meses', 'Por mes', history.length], ['ultimos', 'Últimos usos', recent.length]]} />

      <TabPanel id="uso" first>
        {credits === 0 ? <p class="muted">{client.ai ? 'Sin uso este mes.' : <>Este cliente no tiene IA configurada. Actívela en <a href="#configuracion">Configuración</a>.</>}</p> : (
          <div class="cols">
            <div class="box"><h3>Créditos por día</h3>
              <Columns items={days} from={days[0].label} to={days[days.length - 1].label} /></div>
            <div class="box"><h3>Créditos por función</h3>
              <BarList items={byFeature} /></div>
          </div>
        )}
      </TabPanel>

      <TabPanel id="configuracion">
      <h2>Configuración</h2>
      {!client.ai && <p class="muted">Sin configurar: el cliente no tiene IA. Complete todos los campos (no hay valores por defecto).</p>}
      <form method="post" action={`/panel/ai/clients/${encodeURIComponent(client.clientId)}`} class="grid box">
        <ClientAiFields value={client.ai} settings={settings} />
        <span></span><div class="actions">
          <button class="primary">Guardar</button>
          {client.ai && <button name="remove" value="1" class="danger" onclick="return confirm('¿Quitar la configuración de IA de este cliente?')">Quitar configuración</button>}
        </div>
      </form>

      </TabPanel>

      <TabPanel id="meses">
      <h2>Por mes</h2>
      <table>
        <thead><tr><th>Mes</th><th class="num">Usos</th><th class="num">Créditos</th><th class="num">Excedente</th><th class="num">Gasto real</th><th>Por función</th></tr></thead>
        <tbody>
          {history.length === 0 && <tr><td colspan={6} class="empty">Sin uso todavía.</td></tr>}
          {history.map((m) => (
            <tr>
              <td>{monthName(m.month)}{month === m.month && <> <span class="tag current">actual</span></>}</td>
              <td class="num">{int(m.calls)}</td><td class="num">{int(m.credits)}</td><td class="num">{int(m.overageCredits)}</td><td class="num">{usd(m.costUsd)}</td>
              <td class="muted" style="font-size:12.5px">{Object.entries(m.byFeature ?? {}).map(([k, v]) =>
                `${FEATURE_INFO[k as AiFeature]?.label ?? k}: ${v!.calls}`).join(' · ')}</td>
            </tr>
          ))}
        </tbody>
      </table>

      </TabPanel>

      <TabPanel id="ultimos">
      <h2>Últimos usos</h2>
      <table class="stack">
        <thead><tr><th>Función</th><th>Estado</th><th>Usuario</th><th class="num">Créditos</th><th class="num">Costo</th><th>Fecha</th></tr></thead>
        <tbody>
          {recent.length === 0 && <tr><td colspan={6} class="empty">Sin usos.</td></tr>}
          {recent.map((u) => (
            <tr>
              <td><b>{FEATURE_INFO[u.feature]?.label ?? u.feature}</b><span class="sub">{u.model}{u.durationMs ? ` · ${(u.durationMs / 1000).toFixed(1)} s` : ''}</span></td>
              <td><span class={`tag ${u.status === 'succeeded' ? 'ok' : u.status === 'failed' ? 'failed' : u.status === 'expired' ? 'expired' : ''}`}>{STATUS[u.status]}</span>
                {u.error && <span class="sub">{u.error}</span>}</td>
              <td>{u.userName ?? '—'}</td>
              <td class="num">{u.status === 'failed' ? <s>{u.credits}</s> : u.credits}{u.overageCredits ? <span class="sub">{u.overageCredits} extra</span> : ''}{u.serials ? <span class="sub">con seriales</span> : ''}</td>
              <td class="num">{usd(u.costUsd)}{u.costEstimated && <span class="muted" title="Costo estimado"> ≈</span>}</td>
              <td><Ago d={u.createdAt} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      </TabPanel>
    </Layout>,
  )
}

aiPages.get('/clients/:clientId', async (c) => {
  const client = await clients().findOne({ clientId: c.req.param('clientId') })
  if (!client) return redirectWith(c, '/panel/ai', 'error', 'Cliente no encontrado.')
  return clientPage(c, client)
})

aiPages.post('/clients/:clientId', async (c) => {
  const clientId = c.req.param('clientId')
  const path = `/panel/ai/clients/${encodeURIComponent(clientId)}`
  const client = await clients().findOne({ clientId }, { projection: { clientId: 1 } })
  if (!client) return redirectWith(c, '/panel/ai', 'error', 'Cliente no encontrado.')
  const f = await c.req.parseBody({ all: true }) as Form
  if (one(f, 'remove') === '1') {
    await clients().updateOne({ clientId }, { $unset: { ai: '' } })
    await audit(c.get('username'), 'ai.client.remove', clientId)
    return redirectWith(c, path, 'ok', 'Configuración de IA quitada.')
  }
  const value = readClientAi(f, c.get('username'))
  if (typeof value === 'string') return redirectWith(c, path, 'error', value)
  await clients().updateOne({ clientId }, { $set: { ai: value } })
  await audit(c.get('username'), 'ai.client', `${clientId} enabled=${value.enabled} credits=${value.monthlyCredits} ` +
    `overage=${value.overageAllowed ? value.overageMaxCredits : 'no'} daily=${value.dailyMaxCredits ?? '-'} features=${value.features.join(',')}`)
  return redirectWith(c, path, 'ok', 'Configuración de IA guardada.')
})
