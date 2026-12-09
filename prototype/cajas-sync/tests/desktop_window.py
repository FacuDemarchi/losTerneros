"""Exercise the installed launcher layout with private GTK, D-Bus and a disposable pilot."""
import json
import os
from pathlib import Path
import select
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
from gi.repository import Gio, GLib


DESKTOP = Path(__file__).resolve().parents[1] / 'desktop'
APP_ID = 'ar.losterneros.Caja'
CATALOG = b'{"storeId":"descartable","categories":[]}\n'
PILOT = r'''#!/usr/bin/python3 -B
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import signal
import sys
import threading

root = Path(sys.argv[4]).parent

def record(*fields):
    with (root / 'events').open('a') as log:
        print(json.dumps(fields), file=log)

record('start', os.getpid(), str(Path.cwd()), sys.argv[1:])

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        agent = self.headers.get('User-Agent')
        # The host occasionally probes new loopback ports. Do not confuse those
        # GET / requests with any WebKit navigation, including WebKit GET /.
        if self.path == '/' and agent == 'Go-http-client/1.1':
            self.send_error(404)
            return
        record('get', self.path, agent)
        kind = 'text/plain'
        data = b''
        if self.path == '/caja-local':
            kind = 'text/html'
            data = f"""<!doctype html><title>Caja descartable</title><script>
              const wait = () => new Promise(resolve => setTimeout(resolve, 300));
              (async () => {{
                const catalog = await (await fetch('/__caja/catalog')).json();
                await fetch('/marca-' + catalog.storeId);
                const popup = document.createElement('a');
                popup.href = '/popup'; popup.target = '_blank'; popup.click();
                location.assign('/config');
                await wait();
                location.assign('http://127.0.0.1:{outside.server_port}/fuera');
                await wait();
                await fetch('/fin');
              }})();
            </script>""".encode()
        if self.path == '/__caja/catalog':
            kind = 'application/json'
            data = (Path(sys.argv[4]) / 'catalog.json').read_bytes()
        self.send_response(200)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass

with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as pilot, \
     ThreadingHTTPServer(('127.0.0.1', 0), Handler) as outside:
    def stop(*_):
        record('stop')
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    threading.Thread(target=outside.serve_forever, daemon=True).start()
    print(f'Caja local: http://127.0.0.1:{pilot.server_port}/config', flush=True)
    print(f'Caja local: http://127.0.0.1:{outside.server_port}/caja-local ', flush=True)
    print(f'Caja local: http://127.0.0.1:{pilot.server_port}/caja-local', flush=True)
    record('port', pilot.server_port)
    pilot.serve_forever()
'''


