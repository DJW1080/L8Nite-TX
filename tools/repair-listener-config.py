"""Restore listener settings after rolling back to the listener-stats release."""

import fcntl
import hashlib
import json
import os
import stat
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import urlopen


PLAYER_SHA256 = "3200cec4fc065d55f5363a934f0c7d779fd3663f0cd7e9acf5b9b6edc0124cff"


def repair(root, backups, sources):
    player = root / "radio.js"
    if hashlib.sha256(player.read_bytes()).hexdigest() != PLAYER_SHA256:
        raise ValueError("The deployed player differs from the MP3 release. Leaving settings in place.")
    if not any(urlsplit(row.get("listenurl", "")).path == "/live.mp3" for row in sources):
        raise ValueError("Icecast has no active /live.mp3 source. Leaving settings in place.")
    path = root / "station.json"
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("Expected a regular station.json file.")
    original = path.read_bytes()
    settings = json.loads(original)
    if settings.get("mode") != "live" or settings.get("statusUrl") != "./radio-status":
        raise ValueError("Unrecognised listener settings. Leaving them in place.")
    if settings.get("mount") == "/live.mp3" and settings.get("streamUrl") == "./stream":
        print("The listener settings already match the running MP3 broadcast.")
        return
    if settings.get("mount") != "/studio.ogg" or settings.get("streamUrl") not in (None, "./stream"):
        raise ValueError("Unexpected listener configuration. Leaving it in place.")
    settings.update(mount="/live.mp3", streamUrl="./stream")
    backups.mkdir(mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=backups, prefix="station-", suffix=".json", delete=False) as backup:
        backup.write(original)
        backup.flush()
        os.fsync(backup.fileno())
    print("Saved previous settings in", backup.name, flush=True)
    with tempfile.NamedTemporaryFile(dir=root, prefix=".station-", delete=False) as staged:
        try:
            staged.write((json.dumps(settings, indent=2, ensure_ascii=False) + "\n").encode())
            staged.flush()
            os.fchown(staged.fileno(), info.st_uid, info.st_gid)
            os.fchmod(staged.fileno(), stat.S_IMODE(info.st_mode))
            os.fsync(staged.fileno())
            if path.read_bytes() != original:
                raise ValueError("Settings changed during the repair. Leaving the newer file in place.")
            os.replace(staged.name, path)
        finally:
            Path(staged.name).unlink(missing_ok=True)
    print("Restored listener settings. Refresh the homepage and press Play.")


def main():
    if os.geteuid() != 0:
        raise ValueError("Run with sudo on the station server.")
    config = Path("/etc/l8nite-tx")
    root = Path("/var/www/l8nite-tx")
    if (config / "srv-hostname").exists():
        if (config / "srv-hostname").read_text().strip() != "l8nitetx.com":
            raise ValueError("This repair is for l8nitetx.com.")
        marker = config / "srv-existing-webroot"
        root = Path(marker.read_text().strip()) if marker.exists() else Path("/srv/l8nitetx/public")
        if root not in (Path("/srv/l8nitetx/html"), Path("/srv/l8nitetx/public")):
            raise ValueError("Unexpected public directory.")
    with open("/run/l8nite-tx-install.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with urlopen("http://127.0.0.1:8018/status-json.xsl", timeout=4) as response:
            sources = json.load(response)["icestats"].get("source") or []
        repair(root, config / "listener-recovery", [sources] if isinstance(sources, dict) else sources)


if __name__ == "__main__":
    try:
        main()
    except BlockingIOError:
        sys.exit("An update is running. Retry after it finishes.")
    except (OSError, ValueError, KeyError) as error:
        sys.exit(str(error))
