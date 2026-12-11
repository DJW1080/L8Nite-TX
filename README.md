# L8Nite TX

L8Nite TX is a self-hosted internet radio station. It gives listeners a live web player and gives station operators a browser-based studio for running the broadcast. You can hear the station at [l8nitetx.com](https://l8nitetx.com/).

## What you can do

- **Listen live** on a phone or computer, see what’s playing, and browse the published schedule and recent tracks.
- **Run a station** from the Transmit dashboard. Upload music, create playlists, schedule shows, and monitor the live programme and listener activity.
- **Go on air** with browser push-to-talk or connect a live DJ source that takes over from the music rotation.

## How it works

Liquidsoap mixes the programme and sends the stereo signal to a private Icecast mount as Ogg FLAC at 44.1 kHz. An FFmpeg relay delivers timed lossless FLAC blocks for synchronized web playback and continuous FLAC for supported phones. Node.js serves the studio and station APIs, and Nginx serves the website and routes listener requests. The listener and studio monitor hear the same mix.

## Build this project yourself

Follow the [five-lesson build course](docs/build-course.md) to make a browser audio player, run the listener locally, deploy the broadcast services, and put your first scheduled show on air. Each lesson gives you a result to check before moving on.

## Install at l8nitetx.com

Point `l8nitetx.com` at the Ubuntu server and make TCP ports 80 and 443 reachable. Extract the release to a staging folder and run these commands there. The installer copies the app to `/srv/l8nitetx`.

```sh
sudo apt update
sudo apt install nginx icecast2 liquidsoap ffmpeg nodejs rsync curl openssl python3 certbot python3-certbot-nginx
sudo sh deploy/install.sh --srv l8nitetx.com
```

Once the domain resolves to the server, obtain the HTTPS certificate and redirect HTTP to HTTPS. [Certbot Nginx guide](https://eff-certbot.readthedocs.io/en/stable/using.html#nginx)

```sh
sudo certbot --nginx -d l8nitetx.com --redirect
sudo nginx -t
```

The public listener is at `https://l8nitetx.com/`. Old `/stream` bookmarks open the listener page. The transmit dashboard is at `https://l8nitetx.com/transmit`. On the first install, create the dashboard account. Skip account setup on upgrades with an existing admin account.

```sh
sudo -u l8nite-admin node /srv/l8nitetx/admin/set-password.mjs /var/lib/l8nite-tx/admin/admin-login.json admin
sudo systemctl restart l8nite-admin.service
```

Nginx serves `/srv/l8nitetx/public`, and the transmit service runs from `/srv/l8nitetx/admin`. Music, playlists, schedule, play history, artwork, and admin account data are under `/var/lib/l8nite-tx`. Rerun the installer with `--srv l8nitetx.com` to update the app.

### Reuse the existing l8nitetx.com site

If Nginx already serves a test page for `l8nitetx.com`, use its existing site configuration.

```sh
sudo sh deploy/install.sh --srv --existing-nginx l8nitetx.com
```

The installer uses the existing `/srv/l8nitetx/html` or `/srv/l8nitetx/public` web root. It keeps the site's HTTPS configuration and adds the station's stream, metadata, and dashboard routes. Use the same command for later updates to this installation.

### Move an existing L8Nite TX installation

Keep `/var/lib/l8nite-tx` and `/etc/l8nite-tx`. The existing and dedicated-domain installations share the broadcast services. Disable the old L8Nite TX route before installing at the new domain.

- For an existing Technification installation, remove the `l8nite-tx-technification.conf` include from the old site, then archive `l8nite-tx-technification.conf` and `l8nite-tx-technification-proxy.conf` from `/etc/nginx/snippets/`. Also archive `/etc/systemd/system/l8nite-admin.service.d/technification.conf` so the dashboard switches to the domain root.
- For a previous standalone installation, disable its `/etc/nginx/sites-enabled/l8nite-tx` entry and any custom site still including the station's old transmit routes. Keep the available configuration and its certificate.

```sh
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl disable --now l8nite-admin.service l8nite-tx.service l8nite-icecast.service
sudo sh deploy/install.sh --srv l8nitetx.com
```

## Install as a Technification project

On the Ubuntu server that already hosts Technification, extract the release and run these commands from the extracted folder. Use the host name or IP covered by the site's existing HTTPS certificate.

```sh
sudo apt update
sudo apt install nginx icecast2 liquidsoap ffmpeg nodejs rsync curl openssl python3
sudo sh deploy/install.sh --technification 121.221.142.96
```

On the first install, the script stages the Nginx snippets and pauses before switching the station. Add this line inside the existing HTTPS `server` block that serves the Technification site.

```nginx
include /etc/nginx/snippets/l8nite-tx-technification.conf;
```

Check the portal configuration and rerun the installer. It reloads Nginx and verifies the player through the portal hostname.

```sh
sudo nginx -t
sudo sh deploy/install.sh --technification 121.221.142.96
```

The public player is at `https://121.221.142.96/projects/l8nite-tx/`. The dashboard is at `https://121.221.142.96/projects/l8nite-tx/transmit` and uses the admin account setup below. Insert `deploy/technification-project-card.html` into the existing Projects page's `.app-grid` to add the launch card.

The station's listener routes include the stream, schedule, recent tracks, and cover art. They are public even if the Nginx site uses server-level Basic Auth, `auth_request`, or IP access rules. The dashboard stays behind HTTPS and its own admin login. If an external gateway controls access to the site, allow the listener routes there too.

Technification mode installs a single L8Nite TX instance. If this host already runs L8Nite TX at its own site root, resolve that deployment before installing the project version.

## Install on Ubuntu 24.04 LTS

Point a hostname at your Ubuntu server. Upload and extract the release archive, then open the extracted folder. Replace `radio.example.com` with your hostname in the commands below. If Nginx already serves a different site on that hostname, use a separate hostname for L8Nite TX.

```sh
sudo apt update
sudo apt install nginx icecast2 liquidsoap ffmpeg nodejs rsync curl openssl python3
sudo sh deploy/install.sh radio.example.com
```

If the Icecast package asks to configure its default instance, choose **No**. The installer runs a dedicated L8Nite TX instance alongside the package files. If your Ubuntu image cannot find `liquidsoap`, enable the Universe package repository and run `sudo apt update` again. [Ubuntu's Liquidsoap package](https://packages.ubuntu.com/noble/liquidsoap)

The installer starts Nginx, Icecast and Liquidsoap. The station waits for a playable track or a live DJ connection before it publishes audio.

Expose TCP 80 and 443 for the website. The transmit dashboard requires HTTPS. After DNS resolves to the server, install Certbot and request a certificate. [Ubuntu's Certbot Nginx plugin](https://packages.ubuntu.com/noble/python3-certbot-nginx)

```sh
sudo apt install certbot python3-certbot-nginx
sudo certbot --nginx -d radio.example.com
sudo certbot renew --dry-run
```

| Endpoint | Purpose |
| --- | --- |
| `/` | Listener website |
| `/stream` | Redirect to the synchronized web player |
| `/radio-sync` and `/radio-sync/…/*.flac` | Live timeline and timestamped audio blocks |
| `/radio-status` | Private source connection status and uptime |
| `/radio-now-playing` | Current track, artwork URL, and track timing |
| `/radio-program` | Published schedule and recently played tracks |
| `/radio-artwork/…` | Embedded cover artwork for broadcast tracks |
| `/transmit` | HTTPS admin sign-in and transmit dashboard |
| `127.0.0.1:8018` | Icecast, reachable on the server |
| `/run/l8nite-admin/proxy/http.sock` | Admin service, accessible to the Ubuntu Nginx worker group `www-data` |
| `127.0.0.1:8005` | Live DJ input, reachable on the server or through SSH |

## Create the transmit dashboard account

Once Nginx serves your station over HTTPS, create an admin account on the server and start the dashboard service.

```sh
sudo -u l8nite-admin node /usr/local/lib/l8nite-tx/admin/set-password.mjs /var/lib/l8nite-tx/admin/admin-login.json admin
sudo systemctl restart l8nite-admin.service
```

Open the dashboard URL for your deployment and sign in as `admin` with the password you set. Open **Account** and select **Change password** and enter your current and new passwords. The browser receives a fresh session and other admin sessions end. If you lose access, run the server commands above to reset the password.

The shared `l8nite` account uses the password `l8nite` for read-only studio access. Viewers can monitor the feed and browse the library, playlists, schedule and aggregate audience statistics. Signing in unlocks **Speaker balance** on the public player in that browser for one year. Signing out ends studio access. The browser remembers the slider position separately, and clearing the station’s site data resets both settings.

## Run the station

Signing in as the read-only `l8nite` viewer with **Neon After Dark** selected unlocks **L8Nite**, **Tech** and **Sea Glass** in the listener and studio theme menus. The browser keeps the unlock for one year after sign-in, including after logout. Clearing the station’s cookies removes it.

After sign-in, **Transmit** shows the live programme and **Current listeners** alongside the audio format and uptime. The count updates about every five seconds and counts active live playback sessions, matching **Stats**. The header’s colour swatch opens the theme picker. Choose Cyan (default), Ultraviolet, Amber Terminal, Phosphor, Neon After Dark, Daylight or Classic. Classic uses the original slate-grey console and sky-blue controls. The player, sign-in screen and studio share the choice in this browser. The **On-air level** fader adjusts the master signal for the live broadcast after you choose **Apply to broadcast**. The saved level survives a transmitter restart. **Monitor volume** affects your device immediately. Choose the monitor speaker when the browser supports audio output selection, or use the system sound settings. You can change studio pages while monitoring or uploading.

On **Transmit**, choose **Enable microphone** and grant the browser access. Set **Microphone volume** from 0% (mute) to 100% (original input level). The setting is saved on this device, and the input meter follows that level. Select your input, then press and hold **Hold to talk** with a mouse, touch, or the focused button’s Space or Enter key. The microphone joins the programme before the master fader. Music lowers while you talk and returns on release. The stream monitor mutes locally during speech. Leaving the studio or losing the connection releases the talk input. The public stream and Station sync carry the same mix with their usual playback delays. Microphone capture needs HTTPS or localhost and a connected transmitter.


1. On the **Library** page, upload MP3, M4A, or FLAC files up to 150 MiB each. M4A uploads can contain AAC or Apple Lossless (ALAC) audio. Use audio you have permission to broadcast. Embedded artist and title tags populate Now Playing. The player and transmit dashboard use the track's embedded album cover and show the station image when artwork is missing or a live DJ is on air.
2. On a new install, the transmitter is enabled and the first playable upload goes on air automatically. If you previously stopped it, select **Start broadcast**. Liquidsoap shuffles the library and loops the rotation. **Stream monitor** plays the same feed the listeners hear.
3. Select **Skip track** while the rotation is playing. Select **Stop broadcast** to disconnect the feed. That setting persists across restarts until you select **Start broadcast** again.
4. Choose **Delete** in Library and confirm to permanently delete the audio file and its queued copies, including copies queued under an earlier filename. A separately kept library copy with the same audio keeps its own queued copy. The studio finishes interrupted deletions when it restarts. A track already playing may finish. To remove a track from just one playlist, edit that playlist instead.

Uploads can continue while bytes are arriving, up to a 30-minute transfer deadline. A one-minute stall cancels a transfer and the station discards partial files. If the file was saved or removed while the transmitter was unavailable, Library shows a pending rotation refresh. The station retries the refresh every 15 seconds and checks the rotation again when the station service starts.

The listener page and transmit dashboard show uptime for the current broadcast. The listener player shows the current track’s elapsed time and total duration when available.

The original tracks in `samples/` are available to upload if you want to use them on your station.

### Listen in sync across devices

Open the station website on each phone or computer and press play. Phones automatically use native stereo FLAC playback when supported, including when the screen locks or another app is open. Each native connection receives a clock anchor for its first FLAC sample. The player compares the phone’s media position with station time and corrects drift toward the same timeline as desktop. A suspended phone can recheck timing when the browser wakes. Bluetooth and speaker hardware can add output delay. Some iPhones use the hardware volume buttons in this mode.

One FFmpeg relay reads the private lossless `/studio.ogg` mount while listeners are active. The station publishes one-second stereo FLAC blocks with shared deadlines about five seconds after each block is ready. The player samples the server clock, schedules audio in advance and rejoins the current position after a short stall. Network asymmetry and unreported speaker latency can affect the audible alignment. After a prolonged outage the player offers a retry.

If the station settings fail to load, the page retries automatically and offers a **Retry** button. A phone that loses its audio connection also retries with a fresh timing reference. Confirming **Stop** cancels the pending connection. If the browser requires a new tap, use **Retry** to resume.

To measure speaker delay on a physical phone and PC through startup, lock and reconnect, follow the [two-channel recording procedure](docs/phone-alignment.md).

While listening, Now Playing uses the position of the audio playing on that device to select the title, cover and elapsed time. Before pressing Play, the page shows the current studio information. In the live preview, a phone can wait up to 12 seconds for its first audio bytes. Once audio begins, a five-second stall ends the proxy connection so the player can reconnect.

The listener uses the public `/radio-sync` timeline and `/radio-sync/<generation>/<sequence>.flac` blocks. The supplied Nginx routes send both to the admin service. Keep the timeline uncached. All audiences using the same station should reach the same timeline producer. The standalone preview produces a local timeline. The live mirror forwards the published station timeline and blocks. Icecast counts the relay as one connection; individual synced clients fetch their audio from the web server.

### Monitor listener traffic

**Stats** samples active live playback sessions about every five seconds, independently of dashboard visits. It stores the cumulative observed sessions and highest simultaneous count with its first observed timestamp. These figures begin when tracking starts. A person can start several sessions and short visits can fall between samples. The internal sync relay is excluded from audience totals. Two charts show peak concurrency and new sessions in five-minute intervals over the last 24 hours, with gaps where observations are missing. Historical aggregates and recent session identifiers are saved under the admin state directory. In a live local preview, these statistics describe traffic through that preview.

**Stream traffic** lists public listeners and signed-in studio monitors separately. A public session starts counting when the station serves audio. A playing desktop using cached blocks can renew its session on the same broadcast timeline. Current and peak listener counts exclude studio monitors. Traffic includes the audio served to both groups and resets when the serving process restarts. Historical session totals and peaks collected before this update retain the earlier counting rules. Native phone streams allow up to 512 connections, with up to 128 per source address. Reconnecting the same session can replace its connection at capacity.

**Unique visitors** keeps the 100,000 most recently seen browser profiles, including visits without playback. Profiles have no age cutoff. At capacity, the least recently seen profiles leave the directory. The all-time page-open total includes their visits. A returning browser whose profile was removed starts a new entry, as does a browser that clears its station ID. Stats shows first and last visits, opens per profile and database size. New databases have a 64 MiB file budget. An existing larger database can reuse its space. Configuration backups include the visitor directory and aggregate total.

### Publish the daily listener schedule

Open **Schedule** and use **Daily schedule** to add shows and publish the daily lineup. The listener page picks up changes automatically and highlights the current slot. It displays times using a 24-hour clock in the selected station time zone, which defaults to Australia/Sydney. An end time earlier than the start time continues into the following day.

Use **Show picture** to choose a JPEG, PNG or WebP up to 10 MiB. The square preview shows the crop listeners will see after **Save and publish**. **Remove upload** restores the built-in artwork where available. Published pictures are included in the schedule configuration backup.

For each show, **Playlist at start** can select a saved playlist or **Keep current playback**. Save and publish to enable the assignment. The server starts the playlist during the show's start minute, even with the studio closed. If an earlier check is still running, the server queues the new minute. If the start minute expires before the server can select the playlist, it records a missed start and keeps the current playback. Schedule shows the last automation result.

A live encoder keeps priority. Ending the slot leaves the existing playback rules in effect. A repeated daylight-saving minute runs once, and a skipped minute or a start missed while the service was down is skipped. Shows can meet at a boundary or cross midnight. Publishing checks that their times do not overlap. To delete an assigned playlist, first remove or replace it in every published show that uses it.

Existing `scheduleTimeZone` and `schedule` fields in `station.json` supply the initial lineup until a schedule is published from the dashboard. In the `--srv` installation the file is `/srv/l8nitetx/public/station.json`. For example, an existing station may have these settings.

```json
{
  "mode": "live",
  "statusUrl": "./radio-status",
  "mount": "/studio.ogg",
  "scheduleTimeZone": "Australia/Sydney",
  "schedule": [
    { "title": "After Hours", "start": "18:00", "end": "02:00" }
  ]
}
```

Use **Transmit** to start a broadcast manually or **Playlist** to override the rotation between scheduled starts. Recently played tracks are recorded by the transmit service even when nobody has either page open. Both pages read the same history, which is retained across restarts in the admin state directory.

### Broadcast a saved playlist

The Library’s **Playlists** field lists every saved playlist containing that recording. On phones the field appears below the track details. A track used twice in one playlist shows that playlist once.

On the **Playlist** page, select **New playlist**, add tracks from the library, arrange them in **Play order**, and select **Save playlist**. Select **Broadcast** on a saved playlist to play it from the first track. **Restart** starts the selected playlist over. **Now playing** shows elapsed time and total duration when the source reports them.

If another operator saves the playlist while you edit it, the editor keeps your draft and shows the latest saved name and play order for comparison. **Broadcast source** reads the transmitter's selection and shows the requested source separately while a change is unconfirmed. An unavailable transmitter appears as **Unknown**.

Turn on **Auto repeat** to loop the selected playlist in order. With auto repeat off, automation goes off air after the last track and waits for another source. A connected live DJ can still take over. Select **Use library rotation** to return to shuffled playback. The saved playlists and selected broadcast source persist across service restarts.

After selecting **Broadcast**, **Restart** or **Use library rotation**, you can reload the Playlist page to check the switch. Transmit shows the request as pending during preparation and reports the transmitter’s acknowledgement. If a reply is lost, the page checks the same request again. The studio keeps the last 32 switch results across service restarts. If it cannot confirm a switch after an interruption, check the displayed broadcast source before requesting another switch. Reload any Playlist tab opened before Stage 4 to use the new controls.

Playlists identify each recording by a SHA-256 digest. A byte-identical copy can be restored or renamed. A different recording uploaded under an old filename stays a separate track. The transmitter uses verified copies of the selected tracks in `playlists/playout/`. Configuration backups include the identities in `saved.json` and the selection in `active.json`. Back up the music library separately. For a replacement machine, follow [Restore the station on a replacement host](#restore-the-station-on-a-replacement-host). An unverifiable legacy active track requires review in Transmit.

### Import a folder over SSH

Copy your tracks to a `rotation/` directory on the server and import them from there. The automation rescans its library automatically. The dashboard manages files at the top level of the music directory. Use SSH to manage any nested folders.

```sh
sudo rsync -rtp --chmod=D2750,F640 --chown=l8nite-admin:l8nite-radio ./rotation/ /var/lib/l8nite-tx/music/
```

### Upgrade an existing installation

For maintenance on the live L8Nite TX server, run SSH commands in a visible terminal on the operator’s desktop. Display each command and its output. Disconnect SSH at the end and leave the terminal open so the operator can review the work.

Install `ffmpeg` and `nodejs`, then rerun `sudo sh deploy/install.sh radio.example.com` with your existing hostname. The services restart briefly during the upgrade. The installer copies the previous admin credential into `/var/lib/l8nite-tx/admin/admin-login.json` on the first upgrade and preserves any credential already there. Your music and TLS settings carry forward. If the installer asks you to update a custom Nginx site, place this directive inside the `server` block that serves the station over HTTPS, then run `sudo nginx -t && sudo systemctl reload nginx`.

```nginx
include /etc/nginx/snippets/l8nite-tx-transmit.conf;
```

For an existing Technification installation, rerun the installer with `--technification` and the same host. The installer checks and reloads the existing Nginx configuration. Existing music, playlists, schedules, play history, artwork, and admin credentials carry forward.

The packaged PowerShell updater uses `deploy/install.sh --update` for releases with manifest support. The first full installation records release hashes and installed backend and configuration hashes in `/etc/l8nite-tx/release-manifest.json`. Subsequent frontend-only updates keep the services running, save prior assets in a private `/var/backups/l8nite-static-*` directory, and verify the changed files through the station vhost and the listener feed. A verification failure restores and checks the previous files. Rerunning the installer recovers an interrupted cutover. A backend or deployment change takes the full-install path.

Static updates flush the rollback files and directories to storage before publishing the recovery record. They clear that record after the served files and release manifest have been flushed and verified. If power fails during an update, rerun the installer with the same hostname and installation mode.

The PowerShell backup menu checks that the published schedule and playlist revisions stay consistent while it reads them. It verifies every scheduled playlist assignment in the archive before copying it to your computer. If studio edits interrupt all three attempts, run the backup again after the edits finish. If a scheduled playlist is missing, review that show's assignment in Transmit.

When you reapply an identical release, the updater checks that the station serves the installed `station.json` and that the listener matches the transmitter’s current state. It checks desktop and mobile audio when on air, and the idle relay when stopped or waiting. Site-specific settings stay in place. If the check fails, correct the reported settings or feed problem and rerun the same update.

Full updates of an existing station save the previous release and its service state in a private recovery directory at `/var/backups/l8nite-full-update.pending`. If the update loses power or the installer is killed, rerun the Stage 2 or newer installer with the same hostname and installation mode. It restores the previous release and checks the listener feeds and previously active studio before continuing the update. If a recovery check fails, the snapshot stays available for another attempt.

### Restore the station on a replacement host

Use a clean replacement with production traffic still directed to the original server. Gather the trusted station release that was running when the configuration backup was made, the PowerShell menu's verified `config.tar.gz`, the separate music backup, and the certificate, private key and supporting files used by the site's Nginx configuration. Keep these in private storage.

1. **Match the release.** Run the following read-only command with the verifier from this release or newer. The first argument after `check-restore` is the extracted release to restore. Check the reported hostname, mode, webroot and Nginx adoption flag. A mismatch stops here. A configuration archive predating release manifests requires separate evidence of the original release.

   ```sh
   python3 -IB deploy/static-update.py check-restore /restore/release /restore/config.tar.gz
   ```

2. **Install the application first.** On the clean host install the Ubuntu dependencies listed above. For this station, prepare a working Nginx vhost for `l8nitetx.com` with the reported webroot and index, with the hostname and TLS files available locally. Begin with the vhost's station route include omitted so the installer can add it. Run the matching release's normal first installation. It creates the station accounts, executable code and units. For the adopted production vhost use these commands:

   ```sh
   cd /restore/release
   sudo nginx -t
   sudo sh deploy/install.sh --srv --existing-nginx l8nitetx.com
   ```

3. **Restore the saved state and recordings.** Once the clean installation passes, stop the station services on the replacement. Move the fresh runtime data aside before restoring the archive. This keeps the new machine's SQLite journal files and scheduler state out of the restore. Run this block once on the freshly bootstrapped replacement. The music source below is the directory containing the original track files.

   ```sh
   sudo bash -e <<'SH'
   systemctl stop l8nite-admin.service l8nite-tx.service l8nite-icecast.service
   cd /var/lib/l8nite-tx
   fresh=$(mktemp -d .bootstrap-XXXXXXXX)
   mv admin playlists state "$fresh/"
   install -d -m 0700 -o l8nite-admin -g l8nite-admin admin
   install -d -m 2750 -o l8nite-admin -g l8nite-radio playlists
   install -d -m 0750 -o l8nite-radio -g l8nite-radio state
   tar --extract --gzip --file=/restore/config.tar.gz --directory=/ --same-owner --same-permissions
   rsync -rtp --chown=l8nite-admin:l8nite-radio --chmod=D2750,F640 -- /restore/music/ music/
   SH
   ```

4. **Rebuild the queued tracks and check the station.** Run the restored release's migration offline while all three station services are stopped. Review unresolved tracks against the music backup. If a selected recording is missing, restore it and repeat the check before going on air. The transmitter account must be able to read each selected file.

   ```sh
   sudo -u l8nite-admin node /srv/l8nitetx/admin/migrate-playlists.mjs --check
   sudo -u l8nite-admin node /srv/l8nitetx/admin/migrate-playlists.mjs --apply
   sudo -u l8nite-radio node -e 'const fs=require("node:fs"), p="/var/lib/l8nite-tx/playlists/active.json"; if(fs.existsSync(p)) for(const f of JSON.parse(fs.readFileSync(p)).tracks) fs.accessSync(f,fs.constants.R_OK)'
   sudo nginx -t
   sudo systemctl daemon-reload
   sudo systemctl start l8nite-icecast.service l8nite-tx.service l8nite-admin.service
   sudo systemctl reload nginx
   ```

5. **Verify before switching traffic.** Use the current verifier against the replacement itself. For an intentionally stopped or waiting station, use `offline-stopped` or `offline-waiting` in the feed check. For the production station use the backed-up webroot and configured studio account. Check the schedule and current playlist in Transmit, then switch traffic to the replacement.

   ```sh
   sudo python3 -IB /restore/verifier/deploy/check-feed.py verify https://l8nitetx.com on-air
   sudo python3 -IB /restore/verifier/deploy/check-feed.py pages https://l8nitetx.com /restore/release/public/index.html configured
   ```

### Go live from a DJ computer

On your DJ computer, start an SSH tunnel to your Ubuntu server and leave it running for the set.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8005:127.0.0.1:8005 your-user@radio.example.com
```

Configure an Icecast-compatible encoder to send MP3 to host `127.0.0.1`, port `8005`, mount `/studio` and username `source`. On the server, `sudo cat /etc/l8nite-tx/studio` displays the generated studio password. With the transmitter enabled, the live input takes over after buffering and the rotation resumes after the encoder disconnects. [Liquidsoap live input examples](https://www.liquidsoap.info/doc-2.2.5/cookbook#dynamic-input-with-harbor)

### Check the broadcast

After uploading a track and starting the transmitter, run these checks with your station hostname.

```sh
sudo nginx -t
systemctl is-active nginx.service l8nite-icecast.service l8nite-tx.service l8nite-admin.service
curl -fsS https://radio.example.com/radio-status
curl -fsS https://radio.example.com/radio-sync
```

Expect the status response to include the `/studio.ogg` mount. The first timeline request starts the relay. Within a few seconds, `last` should advance. Open the station page and press play to check the timed FLAC audio. Test a track change, a live encoder handoff and a transmitter restart.

```sh
sudo journalctl -u l8nite-tx.service -u l8nite-icecast.service -u l8nite-admin.service -n 100 --no-pager
sudo tail -n 50 /var/log/l8nite-icecast/error.log
```

## Develop locally

Run `node tools/preview.mjs --live` to listen to the public L8Nite TX broadcast through the local frontend. This mode reads audio, track information, artwork, and the schedule from l8nitetx.com. Studio controls still use the local backend.

A paired preview sends studio monitor audio through the upstream `/transmit/monitor` endpoint. Both stations then count it as a studio monitor. An unpaired preview labels the monitor as a public listen on the upstream station. Ordinary listeners always use the public route.

To pair a preview, generate 32 random bytes and encode them as 64 lowercase hex characters. Store them in a private mode-0600 JSON file on the preview computer with fields `origin` (the exact HTTPS station origin) and `key`. The default for this station is `.l8nite-local/preview-monitor.json`. For a different origin, set `L8NITE_PREVIEW_MONITOR_FILE` to its own credential file. On the station, place the SHA-256 hex digest of the 64-character key, without its trailing newline, in `/etc/l8nite-tx/preview-monitor.sha256`. Make that file root-owned and readable by the studio service. Restart the local preview after pairing. Removing the verifier on the station immediately revokes new monitor requests. A rejected key stops preview monitoring until the pairing is corrected.


Run `node tools/preview.mjs` with Node.js 18 or newer. The listener page connects to the actual Icecast instance on `127.0.0.1:8018`. If there is no local stream, the page reports it as unavailable. The complete studio uses the Ubuntu services and their private control socket.

To preview the portal routes, set `L8NITE_BASE_PATH=/projects/l8nite-tx` before starting the preview and open the prefixed URL printed in the terminal.

The public player reads `statusUrl` and `mount` from its web root's `station.json`. Keep the public URLs on the station’s HTTPS origin so audio and metadata use the same connection.
