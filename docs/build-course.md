# Build L8Nite TX yourself

Start with a browser that plays one track. Then build on that idea to run a station with a shared live programme, a transmit dashboard, and a published schedule.

You’ll need a terminal, a browser, Python 3 for the first lesson, and Node.js 18 or later for the second. For the deployment lessons, use an Ubuntu 24.04 server with sudo access and a hostname pointing to it. Run the commands from the repository root unless a lesson says otherwise.

## 1. Build a tiny radio player

Create a scratch folder and copy in a track.

```sh
mkdir -p /tmp/l8nite-course
cp samples/night-bus.mp3 /tmp/l8nite-course/
```

Save this as `/tmp/l8nite-course/index.html`.

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>My first radio player</title>
</head>
<body>
  <h1>My first radio player</h1>
  <p>Night Bus</p>
  <audio controls preload="none" src="night-bus.mp3"></audio>
</body>
</html>
```

```sh
python3 -m http.server 8080 --bind 127.0.0.1 --directory /tmp/l8nite-course
```

Open [localhost:8080](http://127.0.0.1:8080) and press Play. Open a second tab after ten seconds and press Play there. Each tab starts at the beginning because it controls its own copy of the recording. The station you build next shares one running programme across its listeners.

## 2. Run the listener locally

From the repository root, start the preview in another terminal.

```sh
node tools/preview.mjs
```

Open [localhost:4173](http://127.0.0.1:4173). Find the player markup in [public/index.html](../public/index.html) and the stream settings in [public/station.json](../public/station.json). Change the document title in the HTML and refresh to see your edit. The preview looks for Icecast on port 8018. With no local Icecast feed, the page displays an unavailable state.

## 3. Assemble the broadcast services

On your Ubuntu server, open a copy of this repository. Replace `radio.example.com` with your hostname. Allow inbound TCP 80 and 443 for the site. If the Icecast package asks to configure its default instance, choose **No**. The project installer sets up its own instance.

```sh
sudo apt update
sudo apt install nginx icecast2 liquidsoap ffmpeg nodejs rsync curl openssl python3 certbot python3-certbot-nginx
sudo sh deploy/install.sh radio.example.com
sudo certbot --nginx -d radio.example.com --redirect
sudo nginx -t
sudo systemctl is-active nginx l8nite-icecast l8nite-tx l8nite-admin
```

Expect four `active` results. Follow the signal through [station.liq](../deploy/station.liq), which mixes the programme and sends it to Icecast, and [broadcast-sync.mjs](../admin/broadcast-sync.mjs), which relays the mix to listeners. Nginx serves the web player and proxies its audio and metadata requests.

## 4. Put your first track on air

Create a studio account on the server.

```sh
sudo -u l8nite-admin node /usr/local/lib/l8nite-tx/admin/set-password.mjs /var/lib/l8nite-tx/admin/admin-login.json admin
sudo systemctl restart l8nite-admin.service
```

1. Open `https://radio.example.com/transmit` and sign in.
2. Open **Library** and upload a track from `samples/`. Upload a second track so you can test skipping.
3. Open **Transmit**. If the transmitter is stopped, select **Start broadcast**.
4. Open the station homepage on two devices and press Play on each. Verify that both join the current programme and display the current track.
5. Select **Skip track** in the studio. Check that the public player updates as the next track reaches each device.

Check the server-side metadata if the player stays silent or shows an old title.

```sh
curl -fsS https://radio.example.com/radio-now-playing
curl -fsS https://radio.example.com/radio-sync
sudo journalctl -u l8nite-tx -u l8nite-admin -n 60 --no-pager
```

## 5. Publish a show and automate its start

1. Create a saved playlist from the tracks in your library.
2. In **Schedule**, check the station time zone and add a show that starts a few minutes from now.
3. Select the saved playlist under **Playlist at start**, then save and publish the schedule.
4. Check that the show appears on the listener page. Close the studio tab before the start time and listen for the scheduled playlist. Reopen the studio and check the last automation result.

Read [playlist-scheduler.mjs](../admin/playlist-scheduler.mjs) to see how the backend handles scheduled starts. Back in your development copy, run the scheduler and broadcast timing tests.

```sh
node --test tests/playlist-scheduler.mjs tests/broadcast-sync.mjs
```

You now have a station that can play a shared programme and start shows on a schedule. For day-to-day controls, see [Run the station](../README.md#run-the-station).
