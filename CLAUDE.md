# UPK_Server — contexto para Claude

Servidor de versiones/actualizaciones que consulta **UPK Launcher** (`../UPK_Launcher`, Java 8). Uso y despliegue:
`README.md`. Decisiones: `../UPK_Launcher/docs/PROPUESTA_SERVIDOR.md`.

## Reglas del dueño
- **Código en inglés y camelCase** (identificadores, archivos, rutas, JSON, campos de Mongo, variables de entorno).
  Solo comentarios, textos de la interfaz y explicaciones en español.
- VPS con EasyPanel (7,8 GB compartidos con los n8n de los agentes) → **ligero** (Hono, sin Next.js/Spring; contenedor con
  límite 256 MB, `--max-old-space-size=160`). Mongo (`aury`): `--wiredTigerCacheSizeGB 0.5`, límite 1 GB y `requireTLS`.
- MongoDB existente (driver oficial, sin ORM). Jar en disco (`DATA_DIR`), nunca completos en memoria (busboy + streams).
- La clave privada **nunca** llega al servidor; solo `PUBLIC_KEY_B64` (= `update_public_key.b64` del Launcher).
- **Cada cliente tiene su propia versión (personalizada)**. Una versión existe solo para sus `clientIds`. Nunca se
  debe actualizar un cliente por error: asignar solo a clientes registrados, sin números repetidos por cliente,
  descarga restringida por `clientId`, confirmación con la lista exacta antes de publicar, y el Launcher ignora
  respuestas cuyo `clientId` no es su `cliente.id` (y no se actualiza con `CLIENTE_DEMO`).
- `isGlobal` = "versión general de la app"; solo para el historial, no decide a quién se entrega.

## Estructura
`src/index.ts` (arranque, cabeceras, límites) · `src/routes/public.ts` (update, downloads con Range, report) ·
`src/routes/admin.ts` (subida con token Bearer, lista de clientes) · `src/lib/releases.ts` (`registerVersion`,
`validateTargets`, `computeUpdate`, `clientVersionKinds`) · `src/lib/version.ts` (debe comportarse igual que
`VersionUtil.comparar` del Launcher) · `src/panel/` (JSX en servidor; ver *Panel*;
sesión con cookie firmada, CSRF por Origin + SameSite=Strict).

## Contrato con el Launcher (no romper)
`UpdateResponse` (Java usa @SerializedName): `clientId, hasUpdate, newVersion, downloadUrl, sha256, signature,
minVersion, mandatory, message, newApiUrl`. El Launcher deriva `…/report` reemplazando `/update` al final de su
`update.api.url`. Multipart de `Firmador publicar`: `version, sha256, signature, notes, mandatory, isGlobal, publish,
clientIds` (coma-separado) + `jar`.

## Componentes (servicio de sincronización UPK Sync)
`src/lib/components.ts` + `src/panel/componentsPages.tsx` (menú *Sincronización*). Paquetes zip firmados en
`componentPackages` (`DATA_DIR/components/{id}/package.zip`); estado deseado por cliente en `clients.syncService`
(`enabled`, `packageId` null = el más reciente, `env` con `UPK_MONGODB_URI/UPK_MONGODB_DB/UPK_WEBHOOK_URL/SYNC_CRON`,
vínculo `keyHash/boundMachine`, último `status`); historial en `componentReports` (180 días). Rutas públicas
`GET /api/v1/components`, `GET /api/v1/components/downloads/:id`, `POST /api/v1/components/report`: exigen
`X-Client-Key`; el primer Launcher que consulta queda vinculado (los demás 403) porque la respuesta lleva la URI de
MongoDB. Subida: `POST /api/admin/components` (multipart, archivo `package`) o `Firmador publicar-componente`.
La auditoría nunca guarda la URI. Guía: `../UPK_Launcher/docs/SINCRONIZACION_REMOTA.md`.
Reinicio del estado: el panel fija `syncService.resetId` (aleatorio); `/components` lo envía como `resetId` y el
reporte que trae el mismo `resetId` lo limpia (`resetDoneAt`).
En el panel se llama *Reconstruir copia*: el servicio 1.9.0+ sin estado local compara todo MariaDB con MongoDB (envía lo
que falta, borra sobrantes con tope y corrige campos distintos sin tocar `images`/`emoji`). Además cada ciclo compara los id
y cada noche los campos; el resultado llega en `health.verification` (sección *Verificación con MongoDB*).

Página del cliente en Sincronización: URI visible, comando `mongosh` (usuario `upk_<cliente>` con `readWrite` solo en su
base, clave nueva en cada carga), *Probar webhook* (POST `event:"test"` desde el servidor al webhook guardado) y la
descripción del cron en `cronText` de `PANEL_SCRIPT` (casos comunes; el resto dice "Personalizada").

