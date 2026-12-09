"""Public CLI regressions; run with Python 3 and the compiled caja binary."""

import json
import queue
import subprocess
import sys
import threading
import time
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


TIMEOUT = 4
CONFIG = "/api/config?storeId=fixture"
GET = "GET /api/config"
SOCKET = "socket config_updated"


def catalog(price):
    return {"storeId": "fixture", "categories": [{"id": "cat", "products": [
        {"id": "item", "name": "Item", "pricePerUnit": price},
        {"id": "neighbor", "name": "Neighbor", "pricePerUnit": 70},
    ]}]}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, status, body):
        body = body.encode()
        try:
            self.send_response(status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        server = self.server
        if self.path == CONFIG:
            status, price, gate = server.config
            server.gets.put(status)
            if gate is not None and not gate.wait(2 * TIMEOUT):
                server.errors.put("unreleased GET gate")
                return self.reply(500, "fixture timeout")
            return self.reply(status, json.dumps(catalog(price)))

        url = urlsplit(self.path)
        query = parse_qs(url.query)
        if (url.path != "/socket.io/" or query.get("EIO") != ["4"]
                or query.get("transport") != ["polling"]):
            server.errors.put(self.path)
            return self.reply(400, "unexpected path")
        if "sid" not in query:
            if server.opening is not None:
                server.config, server.opening = server.opening, None
            return self.reply(200, '0{"sid":"fixture-sid"}')
        if query.get("t") == ["p3"]:
            return self.reply(200, '40{"sid":"fixture-namespace"}')
        with server.poll_progress:
            server.polls += 1
            server.poll_progress.notify_all()
        try:
            packet = server.packets.get(timeout=0.2)
        except queue.Empty:
            return self.reply(200, "6")
        if isinstance(packet, tuple):
            packet, gate = packet
            if not gate.wait(2 * TIMEOUT):
                server.errors.put("unreleased poll gate")
                return self.reply(500, "fixture timeout")
        self.reply(200, packet)

    def do_POST(self):
        self.connection.settimeout(TIMEOUT)
        packet = self.rfile.read(int(self.headers["Content-Length"]))
        if packet not in (b"40", b"3"):
            self.server.errors.put(f"unexpected engine packet: {packet!r}")
            return self.reply(400, "unexpected packet")
        self.reply(200, "ok")


class Caja:
    def __init__(self, server, live, pilot):
        self.base = f"http://127.0.0.1:{server.server_port}"
        args = [BINARY, "--base", self.base, "--store", "fixture", "--name", "Test"]
        args += ([] if live else ["--no-live"]) + (["--pilot-catalog"] if pilot else [])
        self.proc = subprocess.Popen(args,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, text=True, encoding="utf-8")
        self.lines = queue.Queue()
        self.observed = []
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self):
        for line in self.proc.stdout:
            self.lines.put(line)
        self.lines.put(None)

    def send(self, text):
        self.proc.stdin.write(text)
        self.proc.stdin.flush()

    def next(self, timeout):
        line = self.lines.get(timeout=timeout)
        if line is None:
            return None
        event = json.loads(line)
        self.observed.append(event)
        return event

    def wait(self, predicate):
        deadline = time.monotonic() + TIMEOUT
        while time.monotonic() < deadline:
            try:
                event = self.next(max(0, deadline - time.monotonic()))
            except queue.Empty:
                break
            if event is None:
                break
            if predicate(event):
                return event
        raise AssertionError(f"missing expected JSON; stdout so far: {self.observed!r}")

    def finish(self):
        code = self.proc.wait(timeout=TIMEOUT)
        self.reader.join(TIMEOUT)
        if self.reader.is_alive():
            raise AssertionError("stdout did not close after caja exited")
        events = []
        while (event := self.next(0)) is not None:
            events.append(event)
        return events, code, self.proc.stderr.read()


