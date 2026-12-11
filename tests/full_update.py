"""Exercise the installer's full-update journal across real process termination."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import shutil
import socketserver
import subprocess
import tarfile
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler


ROOT = Path(__file__).resolve().parents[1]
INSTALLER = (ROOT / "deploy/install.sh").read_text()
FUNCTIONS = INSTALLER[INSTALLER.index("listener_origin() {"):INSTALLER.index("# Recover before parsing")]
SERVICES = ("l8nite-icecast", "l8nite-tx", "l8nite-admin", "nginx")


class FullUpdateRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for path in ("release/public", "release/admin", "web", "admin", "config", "services", "library/playlists"):
            (self.root / path).mkdir(parents=True, exist_ok=True)
        (self.root / "release/deploy").symlink_to(ROOT / "deploy")
        for old, new in (("web/index.html", "public/index.html"), ("admin/server.mjs", "admin/server.mjs")):
            (self.root / old).write_text("previous release")
            (self.root / "release" / new).write_text("new release")
        (self.root / "library/playlists/saved.json").write_text("previous playlists")
        for service in SERVICES:
            (self.root / "services" / service).write_text("active")
        self.journal = self.root / "pending"

    def run_installer(self, action, host="station.test"):
        # Use real snapshot, publication, restore and cleanup code. Only the
        # machine service manager and public feed are replaced with fixtures.
        script = """
set -eu
root=$1; station_host=$2; journal=$root/pending; project=$root/release
scratch=$(mktemp -d "$root/scratch.XXXXXX")
config=$root/config; www=$root/web; admin=$root/admin; library=$root/library
system_units=$root/units; site=$config/site; enabled_site=$config/enabled
studio_socket=$root/studio.sock
srv_host_file=$config/host; srv_webroot_file=$config/webroot
transmit_proxy=$config/proxy; transmit_snippet=$config/transmit; srv_routes=$config/routes
technification_proxy=$config/tech-proxy; technification_snippet=$config/tech
technification_dropin=$config/dropin; admin_credentials=$config/credentials
legacy_admin_credentials=$config/legacy-login.json
rollback_ready=false; staged_site=; staged_admin=; checkdir=
deployment=srv; existing_nginx=true; touched_services=; enablement_changes=
fail() { echo "$*" >&2; exit 1; }
nginx() { return 0; }
systemctl() {
    case "$1" in
        is-enabled) echo enabled ;;
        is-active) test "$(cat "$root/services/${3%.service}")" = active ;;
        stop) echo stopped > "$root/services/${2%.service}" ;;
        restart|reload-or-restart) echo active > "$root/services/${2%.service}" ;;
        daemon-reload|reset-failed) return 0 ;;
        *) echo "Unexpected systemctl $*" >&2; return 2 ;;
    esac
}
python3() {
    if [ "$2" = "$project/deploy/check-feed.py" ]; then
        case "$3" in
            preflight) echo on-air ;;
            pages) test -f "$5" && cmp -s "$5" "$www/index.html" && test ! -f "$root/$(cat "$5").broken" ;;
            verify) test ! -f "$root/feed-down" ;;
        esac
    else
        command python3 "$@"
    fi
}
""" + FUNCTIONS + """
listener_origin() { echo "https://$station_host"; }
resume_install
""" + action
        return subprocess.run(["sh", "-c", script, "installer", str(self.root), host],
                              text=True, capture_output=True, timeout=20)

    def interrupt(self, after_stop=False):
        commands = """
save_full_journal
cp "$project/public/index.html" "$www/index.html"
cp "$project/admin/server.mjs" "$admin/server.mjs"
"""
        if after_stop:
            commands += """
systemctl stop l8nite-admin.service
python3 -I "$project/deploy/update-state.py" save-files "$journal/playlist-state" \
    "$library/playlists/saved.json" "$library/playlists/active.json"