Modos: `syncService.enabled` (activo, sincroniza) + `installed` (falta en documentos viejos: = enabled). Desactivado =
installed sin enabled: `/components` envía `enabled: true` (= instalado, para Launchers anteriores), `active: false` y
env sin `UPK_MONGODB_URI`/`UPK_WEBHOOK_URL` con `UPK_SYNC_ACTIVE=false`. `revision` (huella del estado deseado, sin la
URL de descarga) y `pollSeconds`: el servicio 1.4.0+ consulta cada minuto (`source=service`) y ejecuta el Launcher si
cambió. El panel guarda con `$set` por campo (el servicio escribe `lastContact` a la vez). Usuario/URI de Mongo los
arma `panel.js` (`[data-mongo-helper]`); la contraseña no tiene `name` y no se envía.
Diagnóstico: `syncService.lastContact` (última consulta aceptada de `/components`) y `syncService.lastRejected`
(Launcher con otra clave), visibles en el panel; el estado reportado solo cambia cuando el Launcher aplica algo.
Estado de la sincronización (`src/lib/syncHealth.ts`, vista `src/panel/syncHealthView.tsx`): el reporte del Launcher solo
dice si el proceso está en pm2, así que un servicio "en ejecución" cuyos ciclos fallaban pasaba por sano. El servicio
1.8.0+ envía `POST /api/v1/components/health` (X-Client-Key) tras su consulta de cada minuto cuando hay novedades (o cada
15 min): último ciclo/último correcto/último error, error de conexión, filas y error por tabla, avisos, origen→destino
sin claves y `sentAt` (las fechas se corrigen con el desfase del reloj del equipo). Se guarda en `syncService.health`;
cuando el problema cambia se inserta en `componentReports` (failed / "vuelve a funcionar"). Niveles en `healthLevel`
(sin contacto > 5 min, con error, sin ciclos recientes según el cron). La página del cliente lee además en vivo
`heartbeats/syncService` de la base Mongo del cliente (sirve con servicios < 1.8.0).
`registerVersion` rechaza un app.jar cuya `Implementation-Version` tenga otro número que el publicado (el sufijo puede
diferir: manifest 1.0.0 se acepta como 1.0.0-cliente, para registrar jar viejos sin código fuente).
Versiones de app.jar con sufijo opcional (`isValidAppVersion`: `1.0`, `1.0.0-emmanuel`, `1.0-cpx-almacenes`; ≤ 40) para
trazabilidad; el sufijo no cuenta al comparar, así que `validateTargets` choca por número (1.0.0 = 1.0.0-x). Launcher y
componentes siguen con `isValidVersion` (sin sufijo). Igual en el Launcher: `VersionUtil.esVersionApp`.

## Launcher (autoactualización) y panel
`src/lib/launcher.ts` (`registerLauncherRelease` con validaciones: versión mayor, manifest = versión, Main-Class,
**misma clave pública embebida**, bytecode ≤ 52; `launcherOffer`; URL firmada HMAC derivada de `SESSION_SECRET`,
10 min; enlaces públicos con hash en `launcherLinks`) + `src/lib/zip.ts` (lector zip mínimo, sin dependencias) +
`src/panel/launcherPages.tsx`. Una sola versión `current` para todos los clientes activos; `settings._id=launcher`
→ `distribution` (pausa). `/update` agrega `launcher` solo si llega `launcherVersion` menor (Launchers < 1.1.0 no lo
envían). Reportes con `component: 'launcher'` (no cambian `clients.lastVersion`); `clientMachines.launcherVersion`.

## Dominio propio y mudanza de los Launcher (`src/lib/apiAddress.ts`, `src/panel/apiAddressView.tsx`)
*Launcher › Dirección*: `settings._id=apiAddress` {`url`, `previousUrl`} y `clients.useOwnDomain`. `/update` manda `newApiUrl` = el dominio a los
marcados y `previousUrl` a los demás (desmarcar devuelve). El dominio solo se guarda si `GET /api/v1/address-check/<token>` llega a este
mismo proceso, con certificado válido y sin el proxy de Cloudflare. `clientMachines.apiHost` y `syncService.lastContact.apiHost` dicen por dónde
consultó cada uno. Sin dominio guardado vale `NEW_API_URL` (todos a la vez). Launcher 1.4.0+: prueba la dirección antes de guardarla
(`update.api.url.anterior` = la de antes, y vuelve a ella si la actual no responde); UPK Sync recibe la suya del Launcher.

## Panel (`src/panel/`)
- `styles.ts` (`STYLESHEET`: tokens claros y oscuros en `:root`), `script.ts` (`PANEL_SCRIPT`), `ui.tsx` (piezas comunes:
  `PageHead`, `Stat`, `Meter`, `BarList`, `Columns`, `Tabs`/`TabPanel`, `FilterBar`, `State`, `Banner`, `Help`, `Ago`, formatos),
  `labels.ts` (nombres en español de resultados y auditoría), `layout.tsx` (menú con contadores, `ClientPicker`). `?v=` de
  style.css y panel.js es el hash de su contenido (`ASSETS`): no hay que subirlo a mano.
