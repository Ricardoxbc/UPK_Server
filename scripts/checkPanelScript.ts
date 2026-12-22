import { PANEL_SCRIPT } from '../src/panel/script.js'

/**
 * Parte de `npm run build`: compila (sin ejecutar) el JavaScript del panel. TypeScript no lo revisa porque es un texto, y
 * con un error de sintaxis el navegador descarta el archivo entero.
 */
try {
  new Function(PANEL_SCRIPT)
} catch (e) {
  console.error(`panel.js no es JavaScript válido (src/panel/script.ts): ${e instanceof Error ? e.message : e}`)
  process.exit(1)
}
