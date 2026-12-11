"""Disposable static update and enablement rollback checks."""

import functools
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest
from unittest.mock import call, patch


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("updater", ROOT / "deploy/static-update.py")
updater = importlib.util.module_from_spec(spec)
spec.loader.exec_module(updater)
feed_spec = importlib.util.spec_from_file_location("feed", ROOT / "deploy/check-feed.py")
feed = importlib.util.module_from_spec(feed_spec)
feed_spec.loader.exec_module(feed)


class QuietFiles(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


class StaticUpdateTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.project = self.directory / "release"
        self.root = self.directory / "web"
        for name in ["admin", "public", "deploy"]:
            (self.project / name).mkdir(parents=True)
        for name, text in [("public/index.html", "before"), ("public/retired.js", "old"),
                           ("public/station.json", "{}"), ("admin/server.mjs", "original"), ("deploy/install.sh", "original")]:
            (self.project / name).write_text(text)
        shutil.copytree(self.project / "public", self.root)
        self.root.chmod(0o755)
        shutil.copytree(self.project / "admin", self.directory / "admin")
        self.unit = self.directory / "service"
        self.unit.write_text("installed unit")
        self.baseline = self.directory / "release.json"
        self.pending = self.directory / "pending.json"
        updater.write_json(self.baseline, self.manifest())
        http = ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(QuietFiles, directory=str(self.root)))
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(http.server_close)
        self.addCleanup(http.shutdown)
        self.origin = f"http://station.test:{http.server_port}"
        self.feed = self.enterContext(patch.object(updater, "check_feed", return_value="on-air"))

    def manifest(self):
        return updater.release_manifest(self.project, self.root, self.directory / "admin", "srv", "station.test", [self.unit])

    def apply(self):
        return updater.update(self.project, self.root, self.baseline, self.pending, self.manifest(), self.origin, self.directory)

    def change(self):
        (self.project / "public/index.html").write_text("after")
        (self.project / "public/retired.js").unlink()
        (self.project / "public/assets").mkdir()
        (self.project / "public/assets/new.js").write_text("new")

    def test_change_add_remove_and_preserve_site_files(self):
        self.change()
        (self.root / "station.json").write_text("local station settings")
        (self.root / "other.html").write_text("existing site")
        self.assertEqual(self.apply(), 0)
        self.assertEqual((self.root / "index.html").read_text(), "after")
        self.assertEqual((self.root / "assets/new.js").read_text(), "new")
        self.assertFalse((self.root / "retired.js").exists())
        self.assertEqual((self.root / "station.json").read_text(), "local station settings")
        self.assertEqual((self.root / "other.html").read_text(), "existing site")
        self.assertFalse(self.pending.exists())
        self.assertEqual(self.apply(), 0)

    def test_backend_config_template_and_unknown_baseline_take_full_path(self):
        (self.project / "public/index.html").write_text("frontend update")
        for path in [self.project / "admin/server.mjs", self.project / "deploy/install.sh",
                     self.project / "public/station.json", self.unit, self.directory / "admin/server.mjs"]:
            with self.subTest(path=path):
                old = path.read_bytes()
                path.write_text("changed")
                self.assertEqual(self.apply(), updater.FULL_INSTALL)
                path.write_bytes(old)
        extra = self.directory / "admin/extra.mjs"
        extra.write_text("out-of-band backend code")
        self.assertEqual(self.apply(), updater.FULL_INSTALL)
        extra.unlink()
        (self.directory / "admin/server.mjs").unlink()
        self.assertEqual(self.apply(), updater.FULL_INSTALL)
        self.baseline.unlink()
        self.assertEqual(self.apply(), updater.FULL_INSTALL)
        self.assertEqual((self.root / "index.html").read_text(), "before")
        self.feed.assert_not_called()

    def test_identical_release_validates_settings_and_preserves_customisations(self):
        settings = self.root / "station.json"
        settings.unlink()
        original = self.baseline.read_bytes()
        with self.assertRaisesRegex(ValueError, "Restore station.json"):
            self.apply()
        valid = {"mode": "live", "mount": "/studio.ogg", "statusUrl": "/custom-status", "scheduleTimeZone": "Australia/Melbourne"}
        (self.root / "custom-status").write_text('{"icestats": {}}')
        (self.root / "radio-sync").write_text(json.dumps({"generation": "a" * 24, "serverMs": time.time() * 1000,
                                                         "epoch": None, "first": 0, "last": -1}))
        def probe(project, action, *args):
            if action == "preflight":
                return "offline-stopped"
            return feed.verify(feed.Endpoint(args[0]), args[1])

        self.feed.side_effect = probe
        with patch.object(feed, "transmitter_status", return_value="stopped"):
            for body, reason in (("{", "Invalid JSON at station.json"), ("[]", "Invalid JSON object at station.json"),
                                 (json.dumps({**valid, "mount": "/wrong"}), "mount in station.json"),
                                 (json.dumps({**valid, "statusUrl": ""}), "statusUrl in station.json")):
                with self.subTest(body=body):
                    settings.write_text(body)
                    with self.assertRaisesRegex(feed.ProbeError, reason):
                        self.apply()
                    self.assertEqual(settings.read_text(), body)
            body = json.dumps(valid, indent=4) + "\n"
            settings.write_text(body)
            self.feed.reset_mock()
            self.assertEqual(self.apply(), 0)
            self.assertEqual(self.feed.call_args_list, [call(self.project, "preflight"),
                                                       call(self.project, "verify", self.origin, "offline-stopped")])
            self.assertEqual(settings.read_text(), body)
        with patch.object(feed, "transmitter_status", return_value="waiting"), \
                self.assertRaisesRegex(feed.ProbeError, "Expected offline-stopped"):
            self.apply()
        self.assertEqual(self.baseline.read_bytes(), original)
        self.assertFalse(self.pending.exists())
        self.assertFalse(list(self.directory.glob("l8nite-static-*")))

    def test_identical_release_rejects_a_different_served_settings_file(self):
        stale = self.root / "stale"
        stale.mkdir()
        (stale / "station.json").write_text('{"mode": "demo"}')
        self.origin += "/stale"
        with self.assertRaisesRegex(ValueError, "verification failed for /station.json"):
            self.apply()
        self.feed.assert_called_once_with(self.project, "preflight")

    def test_full_install_retires_verified_release_files_and_can_restore_them(self):
        admin = self.directory / "admin"
        operator = admin / "operator.mjs"
        operator.write_text("local code")
        keep = admin / "changed.mjs"
        (self.project / "admin/changed.mjs").write_text("original")
        keep.write_text("original")
        updater.write_json(self.baseline, self.manifest())
        keep.write_text("site edited")
        (self.project / "admin/changed.mjs").unlink()
        (self.project / "admin/server.mjs").unlink()
        (self.project / "public/retired.js").unlink()
        self.assertEqual(self.apply(), updater.FULL_INSTALL)
        state = ["python3", "-IB", str(ROOT / "deploy/update-state.py")]
        snapshot = str(self.directory / "snapshot")
        subprocess.run([*state, "save", snapshot, "--baseline", self.baseline, self.project, self.root, admin], check=True)
        subprocess.run([*state, "retire", snapshot], check=True)
        self.assertFalse((admin / "server.mjs").exists())
        self.assertFalse((self.root / "retired.js").exists())
        for path in [operator, keep]:
            self.assertTrue(path.exists())
        subprocess.run([*state, "restore", snapshot], check=True)
        self.assertEqual((admin / "server.mjs").read_text(), "original")
        self.assertEqual((self.root / "retired.js").read_text(), "old")
        self.assertEqual(keep.read_text(), "site edited")

    def test_broken_cutover_recovers_then_verifies_old_feed(self):
        self.change()
        old = json.loads(self.baseline.read_text())
        self.feed.side_effect = ["on-air", ValueError("listener failed"), "on-air"]
        with self.assertRaisesRegex(ValueError, "listener failed"):
            self.apply()
        self.assertEqual((self.root / "index.html").read_text(), "before")
        self.assertTrue((self.root / "retired.js").exists())
        self.assertFalse((self.root / "assets/new.js").exists())
        self.assertFalse(self.pending.exists())
        self.assertEqual(json.loads(self.baseline.read_text()), old)
        self.feed.assert_called_with(self.project, "verify", self.origin, "on-air", "--previous")

    def test_failed_recovery_retries_from_durable_backup(self):
        self.change()
        self.feed.side_effect = ["on-air", ValueError("cutover"), ValueError("recovery")]
        with self.assertRaisesRegex(ValueError, "recovery"):
            self.apply()
        self.assertTrue(self.pending.exists())
        self.feed.side_effect = None
        updater.recover(self.project, self.root, self.baseline, self.pending)
        self.assertFalse(self.pending.exists())
        self.assertEqual((self.root / "index.html").read_text(), "before")

    def test_journal_durability_orders_backup_publication_and_rollback(self):
        self.change()
        # On Linux desktops these three roots are normally independent mounts.
        def scratch(preferred):
            base = preferred if preferred.is_dir() and os.access(preferred, os.W_OK) else self.directory
            return Path(self.enterContext(tempfile.TemporaryDirectory(dir=base)))
        config = scratch(Path("/dev/shm"))
        backups = scratch(Path("/run/user") / str(os.getuid()))
        previous = json.loads(self.baseline.read_text())
        self.baseline, self.pending = config / "manifest.json", config / "pending.json"
        updater.write_json(self.baseline, previous)
        events = []
        fsync, replace, unlink = os.fsync, os.replace, Path.unlink

        def barrier(fd):
            fsync(fd)
            events.append(("sync", Path(os.readlink(f"/proc/self/fd/{fd}"))))

        def publish(src, dst):
            replace(src, dst)
            self.assertIn(("sync", Path(src)), events)
            events.append(("replace", dst))

        def remove(path, *args, **kwargs):
            unlink(path, *args, **kwargs)
            events.append(("unlink", path))

        with patch.object(os, "fsync", barrier), patch.object(os, "replace", publish), patch.object(Path, "unlink", remove):
            # Exercise both the successful path and restoration of an interrupted cutover.
            for rollback in (True, False):
                events.clear()
                self.feed.side_effect = ["on-air", ValueError("cutover"), "on-air"] if rollback else None
                args = (self.project, self.root, self.baseline, self.pending, self.manifest(), self.origin, backups)
                if rollback:
                    with self.assertRaisesRegex(ValueError, "cutover"):
                        updater.update(*args)
                else:
                    self.assertEqual(updater.update(*args), 0)
                marker = events.index(("replace", self.pending))
                backup = next(path.parent for op, path in events if op == "replace" and path.name == "release-manifest.json")
                for path in (backup / "public/index.html", backup / "public/retired.js", backup / "public", backup, backups):
                    self.assertIn(("sync", path), events[:marker])
                backup_manifest = events.index(("replace", backup / "manifest.json"))
                self.assertIn(("sync", backup), events[backup_manifest+1:marker])
                self.assertIn(("sync", backups), events[backup_manifest+1:marker])
                first_asset = next(i for i,(op,p) in enumerate(events) if op == "replace" and p.is_relative_to(self.root))
                self.assertIn(("sync", config), events[marker+1:first_asset])
                baseline = events.index(("replace", self.baseline))
                for i,(op,path) in enumerate(events[:baseline]):
                    if op in ("replace","unlink") and path.name in ("new.js", "index.html", "retired.js") and path.is_relative_to(self.root):
                        self.assertIn(("sync", path.parent), events[i+1:baseline])
                cleared = events.index(("unlink", self.pending))
                self.assertIn(("sync", config), events[baseline+1:cleared])
                self.assertIn(("sync", config), events[cleared+1:])

    def test_failed_backup_barrier_leaves_website_and_journal_untouched(self):
        self.change()
        backups = self.directory / "backups"
        backups.mkdir()
        sync = updater.sync_path
        def fail_backup_parent(path):
            if path == backups:
                raise OSError("backup volume did not flush")
            sync(path)
        original = self.baseline.read_bytes()
        with patch.object(updater, "sync_path", fail_backup_parent), self.assertRaisesRegex(OSError, "did not flush"):
            updater.update(self.project, self.root, self.baseline, self.pending, self.manifest(), self.origin, backups)
        self.assertFalse(self.pending.exists())
        self.assertEqual(self.baseline.read_bytes(), original)
        self.assertEqual((self.root / "index.html").read_text(), "before")
        self.assertTrue((self.root / "retired.js").exists())

    def test_process_loss_after_first_publication_replays_the_persisted_journal(self):
        self.change()
        previous = self.baseline.read_bytes()
        driver = """
import importlib.util, os, sys
from pathlib import Path
module, work, origin = sys.argv[1:]
spec = importlib.util.spec_from_file_location('updater', module)
u = importlib.util.module_from_spec(spec)
spec.loader.exec_module(u)
work = Path(work)
project, root = work/'release', work/'web'
publish = u.replace_asset
def interrupted(source, target):
    publish(source, target)
    os._exit(37)
u.replace_asset = interrupted
u.check_feed = lambda *args: 'on-air'
current = u.release_manifest(project, root, work/'admin', 'srv', 'station.test', [work/'service'])
u.update(project, root, work/'release.json', work/'pending.json', current, origin, work)
"""
        result = subprocess.run(["python3", "-IB", "-c", driver, ROOT/"deploy/static-update.py",
                                 self.directory, self.origin], capture_output=True)
        self.assertEqual(result.returncode, 37, result.stderr)
        self.assertTrue((self.root/"assets/new.js").is_file())
        self.assertTrue(self.pending.is_file())
        updater.recover(self.project, self.root, self.baseline, self.pending)
        self.assertEqual(self.baseline.read_bytes(), previous)
        self.assertFalse((self.root/"assets/new.js").exists())
        self.assertFalse(self.pending.exists())
        self.assertEqual((self.root/"index.html").read_text(), "before")