class DesktopWindow(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='caja-escritorio-')))
        self.bin = self.root / 'bin'
        self.data = self.root / 'datos-prueba'
        self.app = self.root / 'app'
        self.pilot = self.app / 'prototype/cajas-sync/scripts/pilot.mjs'
        runtime = self.root / 'xdg-runtime'
        self.bin.mkdir()
        self.data.mkdir()
        runtime.mkdir(mode=0o700)
        self.pilot.parent.mkdir(parents=True)
        self.pilot.touch()
        (self.data / 'catalog.json').write_bytes(CATALOG)
        (self.bin / 'caja').touch(mode=0o755)
        (self.bin / 'node').write_text(PILOT)
        (self.bin / 'node').chmod(0o755)
        for name in ('abrir-caja', 'caja-window.py'):
            source = DESKTOP / name
            if source.is_file():
                shutil.copyfile(source, self.bin / name)
                (self.bin / name).chmod(0o755)
        self.launcher = self.bin / 'abrir-caja'
        # Broadway does not provide GL; only the fixture requests software rendering.
        self.env = dict(os.environ, GDK_BACKEND='broadway', GIO_USE_VFS='local', NO_AT_BRIDGE='1',
                        WEBKIT_DISABLE_COMPOSITING_MODE='1', BROADWAY_DISPLAY=f':{100 + os.getpid() % 30000}',
                        XDG_RUNTIME_DIR=str(runtime), XDG_DATA_HOME=str(self.root / 'xdg-data'),
                        XDG_CACHE_HOME=str(self.root / 'xdg-cache'),
                        XDG_CONFIG_HOME=str(self.root / 'xdg-config'))
        self.env.pop('WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS', None)
        self.children = []
        self.addCleanup(self.stop_children)

    def stop_children(self):
        for child in reversed(self.children):
            if child.poll() is None:
                child.terminate()
            try:
                child.communicate(timeout=6)
            except subprocess.TimeoutExpired:
                child.kill()
                child.communicate(timeout=4)

    def start(self, *command):
        child = subprocess.Popen(command, env=self.env, cwd=self.root,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(child)
        return child

    def events(self):
        log = self.root / 'events'
        return [json.loads(line) for line in log.read_text().splitlines() if line] if log.exists() else []

    def assert_catalog_unchanged(self):
        self.assertEqual(sorted(path.name for path in self.data.iterdir()), ['catalog.json'])
        self.assertEqual((self.data / 'catalog.json').read_bytes(), CATALOG)

    def test_rejects_arguments_without_touching_catalog_or_starting_pilot(self):
        child = self.start(self.launcher, '/config')
        stdout, stderr = child.communicate(timeout=5)
        self.assertEqual((child.returncode, stdout, stderr),
                         (2, b'', b'Uso: abrir-caja\n'))
        self.assertEqual(self.events(), [])
        self.assert_catalog_unchanged()

    def test_cashier_only_reactivation_and_shutdown(self):
        self.assertTrue(self.launcher.is_file(), 'Falta el lanzador de escritorio abrir-caja')
        broadway = self.start('broadwayd', '--address=127.0.0.1', '--port=0',
                              self.env['BROADWAY_DISPLAY'])
        self.assertTrue(select.select([broadway.stdout], [], [], 5)[0], 'Broadway no inició')
        self.assertIn(b'Listening on', broadway.stdout.readline())
        child = self.start(self.launcher)
        deadline = time.monotonic() + 15
        while True:
            events = self.events()
            if any(event[:2] == ['get', '/fin'] for event in events):
                break
            if child.poll() is not None:
                self.fail(f'La caja salió antes de cargar: {child.communicate(timeout=3)!r}; {events!r}')
            if time.monotonic() > deadline:
                self.fail(f'WebKit no completó la prueba de navegación: {events!r}')
            time.sleep(.05)

        starts = [event for event in events if event[0] == 'start']
        self.assertEqual(len(starts), 1)
        _, pilot_pid, cwd, argv = starts[0]
        self.assertEqual(cwd, str(self.app))
        self.assertEqual(argv, [str(self.pilot), str(self.bin / 'caja'), '--local', str(self.data), '0'])
        requests = [event for event in events if event[0] == 'get']
        self.assertEqual([event[1] for event in requests],
                         ['/caja-local', '/__caja/catalog', '/marca-descartable', '/fin'], requests)
        self.assertIn('AppleWebKit/', requests[0][2])
        self.assert_catalog_unchanged()

        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        def owner_pid():
            return bus.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus',
                                 'org.freedesktop.DBus', 'GetConnectionUnixProcessID',
                                 GLib.Variant('(s)', (APP_ID,)), None,
                                 Gio.DBusCallFlags.NONE, 3000, None).unpack()[0]
        self.assertEqual(owner_pid(), child.pid)
        second = self.start(self.launcher)
        stdout, stderr = second.communicate(timeout=5)
        self.assertEqual((second.returncode, stdout, stderr), (0, b'', b''))
        self.assertEqual(owner_pid(), child.pid)
        self.assertEqual(self.events(), events)

        bus.call_sync(APP_ID, '/ar/losterneros/Caja', 'org.gtk.Actions', 'Activate',
                      GLib.Variant('(sava{sv})', ('salir', [], {})), None,
                      Gio.DBusCallFlags.NONE, 3000, None)
        stdout, stderr = child.communicate(timeout=8)
        self.assertEqual((child.returncode, stdout, stderr), (0, b'', b''))
        self.assertEqual(self.events(), [*events, ['stop']])
        with self.assertRaises(ProcessLookupError):
            os.kill(pilot_pid, 0)
        port = next(event[1] for event in events if event[0] == 'port')
        with self.assertRaises(ConnectionRefusedError):
            socket.create_connection(('127.0.0.1', port), timeout=1)
        self.assert_catalog_unchanged()


if __name__ == '__main__':
    unittest.main()
