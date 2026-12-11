"""Select and verify static station updates under the installer's shared lock."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import quote, urlsplit


FULL_INSTALL = 10


def digest(path):
    with path.open("rb") as source:
        result = hashlib.sha256()
        for block in iter(lambda: source.read(1 << 20), b""):
            result.update(block)
    return result.hexdigest()


def sync_path(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def durable_unlink(path, missing_ok=False):
    path.unlink(missing_ok=missing_ok)
    if path.parent.is_dir():
        sync_path(path.parent)


def ensure_directories(path, mode):
    missing = [directory for directory in (path, *path.parents) if not directory.exists()]
    for directory in reversed(missing):
        directory.mkdir(mode=mode)
        directory.chmod(mode)
        sync_path(directory)
        sync_path(directory.parent)


def write_json(path, data):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as temp:
        try:
            json.dump(data, temp, sort_keys=True)
            temp.flush()
            os.fsync(temp.fileno())
            os.replace(temp.name, path)
            sync_path(path.parent)
        finally:
            Path(temp.name).unlink(missing_ok=True)


def release_files(project):
    backend, public = {}, {}
    for tree in ("public", "admin", "deploy"):
        for source in sorted((project / tree).rglob("*")):
            name = source.relative_to(project / tree).as_posix()
            if tree == "public" and name.startswith("assets/audio/"):
                continue
            if source.is_symlink():
                raise ValueError(f"Unexpected symlink in release: {source}")
            if source.is_dir():
                continue
            if not source.is_file():
                raise ValueError(f"Unexpected file type in release: {source}")
            if tree == "public" and name != "station.json":
                public[name] = digest(source)
            else:
                backend[f"{tree}/{name}"] = digest(source)
    return backend, public


def release_manifest(project, root, admin, mode, host, managed):
    backend, public = release_files(project)
    installed = {}
    for file in managed:
        installed[str(file)] = digest(file) if file.is_file() else None
    # Compare the actual backend tree, including extra files introduced on the host.
    # Keep symlink targets distinct and never follow a link into another data tree.
    for file in sorted(admin.rglob("*")):
        if file.is_symlink():
            installed[str(file)] = "symlink:" + os.readlink(file)
        elif file.is_file():
            installed[str(file)] = digest(file)
    return {"version": 1, "host": host, "mode": mode, "root": str(root), "backend": backend,
            "installed": installed, "public": public}


def check_restore(project, archive):
    config = "etc/l8nite-tx/"
    with tarfile.open(archive, "r:gz") as saved:
        names = set(saved.getnames())
        if config + "pending-static-update.json" in names:
            raise ValueError("Choose a backup taken after the interrupted static update was recovered.")
        name = config + "release-manifest.json"
        if name not in names:
            raise ValueError("This backup has no release manifest. Identify the original release separately.")
        member = saved.getmember(name)
        if not member.isfile() or member.size > 8 * 1024 * 1024:
            raise ValueError("Invalid release manifest in configuration backup.")
        manifest = json.load(saved.extractfile(member))
        if (not isinstance(manifest, dict) or not isinstance(manifest.get("host"), str)
                or not isinstance(manifest.get("root"), str)
                or manifest.get("mode") not in ("srv", "standalone", "technification")):
            raise ValueError("Invalid station target in the backed-up release manifest.")
        backend, public = release_files(project)
        if (manifest.get("version") != 1 or not backend or "index.html" not in public or
                manifest.get("backend") != backend or manifest.get("public") != public):
            raise ValueError("The selected release does not match the configuration backup.")
        print(json.dumps({"host": manifest["host"], "mode": manifest["mode"], "webroot": manifest["root"],
                          "existing_nginx": config + "srv-existing-webroot" in names}))


def checked_target(root, name):
    target = root / name
    if not target.is_relative_to(root) or target.resolve() != target or target == root:
        raise ValueError(f"Unsafe public asset path: {name}")
    for parent in (target.parent, *target.parent.parents):
        if parent.is_dir():
            info = parent.stat()
            if info.st_uid != os.geteuid() or info.st_mode & 0o022:
                raise ValueError(f"Static update requires owner-controlled directory: {parent}")
        if parent == root:
            break
    if target.exists() and not target.is_file():
        raise ValueError(f"Unexpected public asset type: {target}")
    return target


def replace_asset(source, target, restore=False):
    # Keep an open Nginx response attached to the old inode during publication.
    ensure_directories(target.parent, 0o755)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as temp:
        path = Path(temp.name)
    try:
        if restore:
            subprocess.run(["cp", "-aT", "--remove-destination", "--", source, path], check=True)
        else:
            shutil.copyfile(source, path)
            path.chmod(0o644)
        sync_path(path)
        os.replace(path, target)
        sync_path(target.parent)
    finally:
        path.unlink(missing_ok=True)


def verify_assets(origin, assets):
    endpoint = urlsplit(origin)
    port = endpoint.port or (443 if endpoint.scheme == "https" else 80)
    with tempfile.NamedTemporaryFile() as body:
        for name, expected in assets.items():
            paths = [quote(name)]
            if name == "index.html":
                paths.append("")
            for url_path in paths:
                result = subprocess.run([
                    "curl", "-q", "--silent", "--show-error", "--noproxy", "*", "--resolve",
                    f"{endpoint.hostname}:{port}:127.0.0.1", "--max-time", "15", "--output", body.name,
                    "--header", "Cache-Control: no-cache", "--write-out", "%{http_code}", "--",
                    origin.rstrip("/") + "/" + url_path,
                ], check=True, capture_output=True, text=True)
                if expected is None:
                    ok = result.stdout in ("404", "410")
                else:
                    ok = result.stdout == "200" and digest(Path(body.name)) == expected
                if not ok:
                    raise ValueError(f"Public asset verification failed for /{url_path} (HTTP {result.stdout}).")


def check_feed(project, *args):
    return subprocess.check_output([sys.executable, "-IB", project / "deploy/check-feed.py", *args], text=True).strip()


def recover(project, root, baseline, pending):
    backup = Path(json.loads(pending.read_text()))
    print(f"Restoring the static update backup in {backup}.", flush=True)
    previous = json.loads((backup / "manifest.json").read_text())
    previous_release = json.loads((backup / "release-manifest.json").read_text())
    if previous_release["root"] != str(root):
        raise ValueError(f"Use the original public root to recover this update: {previous_release['root']}")
    for name, expected in previous["public"].items():
        target = checked_target(root, name)
        if expected is None:
            durable_unlink(target, missing_ok=True)
        else:
            source = backup / "public" / name
            if digest(source) != expected:
                raise ValueError(f"The backup of {name} failed its checksum.")
            replace_asset(source, target, restore=True)
    write_json(baseline, previous_release)
    verify_assets(previous["origin"], previous["public"])
    check_feed(project, "verify", previous["origin"], previous["state"], "--previous")
    durable_unlink(pending)
    print("Restored and verified the previous public assets and listener feed.", flush=True)


def update(project, root, baseline, pending, current, origin, backup_parent):
    if not baseline.is_file():
        print("First update with release manifests. Running the full installer.")
        return FULL_INSTALL
    previous = json.loads(baseline.read_text())
    if not isinstance(previous, dict) or any(previous.get(k) != value for k, value in current.items() if k != "public"):
        print("The deployment, backend or configuration changed. Running the full installer.")
        return FULL_INSTALL
    old, new = previous["public"], current["public"]
    changed = sorted((k for k in old.keys() | new.keys() if old.get(k) != new.get(k)),
                     key=lambda k: (k == "index.html", k))
    for name in old.keys() | new.keys():
        target = checked_target(root, name)
        if (digest(target) if target.exists() else None) != old.get(name):
            print(f"Deployed asset differs from the verified baseline: {name}. Running the full installer.")
            return FULL_INSTALL
    state = check_feed(project, "preflight")
    if not changed:
        settings = root / "station.json"
        if not settings.is_file():
            raise ValueError(f"Player settings are missing at {settings}. Restore station.json and retry the update.")
        verify_assets(origin, {"station.json": digest(settings)})
        check_feed(project, "verify", origin, state)
        print(f"The installed release already matches the selected update. Verified station.json and the {state} listener.")
        return 0

    before = {name: old.get(name) for name in changed}
    verify_assets(origin, before)
    backup = Path(tempfile.mkdtemp(prefix="l8nite-static-", dir=backup_parent))
    for name, expected in before.items():
        if expected is not None:
            saved = backup / "public" / name
            ensure_directories(saved.parent, 0o700)
            subprocess.run(["cp", "-aT", "--", root / name, saved], check=True)
            if digest(saved) != expected:
                raise ValueError(f"Backup failed verification: {name}")
            sync_path(saved)
            sync_path(saved.parent)
    write_json(backup / "release-manifest.json", previous)
    write_json(backup / "manifest.json", {"origin": origin, "state": state, "public": before})
    # write_json has flushed both manifests and their directory. Persist the
    # backup directory's name before publishing a journal on a different mount.
    sync_path(backup.parent)
    print(f"Static update backup: {backup}", flush=True)
    # An interrupted update (including a killed process) is recovered on the next install.
    write_json(pending, str(backup))
    try:
        for name in changed:
            target = checked_target(root, name)
            if name in new:
                replace_asset(project / "public" / name, target)
            else:
                durable_unlink(target)
        verify_assets(origin, {name: new.get(name) for name in changed})
        check_feed(project, "verify", origin, state)
        write_json(baseline, current)
    except BaseException:
        recover(project, root, baseline, pending)
        raise
    durable_unlink(pending)
    print(f"Verified {len(changed)} changed public assets and the listener feed. Services continued running.")
    return 0


def main():
    if sys.argv[1:2] == ["check-restore"]:
        if len(sys.argv) != 4:
            raise ValueError("Usage: static-update.py check-restore RELEASE_DIRECTORY CONFIG_BACKUP.tar.gz")
        check_restore(Path(sys.argv[2]), Path(sys.argv[3]))
        return 0
    action, project, root, admin, baseline, mode, host, origin, *managed = sys.argv[1:]
    if action in ("update", "recover") and Path("/var/backups/l8nite-full-update.pending").exists():
        raise ValueError("A full installation needs recovery. Run deploy/install.sh from this release with the original mode and hostname.")
    project, root, admin, baseline = map(Path, (project, root, admin, baseline))
    pending = baseline.with_name("pending-static-update.json")
    if pending.exists():
        recover(project, root, baseline, pending)
    if action == "recover":
        return 0
    current = release_manifest(project, root, admin, mode, host, list(map(Path, managed)))
    if action == "record":
        for name, expected in current["backend"].items():
            if name.startswith("admin/") and current["installed"].get(str(admin / name[6:])) != expected:
                raise ValueError(f"The installed backend file differs from the release: {name}")
        write_json(baseline, current)
        return 0
    if action != "update":
        raise ValueError("Unknown release-manifest operation.")
    return update(project, root, baseline, pending, current, origin, Path("/var/backups"))


if __name__ == "__main__":
    def interrupted(signum, frame):
        raise InterruptedError("Static update interrupted.")
    for signum in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(signum, interrupted)
    try:
        sys.exit(main())
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        sys.exit(f"Static update failed: {error}")
