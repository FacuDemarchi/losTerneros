"""GTK desktop shell for the installed, local-only caja pilot."""
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import time

try:
    import gi
    gi.require_version('Gtk', '3.0')
    gi.require_version('WebKit2', '4.1')
    from gi.repository import Gio, GLib, Gtk, WebKit2
except (ImportError, ValueError):
    print('Caja Los Terneros requiere GTK 3 y WebKit2GTK 4.1 para Python 3.', file=sys.stderr)
    raise SystemExit(1) from None

try:
    gi.require_version('GLibUnix', '2.0')
    from gi.repository import GLibUnix
    unix_signal_add = GLibUnix.signal_add
except (ImportError, ValueError):
    unix_signal_add = GLib.unix_signal_add


READY = re.compile(rb'Caja local: (http://127\.0\.0\.1:([1-9][0-9]{0,4})/caja-local)')
PILOT_ERROR = 'No se pudo iniciar la caja local. Cierre la ventana e intente de nuevo.'


class Caja(Gtk.Application):
    def __init__(self, root):
        super().__init__(application_id='ar.losterneros.Caja')
        self.root = root
        self.window = None
        self.pilot = None
        self.watch = 0
        self.url = None
        self.pending = b''

    def do_startup(self):
        Gtk.Application.do_startup(self)
        quit_action = Gio.SimpleAction.new('salir', None)
        quit_action.connect('activate', lambda *_: self.close_window())
        self.add_action(quit_action)
        self.set_accels_for_action('app.salir', ['<Primary>q'])
        for sig in (signal.SIGINT, signal.SIGTERM):
            unix_signal_add(GLib.PRIORITY_DEFAULT, sig, self.close_window)

    def do_activate(self):
        if self.window is not None:
            self.window.present()
            return
        self.window = Gtk.ApplicationWindow(application=self, title='Caja Los Terneros',
                                            default_width=1100, default_height=720)
        self.content = Gtk.Stack()
        self.status = Gtk.Label(label='Abriendo la caja local…', wrap=True, margin=24)
        self.content.add_named(self.status, 'status')
        self.window.add(self.content)
        self.window.show_all()
        self.window.present()
        self.start_pilot()

    def close_window(self):
        if self.window is not None:
            self.window.close()
        return GLib.SOURCE_REMOVE

    def start_pilot(self):
        bin_dir = self.root / 'bin'
        app_dir = self.root / 'app'
        script = app_dir / 'prototype/cajas-sync/scripts/pilot.mjs'
        binary = bin_dir / 'caja'
        data_dir = self.root / 'datos-prueba'
        local_node = bin_dir / 'node'
        node = local_node if os.access(local_node, os.X_OK) and local_node.is_file() else shutil.which('node')
        if not (node and script.is_file() and os.access(binary, os.X_OK) and data_dir.is_dir()):
            self.show_status('Faltan archivos de la caja local. Revise la instalación e intente de nuevo.')
            return
        try:
            self.pilot = subprocess.Popen([node, script, binary, '--local', data_dir, '0'],
                                          cwd=app_dir, stdin=subprocess.DEVNULL,
                                          stdout=subprocess.PIPE, start_new_session=True)
            os.set_blocking(self.pilot.stdout.fileno(), False)
        except OSError as error:
            print(f'Caja local: {error}', file=sys.stderr)
            self.stop_pilot()
            self.show_status(PILOT_ERROR)
            return
        self.deadline = time.monotonic() + 60
        self.watch = GLib.timeout_add(100, self.check_pilot)

    def check_pilot(self):
        if self.pilot.poll() is not None or (self.url is None and time.monotonic() >= self.deadline):
            self.show_status('La caja local se detuvo. Cierre la ventana y vuelva a abrirla.'
                             if self.url else PILOT_ERROR)
            self.watch = 0
            self.stop_pilot()
            return GLib.SOURCE_REMOVE
        try:
            chunk = os.read(self.pilot.stdout.fileno(), 65536)
        except BlockingIOError:
            return GLib.SOURCE_CONTINUE
        if self.url is None and chunk:
            # Ignore build logs and accept only the local pilot's exact readiness line.
            *lines, self.pending = (self.pending + chunk).split(b'\n')
            for line in lines:
                match = READY.fullmatch(line)
                if match and int(match[2]) <= 65535:
                    self.url = match[1].decode('ascii')
                    self.open_cashier()
                    break
        return GLib.SOURCE_CONTINUE

    def open_cashier(self):
        context = WebKit2.WebContext.new_ephemeral()
        context.get_website_data_manager().set_network_proxy_settings(
            WebKit2.NetworkProxyMode.NO_PROXY, None)
        context.connect('download-started', lambda _context, download: download.cancel())
        cashier = WebKit2.WebView.new_with_context(context)
        cashier.connect('decide-policy', self.decide_policy)
        cashier.connect('load-changed', self.load_changed)
        cashier.connect('load-failed', self.load_failed)
        self.content.add_named(cashier, 'cashier')
        cashier.show()
        cashier.load_uri(self.url)

    def decide_policy(self, _view, decision, kind):
        if kind == WebKit2.PolicyDecisionType.NAVIGATION_ACTION:
            if decision.get_navigation_action().get_request().get_uri() == self.url:
                return False
        elif kind == WebKit2.PolicyDecisionType.RESPONSE:
            if not decision.is_main_frame_main_resource() or (
                decision.get_request().get_uri() == self.url and decision.is_mime_type_supported()
            ):
                return False
        # Also deny new windows, including normal user clicks on target=_blank links.
        decision.ignore()
        return True

    def load_changed(self, view, event):
        if event == WebKit2.LoadEvent.COMMITTED and view.get_uri() == self.url:
            self.content.set_visible_child(view)

    def load_failed(self, _view, _event, uri, _error):
        if uri == self.url:
            self.show_status('No se pudo cargar la caja local. Cierre la ventana e intente de nuevo.')
        return True

    def show_status(self, message):
        self.status.set_text(message)
        self.content.set_visible_child(self.status)

    def stop_pilot(self):
        if self.pilot is None:
            return
        try:
            # Node closes its loopback listener and lets in-flight Rust calls finish.
            self.pilot.terminate()
            try:
                self.pilot.wait(timeout=4)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(self.pilot.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                self.pilot.wait()
        finally:
            self.pilot.stdout.close()
            self.pilot = None

    def do_shutdown(self):
        if self.watch:
            GLib.source_remove(self.watch)
        self.stop_pilot()
        Gtk.Application.do_shutdown(self)


if __name__ == '__main__':
    sys.exit(Caja(Path(__file__).resolve().parent.parent).run([sys.argv[0]]))