- **`PANEL_SCRIPT` va en `String.raw`** (sin comillas invertidas ni `${`; un `\n` se escribe con una sola barra). TypeScript no lo revisa:
  en 2026-12 un `'\n'` sin escapar dejó todo `panel.js` sin funcionar, incluida la confirmación con la lista de clientes antes
  de publicar. `npm run build` lo compila (`scripts/checkPanelScript.ts`) y falla si no es JavaScript válido.
- **Inicio** (`homePage.tsx`, `/panel/home`): cifras, «Necesita atención» y estado de cada cliente. `/panel/find` es el buscador
  «Ir a un cliente…» del menú.
- **Ficha del cliente** (`/panel/clients/:id`): resumen y configuración (activo, acceso web, catálogo, equipos, titular).
  `ClientHeader` pone las mismas pestañas en sus páginas: Resumen · Sincronización · Equipos · UPK Web · Catálogo · IA. La lista de
  *Clientes* ya no se edita por fila.
- Lista de *Clientes*, columna *Versión*: la app y, debajo, `Components` (Sync · Órdenes · Launcher; en un titular, el rango de sus
  clientes). En ámbar lo que está por debajo de `ClientStats.wanted`; la de Sync es la que informa el propio servicio (`health.serviceVersion`).
- `needsAttention` (`lib/syncHealth.ts`): falla (también si fallaba antes de apagarse el equipo), sin ciclos recientes, o más de
  24 h sin contacto. Un equipo apagado hace menos sale en gris y no cuenta como problema.
- Filtros por atributos: `data-filter`, `data-q`, `data-flags`; `tr[data-href]` abre la fila; `table.stack` pasa a tarjetas en
  el teléfono. Sin JavaScript todo queda visible (clase `html.js`).
- Subidas multipart por XHR con barra de progreso y botones deshabilitados (sigue `xhr.responseURL` tras la redirección).

## Registro de equipos (telemetría básica)
`/update` recibe además `machine`, `machineId` (32 hex: SHA-256 del MachineGuid de Windows, lo calcula el Launcher) y
`mode`; `recordMachine` hace upsert en `clientMachines` (único por clientId+machineId). Se desactiva por cliente
(`clients.telemetry=false`, casilla *Registrar equipos* en la ficha del cliente). Clientes muestra equipos de los últimos 30 días
y marca en rojo más de uno en modo servidor; detalle en `/panel/clients/:id/machines`. Launchers viejos no lo envían.

## Equipos web y cierre de sesiones de UPK Web
`/api/web/clients/:clientId` envía además `telemetry` (= `clients.telemetry !== false`), `sessionsRevokedAt`
(`clients.webSessionsRevokedAt`) y `revokedBrowsers` (`clients.webRevokedBrowsers`). UPK Web (`lib/webDevices.ts`) da a
cada navegador la cookie `upk_web_browser` (id al azar; no es la del dispositivo de soporte) y guarda en la sesión
`browserId` + `loginMs`. Con `telemetry`, escribe en la base del negocio `webDevices` (navegador, usuario, inicios) y
`webUsage` (minutos por navegador y día, TTL 90 días; un minuto = una consulta de `/api/badges`). Página
`/panel/clients/:id/web` (pestaña *UPK Web* del cliente): lee esas colecciones en vivo con `withClientDb`, «Cerrar» /
«Permitir de nuevo» un navegador y «Cerrar todas las sesiones». UPK Web lo aplica en ≤ 5 min (caché de la conexión) y
borra la cookie de sesión; quitar «Acceso web» también corta en ≤ 5 min. Sin IP ni páginas visitadas.
Límite de dispositivos con sesión abierta a la vez **por negocio**, sin importar el usuario (`lib/webSessions.ts`):
`clients.webSessionLimit` (3 por defecto), editable en esa misma página junto a la lista de sesiones abiertas (lee
`webSessions`, `webDevices` y `users` de la base del negocio). Va en `/api/web/clients/:clientId` como `sessionLimit`
(número); UPK Web (`lib/sessionLimit.ts`) anota cada sesión en `webSessions`, rechaza la que sobra al iniciar sesión y,
si se baja el límite, cierra las más nuevas.

## Identificación (launcher.properties perdido)
`POST /api/v1/identify {clientId, version, machine, hasApp}` (en `routes/public.ts`): **no crea clientes**.
Acepta solo cliente existente + activo + versión = mayor publicada para él
(`expectedVersion`; sin publicadas, `lastVersion`), comparada como **texto exacto** ("1.0" ≠ "1.0.0", a propósito). Mismo 403 para ID y versión (no revela si el ID existe); 5 fallos
por IP → 429 durante 15 min (en memoria). Cada intento va a `identifications` (365 días) y se ve en *Clientes*.

## Protección del panel y de las consultas sin clave
- **Dos pasos** (`lib/totp.ts`, `panel/accountPages.tsx`): TOTP propio con `node:crypto` (QR con `qrcode-generator`), opcional por
  administrador (`admins.twoFactor`: clave, `lastStep` = un código no sirve dos veces, hashes de 8 códigos de recuperación).
  Login en dos pasos con la cookie `upk_login_step` (5 min). Emergencia: `npm run reset-2fa -- <usuario>`.
