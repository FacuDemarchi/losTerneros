## Cómo funciona la caja

- `GET /api/config?storeId=<local>`: catálogo completo del local (estado inicial y
  reconciliación).
- Socket.IO (Engine.IO v4, transporte **polling**, implementado sobre `std::net`):
  evento `config_updated` con `{categories, storeId}`. Un payload de otro local se
  descarta (`Change::ForeignStore`); uno sin local requiere confirmación por `GET`.
- El estado es el catálogo tal como lo publica el backend: ids, nombres, orden y
  precios vecinos no se inventan ni se normalizan; sólo cambian los valores que el
  backend cambió. Antes de la primera carga el estado está **vacío** (no hay
  precios por defecto que puedan confundirse con precios recibidos).
- Comandos por stdin: `partition` (pausa el *polling*), `reconnect` (reconecta y
  reintenta la reconciliación por `GET` aun sin socket), `resync` (un intento
  explícito de `GET`), `quit`. La partición no reinicia el proceso. Si se pide
  `resync` antes de `quit` o EOF, la caja emite su informe o error antes de
  cerrar stdout; no espera reintentos automáticos para salir. Con `--no-live`,
  una caja ociosa no consulta el catálogo periódicamente.
- Un enlace en vivo establecido sigue aplicando eventos ordenados aunque el
  `GET` falle, incluso si baja el precio. El primer `GET` tiene hasta 100 ms
  de ventaja al abrir el enlace; el *polling* no espera sus reintentos.
  Si un `GET` cambió el catálogo por delante del socket, un paquete discrepante
  puede ser una repetición en cola. Se recupera el orden del enlace al recibir
  un paquete coincidente, al completar un *poll* vacío iniciado después del
  `GET`, o al confirmar un candidato por `GET` en segundo plano. El protocolo no
  lleva revisiones: durante una caída de HTTP no siempre es posible distinguir
  un evento nuevo de una repetición dentro de esa cola.

Formato de salida: una línea JSON por evento. Los informes de catálogo
(`snapshot`, `resync`, `live`) incluyen `prices`, `names`, `categoryIds` y
`changed` (deltas `from → to`).

### Pruebas públicas por loopback

Desde la raíz del repositorio, con las dependencias de Cargo ya disponibles
localmente y Python 3 (sólo biblioteca estándar):

```sh
target=$(mktemp -d)
CARGO_TARGET_DIR="$target" cargo build --offline --locked --manifest-path prototype/cajas-sync/Cargo.toml --bin caja
python3 prototype/cajas-sync/tests/cli_loopback.py "$target/debug/caja" -v
```

La prueba ejecuta el binario por stdin/stdout contra `127.0.0.1` con puertos
efímeros y plazos finitos. No necesita el backend ni servicios externos.

## Caja local: cerrar y recuperar un ticket de prueba

Desde la raíz, con el binario compilado como arriba y las dependencias web ya
presentes en `node_modules` (no hace falta un backend):

```sh
data=$(mktemp -d)
cat > "$data/catalog.json" <<'JSON'
{"storeId":"local-prueba","categories":[{"id":"vacuno","label":"Vacuno","products":[{"id":"cut","name":"Corte prueba","unitType":"weight","pricePerUnit":10000}]}]}
JSON
node prototype/cajas-sync/scripts/pilot.mjs "$target/debug/caja" --local "$data" 0
```

Abra la URL `127.0.0.1` que imprime el lanzador (ruta `/caja-local`) en un
perfil descartable de Firefox. Pulse «Corte prueba», confirme `0.500` kg y
verifique `5.000,00`. Debajo de «Total Kg/Uni» en el carrito, pulse «Efectivo»
o «Tarjeta» (en pantalla chica, abra primero «Ver Ticket»). Ambos cierran por
el mismo importe: sólo registran el medio, sin recargo ni cobro externo.
Termine el lanzador con Ctrl+C, reinicie con el **mismo directorio** `data` y
abra la URL nueva. «Ver Historial» muestra los importes originales y el medio;
los tickets anteriores se muestran como «Medio no registrado», sin reescribirlos.

