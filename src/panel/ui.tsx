import type { Child } from 'hono/jsx'
import { config } from '../lib/config.js'
import { ago } from '../lib/syncHealth.js'

/** Piezas visuales comunes del panel: íconos, fechas, encabezados, cifras, medidores, barras, pestañas y buscadores. */

export type Tone = 'ok' | 'warn' | 'err' | 'off'

const ICONS = {
  home: 'M3 11l9-8 9 8M5 9.5V21h5v-6h4v6h5V9.5',
  package: 'M12 3l8.5 4.7v8.6L12 21l-8.5-4.7V7.7zM3.7 7.8L12 12.4l8.3-4.6M12 12.4V21',
  history: 'M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.4M3.5 3.5v5h5M12 7.5V12l3.2 2',
  rocket: 'M12 3c3.6 2 5 5.4 5 9l-2.5 3.5h-5L7 12c0-3.6 1.4-7 5-9zM7 12l-3 3.5 3.8.8M17 12l3 3.5-3.8.8M12 18.5V21M12 8.8v.1',
  users: 'M9 11.5a3.75 3.75 0 1 0 0-7.5 3.75 3.75 0 0 0 0 7.5zM2.5 20c.4-3.6 3-5.5 6.5-5.5s6.1 1.9 6.5 5.5M16 4.4a3.7 3.7 0 0 1 0 6.8M18 14.9c2 .8 3.2 2.5 3.5 5.1',
  sync: 'M20 8a8.5 8.5 0 0 0-15.3-1M4 3.5V8h4.5M4 16a8.5 8.5 0 0 0 15.3 1M20 20.5V16h-4.5',
  sparkles: 'M11 4l1.9 5.1L18 11l-5.1 1.9L11 18l-1.9-5.1L4 11l5.1-1.9zM18.5 15.5v5M16 18h5M19 3v3M17.5 4.5h3',
  report: 'M5 3.5h9l5 5V20.5H5zM14 3.5V8.5h5M8.5 12.5h7M8.5 16.5h5',
  shield: 'M12 3l7.5 2.8V11c0 4.8-3 8.2-7.5 10-4.5-1.8-7.5-5.2-7.5-10V5.8zM9 11.8l2.2 2.2 4-4.2',
  key: 'M8 19.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM11.2 11.8L20 3M16.5 6.5l3 3',
  phone: 'M7 2.5h10v19H7zM10.5 18.5h3',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20.5c.5-4 3.5-6 7.5-6s7 2 7.5 6',
  search: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.3 15.3L20.5 20.5',
  alert: 'M12 3.5L2.5 20h19zM12 10v4.5M12 17.2v.1',
  check: 'M4.5 12.5l5 5 10-11',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.5 3.7 5.5 3.7 9S14.5 18.5 12 21c-2.5-2.5-3.7-5.5-3.7-9S9.5 5.5 12 3z',
  store: 'M4 9.5V20.5h16V9.5M3 9.5L5 3.5h14l2 6c0 3-4.5 3-4.5 0 0 3-4.5 3-4.5 0 0 3-4.5 3-4.5 0 0 3-4.5 3-4.5 0zM9.5 20.5V15h5v5.5',
  monitor: 'M3 4h18v12.5H3zM8.5 20.5h7M12 16.5v4',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3.5 2',
  help: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.5 9.5c0-3.3 5-3.3 5 0 0 2-2.5 2-2.5 4.3M12 16.8v.1',
  pause: 'M8.5 5v14M15.5 5v14',
  plus: 'M12 5v14M5 12h14',
  chevron: 'M9 5l7 7-7 7',
  link: 'M10 14a4 4 0 0 0 5.7 0l3.5-3.5a4 4 0 0 0-5.7-5.7L12 6.3M14 10a4 4 0 0 0-5.7 0l-3.5 3.5a4 4 0 0 0 5.7 5.7L12 17.7',
} as const
export type IconName = keyof typeof ICONS

export function Icon(props: { name: IconName }) {
  return <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d={ICONS[props.name]} /></svg>
}

// ---------------------------------------------------------------- fechas y números

