import { ObjectId } from 'mongodb'
import { audit, runnerSettings, versions, type AppVersion } from './db.js'
import { jarManifest, parseWebCommandsProtocol, ValidationError } from './releases.js'
import { absolutePath } from './storage.js'
import { compareVersions } from './version.js'

/**
 * Procesador de órdenes de UPK Web en segundo plano: para clientes cuya app no lo trae (versiones viejas o
 * personalizadas), el Launcher ejecuta sin ventanas el app.jar de una versión general que sí lo trae.
 * Esa versión se elige a mano en el panel (Sincronización); el Launcher decide si hace falta según el
 * manifest de la app instalada en el cliente.
 */

/**
 * Órdenes que envía UPK Web y aplica la app (paquete comandosweb), para la leyenda del panel.
 * Si se agrega una orden nueva en la app y en la web, agregarla aquí también.
 */
export const WEB_COMMAND_TYPES: ReadonlyArray<{ entity: string; label: string; types: ReadonlyArray<[string, string]> }> = [
  { entity: 'Producto', label: 'Productos por unidad', types: [['create', 'crear'], ['patch', 'editar']] },
  { entity: 'ProductoPorPeso', label: 'Productos por peso', types: [['create', 'crear'], ['patch', 'editar']] },
  { entity: 'Categoria', label: 'Categorías', types: [['create', 'crear'], ['patch', 'renombrar'], ['delete', 'eliminar']] },
  { entity: 'Proveedor', label: 'Proveedores', types: [['create', 'crear'], ['patch', 'editar']] },
  { entity: 'Ingreso', label: 'Ingresos de mercancía', types: [['stockEntry', 'ingresar o registrar avería']] },
  { entity: 'Venta', label: 'Ventas', types: [['sale', 'facturar'], ['return', 'devolver una venta']] },
  {
    entity: 'CuentaPorCobrar', label: 'Cuentas por cobrar', types: [
      ['generic', 'cuenta genérica'], ['payment', 'abonar'], ['savedPayment', 'nuevo pago guardado'],
      ['applySaved', 'usar un pago guardado'], ['finish', 'terminar de pagar'], ['cancel', 'devolver la cuenta'],
    ],
  },
  {
    entity: 'CuentaPorPagar', label: 'Deudas con proveedores', types: [
      ['create', 'nueva deuda'], ['payment', 'abonar'], ['patch', 'editar'], ['receive', 'ingresar al inventario'],
    ],
  },
  { entity: 'Configuracion', label: 'Configuración', types: [['rate', 'tasa del dólar'], ['business', 'nombre y RIF']] },
  { entity: 'Usuario', label: 'Cuenta', types: [['password', 'cambiar la contraseña propia']] },
]

/** "Entidad" o "Entidad:tipo" (como los ve la app: Categoria, CuentaPorCobrar:generic). */
const COMMAND_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}(:[A-Za-z][A-Za-z0-9_]{0,63})?$/
const MAX_DISABLED_COMMANDS = 50

/**
 * Lista de órdenes desactivadas desde el formulario: separadas por comas, espacios o saltos de línea.
 * Rechaza las que no tienen la forma esperada (la app solo entiende "Entidad" o "Entidad:tipo").
 */
export function cleanDisabledCommands(input: string): string[] {
  const items = input.split(/[\s,]+/).map((v) => v.trim()).filter(Boolean)
  const invalid = items.filter((v) => !COMMAND_PATTERN.test(v))
  if (invalid.length > 0) {
    throw new ValidationError(`Órdenes no válidas: ${invalid.slice(0, 5).join(', ')}. Use "Entidad" o "Entidad:tipo" (p. ej. Categoria, Venta:return).`)
  }
  const unique = [...new Set(items)]
  if (unique.length > MAX_DISABLED_COMMANDS) throw new ValidationError(`Máximo ${MAX_DISABLED_COMMANDS} órdenes desactivadas`)
  return unique
}

/**
 * Protocolo de órdenes web de una versión. Las subidas antes de registrarlo no lo tienen: se lee del
 * manifest del jar en disco y se guarda (también null), así solo se abre el jar una vez.
 */
export async function versionProtocol(v: AppVersion): Promise<number | null> {
  if (v.webCommandsProtocol !== undefined) return v.webCommandsProtocol
  const protocol = parseWebCommandsProtocol(await jarManifest(absolutePath(v.path)))
  await versions().updateOne({ _id: v._id }, { $set: { webCommandsProtocol: protocol } })
  v.webCommandsProtocol = protocol
  return protocol
}

/** Versiones que pueden ejecutarse en segundo plano: traen el procesador y no están retiradas. Mayor primero. */
export async function runnerCandidates(): Promise<AppVersion[]> {
  const all = await versions().find({ state: { $ne: 'retired' } }).toArray()
  const withProtocol: AppVersion[] = []
  for (const v of all) {
    if ((await versionProtocol(v)) !== null) withProtocol.push(v)
  }
  return withProtocol.sort((a, b) => compareVersions(b.number, a.number))
}

/** Versión elegida en el panel, si sigue siendo válida (existe, no está retirada y trae el procesador). */
export async function currentRunner(): Promise<AppVersion | null> {
  const s = await runnerSettings().findOne({ _id: 'webCommandsRunner' })
  if (!s?.versionId) return null
  const v = await versions().findOne({ _id: s.versionId, state: { $ne: 'retired' } })
  return v && (await versionProtocol(v)) !== null ? v : null
}

/** Elige la versión (null = ninguna). Solo acepta una de runnerCandidates. */
export async function setRunner(versionId: ObjectId | null, username: string): Promise<AppVersion | null> {
  let chosen: AppVersion | null = null
  if (versionId) {
    chosen = (await runnerCandidates()).find((v) => v._id!.equals(versionId)) ?? null
    if (!chosen) throw new ValidationError('Esa versión no existe, está retirada o no trae el procesador de órdenes web')
  }
  await runnerSettings().updateOne(
    { _id: 'webCommandsRunner' },
    { $set: { versionId: chosen?._id ?? null, updatedAt: new Date(), updatedBy: username } },
    { upsert: true },
  )
  await audit(username, 'webCommands.runner', chosen ? `${chosen.number} (${chosen._id!.toHexString()})` : 'ninguna')
  return chosen
}
