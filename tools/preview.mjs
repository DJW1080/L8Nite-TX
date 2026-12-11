import { constants, createReadStream } from 'node:fs';
import { createSyncAudience } from '../admin/broadcast-sync.mjs';
import { createListenerTelemetry } from '../admin/listener-telemetry.mjs';
import { open, stat } from 'node:fs/promises';
import { request as requestIcecast } from 'node:http';
import { createStationServer } from '../admin/http-server.mjs';
import { request as requestLiveStation } from 'node:https';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createAdminHandler, icecastStatus, stationBasePath } from '../admin/server.mjs';

const directory = fileURLToPath(new URL('../public/', import.meta.url));
const port = Number(process.env.PORT ?? 4173);
const stationBase = stationBasePath();
const livePreview = process.argv.includes('--live');
const liveOrigin = process.env.L8NITE_PREVIEW_ORIGIN || 'https://l8nitetx.com';
// Keep the credential on the preview host and bind it to one upstream origin.
async function loadMonitorKey() {
  const origin = new URL(liveOrigin);
  const explicit = process.env.L8NITE_PREVIEW_MONITOR_FILE;
  if (!livePreview || (!explicit && origin.origin !== 'https://l8nitetx.com')) return null;
  const path = explicit || fileURLToPath(new URL('../.l8nite-local/preview-monitor.json', import.meta.url));
  let file;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await file.stat();
    if (!info.isFile() || info.size > 1024 || (process.platform !== 'win32' && (info.mode & 0o077))) {
      throw new Error('Use a private monitor credential file (0600).');
    }
    const credential = JSON.parse(await file.readFile('utf8'));
    const loopback = origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname);
    if ((origin.protocol !== 'https:' && !loopback) || origin.username || origin.password ||
        credential.origin !== origin.origin || !/^[a-f0-9]{64}$/.test(credential.key)) {
      throw new Error('Invalid preview monitor origin or credential.');
    }
    return credential.key;
  } catch (error) {
    if (!explicit && error.code === 'ENOENT') return null;
    throw new Error('Could not use the preview monitor credential. Check its origin, format and file permissions.');
  } finally {
    await file?.close();
  }
}
const monitorKey = await loadMonitorKey();
const artworkPath = /^\/radio-artwork\/[a-f0-9]{64}\.jpg$/;
const mirroredShowPictures = new Set();
const blockPath = /^\/radio-sync\/[a-f0-9]{24}\/\d{1,10}\.flac$/;
const spectrumPath = /^\/radio-sync\/[a-f0-9]{24}\/\d{1,10}\.spectrum$/;
const mobilePath = /^\/radio-sync\/mobile-([a-f0-9]{32})\.flac$/;
const upstreamIdleMs = 5000;
const mobileFirstAudioMs = 12000;
const mirrorAudience = createSyncAudience();
const mirrorStudio = createSyncAudience();
const mirrorMobile = new Map();
function previewConnections() {
  const listeners = mirrorAudience.read(), monitors = mirrorStudio.read();
  return { ...listeners, totalBytes: listeners.totalBytes + monitors.totalBytes, monitorRows: monitors.rows };
}

async function mirrorStatus() {
  // The source mount may differ while production is still on a previous release.
  const settings = await fetch(liveOrigin + '/station.json', { signal: AbortSignal.timeout(4000) });
  if (!settings.ok) throw new Error('Station settings unavailable');
  const status = await icecastStatus(liveOrigin + '/radio-status', (await settings.json()).mount);
  if (status.state === 'on-air' && !status.title) {
    const metadata = await fetch(liveOrigin + '/radio-now-playing', { signal: AbortSignal.timeout(4000) });
    if (metadata.ok) {
      const track = await metadata.json();
      return { ...status, title: track.title, artist: track.artist };
    }
  }
  return status;
}
const mirrorTelemetry = createListenerTelemetry(mirrorStatus, previewConnections);
const credentialsPath = process.env.L8NITE_ADMIN_CREDENTIALS ??
  fileURLToPath(new URL('../.l8nite-admin.local.json', import.meta.url));
if (process.platform !== 'win32') {
  const info = await stat(credentialsPath).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info && (info.mode & 0o077)) {
    console.warn('The preview credential file allows group or other access. Set its permissions to 0600.');
  }
}
const handleAdmin = createAdminHandler({
  credentialsPath,
  secure: false,
  basePath: stationBase,
  monitorHistory: !livePreview,
  runStudio: true,
  microphoneEnabled: !livePreview,
  getStatus: livePreview ? mirrorStatus : undefined,
  previewAudience: livePreview ? previewConnections : undefined,
  monitorNotice: livePreview ? (monitorKey ? 'Preview monitor · excluded from upstream public listener counts.' :
    'Preview monitor · the upstream station counts this as a public listen.') : undefined,
  previewMonitor: livePreview ? (req, res, path) => proxyStation(req, res, path, mirrorStudio) : undefined,
  listenerTelemetry: livePreview ? { get: async () => ({ ...await mirrorTelemetry.get(), state: 'preview' }) } : undefined,
  programDirectory: process.env.L8NITE_PROGRAM_DIR ??
    fileURLToPath(new URL('../.l8nite-local/program/', import.meta.url)),
  settingsPath: resolve(directory, 'station.json'),
});
const icecastRoutes = new Map([
  ['/radio-status', '/status-json.xsl'],
]);
const types = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

