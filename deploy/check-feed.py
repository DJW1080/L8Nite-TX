"""Check station intent and player delivery when switching releases."""

import argparse
import hashlib
from html.parser import HTMLParser
import os
from pathlib import Path
import json
import math
import re
import secrets
import socket
import subprocess
import sys
import time
from contextlib import contextmanager
from urllib.parse import urljoin, urlsplit

STATES = ("on-air", "offline-stopped", "offline-waiting")
MOUNTS = {"/studio.ogg", "/live.mp3"}


class ProbeError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise ProbeError(message)


class Endpoint:
    """Send the configured Host and TLS SNI while connecting to local Nginx."""

    def __init__(self, origin):
        self.probe_ticket = None
        parts = urlsplit(origin)
        if (parts.scheme not in ("http", "https") or not parts.hostname
                or parts.username is not None or parts.password is not None
                or not re.fullmatch(r"[A-Za-z0-9.-]+", parts.hostname)
                or parts.query or parts.fragment or parts.path.rstrip("/") not in ("", "/projects/l8nite-tx")):
            raise ValueError("Use the station HTTP(S) origin and optional Technification prefix.")
        self.origin = origin.rstrip("/") + "/"
        self.site = f"{parts.scheme}://{parts.netloc}/"
        port = parts.port or (443 if parts.scheme == "https" else 80)
        self.resolve = f"{parts.hostname}:{port}:127.0.0.1"

    def header_input(self, path):
        if self.probe_ticket and (path == "radio-sync" or path.startswith("radio-sync/")):
            return f"X-L8Nite-Feed-Check: {self.probe_ticket}\n".encode("ascii")
        return b""

    def command(self, path, seconds=3, size=1024 * 1024, *, response_info=False):
        url = urljoin(self.origin, path)
        require(url.startswith(self.site), "Listener URL leaves the configured station origin.")
        headers = ["--header", "@-"] if self.header_input(path) else []
        result_options = ["--write-out", "\n%{http_code} %{content_type}"] if response_info else ["--fail"]
        return ["curl", "-q", "--silent", "--show-error", *result_options, "--noproxy", "*",
                "--resolve", self.resolve, "--max-time", str(seconds), "--max-filesize", str(size),
                "--header", "Cache-Control: no-cache", "--user-agent", "L8Nite-TX-deploy/1", *headers, "--", url]

    def fetch(self, path):
        result = subprocess.run(self.command(path), input=self.header_input(path), capture_output=True, timeout=5)
        require(result.returncode == 0, f"Could not read {path}: {result.stderr.decode(errors='replace').strip()}")
        return result.stdout

    def page(self, path):
        result = subprocess.run(self.command(path, response_info=True), input=b"", capture_output=True, timeout=5)
        require(result.returncode == 0, f"Cannot reach the public route {urljoin(self.origin, path)}.")
        body, _, trailer = result.stdout.rpartition(b"\n")
        status, _, media = trailer.partition(b" ")
        return int(status), media.partition(b";")[0].strip().lower(), body

    def json(self, path):
        try:
            document = json.loads(self.fetch(path))
        except (json.JSONDecodeError, UnicodeDecodeError) as error:
            raise ProbeError(f"Invalid JSON at {path}: {error}") from error
        require(isinstance(document, dict), f"Invalid JSON object at {path}.")
        return document


class LoginForm(HTMLParser):
    def __init__(self, page):
        super().__init__()
        self.page = page
        self.fields = None
        self.found = False

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "form":
            action = urljoin(self.page, attrs.get("action") or "")
            self.fields = set() if (attrs.get("method") or "").lower() == "post" and action == self.page + "/login" else None
        elif tag == "input" and self.fields is not None:
            name = attrs.get("name")
            if name == "username" or (name == "password" and (attrs.get("type") or "").lower() == "password"):
                self.fields.add(name)

    def handle_endtag(self, tag):
        if tag == "form":
            self.found |= self.fields == {"username", "password"}
            self.fields = None


def verify_pages(endpoint, index, studio):
    status, media, body = endpoint.page("")
    require(status == 200 and media == b"text/html" and body == index,
            "The public homepage does not serve the expected player document.")
    if studio == "inactive":
        return
    status, media, body = endpoint.page("transmit")
    if urlsplit(endpoint.origin).scheme == "http":
        require(status == 403, "The HTTP studio route must require HTTPS.")
        return
    form = LoginForm(urljoin(endpoint.origin, "transmit"))
    form.feed(body.decode("utf-8"))
    form.close()
    configured = studio == "configured"
    require(status == (200 if configured else 503) and media == b"text/html" and form.found,
            "The public studio URL does not serve the expected login form.")
    status, media, body = endpoint.page("transmit/status")
    require(status == (401 if configured else 503) and media == b"application/json"
            and json.loads(body) == {"error": "Admin sign-in required."},
            "The public studio status route does not return the expected sign-in response.")