- **Sesiones**: la cookie lleva `admins.sessionVersion`; subirla las cierra todas (cambio de clave, dos pasos, *Cerrar mis otras
  sesiones*, `create-admin`, `reset-2fa`).
- **`/update` no crea clientes**: un ID que no existe va a `clientRequests` (tope 200, 30 días) y se aprueba o descarta en
  *Clientes › Por aprobar*; la respuesta es la de un cliente sin versiones. `/report` de un ID que no existe no se guarda.
- `lib/clientGuard.ts` (en memoria): 10 ID distintos inexistentes por IP en una hora → 429 en `/update` y `/components`
  (repetir el mismo ID mal escrito no cuenta); 120 reportes por cliente y hora. Las IP internas no se cuentan.
- `app.jar` se descarga solo con la URL firmada de `/update` (`signedAppUrl`, 6 h). Quien conozca un `clientId` aún puede pedirla:
  los Launchers instalados no envían clave en `/update`.
- **Intentos de contraseña de UPK Web** (`lib/loginAttempts.ts`, `POST /api/web/login-attempts` y `…/success`): cuenta única en Mongo,
  15 min: 8 por usuario e IP, 40 por usuario, 30 por IP. El intento se cuenta antes de comprobar la clave (atómico).

## Titulares y URIs de Mongo
`owners` agrupa los clientes de una misma persona (`clients.ownerId`): en *Clientes* sale una fila por titular y su
página es `/panel/owners/:id` (`ownersPages.tsx`; reusa `ClientRow`/`loadClientStats` de `clientsPages.tsx`).
El asistente de URI de *Sincronización* arma `mongodb://…@MONGO_PUBLIC_HOST/<base>?authSource=<base>&tls=true` y avisa
si la URI guardada no tiene `tls=true`, puerto o usa una IP (el Mongo del VPS tiene TLS con el certificado comodín de
EasyPanel; ver `MONGO_PUBLIC_HOST` en `.env.example`).

## Probar en local
Mongo temporal: `mongod --dbpath <tmp> --port 27099` (MongoDB 7 en `C:\Program Files\MongoDB`; el servicio de Windows
está detenido, no tocarlo). Env en un archivo fuera del repo con `SECURE_COOKIE=false`;
`npm run build && node --env-file=<archivo> dist/src/index.js`. Jars de prueba: claves con `Firmador genkeys`, su
pública en `PUBLIC_KEY_B64`; en el Launcher, la carpeta de esa pública antes de `Launcher.jar` en el classpath.
Lección: `secureHeaders` con `Referrer-Policy: no-referrer` hace que el navegador envíe `Origin: null` y el login
falla (403); por eso `same-origin`. Los `confirm()` del panel bloquean la automatización del navegador: probar esos
POST con curl.

## Estado
Desplegado en EasyPanel (nombres en inglés) y probado en el servidor real: funciona, incluidos el panel rediseñado y
la página Launcher. El despliegue automático por webhook de GitHub funciona (push a `main` → EasyPanel despliega).

## API para UPK Web
`src/routes/web.ts`: `GET /api/web/clients/:clientId` con `Authorization: Bearer <WEB_API_TOKEN>` (comparación en tiempo
constante; sin `WEB_API_TOKEN` la ruta responde 404). Devuelve `{clientId, name, mongoUri, mongoDb}` desde
`clients.syncService.env` solo si el cliente está activo y tiene `webAccess: true` (casilla *Acceso web* en la ficha del cliente);
si no, el mismo 404 (no revela si existe); 409 si falta la URI o la base. La respuesta trae además `mediaId` (`clients.mediaId`, 12
caracteres al azar, único, lo crea `ensureMediaId` la primera vez): prefijo público de las fotos en R2 y del catálogo,
porque el `clientId` sirve para iniciar sesión en UPK Web y no debe aparecer en direcciones públicas. UPK Web (`../UPK_Web`, Vercel) la usa al iniciar
sesión para conectarse con el usuario de Mongo de ese cliente.
`/api/v1/components` incluye además `webCommands: {enabled, mongoUri?, mongoDb?}` (`webCommandsFor` en `lib/components.ts`:
activo + `webAccess` + sincronización activada + URI y base): el Launcher del equipo servidor lo copia a las preferencias de
la app (`_web_comandos_`, `_mongo_uri_`, `_mongo_db_`) para encender o apagar su procesador de órdenes.