function rangeFor(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return null;

  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

async function proxyManifest(request, response, url, headers, meter) {
  try {
    const upstream = await fetch(url, { method: request.method, headers, redirect: 'error', signal: AbortSignal.timeout(upstreamIdleMs) });
    response.setHeader('Cache-Control', 'no-store');
    if (!upstream.ok || request.method === 'HEAD') {
      if (request.method === 'HEAD') meter.stop(headers['x-l8nite-end-session']);
      await upstream.body?.cancel();
      response.writeHead(upstream.status).end();
      return;
    }
    const manifest = await upstream.json();
    const playing = headers['x-l8nite-session'];
    if (playing && (manifest.last < 0 || !Number.isFinite(manifest.epoch) ||
        manifest.serverMs > manifest.epoch + (manifest.last + 1) * 1000 ||
        !meter.renew(playing, manifest.generation) || upstream.headers.has('x-l8nite-confirm-delivery'))) {
      response.setHeader('X-L8Nite-Confirm-Delivery', 'required');
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(manifest));
  } catch {
    response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"error":"Icecast is unavailable"}');
  }
}

function proxyStation(request, response, pathname, meter = mirrorAudience) {
  const headers = {};
  for (const name of ['x-l8nite-session', 'x-l8nite-end-session', 'user-agent']) {
    if (typeof request.headers[name] === 'string') headers[name] = request.headers[name];
  }
  let upstreamPath = pathname;
  if (livePreview && meter === mirrorStudio && monitorKey) {
    upstreamPath = pathname.replace('/radio-sync', '/transmit/monitor');
    headers['x-l8nite-monitor-key'] = monitorKey;
  }
  const url = livePreview ? new URL(upstreamPath, liveOrigin) : new URL(icecastRoutes.get(pathname), 'http://127.0.0.1:8018');
  if (livePreview && pathname === '/radio-sync') return void proxyManifest(request, response, url, headers, meter);
  const params = new URL(request.url, 'http://localhost').searchParams;
  const joinId = params.get('join');
  if (/^\/radio-sync\/mobile-[a-f0-9]{32}\.(?:flac|json)$/.test(pathname) && params.has('connection')) {
    url.searchParams.set('connection', params.get('connection'));
  }
  if (blockPath.test(pathname) && /^[a-f0-9]{32}$/.test(joinId)) url.searchParams.set('join', joinId);
  const transport = url.protocol === 'https:' ? requestLiveStation : requestIcecast;
  const mobileId = livePreview && request.method === 'GET' && mobilePath.exec(pathname)?.[1];
  let firstAudioTimer;
  const upstream = transport(url, {
    method: request.method,
    headers,
  }, (incoming) => {
    if (mobileId) {
      if (incoming.statusCode === 200) incoming.once('data', startIdleTimeout);
      else startIdleTimeout();
    }
    if (livePreview && incoming.statusCode === 200) {
      if (mobileId) {
        const previous = mirrorMobile.get(mobileId);
        mirrorMobile.set(mobileId, response);
        previous?.destroy();
        // The continuous feed sends a 42-byte FLAC STREAMINFO header first.
        let headerRemaining = 42;
        incoming.on('data', chunk => {
          const headerBytes = Math.min(chunk.length, headerRemaining);
          headerRemaining -= headerBytes;
          if (mirrorMobile.get(mobileId) === response && chunk.length > headerBytes) {
            mirrorAudience.block(mobileId, headers['user-agent'], chunk.length - headerBytes);
          }
        });
        response.once('close', () => {
          if (mirrorMobile.get(mobileId) === response) {
            mirrorMobile.delete(mobileId);
            mirrorAudience.stop(mobileId);
          }
        });
      }
      const id = headers['x-l8nite-session'];
      if (blockPath.test(pathname) && request.method === 'GET') {
        let bytes = 0;
        incoming.on('data', chunk => { bytes += chunk.length; });
        response.once('finish', () => meter.block(id, headers['user-agent'], bytes, pathname.split('/')[2]));
      }
    }
    const forwarded = { 'Cache-Control': 'no-store' };
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      if (incoming.headers[name]) forwarded[name] = incoming.headers[name];
    }
    response.writeHead(incoming.statusCode ?? 502, forwarded);
    pipeline(incoming, response).catch(() => response.destroy());
  });

  function timedOut() {
    upstream.destroy(new Error('Icecast response timed out'));
  }
  function startIdleTimeout() {
    clearTimeout(firstAudioTimer);
    upstream.setTimeout(upstreamIdleMs, timedOut);
  }
  if (mobileId) {
    // A cold relay sends headers while it buffers the first playable block.
    firstAudioTimer = setTimeout(timedOut, mobileFirstAudioMs);
    upstream.once('close', () => clearTimeout(firstAudioTimer));
  } else {
    startIdleTimeout();
  }
  upstream.on('error', () => {
    if (response.destroyed) return;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(503, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' });
    response.end('{"error":"Icecast is unavailable"}');
  });
  response.once('close', () => upstream.destroy());
  upstream.end();
}

