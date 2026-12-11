#Requires -Version 5.1
<#
.SYNOPSIS
    Back up and update the L8Nite TX Ubuntu station over OpenSSH.
.EXAMPLE
    .\Manage-L8Nite.ps1
.EXAMPLE
    .\Manage-L8Nite.ps1 -ReleaseDirectory D:\Releases -BackupDirectory D:\RadioBackups
.NOTES
    Run on the local computer with ssh and scp on PATH. SSH and sudo prompt in
    the terminal. Select trusted full station releases containing deploy/install.sh.
    Config backups include station passwords. Music and TLS keys are outside
    their scope. Full installations briefly interrupt the broadcast. Releases
    with a matching server manifest can update public assets during playback.
#>
[CmdletBinding()]
param(
    [string]$ReleaseDirectory,
    [string]$BackupDirectory = (Join-Path $HOME 'L8Nite-Backups')
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
$server = 'web-admin@192.168.0.20'
$sshOptions = @('-o', 'ConnectTimeout=12', '-o', 'ServerAliveInterval=15')
if (-not $ReleaseDirectory) {
    $exports = Join-Path (Split-Path -Parent $PSScriptRoot) 'exports'
    $ReleaseDirectory = if (Test-Path -LiteralPath $exports -PathType Container) { $exports } else { $PSScriptRoot }
}

# Copied with LF endings so this single PowerShell file can travel with a release.
$remoteHelper = @'
#!/bin/bash
set -euo pipefail
umask 077
host=l8nitetx.com
config=/etc/l8nite-tx
library=/var/lib/l8nite-tx
nginx=/etc/nginx
units=/etc/systemd/system
die() { echo "$*" >&2; exit 1; }

case "$1" in
backup)
    [[ -d "$config" ]] || die "Station configuration missing: $config"
    # Store relative paths. Include the actual vhost file as well as its enablement link.
    paths=()
    add() {
        local name
        for name in "$@"; do
            if [[ -e "$name" || -L "$name" ]]; then paths+=("${name#/}"); fi
        done
    }
    add "$config" "$library/admin/admin-login.json" "$library/state/off-air"
    add "$library/admin/audience-history.json" "$library/admin/schedule-runs" "$library/state/master-level"
    add "/etc/letsencrypt/renewal/$host.conf" "$nginx/conf.d/$host.conf"
    shopt -s nullglob
    for file in "$nginx"/{sites-available,sites-enabled}/{"$host",l8nite-tx} "$nginx"/snippets/l8nite-tx-*.conf \
                "$units"/l8nite-{admin,tx,icecast}.service{,.d}; do
        add "$file"
        if [[ -L "$file" ]]; then add "$(readlink -f -- "$file")"; fi
    done
    # Take a consistent SQLite snapshot while visits continue to arrive.
    snapshot=$(mktemp -d)
    trap 'rm -rf -- "$snapshot"' EXIT
    extra=()
    visitor_file=${library#/}/admin/visitors.sqlite3
    if [[ -f "/$visitor_file" ]]; then
        mkdir -p -- "$snapshot/${visitor_file%/*}"
        python3 -I - "/$visitor_file" "$snapshot/$visitor_file" <<'PYSQL'
import sqlite3, sys
with sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True) as src, sqlite3.connect(sys.argv[2]) as dest:
    src.backup(dest)
