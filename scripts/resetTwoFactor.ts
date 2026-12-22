/**
 * Quita la verificación en dos pasos de un administrador (teléfono perdido y sin códigos de recuperación) y cierra sus
 * sesiones.
 *   npm run reset-2fa -- <usuario>
 * (en EasyPanel: consola del servicio, con las mismas variables de entorno).
 */
import { admins, audit, connect, disconnect } from '../src/lib/db.js'

const [username] = process.argv.slice(2)
if (!username) {
  console.error('Uso: npm run reset-2fa -- <usuario>')
  process.exit(1)
}

await connect()
const r = await admins().updateOne({ username }, { $unset: { twoFactor: '', twoFactorPending: '' }, $inc: { sessionVersion: 1 } })
if (r.matchedCount) await audit('consola', 'account.2fa.reset', username)
console.log(r.matchedCount ? `"${username}" ya entra solo con su clave. Actívela de nuevo en Cuenta.` : `No existe el administrador "${username}".`)
await disconnect()
