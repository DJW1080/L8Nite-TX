"""Verify the packaged proxy socket under systemd and the legacy storage override.

Run as root on an Ubuntu station with l8nite-admin and www-data accounts.
The probe uses its own temporary service, socket and runtime directory.
"""

from pathlib import Path
import grp
import os
import stat
import subprocess
import tempfile
import time
import uuid


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def verify(template):
    name = "l8nite-socket-check-" + uuid.uuid4().hex[:12]
    socket_path = Path("/run") / name / "proxy/http.sock"
    unit = Path("/run/systemd/system") / (name + ".service")
    gid = grp.getgrnam("www-data").gr_gid
    with tempfile.TemporaryDirectory(prefix=name, dir="/run") as scratch:
        root = Path(scratch)
        root.chmod(0o711)
        server = root / "probe.py"
        server.write_text("""import os, socket, sys
with socket.socket(socket.AF_UNIX) as sock:
    sock.bind(sys.argv[1])
    os.chmod(sys.argv[1], 0o660)
    sock.listen(1)
    sock.settimeout(20)
    conn, _ = sock.accept()
    with conn:
        conn.sendall(b"ok")
""")
        server.chmod(0o644)
        settings = template.read_text().split("[Install]", 1)[0]
        settings = settings.replace("RuntimeDirectory=l8nite-admin\n", f"RuntimeDirectory={name}\n")
        settings = settings.replace("/run/l8nite-admin/", f"/run/{name}/")
        ignored = ("After=", "WorkingDirectory=", "LoadCredential=", "Environment=", "ExecStart=", "Restart=")
        lines = [line for line in settings.splitlines() if not line.startswith(ignored)]
        lines.extend(["WorkingDirectory=/", "Restart=no", "ReadWritePaths=",
                      "ReadWritePaths=/var/lib/l8nite-tx", f"ExecStart=/usr/bin/python3 {server} {socket_path}"])
        try:
            with unit.open("x") as stream:
                stream.write("\n".join(lines) + "\n")
            run("systemctl", "daemon-reload")
            run("systemctl", "start", unit.name)
            for _ in range(100):
                if socket_path.exists():
                    break
                time.sleep(0.1)
            info = socket_path.stat()
            assert stat.S_ISSOCK(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o660 and info.st_gid == gid
            run("runuser", "-u", "www-data", "--", "/usr/bin/python3", "-c",
                "import socket,sys; s=socket.socket(socket.AF_UNIX); s.settimeout(3); "
                "s.connect(sys.argv[1]); assert s.recv(2)==b'ok'", str(socket_path))
        finally:
            subprocess.run(["systemctl", "stop", unit.name], check=False)
            unit.unlink(missing_ok=True)
            run("systemctl", "daemon-reload")


if __name__ == "__main__":
    if os.geteuid() != 0:
        raise SystemExit("Run as root on the station host.")
    verify(Path(__file__).resolve().parents[1] / "deploy/l8nite-admin.service")
    print("Nginx worker reached the permissioned socket with the site storage override in effect.")
