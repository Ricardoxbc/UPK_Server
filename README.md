# UPK Server

Servidor de versiones y actualizaciones del sistema **UPK**. Lo consulta **UPK Launcher** en cada
inicio para saber si hay una versión nueva **para su cliente**, descargarla y reportar el resultado.
Incluye un panel web para publicar versiones, elegir qué clientes las reciben y ver qué versión
tiene cada uno.

- **Node 22 + Hono + TypeScript**, panel con JSX en el servidor (sin React en el navegador).
- **MongoDB** (el existente en el VPS), base propia `upk_server`.
- Los jar se guardan en disco (`DATA_DIR`, volumen `/data`) y se sirven con `Range` (el Launcher
  reanuda descargas canceladas).
- Ligero: ~60 MB de RAM en ejecución.
- Código en inglés (camelCase); comentarios e interfaz en español.

## Versiones por cliente

Cada cliente tiene su propia versión de la app (puede ser personalizada). Por eso **una versión
existe solo para los clientes asignados**:

- El cliente se identifica por el `cliente.id` del `launcher.properties` de su instalación.
- Una versión (un `app.jar` firmado) se asigna a uno o varios clientes. Un cliente recibe **la mayor
  versión publicada que tenga asignada**; las de otros clientes no existen para él.
- La descarga también exige el cliente: nadie puede bajar la versión de otro.
- El Launcher ignora cualquier respuesta cuyo `clientId` no sea el suyo, y una instalación con
  `cliente.id` vacío o `CLIENTE_DEMO` nunca se actualiza.
- **Global**: casilla que marca una versión como la versión general de la app. No cambia a quién
  se entrega (eso lo deciden los clientes asignados); sirve para el **Historial global**.

Casos típicos:
| Caso | Qué hacer |
|---|---|
| Cambio solo para el cliente A | Subir la versión asignada solo a `A` |
| Nueva versión general para A, B y C | Subirla con **Global** y asignarla a A, B, C (botón "Marcar los que están en versión global"; los clientes con versión personalizada quedan sin marcar) |
| Cliente nuevo | Agregarlo en **Clientes** antes de instalar (si su Launcher consulta primero, queda en *Por aprobar*) y asignarle su versión |

Reglas que evitan errores: solo se puede asignar a clientes registrados (evita errores de tipeo),
un cliente no puede tener dos versiones con el mismo número, una versión publicada debe tener al
menos un cliente, y antes de publicar se pide confirmar la lista exacta de clientes (avisando si
alguno tiene hoy una versión personalizada).

## Seguridad: la firma

Los jar se **firman en la PC del desarrollador** (`Firmador`, dentro de `Launcher.jar`) con la clave
privada, que **nunca sube al servidor**. El servidor solo tiene la clave pública
(`PUBLIC_KEY_B64`) y **rechaza** cualquier jar cuya firma no coincida. Cada Launcher vuelve a
verificar SHA-256 y firma antes de instalar.

## Publicar una versión

### Opción 1: `Firmador publicar` (recomendada)
Firma y sube en un paso desde la PC de desarrollo:

```powershell
$env:UPK_TOKEN = "upk_…"   # panel → Tokens
java -cp Launcher.jar com.upksoft.launcher.tools.Firmador publicar app.jar C:\ruta\segura\private_key.b64 `
     --url https://upk-server.xxxx.easypanel.host --clientes CLI_A,CLI_B,CLI_C --global --notas "Novedades"
