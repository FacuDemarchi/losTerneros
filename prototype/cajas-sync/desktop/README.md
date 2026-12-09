# Caja Los Terneros — escritorio Ubuntu

El acceso **Caja Los Terneros** abre la caja local en una ventana GTK, sin
navegador separado, pestañas ni barra de direcciones. Abrir el acceso de nuevo
trae al frente la misma ventana y conserva el ticket en curso. Para salir, cierre
la ventana o pulse `Ctrl+Q`: el servidor local se detiene junto con la caja.

## Archivos para el piloto ya instalado

Copiar solo estos dos archivos del repositorio:

| Origen en `prototype/cajas-sync/desktop/` | Destino bajo `~/.local/share/caja-los-terneros/` | Permisos |
| --- | --- | --- |
| `abrir-caja` | `bin/abrir-caja` (el destino del acceso existente) | `0755` |
| `caja-window.py` | `bin/caja-window.py` | `0644` |

El acceso no recibe argumentos. Requiere la sesión D-Bus del escritorio,
`/usr/bin/python3` con PyGObject, GTK 3 y WebKit2GTK 4.1. Usa Node compatible con
la versión declarada por la aplicación (24.x): primero `bin/node`, que puede ser
un enlace a una instalación existente, o `node` en el `PATH` del acceso.

La ventana ejecuta `app/prototype/cajas-sync/scripts/pilot.mjs` con el
`bin/caja` existente, `--local`, el mismo directorio `datos-prueba` y un puerto
dinámico en `127.0.0.1`. No copie ni reinicialice `datos-prueba`; el catálogo
instalado y los tickets quedan bajo control de la caja local existente. No se
abre la gestión. WebKit utiliza un perfil efímero, mantiene su configuración
de aislamiento y solo permite navegar a la URL `/caja-local` de ese proceso.

## Prueba aislada

Desde la raíz del repositorio, con `broadwayd` y `dbus-run-session` disponibles:

```sh
dbus-run-session -- /usr/bin/python3 -B prototype/cajas-sync/tests/desktop_window.py -v
```

La prueba usa WebKit y GTK reales con datos y un servidor de prueba en un
directorio temporal privado. Verifica la carga de la caja, rutas bloqueadas,
activación repetida, cierre y que el catálogo descartable no cambie. No carga
el bundle real ni toca la instalación o sus datos.