echo changed > "$library/playlists/saved.json"
echo new > "$library/playlists/active.json"
"""
        result = self.run_installer(commands + "\nkill -KILL $$\n")
        self.assertEqual(result.returncode, -signal.SIGKILL, result.stderr)
        self.assertTrue(self.journal.is_dir())

    def verify_restored(self):
        result = self.run_installer(":")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.journal.exists())
        for path in ("web/index.html", "admin/server.mjs"):
            self.assertEqual((self.root / path).read_text(), "previous release")
        self.assertEqual((self.root / "services/l8nite-admin").read_text().strip(), "active")
        self.assertEqual((self.root / "library/playlists/saved.json").read_text(), "previous playlists")
        self.assertFalse((self.root / "library/playlists/active.json").exists())

    def test_interruption_after_publishing_assets(self):
        self.interrupt()
        self.verify_restored()

    def test_interruption_after_studio_stop_and_migration(self):
        self.interrupt(after_stop=True)
        self.assertEqual((self.root / "services/l8nite-admin").read_text().strip(), "stopped")
        self.verify_restored()

    def test_failed_feed_check_retains_recoverable_snapshot(self):
        self.interrupt()
        (self.root / "feed-down").touch()
        self.assertNotEqual(self.run_installer(":").returncode, 0)
        self.assertTrue(self.journal.is_dir())
        (self.root / "feed-down").unlink()
        self.verify_restored()

    def test_public_entry_gate_controls_commit_and_rollback_journal(self):
        cutover = INSTALLER[INSTALLER.rindex("origin=$(listener_origin)"):INSTALLER.index("printf '\\nL8Nite TX is configured")]
        action = """
save_full_journal
cp "$project/public/index.html" "$www/index.html"
release_manifest() { touch "$root/recorded"; }
""" + cutover
        (self.root / "new release.broken").touch()
        self.assertNotEqual(self.run_installer(action).returncode, 0)
        self.assertFalse(self.journal.exists())
        self.assertFalse((self.root / "recorded").exists())
        self.assertEqual((self.root / "web/index.html").read_text(), "previous release")
        (self.root / "previous release.broken").touch()
        self.assertNotEqual(self.run_installer(action).returncode, 0)
        self.assertTrue(self.journal.is_dir())
        (self.root / "previous release.broken").unlink()
        self.verify_restored()
        (self.root / "new release.broken").unlink()
        result = self.run_installer(action)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.root / "recorded").exists())
        self.assertFalse(self.journal.exists())

    def test_studio_must_respond_before_releasing_snapshot(self):
        class Studio(BaseHTTPRequestHandler):
            def do_GET(self):
                healthy = self.path == "/transmit/status" and self.headers["X-Forwarded-Proto"] == "https"
                self.send_response(401 if healthy and self.server.ready else 503)
                self.end_headers()
                self.wfile.write(b'{"error":"Admin sign-in required."}')

            def log_message(self, *args):
                pass

        server = self.enterContext(socketserver.UnixStreamServer(str(self.root / "studio.sock"), Studio))
        server.ready = False
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        (self.root / "config/credentials").touch()
        self.interrupt(after_stop=True)
        self.assertNotEqual(self.run_installer(":").returncode, 0)
        self.assertTrue(self.journal.is_dir())
        server.ready = True
        self.verify_restored()

    def test_wrong_target_and_damaged_copy_never_replace_live_files(self):
        self.interrupt()
        self.assertNotEqual(self.run_installer(":", host="other.test").returncode, 0)
        target = self.root / "web/index.html"
        saved = self.journal / "previous" / str(target).lstrip(os.sep)
        saved.write_text("damaged")
        result = self.run_installer(":")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Damaged rollback copy", result.stderr)
        self.assertEqual(target.read_text(), "new release")
        self.assertTrue(self.journal.is_dir())


class ReplacementHostTests(unittest.TestCase):
    def test_release_first_restore_rebuilds_selected_recording_from_separate_music(self):
        spec = importlib.util.spec_from_file_location("updater", ROOT / "deploy/static-update.py")
        updater = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(updater)
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        host = work / "replacement"
        project, archive_tree = work / "release", work / "archive"
        config = host / "etc/l8nite-tx"
        web = host / "srv/l8nitetx/html"
        admin = host / "srv/l8nitetx/admin"
        store = host / "var/lib/l8nite-tx"
        music = store / "music"
        for path in (web, admin, config, music, work/"scratch", project/"public", project/"deploy"):
            path.mkdir(parents=True)
        for name in ("index.html", "radio.js", "station.json"):
            shutil.copyfile(ROOT/"public"/name, project/"public"/name)
        shutil.copytree(ROOT/"admin", project/"admin")
        shutil.copyfile(ROOT/"deploy/install.sh", project/"deploy/install.sh")
        receipt = updater.release_manifest(project, Path("/srv/l8nitetx/html"), admin, "srv", "station.test", [])
        sample = ROOT / "samples/night-bus.mp3"
        digest = hashlib.sha256(sample.read_bytes()).hexdigest()
        track_id = "e5c36ecd-225e-4e7a-b223-57a03528b863"
        pin = store / "playlists/playout" / digest / sample.name
        def save(relative, data):
            path = archive_tree / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(data if isinstance(data, str) else json.dumps(data))
        save("etc/l8nite-tx/release-manifest.json", receipt)
        save("etc/l8nite-tx/srv-hostname", "station.test")
        save("etc/l8nite-tx/srv-existing-webroot", "/srv/l8nitetx/html")
        save("etc/l8nite-tx/station.liq", "original station configuration")
        save("var/lib/l8nite-tx/admin/schedule.json", {"entries": [{"playlistId": track_id}]})
        save("var/lib/l8nite-tx/playlists/saved.json", [{"id":track_id,"name":"Night",
             "tracks":[{"name":sample.name,"id":"0"*64,"bytes":sample.stat().st_size,"digest":digest}]}])
        save("var/lib/l8nite-tx/playlists/active.json", {"id":track_id,"revision":track_id,"repeat":True,"tracks":[str(pin)]})
        backup = work / "config.tar.gz"
        with tarfile.open(backup, "w:gz") as output:
            for path in archive_tree.rglob("*"):
                if path.is_file():
                    output.add(path, arcname=path.relative_to(archive_tree))
        verify = ["python3", "-IB", ROOT/"deploy/static-update.py", "check-restore", project, backup]
        result = subprocess.run(verify, check=True, capture_output=True)
        self.assertTrue(json.loads(result.stdout)["existing_nginx"])
        (project/"public/index.html").write_bytes(b"different release")
        self.assertNotEqual(subprocess.run(verify, capture_output=True).returncode, 0)
        shutil.copyfile(ROOT/"public/index.html", project/"public/index.html")
        install_guard = INSTALLER[INSTALLER.index("existing_release=false"):INSTALLER.index('if [ "$existing_release" = true ]; then save_full_journal')]
        publish = INSTALLER[INSTALLER.index("publish_files() {"):INSTALLER.index('if [ "$existing_nginx" = false ]; then\n    publish_files')]
        shell = """