PYSQL
        chown --reference="/$visitor_file" -- "$snapshot/$visitor_file"
        extra=(-C "$snapshot" "$visitor_file")
    fi
    # The studio publishes each JSON revision by rename. Compare inode and
    # nanosecond change time across the entire capture, including absent files.
    settings=/var/www/l8nite-tx/station.json
    if [[ -f "$config/srv-existing-webroot" ]]; then
        settings="$(<"$config/srv-existing-webroot")/station.json"
    elif [[ -f "$config/srv-hostname" ]]; then
        settings=/srv/l8nitetx/public/station.json
    fi
    studio_files=("$library/admin/schedule.json" "$library/playlists/"{saved,active,scheduled,switches}.json "$settings")
    studio_revision() {
        local file
        for file in "${studio_files[@]}"; do
            if [[ -e "$file" || -L "$file" ]]; then
                stat --printf='%d:%i:%s:%z\n' -- "$file" || return 1
            else
                echo absent
            fi
        done
    }
    fixed_paths=("${paths[@]}")
    archive="$snapshot/config.tar.gz"
    for attempt in 1 2 3; do
        before=$(studio_revision) || continue
        paths=("${fixed_paths[@]}")
        add "$library/admin/schedule.json" "$library/playlists" "$settings"
        add /srv/l8nitetx/{public,html}/station.json /var/www/l8nite-tx/station.json
        if ! printf '%s\0' "${paths[@]}" | sort -zu | tar -czf "$archive" \
                --exclude="${library#/}/playlists/playout" --exclude="${library#/}/playlists/.write-*.tmp" \
                -C / --null -T - "${extra[@]}"; then
            continue
        fi
        after=$(studio_revision) || continue
        [[ "$before" == "$after" ]] || continue
        # Check the actual archive the operator will restore, including old
        # installations that still publish the schedule in station.json.
        result=0
        python3 -IB - "$archive" "${library#/}" "$before" "${studio_files[@]#/}" <<'PYCHECK' || result=$?
import json, sys, tarfile

def document(archive, name, default):
    try:
        member = archive.getmember(name)
    except KeyError:
        return default
    if not member.isfile():
        raise SystemExit("Expected a regular configuration file in the backup: " + name)
    return json.load(archive.extractfile(member))

path, library, revisions, *files = sys.argv[1:]
with tarfile.open(path, 'r:gz') as archive:
    members = set(archive.getnames())
    if any((name in members) != (revision != 'absent') for name, revision in zip(files, revisions.splitlines())):
        sys.exit(75)  # A normally absent file appeared and disappeared during capture.
    published = document(archive, library + '/admin/schedule.json', None)
    shows = (published['entries'] if published is not None
             else document(archive, files[-1], {}).get('schedule') or [])
    playlists = document(archive, library + '/playlists/saved.json', [])
    ids = {playlist['id'] for playlist in playlists}
    if any(show.get('playlistId') and show['playlistId'] not in ids for show in shows):
        raise SystemExit("A published show refers to a missing playlist. Review its assignment in the studio.")
PYCHECK
        if (( result == 75 )); then continue; fi
        if (( result != 0 )); then exit "$result"; fi
        cat -- "$archive"
        exit 0
    done
    die 'Could not capture a stable configuration after three attempts. Review the preceding errors and retry the backup.'
    ;;
install)
    if [[ -f "$config/srv-hostname" ]]; then
        [[ "$(<"$config/srv-hostname")" == "$host" ]] || die "The configured station hostname differs from $host."
        mode=(--srv)
        if [[ -f "$config/srv-existing-webroot" ]]; then mode+=(--existing-nginx); fi
    elif [[ -f /var/www/l8nite-tx/station.json && -f "$nginx/sites-enabled/l8nite-tx" ]]; then
        mode=()
    else
        die "Could not identify an existing l8nitetx.com installation. Check the installation mode in the release README."
    fi
    # Compare the staged archive with the file selected on the local computer.
    printf '%s  release.tar.gz\n' "$2" | sha256sum --check --status || die 'Release checksum mismatch.'
    # Validate and unpack as the SSH user before invoking the existing installer.
    project=$(python3 - <<'PY'
from pathlib import Path, PurePosixPath
import re
import shutil
import tarfile

with tarfile.open("release.tar.gz", "r:gz") as archive:
    members = archive.getmembers()
    for item in members:
        path = PurePosixPath(item.name)
        if path.is_absolute() or ".." in path.parts or not (item.isfile() or item.isdir()):
            raise SystemExit("The release contains an unsafe path or file type.")
    files = {PurePosixPath(item.name) for item in members if item.isfile()}
    projects = [p.parent.parent for p in files if p.parts[-2:] == ("deploy", "install.sh")]
    if len(projects) != 1:
        raise SystemExit("Select a full release with one deploy/install.sh.")
    root = projects[0]
    if len(root.parts) > 1 or (root.parts and not re.fullmatch(r"[A-Za-z0-9_.-]+", str(root))):
        raise SystemExit("Unexpected release directory layout.")
    if not all(root / name in files for name in ("public/index.html", "public/station.json", "admin/server.mjs")):
        raise SystemExit("This update needs a full station release including public and admin.")
    Path("unpacked").mkdir(mode=0o700)
    # Only regular files and directories passed validation; do not restore archive ownership or modes.
    for item in members:
        target = Path("unpacked", item.name)
        if item.isdir():
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(item) as source, target.open("xb") as dest:
                shutil.copyfileobj(source, dest)
    print(Path("unpacked") / root)
PY
)
    update=()
    if [[ -f "$project/deploy/static-update.py" ]]; then update=(--update); fi
    sudo sh "$project/deploy/install.sh" "${update[@]}" "${mode[@]}" "$host"
    ;;
