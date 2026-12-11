"""Run with python3 -B tests/check_feed.py. Set L8NITE_TEST_NGINX to test a non-PATH binary."""

import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("feed", ROOT / "deploy/check-feed.py")
feed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(feed)
update_spec = importlib.util.spec_from_file_location("static_update", ROOT / "deploy/static-update.py")
static_update = importlib.util.module_from_spec(update_spec)
update_spec.loader.exec_module(static_update)


class StateTests(unittest.TestCase):
    def test_local_health_identity_is_private_to_sync_requests_and_removed_after_use(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        endpoint = feed.Endpoint("https://station.test")
        with feed.local_health_check(endpoint, root):
            path = "radio-sync/mobile-test.flac"
            headers = endpoint.header_input(path)
            header, token = headers.decode().strip().split(": ")
            self.assertEqual(header, "X-L8Nite-Feed-Check")
            marker = root / ("feed-check-" + hashlib.sha256(token.encode()).hexdigest())
            self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
            self.assertEqual(marker.read_bytes(), b"")
            marker.write_text("fixture marker changed by service")
            self.assertEqual(endpoint.header_input(path), headers)
            self.assertIn("@-", endpoint.command(path))
            self.assertFalse(any(token in arg or str(marker) in arg for arg in endpoint.command(path)))
            self.assertEqual(endpoint.header_input("station.json"), b"")
            self.assertNotIn("@-", endpoint.command("station.json"))
            with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"ok", b"")) as fetch:
                self.assertEqual(endpoint.fetch("radio-sync"), b"ok")
                self.assertEqual(fetch.call_args.kwargs["input"], headers)
        self.assertFalse(marker.exists())
        self.assertEqual(endpoint.header_input(path), b"")

    def test_curl_receives_the_same_private_header_on_metadata_and_stream_requests(self):
        class EchoHeader(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(self.headers.get("X-L8Nite-Feed-Check", "absent").encode("ascii"))

            def log_message(self, *args):
                pass

        with HTTPServer(("127.0.0.1", 0), EchoHeader) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                endpoint = feed.Endpoint(f"http://127.0.0.1:{server.server_port}")
                with tempfile.TemporaryDirectory() as runtime, feed.local_health_check(endpoint, Path(runtime)):
                    next(Path(runtime).iterdir()).write_text("changed fixture marker")
                    expected = endpoint.probe_ticket.encode("ascii")
                    self.assertEqual(endpoint.fetch("radio-sync"), expected)
                    with feed.stream(endpoint, "radio-sync/mobile-test.flac") as reader:
                        self.assertEqual(reader.stdout.read(), expected)
                    self.assertEqual(endpoint.fetch("station.json"), b"absent")
            finally:
                server.shutdown()
                thread.join()

    def test_unknown_never_means_offline(self):
        self.assertEqual(feed.station_state(set(), "waiting"), "offline-waiting")
        self.assertEqual(feed.station_state(set(), "stopped"), "offline-stopped")
        for mount in ("/live.mp3", "/studio.ogg"):
            self.assertEqual(feed.station_state({mount}, "rotation"), "on-air")
        for active, tx in ((set(), "rotation"), (set(), "unavailable"), ({"/studio.ogg"}, "stopped")):
            with self.assertRaises(feed.ProbeError):
                feed.station_state(active, tx)
        with patch.object(feed.Endpoint, "json", side_effect=ConnectionError("Icecast is unavailable")):
            with self.assertRaisesRegex(feed.ProbeError, "Icecast is unavailable"):
                feed.retry(feed.preflight, 0)
        with patch.object(feed.Endpoint, "json", side_effect=[ValueError(), {"icestats": {}}]), \
                patch.object(feed, "transmitter_status", return_value="waiting"), patch("time.sleep"):
            self.assertEqual(feed.retry(feed.preflight, 3), "offline-waiting")

    def test_confirm_empty_relay_and_valid_public_status(self):
        instance = feed.Endpoint("https://station.test/projects/l8nite-tx")
        documents = {
            "station.json": {"mount": "/studio.ogg", "mode": "live", "statusUrl": "./radio-status"},
            "./radio-status": {"icestats": {}},
            "radio-sync": {"generation": "a" * 24, "serverMs": time.time() * 1000, "first": 0, "last": -1, "epoch": None},
        }
        with patch.object(instance, "json", side_effect=documents.__getitem__), \
                patch.object(feed, "transmitter_status", return_value="stopped"):
            self.assertEqual(feed.verify(instance, "fresh"), "offline-stopped")
            self.assertEqual(feed.verify(instance, "offline-stopped"), "offline-stopped")
            with self.assertRaises(feed.ProbeError):
                feed.verify(instance, "on-air")
            documents["./radio-status"] = {"error": True}
            with self.assertRaises(KeyError):
                feed.verify(instance, "offline-stopped")

    def test_refuse_signature_without_audio_and_stale_timing(self):
        endpoint = feed.Endpoint("http://station.test")
        with patch.object(endpoint, "fetch", return_value=b"fLaC"), patch.object(endpoint, "json", return_value={
                "generation": "a" * 24, "epoch": time.time() * 1000, "first": 0, "last": 0, "serverMs": time.time() * 1000}):
            with self.assertRaisesRegex(feed.ProbeError, "decode"):
                feed.desktop_block(endpoint)
        with patch.object(feed, "stream"), patch.object(endpoint, "json", return_value={"mediaEpoch": 1, "serverMs": time.time() * 1000}):
            with self.assertRaisesRegex(feed.ProbeError, "Stale mobile"):
                feed.check_mobile(endpoint)

    def test_failed_update_keeps_snapshot_until_previous_listener_passes(self):
        installer = (ROOT / "deploy/install.sh").read_text()
        cleanup = installer[installer.index("listener_origin() {"):installer.index("# Recover before parsing")]
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            scratch = work / "snapshot"
            for healthy in (False, True):
                (scratch / "previous").mkdir(parents=True, exist_ok=True)
                driver = """
set -eu
project=$1; journal=$2; healthy=$3; log=$4
www=/var/www/l8nite-tx; admin_credentials=$journal/credentials
scratch="$journal.tmp"
mkdir -p "$scratch"
echo https://portal.test/projects/l8nite-tx > "$journal/origin"
echo on-air > "$journal/state"
enablement_changes=
deployment=technification; station_host=portal.test; expected_state=on-air
rollback_ready=true; touched_services=; staged_site=; staged_admin=; checkdir=
systemctl() { return 0; }
python3() {
    printf '%s\\n' "$*" >> "$log"
    if [ "$2" = "$project/deploy/check-feed.py" ] && [ "$3" = verify ]; then [ "$healthy" = yes ]; fi
}
""" + cleanup + "\nexit 42\n"
                log = work / str(healthy)
                result = subprocess.run(["sh", "-c", driver, "rollback-fixture", str(ROOT), str(scratch),
                                         "yes" if healthy else "no", str(log)], capture_output=True)
                self.assertEqual(result.returncode, 42)
                self.assertIn("verify https://portal.test/projects/l8nite-tx on-air --previous", log.read_text())
                self.assertEqual((scratch / "previous").exists(), not healthy)


@unittest.skipUnless(os.environ.get("L8NITE_TEST_NGINX") or shutil.which("nginx"), "Nginx required for the disposable vhost")
class NginxTests(unittest.TestCase):
    def test_cutover_failure_and_verified_recovery(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        work = Path(temporary)
        cert = work / "cert.pem"
        key = work / "key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=station.test", "-addext", "subjectAltName=DNS:station.test",
                        "-out", str(cert), "-keyout", str(key)], stderr=subprocess.DEVNULL, check=True)
        # Use the shipped relay and Nginx snippets, plus fixture Icecast status and a control reply.
        server_code = """
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {createBroadcastSync} from './admin/broadcast-sync.mjs';
const serve = createBroadcastSync(process.cwd() + '/samples/night-bus.mp3');
const handle = (req, res) => {
  const path = req.url.replace(/^\\/projects\\/l8nite-tx/, '');
  const mode = readFileSync(process.argv[1], 'utf8').trim();
  const prefix = req.url.slice(0, req.url.length - path.length);
  if (path === '/transmit') {
    res.writeHead(mode === 'setup' ? 503 : 200, {'Content-Type':'text/html'});
    res.end(mode === 'wrong-login' ? '<h1>Welcome</h1>' :
      readFileSync('admin/login.html','utf8').replace('action="/transmit/login"', 'action="' + prefix + '/transmit/login"'));
  } else if (path === '/transmit/status') {
    res.writeHead(mode === 'open-status' ? 200 : mode === 'setup' ? 503 : 401, {'Content-Type':'application/json'});
    res.end(JSON.stringify({error:'Admin sign-in required.'}));
  } else if (path === '/status-json.xsl') {
    const bad = readFileSync(process.argv[1], 'utf8').trim() === 'legacy';
    res.end(JSON.stringify({icestats:{source:{listenurl:'http://local/' + (bad ? 'live.mp3' : 'studio.ogg')}}}));
  } else if (path === '/live.mp3') {
    res.end(readFileSync('samples/night-bus.mp3'));
  } else if (!serve(req, res, path)) {
    res.writeHead(404).end();
  }
};
const admin = createServer(handle);
const icecast = createServer(handle);
admin.listen(process.argv[2], () => icecast.listen(0,'127.0.0.1',()=>console.log(icecast.address().port)));
"""
        mode = work / "mode"
        mode.write_text("current")
        server = subprocess.Popen(["node", "--input-type=module", "-e", server_code, str(mode), str(work / "admin.sock")], cwd=ROOT,
                                  stdout=subprocess.PIPE, text=True, start_new_session=True)
        self.addCleanup(server.stdout.close)
        self.addCleanup(server.wait)
        self.addCleanup(os.killpg, server.pid, signal.SIGTERM)
        backend = int(server.stdout.readline())
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]

        def snippet(name):
            return (ROOT / "deploy" / name).read_text().replace("/etc/nginx/snippets/", f"{work}/").replace(
                "/run/l8nite-admin/proxy/http.sock", str(work / "admin.sock")).replace("127.0.0.1:8018", f"127.0.0.1:{backend}")

        routes = work / "routes.conf"
        routes.write_text(snippet("nginx-srv-routes.conf"))
        (work / "l8nite-tx-transmit.conf").write_text(snippet("nginx-transmit.conf"))
        for proxy in ("l8nite-tx-transmit-proxy.conf", "l8nite-tx-technification-proxy.conf"):
            (work / proxy).write_text(snippet("nginx-transmit-proxy.conf"))
        (work / "portal.conf").write_text(snippet("nginx-technification.conf").replace("/var/www/l8nite-tx", str(work)))
        (work / "station.json").write_text((ROOT / "public/station.json").read_text())
        player = (ROOT / "public/index.html").read_bytes()
        (work / "index.html").write_bytes(player)
        conf = work / "nginx.conf"
        conf.write_text(f"""
daemon off; worker_processes 1; pid {work}/pid; error_log stderr error;
events {{}}
http {{
 access_log off;
 client_body_temp_path {work}/client; proxy_temp_path {work}/proxy; fastcgi_temp_path {work}/fastcgi;
 uwsgi_temp_path {work}/uwsgi; scgi_temp_path {work}/scgi;
 ssl_certificate {cert}; ssl_certificate_key {key};
 server {{ listen 127.0.0.1:{port} ssl default_server; server_name _; return 404; }}
 server {{ listen 127.0.0.1:{port} ssl; server_name station.test; root {work};
  include {routes}; include {work}/portal.conf;
 }}
}}
""")
        ng = subprocess.Popen([os.environ.get("L8NITE_TEST_NGINX") or shutil.which("nginx"), "-p", temporary, "-c", str(conf),
                               "-e", "stderr"])
        self.addCleanup(ng.wait)
        self.addCleanup(ng.terminate)
        current = feed.Endpoint(f"https://station.test:{port}")
        portal = feed.Endpoint(current.origin + "projects/l8nite-tx")
        with patch.dict(os.environ, CURL_CA_BUNDLE=str(cert)), patch.object(feed, "transmitter_status", return_value="rotation"):
            feed.retry(lambda: current.json("station.json"), 3)
            for endpoint in (current, portal):
                feed.verify_pages(endpoint, player, "configured")
            mode.write_text("setup")
            feed.verify_pages(current, player, "setup")
            mode.write_text("current")
            for fault, reason in (("wrong-player", "homepage"), ("wrong-login", "login form"), ("open-status", "studio status")):
                with self.subTest(fault=fault):
                    mode.write_text(fault)
                    if fault == "wrong-player":
                        (work / "index.html").write_text("<html>Another site</html>")
                    feed.retry(lambda: feed.desktop_block(current), 12)
                    with self.assertRaisesRegex(feed.ProbeError, reason):
                        feed.verify_pages(current, player, "configured")
                    (work / "index.html").write_bytes(player)
                    mode.write_text("current")
            # Snapshot the actual listener routes, introduce a broken phone location, then restore.
            previous = work / "previous"
            empty = work / "empty"
            empty.mkdir()
            state_tool = ["python3", "-I", str(ROOT / "deploy/update-state.py")]
            subprocess.run([*state_tool, "save", str(previous), str(empty), str(work), str(work), str(routes)], check=True)
            routes.write_text(routes.read_text() + '\nlocation ^~ /radio-sync/mobile- { return 503; }\n')
            ng.send_signal(signal.SIGHUP)
            time.sleep(0.3)
            with self.assertRaises(feed.ProbeError):
                feed.check_mobile(current)
            subprocess.run([*state_tool, "restore", str(previous)], check=True)
            ng.send_signal(signal.SIGHUP)
            self.assertEqual(feed.retry(lambda: feed.verify(current, "on-air", previous=True), 16), "on-air")
            custom = json.loads((work / "station.json").read_text())
            custom["statusUrl"] = "/radio-status"
            (work / "station.json").write_text(json.dumps(custom))
            self.assertEqual(feed.verify(portal, "on-air"), "on-air")

            # Update an asset through the release-manifest path with an actual phone
            # stream connected to Nginx. Keep the same GET, relay and timing anchor.
            release = work / "release"
            (release / "public").mkdir(parents=True)
            (release / "admin").mkdir()
            (release / "deploy").mkdir()
            index = release / "public/index.html"
            index.write_text("before")
            (work / "index.html").write_bytes(index.read_bytes())
            baseline = work / "release-manifest.json"
            def manifest():
                return static_update.release_manifest(release, work, release / "admin", "srv", "station.test", [routes])
            static_update.write_json(baseline, manifest())
            index.write_text("after")
            mobile = "radio-sync/mobile-" + "c" * 32
            def check_update_feed(project, action, *args):
                if action == "preflight":
                    return feed.station_state(feed.mounts(current.json("radio-status")), "rotation")
                return feed.verify(current, args[1])
            with feed.stream(current, mobile + ".flac") as reader, \
                    patch.object(static_update, "check_feed", side_effect=check_update_feed):
                self.assertEqual(reader.stdout.read(4), b"fLaC")
                anchor = current.json(mobile + ".json")["mediaEpoch"]
                self.assertIsNotNone(anchor)
                self.assertEqual(static_update.update(release, work, baseline, work / "pending.json", manifest(),
                                                     current.origin, work), 0)
                self.assertIsNone(reader.poll())
                self.assertEqual(current.json(mobile + ".json")["mediaEpoch"], anchor)
                self.assertEqual(len(reader.stdout.read(8192)), 8192)
                self.assertEqual(current.fetch("index.html"), b"after")
                self.assertEqual(static_update.update(release, work, baseline, work / "pending.json", manifest(),
                                                     current.origin, work), 0)

            # A restored direct-stream release uses the public MP3 route from its settings.
            mode.write_text("legacy")
            (work / "station.json").write_text(json.dumps({"mode":"live", "mount":"/live.mp3",
                                                           "statusUrl":"./radio-status", "streamUrl":"./stream"}))
            routes.write_text(f"location = /radio-status {{ proxy_pass http://127.0.0.1:{backend}/status-json.xsl; }}\n"
                              f"location = /stream {{ proxy_pass http://127.0.0.1:{backend}/live.mp3; }}\n")
            ng.send_signal(signal.SIGHUP)
            self.assertEqual(feed.retry(lambda: feed.verify(current, "on-air", previous=True), 3), "on-air")
            with self.assertRaisesRegex(feed.ProbeError, "mount"):
                feed.verify(current, "on-air")


if __name__ == "__main__":
    unittest.main()
