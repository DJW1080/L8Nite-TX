#!/bin/sh
set -eu

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

[ "$(id -u)" -eq 0 ] || fail 'Run with sudo: sudo sh deploy/install.sh [--srv [--existing-nginx]|--technification] radio.example.com'
deployment=standalone
existing_nginx=false
auto_update=false
if [ "${1:-}" = '--update' ]; then auto_update=true; shift; fi
case "${1:-}" in
    --srv) deployment=srv; shift ;;
    --technification) deployment=technification; shift ;;
esac
if [ "$deployment" = srv ] && [ "${1:-}" = '--existing-nginx' ]; then
    existing_nginx=true
    shift
fi
[ "$#" -eq 1 ] || fail 'Usage: sudo sh deploy/install.sh [--update] [--srv [--existing-nginx]|--technification] radio.example.com'
station_host=$1
case "$station_host" in
    ''|*[!a-zA-Z0-9.-]*|[.-]*|*[.-]) fail 'Use a bare hostname or IPv4 address without a scheme, port or path.' ;;
esac
if [ "$deployment" = srv ]; then
    case "$station_host" in
        *.*) ;;
        *) fail 'Use a fully qualified hostname or IPv4 address with --srv.' ;;
    esac
fi

for command in nginx icecast2 liquidsoap ffmpeg ffprobe node openssl rsync systemctl runuser flock python3 curl sync; do
    command -v "$command" >/dev/null || fail "Missing command: $command. See README.md for package installation."
done
python3 -I -c 'import sqlite3' || fail 'Python 3 with SQLite is required for visitor statistics.'
node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 18 ? 1 : 0)' || fail 'The transmit dashboard requires Node.js 18 or newer.'

project=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
[ -f "$project/public/station.json" ] || fail 'The station frontend is missing from public/.'
[ -f "$project/admin/server.mjs" ] || fail 'The transmit dashboard server is missing from admin/.'

config=/etc/l8nite-tx
library=/var/lib/l8nite-tx
studio_socket=/run/l8nite-admin/proxy/http.sock
www=/var/www/l8nite-tx
admin=/usr/local/lib/l8nite-tx/admin
admin_state=$library/admin
admin_credentials=$admin_state/admin-login.json
legacy_admin_credentials=$config/admin-login.json
legacy_site=/etc/nginx/sites-available/l8nite-tx
legacy_enabled_site=/etc/nginx/sites-enabled/l8nite-tx
site=$legacy_site
enabled_site=$legacy_enabled_site
srv_host_file=$config/srv-hostname
srv_webroot_file=$config/srv-existing-webroot
if [ "$deployment" = srv ]; then
    www=/srv/l8nitetx/public
    admin=/srv/l8nitetx/admin
    site=/etc/nginx/sites-available/$station_host
    enabled_site=/etc/nginx/sites-enabled/$station_host
fi
transmit_snippet=/etc/nginx/snippets/l8nite-tx-transmit.conf
transmit_proxy=/etc/nginx/snippets/l8nite-tx-transmit-proxy.conf
srv_routes=/etc/nginx/snippets/l8nite-tx-srv-routes.conf
technification_snippet=/etc/nginx/snippets/l8nite-tx-technification.conf
technification_proxy=/etc/nginx/snippets/l8nite-tx-technification-proxy.conf
system_units=/etc/systemd/system
technification_dropin=$system_units/l8nite-admin.service.d/technification.conf
transmit_include="include $transmit_snippet;"

umask 077
exec 9>/run/l8nite-tx-install.lock
flock -n 9 || fail 'Another L8Nite TX installation is running.'

scratch=$(mktemp -d)
journal=/var/backups/l8nite-full-update.pending
staged_site=
staged_admin=
checkdir=
rollback_ready=false
touched_services=
enablement_changes=
expected_state=fresh

listener_origin() {
    if [ "$deployment" = technification ]; then
        printf 'https://%s/projects/l8nite-tx\n' "$station_host"
    elif { [ -f "$site" ] && grep -Eiq '^[[:space:]]*(listen[[:space:]]+([^;#]*:)?443([;[:space:]]|$)|listen[^;#]*[[:space:]]ssl([;[:space:]]|$)|return[[:space:]]+30[1278][[:space:]]+https://)' "$site"; } ||
        curl -q -sI --noproxy '*' --resolve "$station_host:443:127.0.0.1" --max-time 3 -o /dev/null "https://$station_host/station.json"; then
        # An existing HTTPS vhost can be configured in a different site file.
        printf 'https://%s\n' "$station_host"
    else
        printf 'http://%s\n' "$station_host"
    fi
}

boot_state() {
    state=$(systemctl is-enabled "$1.service" 2>/dev/null) || :
    if [ -z "$state" ]; then
        [ "$(systemctl show "$1.service" -p LoadState --value)" = not-found ] || return 1
        state=not-found
    fi
    printf '%s\n' "$state"
}