```
Opciones: `--clientes` (cliente.id separados por coma; deben existir en el servidor), `--global`,
`--obligatoria`, `--borrador` (sube sin publicar; los clientes se pueden elegir luego en el panel),
`--version 1.5.0` (por defecto la `Implementation-Version` del jar).

### Opción 2: desde el panel
**Versiones → Subir versión** pide la **firma** y, opcionalmente, el **SHA-256**. Ambos salen de:

```powershell
java -cp Launcher.jar com.upksoft.launcher.tools.Firmador firmar app.jar C:\ruta\segura\private_key.b64
```
Imprime dos líneas: `"sha256": "…"` y `"firma": "…"`. Pegue el valor de `firma` en *Firma (Base64)*
y, si quiere, el de `sha256` en *SHA-256* (el servidor lo compara con el del archivo recibido).
Hay que repetirlo con **cada nuevo app.jar**: la firma depende del contenido exacto del archivo.

## Desarrollo local

```bash
npm install
cp .env.example .env      # completar MONGO_URL, SESSION_SECRET, PUBLIC_KEY_B64, ADMIN_*
# en local por http: SECURE_COOKIE=false y BASE_URL=http://127.0.0.1:3000
npm run dev               # recarga en caliente
```
Panel: http://127.0.0.1:3000/panel · Salud: `/health`

## Despliegue en EasyPanel

1. **MongoDB** (servicio existente): crear la base y un usuario solo para ella:
   ```js
   use upk_server
   db.createUser({ user: "upk_server", pwd: "<clave>", roles: [{ role: "readWrite", db: "upk_server" }] })
   ```
2. **Nuevo servicio App** → origen GitHub `Ricardoxbc/UPK_Server`, rama `main`, **Build Path `/`**
   (el Dockerfile está en la raíz del repo), construcción **Dockerfile**. Activar el despliegue
   automático al hacer push.
3. **Montaje**: volumen en `/data` (aquí quedan los jar; incluirlo en los respaldos). **Imprescindible**:
   sin volumen, cada redespliegue borra los jar y los clientes reciben error 500 al descargar (el panel
   marca esas versiones como "archivo faltante" y el log del servicio lo avisa al arrancar).
4. **Dominio**: la URL https que ofrece EasyPanel; puerto interno `3000`.
5. **Variables de entorno** (ver `.env.example`): `MONGO_URL`, `MONGO_DB`, `SESSION_SECRET`,
   `PUBLIC_KEY_B64`, `BASE_URL`, `ADMIN_USER`, `ADMIN_PASSWORD`.
6. **Recursos**: límite de memoria 256 MB (Node usa `--max-old-space-size=160`).
7. Desplegar, entrar al panel con el administrador inicial y **quitar `ADMIN_PASSWORD`**.
   (Para restablecer una clave: consola del servicio → `npm run create-admin -- <usuario> <clave>`.)
   En **Cuenta**, activar la verificación en dos pasos y guardar los códigos de recuperación. Sin teléfono ni códigos:
   consola del servicio → `npm run reset-2fa -- <usuario>`.
8. Panel → **Tokens** → crear un token de publicación para la PC de desarrollo.

EasyPanel muestra las variables de entorno en el log de construcción (`--build-arg`): no comparta
ese log. El servidor se respalda solo cada día: ver *Si se pierde el VPS*.

## Cómo decide qué ofrecer

Para el cliente `X` con versión local `L`, solo con las versiones **publicadas asignadas a X**:
- **target** = la mayor. Un cliente **inactivo** no recibe nada.
- **minVersion** = la mayor obligatoria ≤ target.
- **mandatory** = hay alguna obligatoria entre `L` (exclusive) y target (inclusive).
- **message** = notas de todas las versiones que se salta.

Para deshacer una versión: retirarla (el cliente vuelve a ver la anterior asignada, pero el
Launcher nunca baja de versión) y publicar una nueva mayor.

## Launcher (autoactualización del propio Launcher.jar)

Menú **Launcher** del panel. Hay **una sola versión actual** del Launcher para todos los clientes
activos (no es por cliente); las anteriores quedan en el historial (se conservan los archivos de las
3 últimas).

**Publicar**: `Firmador publicar-launcher target/Launcher.jar private_key.b64 --url https://… [--notas "…"]`
(o el formulario del panel con la firma de `Firmador firmar`). La versión es la `Implementation-Version`
del jar = `<version>` del `pom.xml` del Launcher: **súbala antes de compilar**. El servidor rechaza el jar si:
- la versión no es mayor que la actual (para volver atrás, se republica el código anterior con un número mayor);
- el manifest dice otra versión, o `Main-Class` no es `com.upksoft.launcher.LauncherMain`;
- la firma no es válida;
- trae **otra clave pública** (`update_public_key.b64`): los equipos ya no podrían verificar nada más;
- tiene clases para un Java mayor que 8.

**Entrega**: `/update` agrega `launcher` (versión, sha256, firma y una URL firmada con HMAC que
vence en 10 minutos) solo si el Launcher informó `launcherVersion` y es menor, el cliente está
activo y la distribución no está en pausa (botón *Pausar distribución*). Los Launcher anteriores a
1.1.0 no informan su versión ni saben autoactualizarse: se instalan a mano una vez.

**Enlace público temporal**: el panel genera un enlace de descarga del Launcher actual que dura
5/15/30/60 minutos y admite 1/3/10 descargas (las continuaciones `Range` no cuentan). Se muestra una
sola vez (se guarda el hash), se puede revocar y queda en Auditoría.

**Registro**: *Equipos* muestra la versión del Launcher de cada equipo (los antiguos, "antiguo"), y
*Reportes de autoactualización* los resultados (`updated`, `failed`, `reverted`), que también salen en
**Reportes** con la etiqueta *Launcher*.

## Respaldos de los negocios

UPK Sync 1.10.0+ copia la base completa de cada negocio una vez al día y la sube directo a un bucket privado de R2 (no pasa por
este servidor). Se ve y se configura en la pestaña **Respaldo** de cada cliente; el resumen, en *Sincronización › Respaldos*.