## Dispositivos de soporte (`src/lib/supportDevices.ts` + `src/panel/supportDevicesPages.tsx`)
El admin de desarrollo de las versiones viejas de la app (cédula en `SUPPORT_ID_NUMBERS`, por defecto 12345678; la misma
variable en UPK Web) solo entra a UPK Web desde los navegadores del dueño registrados en *Ajustes › Dispositivos de
soporte*. Alta: enlace de un solo uso (15 min) `WEB_APP_URL/dispositivo#t=<token>` (token tras `#`: no llega a los
registros); UPK Web pide `POST /api/web/support-devices/enroll` y guarda `deviceId.secreto` en la cookie HttpOnly
`upk_web_device` (aquí solo el hash). `POST /api/web/support-devices/check` (login/session/status) responde 200 o 403;
los rechazos de inicio de sesión van a `supportRejections` (180 días, visibles en la misma página). Quitar el
dispositivo cierra sus sesiones (UPK Web revisa en cada consulta, caché 1 min); *Nuevo enlace* invalida el registro
anterior. Push: `filterSupportSubscriptions` borra las suscripciones del usuario de soporte sin `supportDeviceId` activo.

## Catálogo web (`src/lib/catalog.ts`)
UPK Server guarda solo lo que no decide el negocio, en `clients.catalog`: `allowed` (casilla *Catálogo web* en la ficha del cliente),
`slug` (dirección pública `/c/<slug>`, índice único parcial; `slugProblem`: 3–40 `[a-z0-9-]`, palabras reservadas y nunca
parecida al `clientId`) y `suspendedReason/At/By` (página `/panel/clients/:id/catalog`: suspender con motivo o quitar la
suspensión). API web: `GET /api/web/clients/:clientId/catalog` → `{allowed, suspended, slug, mediaId}` y
`PUT …/catalog/slug` (403 sin permiso o suspendido, 400 con `message`, 409 ocupada); mismas condiciones que la conexión
(activo + `webAccess`). El resto de la configuración la guarda UPK Web en la base del negocio (`webSettings` _id
`catalog` y `catalogItems`).
Página pública: UPK Web publica `catalogs/<slug>.json` en R2 y la sirve Cloudflare Pages (`UPK_Web/cloudflare/pages`,
`/c/<slug>`). `lib/catalogPublisher.ts` (con `WEB_APP_URL` + `WEB_API_TOKEN`): cada `CATALOG_REFRESH_MINUTES` (10) saca
una huella de `products` (cantidad + máximo `updatedAt`, comparada con la anterior en memoria: no depende del reloj del
equipo) de cada negocio con catálogo y, si cambió (o cada 6 h), llama `POST {WEB_APP_URL}/api/internal/catalog/publish
{clientId, slug}`. El panel lo pide al momento al suspender/quitar la suspensión y al guardar la fila del cliente.
La huella va por índice (`estimatedDocumentCount` + el último `updatedAt` con el índice `updatedAt_-1`, que crea UPK Server
la primera vez; UPK Sync no lo crea). En UPK Web, *Más › Catálogo web* tiene «Actualizar ahora» (`POST /api/catalog/publish`):
publica al momento si el catálogo está permitido, sin suspender y encendido; una vez por minuto por negocio
(`webSettings` _id `catalogPublish`.`manualAt`, límite atómico) y no sube nada si la huella del documento no cambió.

Dominio propio: `clients.catalog.domain` (sin `www`, único parcial; `normalizeDomain`/`domainProblem`), `domainChangedAt` y
`domainRedirect` (`/c/<slug>` → dominio, 302). Solo soporte, en `/panel/clients/:id/catalog`; cambiar el dominio apaga la
redirección. `GET …/catalog` los envía (`domain`, `domainRedirect`) y la publicación lleva `domain` (el actual o el que se acaba de
quitar). UPK Web escribe `domains/<dominio>.json` = `{slug}` y los metadatos `domain`/`redirect` de `catalogs/<slug>.json`; al
retirarlo comprueba que siga siendo de esa tienda. La página lo resuelve en `UPK_Web/cloudflare/pages/lib/storeHost.js` (ver su
README › Dominio propio y subdominios). «Aparecer en Google»: `clients.catalog.indexed` (sin dato = no) → `indexed` en la API → metadato
`index`; solo la portada y los productos, y con dominio propio solo en él.

## Pedidos del catálogo (`src/lib/catalogOrders.ts` + `src/routes/catalogOrders.ts`)
El comprador envía «directo a la tienda» a la función de Pages (`/c/<slug>/pedido/enviar`), que verifica Turnstile y
reenvía a `POST /api/catalog/orders` con `Authorization: Bearer CATALOG_ORDERS_TOKEN` (sin la variable, 404). Mismas
condiciones que `webCommandsFor` + catálogo permitido y no suspendido + `webSettings` catalog `settings.enabled` y
`orders.channel` upk/both. Se guarda en la base del negocio (`catalogOrders`: número correlativo en `webSettings`
_id `catalogOrderSeq`, `token` aleatorio para la página del comprador, precios del nivel del catálogo; 409 con
`unavailable` si un producto no está en el catálogo, agotado o sin precio; con `products.stock: none` no se revisa
la existencia; cada línea puede traer `variant` ≤ 80, lo que eligió el comprador —color/opción de los detalles de UPK Web—, y
el mismo producto con otra elección es otra línea). El teléfono es obligatorio siempre; el
nombre, salvo `orders.askName: false` (sin el dato = obligatorio), y la dirección, solo con `orders.askAddress`. Límites en memoria: 4 por IP cada 10 min,
60 por negocio por hora, 300 pendientes. Aviso push inmediato `catalogOrders` (`sendCatalogOrderPush`, también en el
silencio nocturno). `GET /api/catalog/orders/status?slug&token` (la página lo cachea 20 s) → estado
new/seen/held/invoiced/discarded más `delivery` (shipped/delivered: «En ruta»/«Entregado», lo marca UPK Web en el
pedido apartado o facturado), sin teléfono ni dirección. UPK Web los atiende (Ventas › Pedidos) y pone
`expireAt` (+90 días, índice TTL) al facturar o descartar.