verify_studio() {
    systemctl is-active --quiet l8nite-admin.service || return 1
    [ -f "$admin_credentials" ] || return 0
    studio_route=/transmit/status
    if [ "$deployment" = technification ]; then studio_route=/projects/l8nite-tx/transmit/status; fi
    # A configured, responsive studio asks an unauthenticated client to sign in.
    code=$(curl -q -sS --noproxy '*' --unix-socket "$studio_socket" \
        --retry 3 --retry-connrefused --max-time 3 -H 'X-Forwarded-Proto: https' \
        -o "$scratch/studio-check.json" -w '%{http_code}' "http://localhost$studio_route") || return 1
    [ "$code" = 401 ] && python3 -I -c 'import json, sys; sys.exit(json.load(open(sys.argv[1])).get("error") != "Admin sign-in required.")' "$scratch/studio-check.json"
}

verify_public_pages() {
    studio_state=$3
    if [ "$studio_state" = active ]; then
        if [ -f "$admin_credentials" ]; then studio_state=configured; else studio_state=setup; fi
    fi
    python3 -IB "$project/deploy/check-feed.py" pages "$1" "$2" "$studio_state"
}

# The install lock also serialises journal publication and recovery.
retire_journal() {
    # Commit the installed/restored files on every affected filesystem before
    # unpublishing the rollback record. Never delete a still-published snapshot.
    sync || return 1
    mv -T -- "$journal" "$journal.retired" || return 1
    sync -f "$(dirname -- "$journal")" || return 1
    rm -rf -- "$journal.retired" || printf 'Old snapshot cleanup deferred until the next update.\n' >&2
}

save_full_journal() {
    expected_state=$(python3 -I "$project/deploy/check-feed.py" preflight) ||
        fail 'The pre-update station state is unknown. Check Icecast and Liquidsoap before switching this release.'
    mkdir -p -- "$(dirname -- "$journal")"
    mkdir -m 0700 -- "$journal.preparing"
    printf '%s %s %s\n' "$deployment" "$existing_nginx" "$station_host" > "$journal.preparing/target"
    printf '%s\n' "$expected_state" > "$journal.preparing/state"
    listener_origin > "$journal.preparing/origin"
    set --
    if [ -f "$legacy_admin_credentials" ] && [ ! -e "$admin_credentials" ] && [ ! -L "$admin_credentials" ]; then
        set -- "$admin_credentials"
    fi
    python3 -I "$project/deploy/update-state.py" save "$journal.preparing/previous" --baseline "$config/release-manifest.json" "$project" "$www" "$admin" \
        "$www/station.json" "$config/station.liq" "$config/icecast.xml" \
        "$config/icecast-source" "$config/icecast-relay" "$config/icecast-admin" "$config/studio" "$config/microphone" \
        "$site" "$enabled_site" "$srv_host_file" "$srv_webroot_file" \
        "$transmit_proxy" "$transmit_snippet" "$srv_routes" "$technification_proxy" "$technification_snippet" \
        "$technification_dropin" "$system_units/l8nite-icecast.service" \
        "$system_units/l8nite-tx.service" "$system_units/l8nite-admin.service" "$config/release-manifest.json" "$@"
    for service in l8nite-icecast l8nite-tx l8nite-admin nginx; do
        boot_state "$service" > "$journal.preparing/boot-$service" || fail "Could not read boot enablement for $service."
        if systemctl is-active --quiet "$service"; then touch "$journal.preparing/active-$service"; fi
    done
    if [ -f "$journal.preparing/active-l8nite-admin" ] && [ -S "$studio_socket" ]; then
        touch "$journal.preparing/check-studio"
    fi
    sync -f "$journal.preparing"
    mv -T -- "$journal.preparing" "$journal"
    sync -f "$(dirname -- "$journal")"
    rollback_ready=true
}