*) die 'Unknown station operation.' ;;
esac
'@

function Invoke-OpenSSH {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed (exit $LASTEXITCODE)." }
}

function Select-Release {
    $files = @()
    if (Test-Path -LiteralPath $ReleaseDirectory -PathType Container) {
        $files = @(Get-ChildItem -LiteralPath $ReleaseDirectory -File |
            Where-Object { $_.Name -match '\.(tar\.gz|tgz)$' } |
            Sort-Object LastWriteTime -Descending)
    }
    Write-Host "Available archives in $ReleaseDirectory"
    for ($i = 0; $i -lt $files.Count; $i++) {
        Write-Host ('  {0}. {1}' -f ($i + 1), $files[$i].Name)
    }
    $choice = (Read-Host 'Enter a number or the full archive path (Enter to cancel)').Trim()
    if (-not $choice) { return }
    $number = 0
    if ([int]::TryParse($choice, [ref]$number)) {
        if ($number -lt 1 -or $number -gt $files.Count) { throw 'Choose a listed number.' }
        return $files[$number - 1].FullName
    }
    $item = Get-Item -LiteralPath ($choice.Trim('"').Trim("'"))
    if ($item -isnot [System.IO.FileInfo] -or $item.Name -notmatch '\.(tar\.gz|tgz)$') {
        throw 'Choose a .tar.gz or .tgz release file.'
    }
    return $item.FullName
}

function New-PrivateDirectory {
    param([string]$Path)
    if ([Environment]::OSVersion.Platform -eq 'Win32NT') {
        $directory = New-Item -ItemType Directory -Path $Path
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = Get-Acl -LiteralPath $directory.FullName
        $acl.SetAccessRuleProtection($true, $false)
        $rule = [Security.AccessControl.FileSystemAccessRule]::new(
            $identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.SetAccessRule($rule)
        Set-Acl -LiteralPath $directory.FullName -AclObject $acl
    } else {
        & mkdir -m 700 -- $Path
        if ($LASTEXITCODE -ne 0) { throw "Could not create private folder: $Path" }
    }
}

function Save-Backup {
    param([string]$Stage, [string]$Destination)
    $localRoot = [IO.Directory]::CreateDirectory($Destination).FullName
    $id = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $localDir = Join-Path $localRoot "l8nitetx-$id"
    New-PrivateDirectory $localDir
    $partial = Join-Path $localDir 'config.tar.gz.partial'
    $complete = Join-Path $localDir 'config.tar.gz'
    try {
        Write-Host 'Reading the station configuration. Enter the remote sudo password if prompted.'
        Invoke-OpenSSH ssh ($sshOptions + @('-t', $server, "cd $Stage && umask 077 && sudo bash helper.sh backup > config.tar.gz"))
        $digest = @(Invoke-OpenSSH ssh ($sshOptions + @($server, "cd $Stage && tar -tzf config.tar.gz >/dev/null && sha256sum config.tar.gz")))
        if ($digest.Count -ne 1 -or $digest[0] -notmatch '^([0-9a-f]{64})  config\.tar\.gz$') {
            throw 'Could not read the remote backup checksum.'
        }
        $expected = $Matches[1]
        Invoke-OpenSSH scp ($sshOptions + @("${server}:$Stage/config.tar.gz", $partial))
        if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $expected) {
            throw 'The local backup failed its checksum check.'
        }
        [IO.File]::Move($partial, $complete)
        Write-Host "Verified backup: $complete"
    } finally {
        if ([IO.File]::Exists($partial)) { [IO.File]::Delete($partial) }
        if (-not [IO.File]::Exists($complete) -and -not [IO.Directory]::GetFileSystemEntries($localDir).Length) {
            [IO.Directory]::Delete($localDir)
        }
    }
}