const dateFormat = (withYear: boolean) => new Intl.DateTimeFormat('es-PE', {
  timeZone: config.timeZone, day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), hour: 'numeric', minute: '2-digit',
})
const SHORT_DATE = dateFormat(false)
const LONG_DATE = dateFormat(true)
const YEAR = new Intl.DateTimeFormat('en', { timeZone: config.timeZone, year: 'numeric' })
const DAY = new Intl.DateTimeFormat('es-PE', { timeZone: config.timeZone, weekday: 'long', day: 'numeric', month: 'long' })
const TIME = new Intl.DateTimeFormat('es-PE', { timeZone: config.timeZone, hour: 'numeric', minute: '2-digit' })

/** «21 dic, 10:49 p. m.»; con el año solo si no es el actual. Los espacios no se parten en dos líneas. */
export function formatDate(d: Date | null | undefined): string {
  if (!d) return '—'
  const date = new Date(d)
  const f = YEAR.format(date) === YEAR.format(new Date()) ? SHORT_DATE : LONG_DATE
  return f.format(date).replace(/ /g, '\u00a0')
}

export const formatDay = (d: Date) => DAY.format(new Date(d))
export const formatTime = (d: Date) => TIME.format(new Date(d)).replace(/ /g, '\u00a0')

export function formatSize(bytes: number): string {
  return (bytes / 1048576).toFixed(1) + ' MB'
}

export const formatInt = (n: number) => n.toLocaleString('es-VE')
/** Dólares; por debajo de 1 muestra hasta 4 decimales (los costos de IA son centavos). */
export const formatUsd = (n: number) =>
  `$${n.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: n > 0 && n < 1 ? 4 : 2 })}`

/** «hace 3 h» con la fecha completa al pasar el cursor; pasada una semana, la fecha. */
export function Ago(props: { d: Date | null | undefined; none?: string }) {
  if (!props.d) return <span class="muted">{props.none ?? '—'}</span>
  const d = new Date(props.d)
  const recent = Date.now() - d.getTime() < 7 * 86_400_000
  return <time datetime={d.toISOString()} title={LONG_DATE.format(d)}>{recent ? ago(d) : formatDate(d)}</time>
}

/** Plural sencillo: `plural(2, 'cliente')` → «2 clientes». */
export const plural = (n: number, one: string, many = `${one}s`) => `${formatInt(n)} ${n === 1 ? one : many}`

// ---------------------------------------------------------------- encabezados y textos

export function PageHead(props: { title: Child; sub?: Child; children?: Child }) {
  return (
    <div class="head">
      <div><h1>{props.title}</h1>{props.sub && <p>{props.sub}</p>}</div>
      {props.children && <div class="actions">{props.children}</div>}
    </div>
  )
}

/** Explicación plegada: los datos van primero y el detalle se abre solo cuando hace falta. */
export function Help(props: { title?: string; children?: Child }) {
  return (
    <details class="help">
      <summary><Icon name="help" />{props.title ?? '¿Cómo funciona?'}</summary>
      <div>{props.children}</div>
    </details>
  )
}

/** Punto de color + texto: el estado nunca depende solo del color. */
export function State(props: { tone: Tone; title?: string; children?: Child }) {
  return <span class={`state ${props.tone}`} title={props.title}>{props.children}</span>
}

const BANNER_ICON: Record<Tone, IconName> = { ok: 'check', warn: 'alert', err: 'alert', off: 'pause' }

export function Banner(props: { tone: Tone; title: Child; children?: Child }) {
  return (
    <div class={`banner ${props.tone}`}>
      <span class="mark"><Icon name={BANNER_ICON[props.tone]} /></span>
      <div><b>{props.title}</b>{props.children && <p>{props.children}</p>}</div>
    </div>
  )
}

export function Avatar(props: { name: string; big?: boolean; owner?: boolean }) {
  const words = props.name.split(/[\s·._-]+/).filter((w) => /[\p{L}\p{N}]/u.test(w))
  const text = ((words[0]?.[0] ?? '?') + (words[1]?.[0] ?? words[0]?.[1] ?? '')).toUpperCase()
  return <span class={`avatar${props.big ? ' big' : ''}${props.owner ? ' owner' : ''}`} aria-hidden="true">{text}</span>
}

// ---------------------------------------------------------------- cifras y gráficos

export function Meter(props: { value: number; max: number; tone?: 'warn' | 'err'; label: string }) {
  const pct = props.max > 0 ? Math.min(100, (props.value / props.max) * 100) : props.value > 0 ? 100 : 0
  return (
    <div class={`meter ${props.tone ?? ''}`} role="img" aria-label={props.label} title={props.label}>
      <i style={`width:${pct.toFixed(1)}%`}></i>
    </div>
  )
}