restore_install() {
    printf 'Restoring the previous station files and service states.\n' >&2
    python3 -I "$project/deploy/update-state.py" verify "$journal/previous" || return 1
    if [ -d "$journal/playlist-state" ]; then
        python3 -I "$project/deploy/update-state.py" verify "$journal/playlist-state" || return 1
    fi
    for service in $enablement_changes; do
        before=$(cat "$journal/boot-$service") || return 1
        if [ "$(boot_state "$service")" != "$before" ]; then
            # A cut-off unit write may be unreadable. Reconcile and verify
            # enablement again after the original unit files are in place.
            systemctl disable "$service.service" || :
        fi
    done
    if [ -d "$journal/playlist-state" ]; then
        systemctl stop l8nite-admin.service || return 1
    fi
    python3 -I "$project/deploy/update-state.py" restore-verified "$journal/previous" || return 1
    if [ -d "$journal/playlist-state" ]; then
        python3 -I "$project/deploy/update-state.py" restore-verified "$journal/playlist-state" || return 1
    fi
    systemctl daemon-reload || return 1
    for service in $enablement_changes; do
        before=$(cat "$journal/boot-$service") || return 1
        if [ "$(boot_state "$service")" != "$before" ]; then
            case "$before" in
                enabled) systemctl enable "$service.service" || return 1 ;;
                enabled-runtime) systemctl enable --runtime "$service.service" || return 1 ;;
                *) systemctl disable "$service.service" || : ;;
            esac
        fi
        [ "$(boot_state "$service")" = "$before" ] || return 1
    done
    for service in $touched_services; do
        if [ -f "$journal/active-$service" ]; then
            if [ "$service" = nginx ]; then
                nginx -t && systemctl reload-or-restart nginx || return 1
            else
                systemctl reset-failed "$service" 2>/dev/null || :
                systemctl restart "$service" || return 1
            fi
            systemctl is-active --quiet "$service" || return 1
        elif systemctl is-active --quiet "$service"; then
            systemctl stop "$service" || return 1
        fi
    done
    origin=$(cat "$journal/origin") || return 1
    expected_state=$(cat "$journal/state") || return 1
    printf 'Checking the restored listener at %s.\n' "$origin" >&2
    python3 -I "$project/deploy/check-feed.py" verify "$origin" "$expected_state" --previous || return 1
    if [ -f "$journal/check-studio" ]; then
        verify_studio || return 1
    fi
    restored_www=$www
    if [ "$deployment" = srv ] && [ "$existing_nginx" = true ] && [ -f "$srv_webroot_file" ]; then
        restored_www=$(cat "$srv_webroot_file") || return 1
    fi
    previous_studio=inactive
    if [ -f "$journal/active-l8nite-admin" ]; then previous_studio=active; fi
    verify_public_pages "$origin" "$journal/previous$restored_www/index.html" "$previous_studio" || return 1
    retire_journal
}

cleanup_install() {
    result=$?
    trap - EXIT HUP INT TERM
    set +e
    if [ "$result" -ne 0 ] && [ "$rollback_ready" = true ] && [ -d "$journal" ]; then
        if ! restore_install; then
            printf 'Recovery needs attention. Retry with the same install mode and hostname. Snapshot: %s\n' "$journal" >&2
        fi
    fi
    rm -rf -- "$scratch"
    if [ -n "$staged_site" ]; then rm -f -- "$staged_site"; fi
    if [ -n "$staged_admin" ]; then rm -f -- "$staged_admin"; fi
    if [ -n "$checkdir" ]; then rm -rf -- "$checkdir"; fi
    exit "$result"
}
trap cleanup_install EXIT
trap 'exit 1' HUP INT TERM

resume_install() {
    # Both suffixes are private scratch directories from this installer. A
    # pending journal is only published after its whole snapshot reaches disk.
    rm -rf -- "$journal.preparing" "$journal.retired"
    if [ -d "$journal" ]; then
        [ "$(cat "$journal/target")" = "$deployment $existing_nginx $station_host" ] ||
            fail 'Use the hostname and installation mode from the interrupted full update.'
        touched_services="l8nite-icecast l8nite-tx l8nite-admin nginx"
        enablement_changes="l8nite-icecast l8nite-tx l8nite-admin"
        if [ "$deployment" != technification ]; then enablement_changes="$enablement_changes nginx"; fi
        restore_install || fail "Interrupted update recovery failed. Snapshot retained at $journal."
        touched_services=
        enablement_changes=
    fi
}

# Recover before parsing the on-disk Nginx configuration or taking a new baseline.
resume_install