Configurar una sola vez:
1. Cloudflare → **R2** → *Create bucket* (ej. `upk-respaldos`). No activar *Public access* ni dominio, ni conectarlo a un Worker.
2. R2 → *Manage API tokens* → *Create API token*: permiso **Object Read & Write**, solo para ese bucket.
3. EasyPanel → variables `BACKUP_R2_ACCOUNT_ID`, `BACKUP_R2_ACCESS_KEY_ID`, `BACKUP_R2_SECRET_ACCESS_KEY` y `BACKUP_R2_BUCKET`.

Las copias **de los negocios no están cifradas** por UPK: quien entre al panel o a esa cuenta de Cloudflare puede leerlas. Para restaurar, ver la
ayuda de la pestaña: siempre en una base nueva, y comprobarla antes de reemplazar la actual.

## Si se pierde el VPS

Con las variables `BACKUP_R2_*` y `BACKUP_ENCRYPTION_KEY`, el servidor se copia solo cada madrugada (desde las 3:00 de `TIMEZONE`) al mismo bucket, en
`_server/`: 7 copias, una por día de la semana. Se ve en *Sincronización › Respaldos › Este servidor* y avisa en Inicio si falla.

| Incluye | No incluye (guárdelo aparte) |
|---|---|
| La base de UPK Server completa | **Las variables de entorno** de EasyPanel, sobre todo `BACKUP_ENCRYPTION_KEY`: copia actual en un gestor de claves |
| De cada negocio: productos, catálogo, pedidos, ajustes de la web y todo lo que UPK Sync no copia | La clave privada de firma y las claves de Cloudflare |
| Los app.jar publicados, el Launcher actual y los paquetes de Sync en uso | n8n y cualquier otra base del mismo Mongo |

Ventas, clientes, deudas, ingresos y usuarios no van: cada equipo los vuelve a enviar desde su MariaDB.

**Clave del respaldo.** La copia lleva las claves de las bases de todos los negocios, así que va cifrada (AES-256-GCM), igual que la
lista de copias; los jar no, porque son los mismos que se entregan. Sin una clave válida no se sube nada y el panel lo avisa. Para
generarla (64 caracteres hexadecimales):
```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
- Guárdela **fuera del VPS y de la cuenta de Cloudflare** (gestor de claves o papel): si se pierde, las copias no sirven.
- No la cambie: con otra, el servidor no puede leer las copias que hay y deja de respaldar, sin tocarlas. Para empezar de cero con una
  clave nueva, borre a mano `_server/manifest.enc` en R2; las copias anteriores dejan de estar en la lista y se reemplazan en una semana.
- Un archivo cortado, alterado o cifrado con otra clave se rechaza al restaurar, antes de escribir nada.

Los respaldos diarios de los negocios son aparte y siguen sin cifrar (ver arriba).

**Levantarlo en otro servidor:**
1. VPS nuevo con EasyPanel: MongoDB con TLS y puerto público, y este servicio con su volumen `/data` y **las mismas variables**
   (cambian `MONGO_URL`, `BASE_URL` y `MONGO_PUBLIC_HOST` si cambió la dirección). `SESSION_SECRET`, `PUBLIC_KEY_B64` y `BACKUP_ENCRYPTION_KEY`, las de antes.
2. Consola del servicio:
   ```sh
   npm run restore -- list            # qué copias hay
   npm run restore -- server          # base y archivos (--copy day-3 para otra)
   ```
   Reinicie el servicio y entre con su usuario y clave de siempre.
3. Bases de los negocios. Crea cada usuario con su misma clave, restaura sus datos, cambia la dirección guardada y pide a cada
   equipo que reconstruya su copia. Con un espacio delante, la clave no queda en el historial:
   ```sh
    MONGO_ADMIN_URL='mongodb://root:CLAVE@host-interno:27017/?authSource=admin' npm run restore -- clients --host mongo.nuevo.com:3030
   ```
4. Vercel → `UPK_SERVER_URL`, y la dirección de los pedidos del catálogo en Cloudflare Pages, si cambió la del servidor.

Nunca escribe sobre una base con datos, y se puede repetir. Un servidor recién instalado no puede pisar las copias del anterior: con
la base vacía no respalda, y si las copias son de otro servidor pide aceptarlo en el panel. Los equipos que ya usan el
dominio propio solo necesitan que apunte a la IP nueva; en los demás hay que cambiar `update.api.url` a mano.

## Diagnóstico

Logs del servicio (EasyPanel → servicio → Logs):
- `[api] GET /api/v1/update?clientId=… → 200 (4 ms)`: una línea por petición del Launcher.
- `[download] Falta el archivo de la versión …`: el jar no está en `DATA_DIR` (volumen no persistente).
- `[storage] …`: al arrancar, `DATA_DIR` sin permiso de escritura o versiones publicadas sin archivo.

En el panel: **Reportes** muestra el resultado de cada intento con el motivo del fallo, y
**Versiones** marca "archivo faltante" / "archivo dañado". El nombre del jar subido no importa:
siempre se guarda y se sirve como `app.jar`.

## API

| Método y ruta | Uso |
|---|---|
| `GET /api/v1/update?clientId=ID&version=X[&machine=PC&machineId=HASH&mode=servidor&launcherVersion=Y]` | Consulta del Launcher. Actualiza el cliente (un ID que no existe no se crea: queda en *Clientes › Por aprobar*) y, si el registro de equipos está activo, el equipo |
| `GET /api/v1/downloads/{versionId}?clientId&expires&sig` | URL firmada que entrega `/update` (6 h). Jar de una versión publicada asignada a ese cliente (admite `Range`) |
| `POST /api/v1/report` | `{clientId, machine, fromVersion, toVersion, result, detail}`; `result` = updated / cancelled / failed / reverted / skipped / postponed |
| `POST /api/v1/identify` | `{clientId, version, machine, hasApp}`: el Launcher sin `launcher.properties` verifica ID + versión (última publicada). No crea clientes; registra cada intento (panel → Clientes → Identificaciones) |
| `POST /api/v1/components/backup/start` y `/finish` | Respaldo diario (UPK Sync, `X-Client-Key`): entrega la URL firmada para subir la copia a R2 y comprueba que llegó |
| `POST /api/admin/versions` | Subida (multipart: `jar`, `version`, `signature`, `sha256`, `notes`, `mandatory`, `isGlobal`, `publish`, `clientIds`). `Authorization: Bearer <token>` |
| `GET /api/v1/launcher/downloads/{id}?clientId&expires&sig` | Launcher actual para la autoactualización (URL firmada que entrega `/update`, 10 min) |
| `GET /api/v1/launcher/link/{token}` | Enlace público temporal creado en el panel |
| `POST /api/admin/launcher` | Nueva versión del Launcher (multipart: `jar`, `version`, `signature`, `sha256`, `notes`). Con token |
| `GET /api/admin/clients` | Clientes registrados (con token) |
| `GET /health` | Comprobación de vida |

Respuesta de ejemplo:
```json
{ "clientId": "CLI_A", "hasUpdate": true, "newVersion": "1.5.0",
  "downloadUrl": "https://…/api/v1/downloads/6b08…?clientId=CLI_A&expires=…&sig=…", "sha256": "…", "signature": "…",
  "minVersion": "1.5.0", "mandatory": true, "message": "Notas" }
