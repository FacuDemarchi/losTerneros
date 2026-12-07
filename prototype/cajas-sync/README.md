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