async function liveMetadata(response, pathname, method) {
  const started = performance.now();
  const upstream = await fetch(new URL(pathname, liveOrigin), { method, redirect: 'error', signal: AbortSignal.timeout(5000) });
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (!upstream.ok || method === 'HEAD') {
    await upstream.body?.cancel();
    response.writeHead(upstream.status, headers).end();
    return;
  }
  const data = await upstream.json();
  if (Array.isArray(data.schedule?.entries)) {
    mirroredShowPictures.clear();
    for (const { pictureId } of data.schedule.entries) {
      if (typeof pictureId === 'string' && /^[a-f0-9]{64}$/.test(pictureId)) {
        mirroredShowPictures.add('/radio-artwork/shows/' + pictureId + '.jpg');
      }
    }
  }
  // Older production releases provide station time in the HTTP Date header.
  const unixMs = Date.parse(upstream.headers.get('date'));
  if (!data.clock && Number.isFinite(unixMs)) {
    data.clock = { unixMs, processingMs: performance.now() - started };
  }
  if (stationBase) {
    for (const track of [data, ...(data.recentlyPlayed ?? [])]) {
      if (artworkPath.test(track.artworkUrl)) track.artworkUrl = stationBase + track.artworkUrl;
    }
  }
  response.writeHead(200, headers).end(JSON.stringify(data));
}

const server = createStationServer(async (request, response) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
  } catch {
    response.writeHead(400).end();
    return;
  }
  if (stationBase && pathname === stationBase) {
    response.writeHead(308, { Location: `${stationBase}/` }).end();
    return;
  }
  if (stationBase && !pathname.startsWith(`${stationBase}/`)) {
    response.writeHead(404).end();
    return;
  }
  pathname = pathname.slice(stationBase.length);
  const readOnly = request.method === 'GET' || request.method === 'HEAD';
  if (livePreview && (pathname === '/radio-program' || pathname === '/radio-now-playing')) {
    if (!readOnly) response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    else {
      try {
        await liveMetadata(response, pathname, request.method);
      } catch {
        response.writeHead(502, { 'Cache-Control': 'no-store' }).end();
      }
    }
    return;
  }
  if (pathname === '/stream') {
    response.writeHead(302, { Location: stationBase + '/', 'Cache-Control': 'no-store' }).end();
    return;
  }
  if (icecastRoutes.has(pathname) || (livePreview && (mirroredShowPictures.has(pathname) || artworkPath.test(pathname) || blockPath.test(pathname) || spectrumPath.test(pathname) || mobilePath.test(pathname) ||
      /^\/radio-sync\/mobile-[a-f0-9]{32}\.json$/.test(pathname) ||
      pathname === '/radio-sync' || pathname === '/station.json'))) {
    if (readOnly) proxyStation(request, response, pathname);
    else response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  try {
    if (await handleAdmin(request, response)) return;
  } catch (error) {
    if (response.headersSent) response.destroy(error);
    else response.writeHead(500, { 'Cache-Control': 'no-store' }).end();
    return;
  }
  if (!readOnly) {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  const file = resolve(directory, pathname === '/' ? 'index.html' : `.${pathname}`);
  const localPath = relative(directory, file);
  const contentType = types[extname(file)];
  if (!contentType || localPath === '..' || localPath.startsWith(`..${sep}`) || isAbsolute(localPath)) {
    response.writeHead(404).end();
    return;
  }

  let info;
  try {
    info = await stat(file);
  } catch {
    response.writeHead(404).end();
    return;
  }
  if (!info.isFile()) {
    response.writeHead(404).end();
    return;
  }

  const range = request.headers.range ? rangeFor(request.headers.range, info.size) : null;
  if (request.headers.range && !range) {
    response.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
    return;
  }

  const headers = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Content-Type': contentType,
    'Content-Length': range ? range.end - range.start + 1 : info.size,
  };
  if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${info.size}`;
  response.writeHead(range ? 206 : 200, headers);

  if (request.method === 'HEAD') {
    response.end();
    return;
  }

  try {
    await pipeline(createReadStream(file, range ?? undefined), response);
  } catch (error) {
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') response.destroy(error);
  }
});

server.listen(port, '127.0.0.1', () => {
  const origin = `http://127.0.0.1:${server.address().port}`;
  console.log(`L8Nite TX preview listening at ${origin}${stationBase}/`);
  console.log(`Transmit dashboard at ${origin}${stationBase}/transmit`);
});