@contextmanager
def loopback(live, opening_status=None, pilot=False):
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.config = (200, 10, None)
        server.errors, server.gets, server.packets = (queue.Queue() for _ in range(3))
        server.poll_progress = threading.Condition()
        server.polls = 0
        gate = threading.Event()
        server.poll_gate = threading.Event()
        server.opening = None if opening_status is None else (opening_status, 10, gate)
        worker = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        caja = None
        try:
            caja = Caja(server, live, pilot)
            yield caja, server, gate
            if not server.errors.empty():
                raise AssertionError(server.errors.get_nowait())
        finally:
            gate.set()
            server.poll_gate.set()
            if caja is not None:
                if caja.proc.poll() is None:
                    caja.proc.kill()
                    caja.proc.wait(timeout=TIMEOUT)
                caja.reader.join(TIMEOUT)
                for pipe in (caja.proc.stdin, caja.proc.stdout, caja.proc.stderr):
                    pipe.close()
            server.shutdown()
            worker.join(TIMEOUT)


class CliLoopback(unittest.TestCase):
    def report(self, caja, event, source, price, deltas):
        return {"caja": "Test", "event": event, "pid": caja.proc.pid, "store": "fixture",
                "source": source, "prices": {"item": price, "neighbor": 70},
                "names": {"item": "Item", "neighbor": "Neighbor"}, "categoryIds": ["cat"],
                "changed": deltas, "foreignStore": None}

    def initial(self, caja, live):
        for expected in [
            {"caja": "Test", "event": "started", "pid": caja.proc.pid,
             "store": "fixture", "base": caja.base},
            self.report(caja, "snapshot", GET, 10, [
                {"productId": "item", "from": None, "to": 10},
                {"productId": "neighbor", "from": None, "to": 70},
            ]),
            {"caja": "Test", "event": "live_connected" if live else "live_disabled",
             "pid": caja.proc.pid, **({"afterReconnect": False} if live else {})},
        ]:
            self.assertEqual(caja.next(TIMEOUT), expected)

    def test_pilot_reads_only_confirmed_catalog_for_its_store(self):
        with loopback(live=True, opening_status=200, pilot=True) as (caja, server, gate):
            self.initial(caja, live=True)
            self.assertEqual([server.gets.get(timeout=TIMEOUT) for _ in range(2)], [200, 200])

            def read_catalog(request_id, categories):
                caja.send(f"catalog {request_id}\n")
                self.assertEqual(caja.next(TIMEOUT), {
                    "caja": "Test", "event": "pilot_catalog", "pid": caja.proc.pid,
                    "store": "fixture", "requestId": request_id, "categories": categories,
                })

            read_catalog(1, None)  # Initial GET alone does not confirm the live bootstrap.
            gate.set()
            self.assertEqual(caja.next(TIMEOUT), self.report(caja, "resync", GET, 10, []))
            read_catalog(2, catalog(10)["categories"])
            foreign = {**catalog(1), "storeId": "another-store"}
            server.packets.put("42" + json.dumps(["config_updated", foreign]))
            self.assertEqual(caja.next(TIMEOUT), {
                **self.report(caja, "live", SOCKET, 10, []), "foreignStore": "another-store",
            })
            read_catalog(3, catalog(10)["categories"])
            server.packets.put("42" + json.dumps(["config_updated", catalog(10000)]))
            self.assertEqual(caja.next(TIMEOUT), self.report(caja, "live", SOCKET, 10000, [
                {"productId": "item", "from": 10, "to": 10000},
            ]))
            read_catalog(4, catalog(10000)["categories"])
            caja.send("partition\n")
            self.assertEqual(caja.next(TIMEOUT), {
                "caja": "Test", "event": "partitioned", "pid": caja.proc.pid,
            })
            read_catalog(5, None)
            caja.send("quit\n")
            self.assertEqual(caja.finish(), ([], 0, ""))
            self.assertTrue(server.gets.empty(), "catalog query triggered a backend GET")

    def test_catalog_command_is_not_enabled_by_default(self):
        with loopback(live=False) as (caja, server, _):
            self.initial(caja, live=False)
            self.assertEqual(server.gets.get(timeout=TIMEOUT), 200)
            caja.send("catalog 1\nquit\n")
            self.assertEqual(caja.finish(), ([{
                "caja": "Test", "event": "unknown_command", "detail": "catalog 1",
            }], 0, ""))
            self.assertTrue(server.gets.empty())

    def config_error(self):
        return {"caja": "Test", "event": "error", "stage": "resync",
                "detail": f"GET {CONFIG} -> HTTP 503"}

    def await_empty_poll(self, server):
        with server.poll_progress:
            wanted = server.polls + 3
            self.assertTrue(server.poll_progress.wait_for(lambda: server.polls >= wanted, TIMEOUT),
                            "healthy socket did not complete empty polls")

    def test_s4_held_opening_get_does_not_hold_live_updates(self):
        for status, last, batch in [(503, 8, False), (503, 0, True), (200, 8, False)]:
            with self.subTest(status=status, last=last), loopback(live=True, opening_status=status) as (caja, server, gate):
                self.initial(caja, live=True)
                self.assertEqual([server.gets.get(timeout=TIMEOUT) for _ in range(2)], [200, status])
                packets = ["42" + json.dumps(["config_updated", catalog(price)]) for price in (14, last)]
                if batch:
                    self.await_empty_poll(server)
                    server.packets.put("\x1e".join(packets))
                reports = []
                for packet, before, after in zip(packets, (10, 14), (14, last)):
                    if not batch:
                        server.packets.put(packet)
                    expected = self.report(caja, "live", SOCKET, after,
                                           [{"productId": "item", "from": before, "to": after}])
                    self.assertEqual(caja.wait(lambda e: e["event"] == "live"), expected)
                    reports.append(expected)
                self.assertFalse(gate.is_set())
                # The first response is already fixed (503 or stale price 10).
                server.config = (200, last, None)
                gate.set()
                if status == 503:
                    self.assertEqual(caja.next(TIMEOUT), self.config_error())
                    reports.append(self.config_error())
                reports.append(self.report(caja, "resync", GET, last, []))
                self.assertEqual(caja.next(TIMEOUT), reports[-1])
                caja.send("quit\n")
                self.assertEqual(caja.finish(), ([], 0, ""))
                self.assertEqual(caja.observed[3:], reports)
                self.assertEqual(server.gets.get(timeout=TIMEOUT), 200)
                print(f"opening GET {status}, batch={batch}: live 10 → 14 → {last} before release; resync stays at {last}", flush=True)

    def test_s4_empty_poll_does_not_discard_held_confirmation(self):
        with loopback(live=True) as (caja, server, gate):
            self.initial(caja, live=True)
            self.assertEqual(caja.next(TIMEOUT), self.report(caja, "resync", GET, 10, []))
            self.assertEqual([server.gets.get(timeout=TIMEOUT) for _ in range(2)], [200, 200])
            # Reserve the next packet before the changed snapshot, but deliver it after.
            server.packets.put(("42" + json.dumps(["config_updated", catalog(8)]), server.poll_gate))
            server.config = (200, 12, None)
            caja.send("resync\n")
            checkpoint = self.report(caja, "resync", GET, 12,
                                     [{"productId": "item", "from": 10, "to": 12}])
            self.assertEqual(caja.next(TIMEOUT), checkpoint)
            self.assertEqual(server.gets.get(timeout=TIMEOUT), 200)
            server.config = (200, 8, gate)
            server.poll_gate.set()
            self.assertEqual(server.gets.get(timeout=TIMEOUT), 200)
            self.await_empty_poll(server)
            gate.set()
            confirmed = self.report(caja, "live", SOCKET, 8,
                                    [{"productId": "item", "from": 12, "to": 8}])
            self.assertEqual(caja.wait(lambda e: e["event"] == "live"), confirmed)
            caja.send("quit\n")
            self.assertEqual(caja.finish(), ([], 0, ""))
            self.assertEqual(caja.observed[4:], [checkpoint, confirmed])
            self.assertTrue(server.gets.empty(), "confirmed packet caused an extra GET")
            print("held confirmation: 12 → 8 exactly once after empty polling; no new packets", flush=True)

    def test_s4_live_prices_while_get_is_unavailable(self):
        with loopback(live=True) as (caja, server, gate):
            self.initial(caja, live=True)
            self.assertEqual(caja.next(TIMEOUT), self.report(caja, "resync", GET, 10, []))
            self.assertEqual([server.gets.get(timeout=TIMEOUT) for _ in range(2)], [200, 200])
            # Establish a changed checkpoint, then observe the ordered socket
            # drain. Only one poll can be in flight, so three new polls prove
            # there was a complete empty poll begun after the checkpoint.
            server.config = (200, 12, None)
            caja.send("resync\n")
            checkpoint = self.report(caja, "resync", GET, 12,
                                     [{"productId": "item", "from": 10, "to": 12}])
            self.assertEqual(caja.next(TIMEOUT), checkpoint)
            self.assertEqual(server.gets.get(timeout=TIMEOUT), 200)
            self.await_empty_poll(server)

            server.config = (503, 0, None)
            # Prove the outage through the CLI before delivering any updates.
            caja.send("resync\n")
            self.assertEqual(caja.next(TIMEOUT), self.config_error())
            self.assertEqual(server.gets.get(timeout=TIMEOUT), 503)
            # A global/unscoped packet cannot overwrite the local catalog. Keep
            # its verification GET blocked while scoped packets arrive in later polls.
            server.config = (503, 0, gate)
            global_catalog = catalog(1)
            del global_catalog["storeId"]
            server.packets.put("42" + json.dumps(["config_updated", global_catalog]))
            self.assertEqual(server.gets.get(timeout=TIMEOUT), 503)
            reports = []
            for before, after in [(12, 14), (14, 8)]:
                server.packets.put("42" + json.dumps(["config_updated", catalog(after)]))
                expected = self.report(caja, "live", SOCKET, after,
                                       [{"productId": "item", "from": before, "to": after}])
                self.assertEqual(caja.wait(lambda e: e["event"] == "live"), expected)
                reports.append(expected)
            caja.send("quit\n")
            self.assertEqual(caja.finish(), ([], 0, ""))
            self.assertEqual(caja.observed[4:], [checkpoint, self.config_error(), *reports])
            print("S4: GET 503; live from socket 12 → 14 → 8; exit=0 stderr empty", flush=True)

    def test_s5_resync_drains_before_quit_or_eof(self):
        for end in ("quit", "EOF"):
            for status in (200, 503):
                with self.subTest(end=end, status=status), loopback(live=False) as (caja, server, gate):
                    self.initial(caja, live=False)
                    self.assertEqual(server.gets.get(timeout=TIMEOUT), 200)
                    server.config = (status, 8, gate)
                    caja.send("resync\n" + ("quit\n" if end == "quit" else ""))
                    if end == "EOF":
                        caja.proc.stdin.close()
                    # The GET cannot resolve before quit/EOF is already pending.
                    try:
                        caja.proc.wait(timeout=0.35)
                    except subprocess.TimeoutExpired:
                        pass
                    finally:
                        gate.set()
                    expected = self.config_error() if status == 503 else self.report(
                        caja, "resync", GET, 8, [{"productId": "item", "from": 10, "to": 8}])
                    self.assertEqual(caja.finish(), ([expected], 0, ""))
                    self.assertEqual(server.gets.get(timeout=TIMEOUT), status)
                    self.assertTrue(server.gets.empty(), "manual GET was retried")
                    print(f"S5 {end}: {expected}; exit=0 stderr empty", flush=True)


if __name__ == "__main__":
    BINARY = str(Path(sys.argv.pop(1)).resolve(strict=True))
    unittest.main()