nginx_site_loaded=false
if [ "$existing_nginx" = true ]; then
    if [ -e "$enabled_site" ] || [ -L "$enabled_site" ]; then
        [ -f "$enabled_site" ] || fail "The enabled Nginx site is missing its target: $enabled_site"
        if [ -e "$site" ] || [ -L "$site" ]; then
            [ "$site" -ef "$enabled_site" ] || fail 'The enabled and available Nginx sites have different targets. Resolve which one serves this hostname.'
        fi
        site=$(readlink -f -- "$enabled_site")
    else
        [ -f "$site" ] || fail "No existing Nginx site named $station_host was found in sites-available or sites-enabled."
        site=$(readlink -f -- "$site")
    fi
    case "$site" in
        /etc/nginx/sites-available/*|/etc/nginx/sites-enabled/*|/etc/nginx/conf.d/*) ;;
        *) fail "The Nginx site resolves outside the supported Nginx site directories: $site" ;;
    esac

    node - "$site" "$station_host" "$srv_routes" "$transmit_snippet" "$scratch" <<'JS'
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const [site, host, routes, transmit, scratch] = process.argv.slice(2);
const config = readFileSync(site, "utf8");
const blocks = [];
const nesting = [];
let directive = [];
const unquote = (value) => /^[\x22\x27]/.test(value) ? value.slice(1, -1) : value;
const tokens = /#[^\r\n]*|"(?:\\.|[^"\\])*"|\x27(?:\\.|[^\x27\\])*\x27|[{};]|(?:\\.|\$\{[^{}]+\}|[^\s{};#"\x27])+/g;

for (const token of config.matchAll(tokens)) {
    const [value] = token;
    if (value.startsWith("#")) continue;
    if (value === "{") {
        const block = !nesting.length && directive[0] === "server" ? { names: [], roots: [], includes: [] } : null;
        if (block) blocks.push(block);
        nesting.push(block);
    } else if (value === "}") {
        nesting.pop();
    } else if (value === ";") {
        const block = nesting.length === 1 && nesting[0];
        const [name, ...args] = directive;
        if (block && name === "server_name") block.names.push(...args.map(unquote));
        if (block && name === "root" && args.length === 1) {
            block.roots.push({ path: unquote(args[0]).replace(/\/+$/, ""), end: token.index + 1 });
        }
        if (block && name === "include" && args.length === 1) block.includes.push(unquote(args[0]));
    } else {
        directive.push(value);
        continue;
    }
    directive = [];
}

const matches = blocks.filter((block) => block.names.some((name) => name.toLowerCase() === host.toLowerCase()))
    .flatMap((block) => block.roots.map((root) => ({ block, root })));
const adoption = matches.length === 1 ? matches[0] : null;
if (!adoption || !["/srv/l8nitetx/html", "/srv/l8nitetx/public"].includes(adoption.root.path)) {
    console.error("Use one server-level root /srv/l8nitetx/html; or root /srv/l8nitetx/public; in the Nginx server block for this hostname. Separate other roots into a different vhost before retrying.");
    process.exit(1);
}
const { block, root } = adoption;
if (block.includes.includes(transmit)) {
    console.error("The existing server already includes the transmit-only routes. Back up the vhost and resolve its existing station routes before adopting it.");
    process.exit(1);
}
writeFileSync(join(scratch, "existing-webroot"), root.path + "\n");
if (block.includes.includes(routes)) {
    writeFileSync(join(scratch, "existing-routes"), "");
} else {
    const lineEnd = config.indexOf("\n", root.end);
    const restOfLine = lineEnd === -1 ? "" : config.slice(root.end, lineEnd);
    const insertAt = lineEnd !== -1 && /^\s*(?:#.*)?$/.test(restOfLine) ? lineEnd + 1 : root.end;
    const include = insertAt === root.end ? "\n    include " + routes + ";" : "    include " + routes + ";\n";
    writeFileSync(join(scratch, "nginx-adopt"), config.slice(0, insertAt) + include + config.slice(insertAt));
}
JS
    www=$(cat "$scratch/existing-webroot")
    nginx -T > "$scratch/nginx-effective" 2> "$scratch/nginx-diagnostic" ||
        fail 'Check the existing Nginx configuration with sudo nginx -t before adopting it.'
    sed -n 's/^# configuration file \(.*\):$/\1/p' "$scratch/nginx-effective" > "$scratch/nginx-loaded-sites"
    while IFS= read -r loaded; do
        if [ "$loaded" -ef "$site" ]; then
            nginx_site_loaded=true
            break
        fi
    done < "$scratch/nginx-loaded-sites"
    if [ "$nginx_site_loaded" = false ] && { [ -e "$enabled_site" ] || [ -L "$enabled_site" ]; }; then
        fail 'The enabled Nginx site is absent from the configuration nginx -T reports. Check the active server configuration.'
    fi
fi
station_root="^[[:space:]]*root[[:space:]]+$www[[:space:]]*;[[:space:]]*$"

if [ "$deployment" = srv ]; then
    for directory in /srv/l8nitetx "$www" "$admin"; do
        [ ! -L "$directory" ] || fail "Use a real directory for the dedicated installation: $directory"
    done
    for existing in "$technification_snippet" "$technification_proxy" "$technification_dropin"; do
        if [ -e "$existing" ] || [ -L "$existing" ]; then
            fail 'Retire the Technification L8Nite TX integration before using --srv. Keep the station storage and credentials.'
        fi
    done
    if [ -e "$legacy_enabled_site" ] || [ -L "$legacy_enabled_site" ]; then
        fail 'Disable the previous L8Nite TX Nginx site before using --srv. Keep the available site file and station data.'
    fi
    if [ -f "$srv_host_file" ]; then
        [ "$(cat "$srv_host_file")" = "$station_host" ] || fail 'Use the hostname chosen for the existing --srv installation.'
        if [ -f "$srv_webroot_file" ]; then
            [ "$existing_nginx" = true ] || fail 'Use --srv --existing-nginx to update this adopted Nginx site.'
            [ "$(cat "$srv_webroot_file")" = "$www" ] || fail 'The existing Nginx site now has a different webroot. Restore the original root or migrate the site manually.'
        fi
        if [ -e "$enabled_site" ] || [ -L "$enabled_site" ]; then
            [ "$site" -ef "$enabled_site" ] || fail 'The enabled Nginx path belongs to a different configuration.'
        fi
    else
        if [ "$existing_nginx" = false ]; then
            for existing in "$site" "$enabled_site"; do
                if [ -e "$existing" ] || [ -L "$existing" ]; then
                    fail 'An Nginx site already uses this filename. Use --srv --existing-nginx to adopt its supported webroot.'
                fi
            done
        fi
        for unit in l8nite-icecast.service l8nite-tx.service l8nite-admin.service; do
            if systemctl is-active --quiet "$unit" 2>/dev/null ||
                systemctl is-enabled --quiet "$unit" 2>/dev/null; then
                fail 'Stop and disable the previous L8Nite TX services before using --srv. The installer reuses their station data.'
            fi
        done
        if [ ! -f "$scratch/existing-routes" ] && { [ -e "$transmit_snippet" ] || [ -e "$transmit_proxy" ] || [ -e "$srv_routes" ]; }; then
            if [ ! -f "$scratch/nginx-effective" ]; then
                nginx -T > "$scratch/nginx-effective" 2> "$scratch/nginx-diagnostic" ||
                    fail 'Check the current Nginx configuration with sudo nginx -t before migrating.'
            fi
            if grep -Fq "# configuration file $transmit_snippet:" "$scratch/nginx-effective" ||
                grep -Fq "# configuration file $transmit_proxy:" "$scratch/nginx-effective" ||
                grep -Fq "# configuration file $srv_routes:" "$scratch/nginx-effective"; then
                fail 'Disable the previous Nginx site that includes the L8Nite TX routes before using --srv.'
            fi
        fi
    fi
else
    if [ -e "$srv_host_file" ] || [ -L "$srv_host_file" ]; then
        fail 'A dedicated /srv installation already exists. Use --srv with its existing hostname to update it.'
    fi
    if [ "$deployment" = technification ]; then
        for existing in "$site" "$enabled_site" "$transmit_snippet" "$transmit_proxy" "$srv_routes"; do
            if [ -e "$existing" ] || [ -L "$existing" ]; then
                fail 'A standalone L8Nite TX deployment is already present. The two modes share the same services and station storage.'
            fi
        done
    else
        for existing in "$technification_snippet" "$technification_proxy" "$technification_dropin"; do
            if [ -e "$existing" ] || [ -L "$existing" ]; then
                fail 'A Technification L8Nite TX deployment is already present. Use --technification with the existing portal hostname to update it.'
            fi
        done
    fi
fi

release_manifest() {
    python3 -IB "$project/deploy/static-update.py" "$1" "$project" "$www" "$admin" \
        "$config/release-manifest.json" "$deployment" "$station_host" "$2" \
        "$config/station.liq" "$site" "$enabled_site" "$transmit_proxy" "$transmit_snippet" "$srv_routes" \
        "$technification_proxy" "$technification_snippet" "$technification_dropin" \
        "$system_units/l8nite-icecast.service" "$system_units/l8nite-tx.service" "$system_units/l8nite-admin.service"
}
if [ "$auto_update" = true ]; then
    if release_manifest update "$(listener_origin)"; then exit 0; else result=$?; fi
    [ "$result" -eq 10 ] || exit "$result"
elif [ -f "$config/pending-static-update.json" ]; then
    release_manifest recover "$(listener_origin)"
fi

existing_release=false
if [ "$deployment" = srv ] && [ ! -f "$srv_host_file" ]; then
    # New domain or a move from a retired installation. The mode checks
    # above already confirmed the old services are disabled and stopped.
    :
elif [ -f "$config/station.liq" ] && [ -f "$www/radio.js" ]; then
    existing_release=true
elif [ -f "$srv_host_file" ] || [ -f "$config/station.liq" ] || [ -e "$system_units/l8nite-tx.service" ] ||
    systemctl is-active --quiet l8nite-tx.service; then
    fail 'The existing station files are incomplete. Restore the previous release before updating.'
fi
if [ "$existing_release" = true ]; then save_full_journal; fi
for account in l8nite-radio l8nite-icecast; do
    if ! getent passwd "$account" >/dev/null; then
        useradd --system --user-group --home-dir "$library" --shell /usr/sbin/nologin "$account"
    fi
done
if ! getent passwd l8nite-admin >/dev/null; then
    useradd --system --user-group --no-create-home --home-dir "$admin" --shell /usr/sbin/nologin l8nite-admin
fi

install -d -m 0755 -o root -g root "$config"
if [ "$deployment" = srv ]; then
    install -d -m 0755 -o root -g root /srv/l8nitetx "$www"
fi
install -d -m 0755 -o root -g root "$admin"
install -d -m 0755 "$library" "$www"
install -d -m 2750 -o l8nite-admin -g l8nite-radio "$library/music" "$library/uploads" "$library/playlists"
install -d -m 0750 -o l8nite-radio -g l8nite-radio "$library/state"
install -d -m 0700 -o l8nite-admin -g l8nite-admin "$admin_state"

if [ -f "$legacy_admin_credentials" ] && [ ! -e "$admin_credentials" ] && [ ! -L "$admin_credentials" ]; then
    # Stage beside the admin directory so publish stays on the state filesystem.
    staged_admin=$(mktemp "$library/.admin-login.XXXXXX")
    install -m 0600 -o l8nite-admin -g l8nite-admin "$legacy_admin_credentials" "$staged_admin"
    ln -T -- "$staged_admin" "$admin_credentials" || [ -f "$admin_credentials" ] || fail 'Unable to migrate the admin credential file.'
    rm -f -- "$staged_admin"
    staged_admin=
fi

for credential in icecast-source icecast-relay icecast-admin studio microphone; do
    if [ ! -f "$config/$credential" ]; then
        openssl rand -hex 32 > "$scratch/$credential"
        install -m 0600 "$scratch/$credential" "$config/$credential"
    fi
    password=$(cat "$config/$credential")
    case "$password" in
        *[!0-9a-f]*) fail "Invalid credential file: $config/$credential" ;;
    esac
    [ "${#password}" -eq 64 ] || fail "Invalid credential length: $config/$credential"
done
unset password

if [ ! -f "$config/icecast.xml" ]; then
    {
        printf 's|__STATION_HOST__|%s|g\n' "$station_host"
        printf 's|__SOURCE_PASSWORD__|%s|g\n' "$(cat "$config/icecast-source")"
        printf 's|__RELAY_PASSWORD__|%s|g\n' "$(cat "$config/icecast-relay")"
        printf 's|__ADMIN_PASSWORD__|%s|g\n' "$(cat "$config/icecast-admin")"
    } > "$scratch/icecast.sed"
    sed -f "$scratch/icecast.sed" "$project/deploy/icecast.xml.in" > "$scratch/icecast.xml"
    install -m 0640 -o root -g l8nite-icecast "$scratch/icecast.xml" "$config/icecast.xml"
fi

# Check the release with the server's own binary before switching an on-air station.
printf 'Checking the transmitter with the installed Liquidsoap version.\n'
checkdir=$(mktemp -d /tmp/l8nite-preflight.XXXXXXXX)
chgrp l8nite-radio "$checkdir"
chmod 0750 "$checkdir"
install -m 0644 "$project/deploy/station.liq" "$checkdir/station.liq"
install -d -m 0700 -o l8nite-radio -g l8nite-radio "$checkdir/cache"
for credential in studio microphone icecast-source; do
    printf 'preflight-only\n' > "$checkdir/$credential"
    chmod 0644 "$checkdir/$credential"
done
(cd "$library" && runuser -u l8nite-radio -- env XDG_CACHE_HOME="$checkdir/cache" \
    CREDENTIALS_DIRECTORY="$checkdir" /usr/bin/liquidsoap --check "$checkdir/station.liq") ||
    fail 'The new transmitter failed its preflight check. The running station has not been switched.'

if [ "$deployment" = technification ]; then
    # The portal owner adds the include on first install. Stage the snippets
    # needed for that step without switching a running station.
    if [ "$existing_release" = false ]; then
        install -m 0644 "$project/deploy/nginx-transmit-proxy.conf" "$technification_proxy"
        install -m 0644 "$project/deploy/nginx-technification.conf" "$technification_snippet"
    fi
    nginx -T > "$scratch/nginx-effective" 2> "$scratch/nginx-diagnostic" ||
        fail 'Check the portal Nginx configuration with sudo nginx -t before installing.'
    grep -Fq "# configuration file $technification_snippet:" "$scratch/nginx-effective" ||
        fail "Add \"include $technification_snippet;\" to the portal HTTPS server block, then rerun this installer to enable and verify the listener."
fi

if [ "$existing_release" = true ]; then
    python3 -I "$project/deploy/update-state.py" retire "$journal/previous"
fi
install -m 0644 "$project/deploy/station.liq" "$config/station.liq"
publish_files() {
    if ! [ "$project/public" -ef "$www" ]; then
        rsync -rtpc --chmod=D755,F644 --exclude='/station.json' --exclude='/assets/audio/' "$project/public/" "$www/"
    fi
    if ! [ "$project/admin" -ef "$admin" ]; then
        rsync -rtpc --chmod=D755,F644 --chown=root:root "$project/admin/" "$admin/"
    fi

    if [ ! -f "$www/station.json" ]; then
        install -m 0644 "$project/public/station.json" "$www/station.json"
    else
        node -e '
        const {readFileSync, writeFileSync} = require("node:fs");
        const [existing, updated] = process.argv.slice(1);
        const settings = JSON.parse(readFileSync(existing, "utf8"));
        settings.mode = "live";
        settings.statusUrl ??= "./radio-status";
        settings.mount = "/studio.ogg";
        delete settings.streamUrl;
        delete settings.demoTracks;
        writeFileSync(updated, JSON.stringify(settings, null, 2) + "\n");
        ' "$www/station.json" "$scratch/station.json" || fail 'Unable to read the deployed station.json.'
        if [ -f "$scratch/station.json" ]; then
            install -m 0644 "$scratch/station.json" "$www/station.json"
        fi
    fi
}
if [ "$existing_nginx" = false ]; then
    publish_files
fi

if [ "$deployment" = technification ]; then
    install -m 0644 "$project/deploy/nginx-transmit-proxy.conf" "$technification_proxy"
    install -m 0644 "$project/deploy/nginx-technification.conf" "$technification_snippet"
    install -D -m 0644 "$project/deploy/l8nite-admin-technification.conf" "$technification_dropin"
else
    if [ "$existing_nginx" = true ] && [ ! -f "$srv_webroot_file" ]; then
        backup=$(mktemp -d "$config/srv-adoption.XXXXXX")
        cp -p "$site" "$backup/nginx.conf"
        if [ -f "$www/index.html" ]; then
            cp -p "$www/index.html" "$backup/index.html"
        fi
        printf 'Existing Nginx site and landing page backed up in %s\n' "$backup"
    fi
    if [ -f "$transmit_snippet" ]; then cp -p "$transmit_snippet" "$scratch/transmit.previous"; fi
    if [ -f "$transmit_proxy" ]; then cp -p "$transmit_proxy" "$scratch/proxy.previous"; fi
    if [ -f "$srv_routes" ]; then cp -p "$srv_routes" "$scratch/routes.previous"; fi
    install -m 0644 "$project/deploy/nginx-transmit-proxy.conf" "$transmit_proxy"
    install -m 0644 "$project/deploy/nginx-transmit.conf" "$transmit_snippet"
    install -m 0644 "$project/deploy/nginx-srv-routes.conf" "$srv_routes"

    new_site=false
    if [ "$existing_nginx" = true ]; then
        if [ -f "$scratch/nginx-adopt" ]; then
            cp -p "$site" "$scratch/nginx.previous"
            staged_site=$(mktemp "$site.XXXXXX")
            cp -p "$site" "$staged_site"
            cat "$scratch/nginx-adopt" > "$staged_site"
            mv -f -- "$staged_site" "$site"
        fi
    elif [ ! -e "$site" ] && [ ! -L "$site" ]; then
        sed -e "s|__STATION_HOST__|$station_host|g" -e "s|__STATION_ROOT__|$www|g" \
            "$project/deploy/nginx.conf.in" > "$scratch/nginx.conf"
        install -m 0644 "$scratch/nginx.conf" "$site"
        new_site=true
    elif ! grep -Eq "^[[:space:]]*include[[:space:]]+['\"]?/etc/nginx/snippets/l8nite-tx-(transmit|srv-routes)\.conf['\"]?[[:space:]]*;" "$site"; then
        if [ ! -L "$site" ] &&
            [ "$(grep -Ec "$station_root" "$site")" -eq 1 ] &&
            ! grep -Eq '^[[:space:]]*location[[:space:]].*/transmit' "$site"; then
            cp -p "$site" "$scratch/nginx.previous"
            staged_site=$(mktemp "$site.XXXXXX")
            cp -p "$site" "$staged_site"
            awk -v root="$station_root" -v route="$transmit_include" '
                { print }
                $0 ~ root { print "    " route }
            ' "$site" > "$staged_site"
            mv -f -- "$staged_site" "$site"
        else
            printf 'Add "%s" to the station HTTPS server block. See README.md.\n' "$transmit_include"
        fi
    fi

    new_link=false
    if [ "$nginx_site_loaded" = false ] && [ ! -e "$enabled_site" ] && [ ! -L "$enabled_site" ]; then
        ln -s "$site" "$enabled_site"
        new_link=true
    fi

    nginx_ok=true
    nginx -t > "$scratch/nginx-test" 2>&1 || nginx_ok=false
    if [ "$deployment" = srv ] && grep -Fq "conflicting server name \"$station_host\"" "$scratch/nginx-test"; then
        nginx_ok=false
    fi
    if [ "$nginx_ok" = true ] && [ "$existing_nginx" = true ] && [ "$new_link" = true ]; then
        if ! nginx -T > "$scratch/nginx-enabled" 2> "$scratch/nginx-diagnostic" ||
            ! grep -Fq "# configuration file $enabled_site:" "$scratch/nginx-enabled"; then
            printf 'Nginx did not load the chosen enabled site: %s\n' "$enabled_site" >&2
            nginx_ok=false
        fi
    fi
    cat "$scratch/nginx-test"
    if [ "$nginx_ok" = false ]; then
        if [ -f "$scratch/nginx.previous" ]; then
            cp -p "$scratch/nginx.previous" "$staged_site"
            mv -f -- "$staged_site" "$site"
        fi
        if [ "$new_link" = true ]; then
            unlink "$enabled_site"
        fi
        if [ "$new_site" = true ] && [ "$deployment" = srv ]; then
            rm -f -- "$site"
        fi
        if [ -f "$scratch/transmit.previous" ]; then
            mv -f -- "$scratch/transmit.previous" "$transmit_snippet"
        else
            rm -f -- "$transmit_snippet"
        fi
        if [ -f "$scratch/proxy.previous" ]; then
            mv -f -- "$scratch/proxy.previous" "$transmit_proxy"
        else
            rm -f -- "$transmit_proxy"
        fi
        if [ -f "$scratch/routes.previous" ]; then
            mv -f -- "$scratch/routes.previous" "$srv_routes"
        else
            rm -f -- "$srv_routes"
        fi
        fail 'Nginx configuration did not pass. Fix the reported error and run this script again.'
    fi