## Órdenes web en segundo plano (`src/lib/webCommands.ts`)
Para clientes cuya app no trae el procesador (versiones viejas o personalizadas), el Launcher ejecuta el app.jar de una
versión general con `comandosweb.HeadlessRunner` en el pm2 de UPK Sync (ver `WebCommandsService` del Launcher).
- La versión se **elige a mano** en *Sincronización* (`settings._id=webCommandsRunner`, `versionId`): nunca la más reciente
  sola (`isGlobal` no decide entregas). Solo valen versiones no retiradas cuyo manifest trae `UPK-Web-Commands`
  (`versions.webCommandsProtocol`, se guarda al subir; en las anteriores se lee del jar la primera vez y se guarda, también null).
- **Por cliente**: `clients.webRunnerVersionId` fija otra a clientes concretos (`runnerFor`/`runnersFor`; si se retira o elimina, la general).
  Versión nueva: test_dev4 → uno o dos negocios → general, **nunca directo a general**. `setRunner` suelta a quien ya la tenía fijada.
  El respaldo del servidor incluye los jar en uso aunque sean borradores (`runnersInUse`).
- `/components` → `webCommands.disabledCommands` (`clients.webDisabledCommands`, editable en la página del cliente en
  Sincronización; formato `Entidad` o `Entidad:tipo`) y `webCommands.runner` {version, downloadUrl, sha256, signature, size}
  solo con las órdenes web activas. La URL de descarga no entra en `revision`.
- Descarga `GET /api/v1/components/runner/:versionId` (X-Client-Key; solo la versión elegida hoy y con órdenes web activas).
- `/components/report` acepta `component: webCommands` → `clients.webCommandsStatus` y `componentReports`.
- `webCommands.processor`: `background` (por defecto) = el Launcher (1.x con este cambio) ejecuta el segundo plano aunque la app
  traiga el procesador, y la app (con `ProcesadorComandos` nuevo) le cede las órdenes mientras su latido esté fresco; `app`
  (`clients.webCommandsProcessor`, casilla *Usar el procesador de su app*) = solo si el app.jar no trae `UPK-Web-Commands`
  (comportamiento anterior, para versiones muy personalizadas). El servidor envía `runner` a todos los que tienen web.

## Notificaciones push de UPK Web (`src/lib/pushNotifications.ts` + `src/lib/webPush.ts`)
`webPush.ts`: Web Push sin dependencias (cifrado RFC 8291 aes128gcm + VAPID ES256 con `node:crypto`; verificado con el
vector de la RFC). Claves `VAPID_PUBLIC_KEY` (= `NEXT_PUBLIC_VAPID_PUBLIC_KEY` de UPK Web) y `VAPID_PRIVATE_KEY`; sin
ellas no se envía nada. Cada `PUSH_INTERVAL_MINUTES` (10) revisa uno por uno los negocios con las mismas condiciones
que `webCommandsFor` (activo + `webAccess` + sincronización + URI y base): conexión corta a su Mongo, si hay
`pushSubscriptions` (las escribe UPK Web) calcula agotados, stock bajo (`0 < stock <= minStock`, solo admins; abre
Reportes), deudas vencidas (`dueDate` < hoy en `PUSH_TIMEZONE`),
cuentas por cobrar vencidas (misma regla que `CREDIT_STAGES` de UPK Web) y latido de `desktopCommandProcessor`
(> 15 min = no responde; sin latido nunca = no se avisa). Avisa solo lo nuevo respecto a `pushStates` (_id = clientId;
lo que desaparece se olvida a las 24 h). La primera revisión solo guarda. Silencio 21:00–7:00: no envía ni marca nada
(la de las 7:00 resume), salvo `appDown`, que sí se sigue (una app cerrada de noche no avisa a las 7). Tipos (`kinds`)
iguales a `UPK_Web/src/lib/pushKinds.ts`; lowStock/payables/receivables/appDown solo a `isAdmin`; un tipo que falta en
la suscripción (agregado después) cuenta como encendido, y uno que falta en `pushStates` se inicializa sin avisar. 404/410 → se borra la
suscripción. Resumen en `clients.pushStatus`. Prueba: `POST /api/web/push/test {clientId, endpoint}` (token web),
que usa el botón *Enviar prueba* de UPK Web (`/api/push/test`).
`dailySummary` (resumen del día, solo admins, hay que activarlo: `OPT_IN`, si falta en la suscripción está apagado): no pasa por
`plan` ni por el silencio nocturno. `summaryDue` decide por dispositivo según `pushSubscriptions.summaryAt` (número = esa hora;
«shutdown» = última señal del equipo —el mayor entre `desktopCommandProcessor.lastSeenAt` y `syncService.lastSyncAt`— de hoy y con
más de 15 min desde las 17:00, o 45 min entre las 13:00 y las 17:00; si a las 21:00 sigue encendido, a esa hora). Una vez por día
(`summaryDay`, se anota antes de enviar y se quita si falla). A quien le llega por el apagado no se le envía `appDown`. Un día sin
ventas, créditos ni abonos no se envía.