La caja lee `catalog.json` como un catálogo provisionado de solo lectura; no
crea precios ni abre la gestión web. Si falta o no se puede leer, se muestra el
estado correspondiente. Para cambiar el catálogo de la demo, detenga la caja y
mantenga el mismo `storeId`; Rust guarda los tickets de ese local en el
directorio de datos, con una copia de los precios al cierre. Si falla el guardado,
el ticket queda abierto. Corrija la causa y use «Reintentar» en el medio
seleccionado; mientras tanto no se puede modificar el cierre pendiente. El
reintento usa el mismo ID, ítems y medio, incluso si sólo se perdió la respuesta.
Por protocolo, `close` exige `tender: "cash"` o `"card"` para tickets nuevos;
si el ID ya existe pero cambian los ítems o el medio, devuelve `409`. Para
reintentos de tickets anteriores sin medio se conserva la omisión. Los
borradores no sobreviven al reinicio.

Para comprobarlo con datos y perfil descartables, sin gestión ni backend:

```sh
python3 -B prototype/cajas-sync/tests/local_tender.py "$target/debug/caja"
node prototype/cajas-sync/tests/local_loopback.mjs "$target/debug/caja"
```

La prueba admite `PILOT_NODE_MODULES`, `GECKODRIVER` y `FIREFOX_BINARY` para
usar dependencias y navegador ya instalados. Es un prototipo de caja de prueba,
no un instalador ni un flujo validado para ventas reales; no incluye gestión,
cuentas, pagos, facturación, impresora ni balanza.

## Piloto anterior: precios desde un backend sintético (sin cierre)

Requiere Node y dependencias web ya disponibles. Para la demo reproducible,
`socket.io` también debe estar disponible en el directorio de dependencias de
prueba. Si están en una caché separada, indique el directorio `node_modules`
existente con `PILOT_NODE_MODULES`. No se instala ni descarga nada.

Con el `target` creado arriba, desde la raíz:

```sh
# Protocolo real de Rust y puente; guardado sintético sin navegador.
node prototype/cajas-sync/tests/pilot_loopback.mjs "$target/debug/caja"

# Demo automatizada: UI de dueño y de caja; Firefox y geckodriver existentes.
node prototype/cajas-sync/tests/pilot_loopback.mjs "$target/debug/caja" --browser "$target/ticket-piloto.png"

# Demo manual: ambos URL se imprimen al iniciar (Ctrl+C para terminar).
node prototype/cajas-sync/tests/pilot_loopback.mjs "$target/debug/caja" --serve
```

El fixture es **un backend sintético** en memoria con Socket.IO, no el backend
de producción ni Neon. En `/config`, pulse «Ingresar» sin contraseña (solo el
fixture), elija «Local descartable» y cambie el precio de «Corte piloto» de
8.000 a 10.000. En `/piloto-caja`, abra un ticket vacío, pulse el producto,
escriba `0.500` kg y confirme. El ticket muestra `0.500`, `10.000,00` y un total
de `5.000,00`. Si abre la caja antes de que arranque Rust, use «Actualizar catálogo».

La prueba automatizada comprueba el HTTP 200 del guardado acotado al local y
rechaza conexiones directas de la caja al backend (HTTP y Socket.IO). El global
sigue a 3.000. Con Rust detenido, el puente devuelve 503 aunque el backend
siga respondiendo a 10.000; confirmar el peso deja vacío el ticket de prueba.
La ruta normal `/` sigue tomando 3.000 del catálogo web, sin depender de Rust.
No se prueba el cierre del ticket: no se escriben ventas o datos de clientes.

El lanzador también admite un backend local descartable explícito, si ya existe:

```sh
node prototype/cajas-sync/scripts/pilot.mjs "$target/debug/caja" PUERTO_BACKEND LOCAL PUERTO_WEB
```

En ambos modos, los argumentos sobrantes muestran el uso y salen con código `2` sin arrancar.
No apuntar al backend real ni a un túnel. El dueño sigue usando su ruta `/config`
y el mecanismo de autenticación del backend elegido. El lanzador compila en
memoria y escucha solo en `127.0.0.1`. Sirve el bundle y `GET /__caja/catalog`,
que manda exclusivamente `catalog <id>` por stdin a su proceso `caja`
(`--pilot-catalog`) y devuelve únicamente su catálogo confirmado, identificando
local y PID. La consulta contesta con `categories: null` si no hay sesión
reconciliada o si el último *poll* exitoso tiene 45 s o más; un corte silencioso
no se detecta de inmediato. No hay respaldo en los precios web ni guardados en
el navegador. El piloto sólo arma un ticket en memoria y no incluye recargos,
cierre, facturación, pagos, impresión, balanza o instalación en el local.