set -eu
project=$1; www=$2; admin=$3; config=$4; scratch=$5
srv_host_file=$config/srv-hostname; system_units=$config/units; deployment=srv
fail() { echo "$*" >&2; exit 1; }; systemctl() { return 1; }
""" + install_guard
        args = ["sh","-c",shell,"fixture",str(project),str(web),str(admin),str(config),str(work/"scratch")]
        # Restoring the markers before bootstrapping must still trip the normal upgrade guard.
        (config/"srv-hostname").touch()
        result = subprocess.run(args, capture_output=True)
        self.assertIn(b"existing station files are incomplete", result.stderr)
        self.assertNotEqual(result.returncode, 0)
        (config/"srv-hostname").unlink()
        args[2] = shell + publish + "\npublish_files"
        subprocess.run(args, check=True)
        with tarfile.open(backup) as source:
            source.extractall(host, filter="data")
        self.assertFalse(pin.exists())
        self.assertEqual(list(music.iterdir()), [])
        shutil.copyfile(sample, music/sample.name)
        env = dict(os.environ, L8NITE_MUSIC_DIR=str(music), L8NITE_PLAYLISTS_DIR=str(store/"playlists"))
        migration = ["node", admin/"migrate-playlists.mjs"]
        subprocess.run([*migration, "--check"], check=True, env=env, capture_output=True)
        subprocess.run([*migration, "--apply"], check=True, env=env, capture_output=True)
        self.assertEqual(pin.read_bytes(), sample.read_bytes())
        self.assertEqual(json.loads((store/"admin/schedule.json").read_text())["entries"][0]["playlistId"],
                         json.loads((store/"playlists/saved.json").read_text())[0]["id"])
        self.assertEqual((web/"index.html").read_bytes(), (project/"public/index.html").read_bytes())


if __name__ == "__main__":
    unittest.main()