```
La respuesta puede traer `newApiUrl`: el Launcher la guarda como su `update.api.url` (ver *Dominio propio*).

## Dominio propio

Los equipos guardan la dirección de este servidor. Con un dominio suyo, cambiar de VPS es cambiar un registro DNS.
1. Registro DNS tipo A, por ejemplo `api.midominio.com` → IP del VPS. En Cloudflare, en **Solo DNS** (nube gris): el proxy no deja subir
   más de 100 MB.
2. EasyPanel → este servicio → *Domains*: agregue el dominio (mismo puerto, con HTTPS) **sin quitar el de siempre**.
3. Panel → *Launcher › Dirección*: escriba el dominio. Solo se guarda si llega a este mismo servidor, con certificado válido.
4. Marque los clientes, uno primero. Cada equipo cambia al abrir el sistema, y la tabla dice cuáles ya lo usan. Desmarcarlo lo devuelve.
   Conviene tener antes el Launcher 1.4.0: prueba la dirección antes de guardarla y vuelve a la anterior si deja de responder.
5. Con todos mudados: `BASE_URL`, `UPK_SERVER_URL` de Vercel y de Cloudflare Pages, al dominio. Mantenga viva la dirección de siempre.

Renueve el dominio a tiempo (pago automático). `NEW_API_URL` solo vale si no hay dominio guardado en el panel, y es para todos a la vez.

## Datos (MongoDB `upk_server`)

`versions`, `clients`, `reports` (caducan a los 180 días; `component: launcher` para el Launcher), `admins`,
`apiTokens` (solo el hash), `auditLog`, `launcherReleases`, `launcherLinks` (solo el hash; se borran 30 días
después de vencer), `settings` (`_id: launcher` → `distribution`), `owners` (titulares: la persona dueña de varios
clientes; cada cliente apunta a uno con `ownerId`), `clientRequests` (Launchers con un ID que no existe; 30 días),
`webLoginAttempts` (intentos de contraseña de UPK Web; 15 minutos). Los índices se crean al arrancar.