fi

if [ "$existing_nginx" = true ]; then
    publish_files
fi

admin_unit=$project/deploy/l8nite-admin.service
if [ "$deployment" = srv ]; then
    sed -e "s|/usr/local/lib/l8nite-tx/admin|$admin|g" \
        -e "/^Environment=L8NITE_ADMIN_CREDENTIALS=/a Environment=L8NITE_STATION_SETTINGS=$www/station.json" \
        "$admin_unit" > "$scratch/l8nite-admin.service"
    admin_unit=$scratch/l8nite-admin.service
    if [ ! -f "$srv_host_file" ]; then
        printf '%s\n' "$station_host" > "$scratch/srv-hostname"
        install -m 0644 "$scratch/srv-hostname" "$srv_host_file"
    fi
    if [ "$existing_nginx" = true ] && [ ! -f "$srv_webroot_file" ]; then
        install -m 0644 "$scratch/existing-webroot" "$srv_webroot_file"
    fi
fi
if [ -f "$library/playlists/saved.json" ] || [ -f "$library/playlists/active.json" ]; then
    runuser -u l8nite-admin -- /usr/bin/node "$admin/migrate-playlists.mjs" --check
    if systemctl is-active --quiet l8nite-admin.service; then
        touched_services=l8nite-admin
        systemctl stop l8nite-admin.service
    fi
    if [ "$rollback_ready" = true ]; then
        python3 -I "$project/deploy/update-state.py" save-files "$journal/playlist-state.preparing" \
            "$library/playlists/saved.json" "$library/playlists/active.json"
        sync -f "$journal"
        mv -T -- "$journal/playlist-state.preparing" "$journal/playlist-state"
        sync -f "$journal"
    fi
    runuser -u l8nite-admin -- /usr/bin/node "$admin/migrate-playlists.mjs" --apply
    if [ -f "$library/playlists/active.json" ]; then
        runuser -u l8nite-radio -- /usr/bin/node -e '
          const fs = require("node:fs");
          for (const path of JSON.parse(fs.readFileSync(process.argv[1])).tracks) {
            try { fs.accessSync(path, fs.constants.R_OK); } catch (e) { if (e.code !== "ENOENT") throw e; }
          }' "$library/playlists/active.json"
    fi