## Bultos (UPK Sync 1.11.0+)
Están en `products` con `className: "ProductoBulto"` y salen en el catálogo como los demás. `stock: null` = no lleva productos (un
servicio): se acepta en los pedidos. `outOfStock` del push no los incluye: se agotan porque se agotó uno de sus productos.

## Fotos de productos
`IMAGES_BASE_URL` (opcional; dirección del Worker `upk-images` de Cloudflare R2, = `R2_PUBLIC_BASE_URL` de UPK Web) se
agrega al env de `/components` como `UPK_IMAGES_BASE_URL` (`imagesEnv` en `lib/components.ts`; solo si está definida, así
la `revision` no cambia hasta configurarla). UPK Sync 1.8.5+ arma con ella `products.image` (dirección completa para el
agente de WhatsApp) a partir de `imagePath` (columna `imagen`, la guarda la app con la orden `image` de UPK Web).

## Funciones de IA de UPK Web (`src/lib/ai.ts` + `src/panel/aiPages.tsx`, menú *IA*; rama `integracion-catalogo`)
UPK Server es solo el control: las claves de Replicate (imágenes) y OpenRouter (textos) viven en UPK Web (Vercel,
`REPLICATE_API_TOKEN`, `OPENROUTER_API_KEY`) y las imágenes nunca pasan por el VPS. **Sin configuración no hay IA**:
ni global (`settings._id=ai`: interruptor, `monthlyBudgetUsd` tope de gasto real de todos, `creditPriceUsd` para
cobrar el excedente, `perMinuteLimit`, y por función `model`/`credits`/`estimatedCostUsd`/`input` plantilla JSON con
`{{image}}` `{{prompt}}`/`prompt`) ni por cliente (`clients.ai`: `enabled`, `features`, `monthlyCredits`,
`overageAllowed` + `overageMaxCredits`, `dailyMaxCredits`). El formulario global trae `SUGGESTED_FEATURES` sin guardar.
«Asignar configuración a varios clientes» reemplaza `clients.ai` de los marcados (confirmación con la lista exacta).
Funciones: `removeBackground` (hecha en Carga rápida de fotos), `enhancePhoto`, `productFields` (Detalles del producto del
catálogo: «Rellenar con IA», solo lo vacío, marcado en morado y con Deshacer), `whatsappPost` (Catálogo web › Publicaciones para las redes: la imagen se dibuja en el navegador —precio 1/2/3,
dólares/bolívares, Instagram y dirección del catálogo, fondos y diseños—; la IA solo escribe el texto),
`readInvoice` (Ingresos › Leer factura: 1–3 fotos o un PDF → OpenRouter con visión → líneas emparejadas en UPK Web por código,
por lo aprendido en `invoiceAliases` de la base del negocio o por nombre; la instrucción del panel se agrega a la de
UPK Web). El código del proveedor también vale si es el final del código de barras del negocio (uno solo), y dos colores
distintos bajan el parecido. Una línea sin producto ofrece «Crear producto» (el formulario de Producto nuevo con nombre,
costo, proveedor, categoría que aparece en la descripción y serial; se registra ya, sin stock inicial ni diferido).
«Leer también los seriales» (`serials: true` en `/ai/reserve`): suma `features.readInvoice.serialCredits` (panel, sin dato = 1)
y la misma lectura trae los IMEI de cada línea; UPK Web revisa el dígito de control, los repetidos y los ya registrados, y los
buenos entran a la hoja de seriales del ingreso (con el color si la línea lo nombra). Hasta 5 páginas (≤ 4 MB juntas).
Leer factura pide `reasoning: low`: con el razonamiento por defecto los modelos nuevos pasaban del minuto de Vercel. Una función nueva aparece en el formulario global con lo sugerido y apagada.
Los Gemini actuales razonan antes de responder y esos tokens cuentan en `max_tokens`: UPK Web pide `reasoning: low` en los
textos y trata `finish_reason: length` como fallo (devuelve los créditos). `google/gemini-2.5-flash` ya no existe en OpenRouter.
API (token web): `GET /api/web/clients/:id/ai` (estado y créditos), `POST /api/web/ai/reserve {clientId, feature,
userName}` → descuento **atómico** en `aiMonthly` (`_id` clientId|AAAA-MM, mes en `PUSH_TIMEZONE`; `findOneAndUpdate`
con `credits <= límite − n` y tope diario por `days.DD`) o 403/429 `disabled|feature_disabled|quota|daily_limit|
rate_limit|budget`; `POST /api/web/ai/complete {usageId, ok, costUsd?}` → si falló devuelve los créditos; el costo
real reemplaza al estimado. Reservas sin confirmar → `expired` a los 15 min (se cobran). El excedente del mes se
recalcula como `credits − monthlyCredits` (no se suma por uso). `aiUsage` guarda cada uso 400 días; `*|AAAA-MM` es el
total global para el tope de gasto. Probado con Mongo temporal: 7 reservas simultáneas con 3+2 créditos → 5
aceptadas; devolución, tope diario, tope global y límite por minuto.
`GET /api/web/clients/:id/ai/plan` (`aiClientPlan`) alimenta *Más › Plan y créditos* de UPK Web (solo admins):
créditos, renovación, tope diario, precio del crédito extra, uso por función (`byFeature.*.failed` resta los fallidos),
5 meses anteriores y 15 usos recientes resumidos; nunca modelos, proveedores, costos reales ni errores.