def mounts(document):
    stats = document["icestats"]
    require(isinstance(stats, dict), "Invalid Icecast status.")
    sources = stats.get("source")
    if sources is None:
        return set()
    if isinstance(sources, dict):
        sources = [sources]
    require(isinstance(sources, list), "Invalid Icecast sources.")
    result = set()
    for source in sources:
        path = urlsplit(source["listenurl"]).path
        require(path.startswith("/"), "Invalid Icecast source mount.")
        result.add(path)
    return result


def transmitter_status():
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as control:
        control.settimeout(2)
        control.connect("/run/l8nite-tx/control.sock")
        control.sendall(b"tx.status\n")
        data = b""
        deadline = time.monotonic() + 2
        while len(data) < 4096 and time.monotonic() < deadline:
            chunk = control.recv(4096 - len(data))
            if not chunk:
                break
            data += chunk
            match = re.fullmatch(rb"\s*(stopped|waiting|rotation|studio)\r?\nEND\r?\n", data)
            if match:
                return match[1].decode()
    raise ProbeError("Liquidsoap did not return a transmitter state.")


def station_state(active, transmitter):
    if active & MOUNTS and transmitter in ("studio", "rotation"):
        return "on-air"
    if not active & MOUNTS and transmitter in ("stopped", "waiting"):
        return "offline-" + transmitter
    raise ProbeError("Icecast and Liquidsoap have not confirmed a consistent station state.")


def preflight():
    local = Endpoint("http://127.0.0.1:8018")
    return station_state(mounts(local.json("status-json.xsl")), transmitter_status())


def decoder(codec, seconds):
    # Count actual decoded samples. Silence is valid broadcast audio.
    return ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-probesize", "32",
            "-analyzeduration", "0", "-f", codec, "-i", "pipe:0", "-map", "0:a:0",
            "-t", str(seconds), "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"]


def decoded(result, pcm, seconds):
    require(result == 0 and len(pcm) == seconds * 16000, "The listener route did not decode to the expected audio duration.")


def current_clock(stamp):
    return type(stamp) in (int, float) and math.isfinite(stamp) and abs(time.time() * 1000 - stamp) < 5000


def manifest(endpoint):
    data = endpoint.json("radio-sync")
    require(re.fullmatch(r"[a-f0-9]{24}", data["generation"]) and current_clock(data["serverMs"])
            and type(data["first"]) is int and type(data["last"]) is int, "Invalid or stale relay manifest.")
    return data


@contextmanager
def local_health_check(endpoint, runtime=Path("/run/l8nite-admin")):
    # The public audio route stays under test. Only a locally registered check
    # can exclude its own delivery from listener counts.
    ticket = secrets.token_hex(16)
    marker = runtime / ("feed-check-" + hashlib.sha256(ticket.encode()).hexdigest())
    try:
        fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except (PermissionError, FileNotFoundError):
        yield
        return
    try:
        os.close(fd)
        # The service checks only the empty marker's name and age. Curl receives
        # its actual header over stdin, directly from this verifier.
        endpoint.probe_ticket = ticket
        yield
    finally:
        endpoint.probe_ticket = None
        marker.unlink(missing_ok=True)


def desktop_block(endpoint):
    data = manifest(endpoint)
    epoch = data["epoch"]
    require(type(epoch) in (float, int) and 0 <= data["first"] <= data["last"]
            and -1000 < epoch + data["last"] * 1000 - data["serverMs"] < 7500,
            "The desktop stream has no current playable block.")
    path = f'radio-sync/{data["generation"]}/{data["last"]}.flac'
    result = subprocess.run(decoder("flac", 1), input=endpoint.fetch(path), capture_output=True, timeout=4)
    decoded(result.returncode, result.stdout, 1)
    return data