class EnablementTests(unittest.TestCase):
    def test_failed_cutover_restores_independent_boot_and_active_states(self):
        installer = (ROOT / "deploy/install.sh").read_text()
        cleanup = installer[installer.index("listener_origin() {"):installer.index("# Recover before parsing")]
        # Use systemctl --root to change real unit enablement symlinks in a disposable root.
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        units = work / "etc/systemd/system"
        units.mkdir(parents=True)
        for service in ("l8nite-admin", "l8nite-tx", "l8nite-icecast"):
            (units / (service + ".service")).write_text("[Unit]\nDescription=Fixture\n[Service]\nExecStart=/bin/true\n[Install]\nWantedBy=multi-user.target\n")
        (units / "multi-user.target").write_text("[Unit]\nDescription=Fixture\n")
        driver = """
set -eu
project=$1; root=$2; journal=$root/snapshot; scratch=$root/scratch; log=$root/log
www=$root/web; admin_credentials=$root/credentials
mkdir -p "$journal/previous" "$scratch"
echo https://portal.test/projects/l8nite-tx > "$journal/origin"
echo on-air > "$journal/state"
deployment=technification; station_host=portal.test; expected_state=on-air
rollback_ready=false; staged_site=; staged_admin=; checkdir=
touched_services="l8nite-icecast l8nite-tx l8nite-admin"; enablement_changes="$touched_services"
systemctl() {
    case "$1" in
        is-enabled|enable|disable) command systemctl --root "$root" "$@" ;;
        *) echo "$*" >> "$log" ;;
    esac
}
python3() { echo "$*" >> "$log"; }
""" + cleanup + """
systemctl enable l8nite-icecast.service
systemctl enable --runtime l8nite-tx.service
for service in $touched_services; do boot_state "$service" > "$journal/boot-$service"; done
touch "$journal/active-l8nite-icecast" "$journal/active-l8nite-admin"
rollback_ready=true
systemctl enable l8nite-icecast.service l8nite-tx.service l8nite-admin.service
exit 42
"""
        result = subprocess.run(["sh", "-c", driver, "fixture", str(ROOT), str(work)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 42, result.stderr)
        for service, expected in (("l8nite-admin", "disabled"), ("l8nite-tx", "enabled-runtime"), ("l8nite-icecast", "enabled")):
            observed = subprocess.run(["systemctl", "--root", str(work), "is-enabled", service + ".service"], capture_output=True, text=True)
            self.assertEqual(observed.stdout.strip(), expected, result.stderr)
        log = (work / "log").read_text()
        for command in ["restart l8nite-icecast", "restart l8nite-admin", "stop l8nite-tx", "on-air --previous"]:
            self.assertIn(command, log)
        self.assertFalse((work / "snapshot").exists(), result.stderr)


class PackagedUpdaterTests(unittest.TestCase):
    def test_backup_restores_a_coherent_schedule_while_the_studio_changes(self):
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        library = work / "library"
        config, lists, admin = work / "config", library / "playlists", library / "admin"
        for folder in (config, lists, admin):
            folder.mkdir(parents=True)
        script = (ROOT / "tools/Manage-L8Nite.ps1").read_text()
        helper = script.split("$remoteHelper = @'\n", 1)[1].split("\n'@", 1)[0]
        for original, target in (("/var/lib/l8nite-tx", library), ("/etc/l8nite-tx", config),
                                 ("/etc/nginx", work/"nginx"), ("/etc/systemd/system", work/"units"),
                                 ("/etc/letsencrypt", work/"certs"), ("/srv/l8nitetx", work/"site"),
                                 ("/var/www/l8nite-tx", work/"web")):
            helper = helper.replace(original, str(target))
        (work / "helper.sh").write_text(helper)
        (admin / "schedule.json").write_text(json.dumps({"entries": [{"playlistId": "old"}]}))
        (lists / "saved.json").write_text(json.dumps([{"id": "old"}, {"id": "new"}]))
        (lists / "playout").mkdir()
        (lists / "playout/music.flac").touch()
        (lists / ".write-active.tmp").touch()
        wrapper = work / "tar"
        wrapper.write_text("""#!/usr/bin/python3
import json, os, subprocess, sys, tarfile
from pathlib import Path
work = Path(__file__).parent
library = work / 'library'
counter = work / 'calls'
attempt = int(counter.read_text()) + 1 if counter.exists() else 1
counter.write_text(str(attempt))
args = sys.argv[1:]
if attempt == 1 or os.environ.get('CONTINUOUS'):
    sys.stdin.buffer.read()
    with tarfile.open(args[1], 'w:gz') as tar:
        schedule = library / 'admin/schedule.json'
        saved = library / 'playlists/saved.json'
        tar.add(schedule, arcname=str(schedule.relative_to('/')))
        # The real studio publishes the reassignment before removing the old playlist.
        for path, data in [(schedule, {'entries':[{'playlistId':'new'}]}), (saved,[{'id':'new'}])]:
            temp = path.with_suffix('.tmp')
            temp.write_text(json.dumps(data))
            temp.replace(path)
        tar.add(saved, arcname=str(saved.relative_to('/')))
else:
    sys.exit(subprocess.call(['/usr/bin/tar', *args]))
""")
        wrapper.chmod(0o700)
        env = dict(os.environ, PATH=str(work) + os.pathsep + os.environ["PATH"])
        cmd = ["bash", str(work / "helper.sh"), "backup"]
        output = work / "config.tar.gz"
        with output.open("wb") as dest:
            subprocess.run(cmd, env=env, stdout=dest, check=True)
        self.assertEqual((work / "calls").read_text(), "2")
        restored = work / "restored"
        with tarfile.open(output) as archive:
            base = library.relative_to("/")
            for name in (base/"admin/schedule.json", base/"playlists/saved.json"):
                archive.extract(str(name), restored, filter="data")
            self.assertFalse(any("playout" in name or name.endswith(".tmp") for name in archive.getnames()))
        shows = json.loads((restored/base/"admin/schedule.json").read_text())["entries"]
        ids = {p["id"] for p in json.loads((restored/base/"playlists/saved.json").read_text())}
        self.assertEqual(ids, {"new"})
        self.assertEqual([s["playlistId"] for s in shows], ["new"])
        # Refuse an inconsistent stationary archive, and emit no partial archive during churn.
        (lists / "saved.json").write_text("[]")
        bad = subprocess.run(cmd, env=env, capture_output=True)
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn(b"missing playlist", bad.stderr)
        self.assertEqual(bad.stdout, b"")
        busy = subprocess.run(cmd, env=dict(env, CONTINUOUS="1"), capture_output=True)
        self.assertNotEqual(busy.returncode, 0)
        self.assertIn(b"three attempts", busy.stderr)
        self.assertEqual(busy.stdout, b"")
        (admin / "schedule.json").unlink()
        web = work / "web"
        web.mkdir()
        (web / "station.json").write_text(json.dumps({"schedule": [{"playlistId":"missing"}]}))
        fallback = subprocess.run(cmd, env=env, capture_output=True)
        self.assertNotEqual(fallback.returncode, 0)
        self.assertIn(b"missing playlist", fallback.stderr)
        self.assertEqual(fallback.stdout, b"")

    @unittest.skipUnless(os.environ.get("L8NITE_TEST_PWSH") or shutil.which("pwsh"), "Portable PowerShell required for the menu")
    def test_menu_backs_up_and_installs_with_mock_openssh(self):
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        archive = work / "release.tar.gz"
        with tarfile.open(archive, "w:gz") as fixture:
            fixture.add(ROOT / "deploy/install.sh", arcname="deploy/install.sh")
        fake = """#!/usr/bin/python3
import hashlib, json, shutil, sys
from pathlib import Path
work = Path(__file__).parent
with (work / "calls.jsonl").open("a") as log:
    print(json.dumps(sys.argv), file=log)
if Path(__file__).name == "ssh" and "sha256sum config.tar.gz" in sys.argv[-1]:
    print(hashlib.sha256((work / "release.tar.gz").read_bytes()).hexdigest() + "  config.tar.gz")
if Path(__file__).name == "scp" and sys.argv[-2].endswith("/config.tar.gz"):
    shutil.copyfile(work / "release.tar.gz", sys.argv[-1])
"""
        for name in ("ssh", "scp"):
            command = work / name
            command.write_text(fake)
            command.chmod(0o700)
        env = dict(os.environ, PATH=str(work) + os.pathsep + os.environ["PATH"], POWERSHELL_TELEMETRY_OPTOUT="1",
                   POWERSHELL_UPDATECHECK="Off", XDG_CONFIG_HOME=str(work / "config"), XDG_DATA_HOME=str(work / "data"),
                   XDG_CACHE_HOME=str(work / "cache"))
        menu = [os.environ.get("L8NITE_TEST_PWSH") or shutil.which("pwsh"), "-NoLogo", "-NoProfile", "-File",
                str(ROOT / "tools/Manage-L8Nite.ps1"), "-ReleaseDirectory", str(work), "-BackupDirectory", str(work / "backup")]
        result = subprocess.run(menu, input="1\n1\n3\n\ny\nQ\n", env=env, capture_output=True, text=True, timeout=20, check=True)
        self.assertIn("Station installer finished successfully.", result.stdout)
        calls = [json.loads(line) for line in (work / "calls.jsonl").read_text().splitlines()]
        self.assertEqual([Path(c[0]).name for c in calls], ["ssh", "scp", "ssh", "ssh", "scp", "scp", "ssh", "ssh"])
        self.assertIn("bash helper.sh install " + updater.digest(archive), calls[-2][-1])
        backups = list((work / "backup").glob("*/config.tar.gz"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(updater.digest(backups[0]), updater.digest(archive))
        self.assertEqual(backups[0].parent.stat().st_mode & 0o777, 0o700)

    def test_packaged_helper_verifies_archive_and_dispatches_appropriate_installer(self):
        script = (ROOT / "tools/Manage-L8Nite.ps1").read_text()
        helper = script.split("$remoteHelper = @'\n", 1)[1].split("\n'@", 1)[0]
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (work / "helper.sh").write_text(helper.replace("config=/etc/l8nite-tx", 'config="$PWD/config"'))
        (work / "config").mkdir()
        (work / "config/srv-hostname").write_text("l8nitetx.com\n")
        (work / "config/srv-existing-webroot").touch()
        sudo = work / "sudo"
        sudo.write_text('#!/bin/sh\nexec "$@"\n')
        sudo.chmod(0o700)
        env = dict(os.environ, PATH=str(work) + os.pathsep + os.environ["PATH"])
        release = work / "release"
        for name in ("deploy/install.sh", "public/index.html", "public/station.json", "admin/server.mjs"):
            path = release / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()
        (release / "deploy/install.sh").write_text('printf "%s\\n" "$@" > called-with\n')
        for latest in (False, True):
            with self.subTest(latest=latest):
                if latest:
                    (release / "deploy/static-update.py").touch()
                archive = work / "release.tar.gz"
                with tarfile.open(archive, "w:gz") as output:
                    output.add(release, arcname="release")
                args = ["bash", "helper.sh", "install"]
                wrong = subprocess.run([*args, "0" * 64], cwd=work, env=env, capture_output=True)
                self.assertNotEqual(wrong.returncode, 0)
                self.assertFalse((work / "called-with").exists())
                subprocess.run([*args, updater.digest(archive)], cwd=work, env=env, check=True)
                expected = ["--srv", "--existing-nginx", "l8nitetx.com"]
                self.assertEqual((work / "called-with").read_text().splitlines(), (["--update"] if latest else []) + expected)
                (work / "called-with").unlink()
                shutil.rmtree(work / "unpacked")


if __name__ == "__main__":
    unittest.main()