## Respaldo diario (`src/lib/backups.ts` + `src/lib/s3.ts` + `src/panel/backupPages.tsx`)
UPK Sync 1.10.0+ (`backup.js`) hace una copia completa de MariaDB y la sube **directo** a un bucket privado de R2
(`BACKUP_R2_*`, distinto del de las fotos; sin él la copia queda solo en el equipo). El equipo nunca tiene claves del bucket.
- `/components` lleva `backup: {enabled, hour, requestId?}` **fuera de `revision`** (cambiarlo no ejecuta el Launcher).
- `POST /components/backup/start {size, rawSize, tables, md5, database}` → URL PUT firmada (tamaño y MD5 van firmados) o
  `{upload:false, message}`; `/finish {ticket}` la comprueba con HEAD, o `{error, phase}` informa un fallo.
- Dos copias por cliente (`<clientId>/a|b.sql.gz`): se escribe sobre la más nueva hasta que la otra cumple 7 días (`nextSlot`).
- `clients.backup`: `enabled` (sin dato = acceso web + sincronización activa), `hour` (17, hora del equipo), `maxMb` (200), `copies`,
  `local`, `error`, `requestId` («Respaldar ahora»; se borra al subirse o rechazarse, no si falla la subida).
- Seguro: una base que baja a menos de la mitad no reemplaza la anterior (`shrunk`); «Respaldar ahora» sí la acepta.
- Fallos en `componentReports` (`component: backup`, solo cuando cambian). `backupState().attention` sale en Inicio.
- Sin cifrar por decisión del dueño (2026-12-31). `presign` verificado con el ejemplo oficial de AWS.

## Respaldo del propio servidor (`src/lib/serverBackup.ts`, `src/lib/backupCrypto.ts`, `scripts/restoreServer.ts`, `src/panel/serverBackupView.tsx`)
Cada madrugada, a `_server/day-<0..6>.ndjson.gz.enc` del mismo bucket + `_server/files/<ruta>` (jar, Launcher y paquetes en uso, una vez) +
`_server/manifest.enc` (qué copias hay y `serverId` de su dueño). Lleva `upk_server` entera y, de cada negocio, todo menos
`CLIENT_SKIP` (lo que UPK Sync vuelve a copiar): **si UPK Sync copia una colección nueva, agregarla ahí**; una nueva de UPK Web entra sola.
- **Cifrado** (AES-256-GCM en flujo; copia y lista, no los archivos) con `BACKUP_ENCRYPTION_KEY` (64 hex, propia, no `SESSION_SECRET`): lleva
  las claves de todas las bases. «Sin cifrar» vale solo para los respaldos de los negocios. Sin clave válida no se sube nada (aviso en Inicio,
  el servidor arranca igual). Con otra clave no se toca ninguna copia, tampoco con `force` (`locked`). Los temporales van cifrados con una
  clave que solo existe en memoria. Restaurar comprueba el archivo entero antes de escribir.
- Cada documento va como BSON en Base64: el EJSON cambiaba los que traen campos con `$` (visto en pruebas).
- Seguros: base sin clientes, `serverId` distinto o menos de la mitad de los clientes → no reemplaza nada (`guarded`, se acepta en el panel).
- Estado en `settings._id=serverBackup`; `settings` se copia al final para que el `serverId` aparezca solo con todo lo demás restaurado.
- `npm run restore -- list|server|clients` (README › Si se pierde el VPS): solo escribe en bases vacías; `clients` crea los usuarios de Mongo
  desde la URI guardada, cambia la dirección (`--host`) y pide «Reconstruir copia».