function Invoke-StationTask {
    param([string]$Release, [string]$Destination)
    foreach ($cmd in @('ssh', 'scp')) { $null = Get-Command $cmd -CommandType Application -ErrorAction Stop }
    $stage = '/tmp/l8nite-manage-' + [guid]::NewGuid().ToString('N')
    $helperFile = [IO.Path]::GetTempFileName()
    $created = $false
    try {
        [IO.File]::WriteAllText($helperFile, $remoteHelper.Replace("`r", '') + "`n", [Text.UTF8Encoding]::new($false))
        Invoke-OpenSSH ssh ($sshOptions + @($server, "umask 077 && mkdir -m 700 -- $stage"))
        $created = $true
        Invoke-OpenSSH scp ($sshOptions + @($helperFile, "${server}:$stage/helper.sh"))
        if ($Destination) { Save-Backup $stage $Destination }
        if ($Release) {
            $hash = (Get-FileHash -LiteralPath $Release -Algorithm SHA256).Hash.ToLowerInvariant()
            Write-Host "Uploading $Release"
            Invoke-OpenSSH scp ($sshOptions + @($Release, "${server}:$stage/release.tar.gz"))
            Invoke-OpenSSH ssh ($sshOptions + @('-t', $server, "cd $stage && bash helper.sh install $hash"))
            Write-Host 'Station installer finished successfully.'
        }
    } finally {
        [IO.File]::Delete($helperFile)
        if ($created) {
            try { Invoke-OpenSSH ssh ($sshOptions + @($server, "rm -rf -- $stage")) }
            catch { Write-Warning "Remote staging cleanup failed. Remove $stage on the server." }
        }
    }
}

$selected = $null
while ($true) {
    $display = if ($selected) { $selected } else { '(none selected)' }
    Write-Host "`nL8Nite TX  |  $server"
    Write-Host "Selected release: $display"
    Write-Host '1. Choose an update archive'
    Write-Host '2. Back up the current server configuration to this computer'
    Write-Host '3. Back up, then install the selected update'
    Write-Host '4. Install the selected update only'
    Write-Host 'Q. Quit'
    $action = Read-Host 'Choose an option'
    try {
        if ($action -eq 'Q') { break }
        if ($action -eq '1') {
            $file = Select-Release
            if ($file) { $selected = $file }
            continue
        }
        if ($action -notin @('2', '3', '4')) { Write-Host 'Choose 1, 2, 3, 4 or Q.'; continue }
        $release = $null
        $destination = $null
        if ($action -in @('3', '4')) {
            if (-not $selected) { $selected = Select-Release }
            if (-not $selected) { continue }
            $release = $selected
        }
        if ($action -in @('2', '3')) {
            $folder = Read-Host "Local backup folder [$BackupDirectory]"
            if ([string]::IsNullOrWhiteSpace($folder)) { $folder = $BackupDirectory }
            $destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($folder.Trim().Trim('"').Trim("'"))
            Write-Host 'The backup contains station credentials. Keep it in private storage.'
        }
        if ($release) {
            Write-Host "Install $release on $server for l8nitetx.com? Verified frontend-only updates keep playing. A full install restarts the stream briefly."
            if ((Read-Host 'Continue? [y/N]') -notin @('Y', 'Yes')) { continue }
        }
        Invoke-StationTask -Release $release -Destination $destination
    } catch {
        Write-Host ("Operation failed: {0}" -f $_.Exception.Message) -ForegroundColor Red
    }
}