export function Stat(props: {
  label: string; value: Child; hint?: Child; icon?: IconName; tone?: 'warn' | 'err'; href?: string
  meter?: { value: number; max: number; tone?: 'warn' | 'err' }
  /** El valor es un texto (un estado o una versión), no una cifra. */
  text?: boolean
}) {
  const inner = (
    <>
      <span class="t">{props.icon && <Icon name={props.icon} />}{props.label}</span>
      <b>{props.value}</b>
      {props.meter && <Meter {...props.meter} label={props.label} />}
      {props.hint && <span class="h">{props.hint}</span>}
    </>
  )
  const cls = `stat ${props.tone ?? ''}${props.text ? ' text' : ''}`
  return props.href ? <a class={cls} href={props.href}>{inner}</a> : <div class={cls}>{inner}</div>
}

/** Barras horizontales de una sola serie: nombre, barra y valor. */
export function BarList(props: { items: { label: Child; value: number; text?: string; dim?: boolean; title?: string }[] }) {
  const max = Math.max(1, ...props.items.map((i) => i.value))
  return (
    <div class="bars">
      {props.items.map((i) => (
        <>
          <span class="lbl">{i.label}</span>
          <span class="bar" title={i.title}>{i.value > 0 && <i class={i.dim ? 'dim' : ''} style={`width:${((i.value / max) * 100).toFixed(1)}%`}></i>}</span>
          <span class="val">{i.text ?? formatInt(i.value)}</span>
        </>
      ))}
    </div>
  )
}

/** Columnas en el tiempo (una serie): el valor de cada una sale al pasar el cursor; solo se rotula la mayor. */
export function Columns(props: { items: { label: string; value: number; text: string }[]; from: string; to: string }) {
  const max = Math.max(1, ...props.items.map((i) => i.value))
  const top = props.items.findIndex((i) => i.value === max)
  return (
    <div>
      <div class="columns">
        {props.items.map((i, n) => {
          const h = (i.value / max) * 100
          return (
            <div class="col" data-tip={`${i.label}: ${i.text}`} tabindex={0} role="img" aria-label={`${i.label}: ${i.text}`}>
              {i.value > 0 && <i style={`height:max(2px,${h.toFixed(1)}%)`}></i>}
              {n === top && i.value > 0 && <em style={`bottom:${h.toFixed(1)}%`}>{i.text}</em>}
            </div>
          )
        })}
      </div>
      <div class="axis"><span>{props.from}</span><span>{props.to}</span></div>
    </div>
  )
}

// ---------------------------------------------------------------- pestañas y buscadores

/** Pestañas dentro de una página. Sin JavaScript se ven todas las secciones seguidas. */
export function Tabs(props: { items: [id: string, label: string, count?: number][] }) {
  return (
    <div class="tabs" data-tabs>
      {props.items.map(([id, label, count], i) => (
        <a href={`#${id}`} data-tab={id} class={i === 0 ? 'active' : ''}>{label}{count ? <span class="muted"> {formatInt(count)}</span> : ''}</a>
      ))}
    </div>
  )
}

export function TabPanel(props: { id: string; first?: boolean; children?: Child }) {
  return <section data-tab-panel={props.id} class={props.first ? 'active' : ''}>{props.children}</section>
}

/** Buscador y filtros de la tabla `table` (selector). Cada filtro muestra las filas con ese valor en data-flags. */
export function FilterBar(props: { table: string; placeholder: string; value?: string; flags?: [flag: string, label: string, count: number][]; children?: Child }) {
  return (
    <div class="toolbar" data-filter={props.table}>
      <label class="search js-only"><Icon name="search" />
        <input type="search" data-q placeholder={props.placeholder} aria-label={props.placeholder} value={props.value ?? ''} autocomplete="off" /></label>
      {props.flags?.filter(([flag, , n]) => !flag || n > 0).map(([flag, label, n]) => (
        <button type="button" class={`chip js-only${flag ? '' : ' active'}`} data-flag={flag} aria-pressed={flag ? 'false' : 'true'}>{label} <span class="n">{formatInt(n)}</span></button>
      ))}
      {props.children}
    </div>
  )
}