fi
install -m 0644 "$project/deploy/l8nite-icecast.service" "$project/deploy/l8nite-tx.service" "$admin_unit" "$system_units/"
systemctl daemon-reload
enablement_changes="l8nite-icecast l8nite-tx l8nite-admin"
systemctl enable l8nite-icecast.service l8nite-tx.service l8nite-admin.service
touched_services="l8nite-icecast l8nite-tx l8nite-admin"
systemctl restart l8nite-icecast.service l8nite-tx.service
if [ "$deployment" != technification ]; then
    touched_services="$touched_services nginx"
    enablement_changes="$enablement_changes nginx"
    systemctl enable --now nginx.service
else
    nginx -t
    touched_services="$touched_services nginx"
fi
systemctl reload nginx.service
systemctl restart l8nite-admin.service
origin=$(listener_origin)
printf 'Verifying the public player feed at %s.\n' "$origin"
python3 -I "$project/deploy/check-feed.py" verify "$origin" "$expected_state"
verify_studio || fail 'The new studio service is unavailable.'
verify_public_pages "$origin" "$project/public/index.html" active || fail 'The public player or studio entry check failed.'
release_manifest record "$origin"
if [ "$rollback_ready" = true ]; then
    retire_journal
    rollback_ready=false
fi
printf '\nL8Nite TX is configured for %s/\n' "$origin"
printf 'Add tracks to %s/music/ or connect a live encoder to go on air.\n' "$library"
if [ ! -f "$admin_credentials" ]; then
    printf 'Set up the transmit dashboard account and HTTPS using README.md.\n'
fi