@contextmanager
def stream(endpoint, path):
    reader = subprocess.Popen(endpoint.command(path, seconds=24, size=5 * 1024 * 1024),
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        with reader.stdin:
            reader.stdin.write(endpoint.header_input(path))
        yield reader
    finally:
        reader.kill()
        reader.stdout.close()
        reader.wait()


def check_mobile(endpoint):
    path = "radio-sync/mobile-" + secrets.token_hex(16)
    joined = time.time() * 1000
    with stream(endpoint, path + ".flac") as reader:
        # Keep the GET open so the timing route samples this very connection.
        deadline = time.monotonic() + 12
        while True:
            first = endpoint.json(path + ".json")
            if first.get("mediaEpoch") is not None:
                break
            require(reader.poll() is None and time.monotonic() < deadline, "Mobile stream has no timing anchor.")
            time.sleep(0.25)
        epoch = first["mediaEpoch"]
        require(type(epoch) in (float, int) and current_clock(first["serverMs"])
                and joined - 1500 <= epoch <= first["serverMs"] + 1000, "Stale mobile timing anchor.")
        # The join buffer holds at most about six seconds. Eight seconds of
        # decoded samples also exercise ongoing delivery on the same GET.
        audio = subprocess.run(decoder("flac", 8), stdin=reader.stdout, capture_output=True, timeout=14)
        decoded(audio.returncode, audio.stdout, 8)
        time.sleep(0.15)
        later = endpoint.json(path + ".json")
        require(reader.poll() is None and later["mediaEpoch"] == epoch and current_clock(later["serverMs"])
                and later["serverMs"] > first["serverMs"], "Mobile stream or timing stopped advancing.")


def verify(endpoint, expected, previous=False):
    settings = endpoint.json("station.json")
    mount = settings.get("mount")
    require(settings.get("mode") == "live" and (mount == "/studio.ogg" or (previous and mount == "/live.mp3")),
            "Check the live mode and broadcast mount in station.json.")
    status_url = settings.get("statusUrl")
    require(isinstance(status_url, str) and status_url.strip(), "Set a statusUrl in station.json.")
    active = mounts(endpoint.json(status_url))
    observed = station_state(active, transmitter_status())
    require(expected == "fresh" or observed == expected, f"Expected {expected}, observed {observed}.")
    if mount == "/live.mp3":
        if observed == "on-air":
            require(mount in active, "Previous MP3 mount is absent.")
            with stream(endpoint, settings["streamUrl"]) as reader:
                audio = subprocess.run(decoder("mp3", 2), stdin=reader.stdout, capture_output=True, timeout=8)
                decoded(audio.returncode, audio.stdout, 2)
    elif observed == "on-air":
        require(mount in active, "Current broadcast mount is absent.")
        first = desktop_block(endpoint)
        time.sleep(1.1)
        later = desktop_block(endpoint)
        require(later["generation"] == first["generation"] and later["epoch"] == first["epoch"]
                and later["last"] > first["last"] and later["serverMs"] > first["serverMs"],
                "Desktop timeline did not advance.")
        check_mobile(endpoint)
    else:
        data = manifest(endpoint)
        require(data["epoch"] is None and data["last"] == -1, "Offline relay still advertises audio.")
    return observed


def retry(probe, seconds):
    deadline = time.monotonic() + seconds
    while True:
        try:
            return probe()
        except (OSError, ValueError, TypeError, KeyError, subprocess.TimeoutExpired, ProbeError) as error:
            if time.monotonic() >= deadline:
                raise ProbeError(str(error)) from error
        time.sleep(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("preflight", help="Print the confirmed station state; unknown exits nonzero.")
    pages = commands.add_parser("pages", help="Verify the player document and the unauthenticated studio through Nginx.")
    pages.add_argument("origin")
    pages.add_argument("index", type=Path)
    pages.add_argument("studio", choices=("configured", "setup", "inactive"))
    delivery = commands.add_parser("verify", help="Verify the locally served public listener through Nginx.")
    delivery.add_argument("origin", help="Station origin, including any Technification path prefix")
    delivery.add_argument("state", choices=(*STATES, "fresh"))
    delivery.add_argument("--previous", action="store_true", help="Also accept an older MP3 player during recovery.")
    args = parser.parse_args()
    try:
        if args.action == "preflight":
            print(retry(preflight, 12))
        elif args.action == "pages":
            endpoint = Endpoint(args.origin)
            index = args.index.read_bytes()
            retry(lambda: verify_pages(endpoint, index, args.studio), 12)
            print("Public entry pages verified.")
        else:
            endpoint = Endpoint(args.origin)
            with local_health_check(endpoint):
                print(retry(lambda: verify(endpoint, args.state, args.previous), 60))
    except (OSError, ProbeError, ValueError) as error:
        sys.exit(f"Station {args.action} failed: {error}")


if __name__ == "__main__":
    main()
