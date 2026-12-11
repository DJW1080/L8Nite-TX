import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, describe, it, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBroadcastSync } from '../admin/broadcast-sync.mjs';

import { createHash, randomBytes } from 'node:crypto';
import { createAdminHandler } from '../admin/server.mjs';
import { createCredentials, saveCredentials } from '../admin/auth.mjs';

const phone = 'Mozilla/5.0 (Linux; Android 16; Mobile) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36';
const mobile = digit => '/radio-sync/mobile-' + digit.repeat(32) + '.flac';

describe('live preview upstream deadlines', { concurrency: true }, () => {
  let directory, origin, upstream, preview;
  let coldHeadersAt;

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'l8nite-preview-deadlines-'));
    const tone = join(directory, 'studio.ogg');
    const encoded = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
      'sine=frequency=440', '-t', '10', '-c:a', 'flac', '-f', 'ogg', tone]);
    assert.equal(encoded.status, 0, encoded.stderr?.toString());
    const relay = createBroadcastSync(tone);
    upstream = createServer((request, response) => {
      if (request.url === mobile('a')) {
        assert.equal(request.headers['user-agent'], phone);
        relay(request, response, request.url);
        assert.ok(response.headersSent);
        coldHeadersAt = performance.now();
      } else if (request.url === mobile('b') || request.url === mobile('c')) {
        response.writeHead(200, { 'Content-Type': 'audio/flac' });
        response.flushHeaders();
        if (request.url === mobile('b')) response.write('fLaC');
      } else if (request.url === '/station.json') {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"mount":"/studio.ogg"}');
      } else if (request.url !== '/radio-sync') {
        // Leave manifest requests waiting for headers.
        response.writeHead(404).end();
      }
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const music = join(directory, 'music');
    await mkdir(music);
    preview = spawn(process.execPath, [fileURLToPath(new URL('../tools/preview.mjs', import.meta.url)), '--live'], {
      env: { ...process.env, PORT: '0', L8NITE_BASE_PATH: '', L8NITE_PROGRAM_DIR: directory,
        L8NITE_MUSIC_DIR: music, L8NITE_CONTROL_SOCKET: join(directory, 'control.sock'),
        L8NITE_PREVIEW_ORIGIN: 'http://127.0.0.1:' + upstream.address().port },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const lines = createInterface({ input: preview.stdout });
    try {
      for await (const line of lines) {
        if (line.startsWith('L8Nite TX preview listening at ')) {
          origin = line.split(' at ')[1];
          break;
        }
      }
    } finally {
      lines.close();
    }
    assert.ok(origin, 'preview exited before it started listening');
  });

  after(async () => {
    if (preview && preview.exitCode === null && preview.signalCode === null) {
      const closed = once(preview, 'close');
      preview.kill();
      await closed;
    }
    if (upstream?.listening) {
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  function get(path, timeoutMs) {
    return fetch(new URL(path, origin), { headers: { 'User-Agent': phone }, signal: AbortSignal.timeout(timeoutMs) });
  }

  it('decodes FLAC when the first phone starts a cold relay', async () => {
    const response = await get(mobile('a'), 14000);
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      while (length < 16384) {
        const { done, value } = await reader.read();
        assert.ok(!done);
        if (!length) assert.ok(performance.now() - coldHeadersAt > 5000, 'expected a cold first audio block');
        chunks.push(value);
        length += value.length;
      }
    } finally {
      await reader.cancel();
    }
    const decoded = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'flac', '-i', 'pipe:0',
      '-t', '0.1', '-f', 's16le', 'pipe:1'], { input: Buffer.concat(chunks) });
    assert.equal(decoded.status, 0, decoded.stderr?.toString());
    assert.equal(decoded.stdout.length, 4410 * 2 * 2);
  });

  it('cuts off a mobile stream that stalls after the first bytes', async () => {
    const response = await get(mobile('b'), 9000);
    const reader = response.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'fLaC');
    const started = performance.now();
    await assert.rejects(reader.read(), { name: 'TypeError' });
    assert.ok(performance.now() - started >= 4500);
  });

  it('bounds the wait for first audio even after early success headers', async () => {
    const started = performance.now();
    await assert.rejects(async () => (await get(mobile('c'), 15500)).arrayBuffer(), { name: 'TypeError' });
    assert.ok(performance.now() - started >= 11000);
  });

  it('keeps the five-second timeout for ordinary manifest requests', async () => {
    const settings = await get('/station.json', 5000);
    assert.equal(settings.status, 200);
    assert.deepEqual(await settings.json(), { mount: '/studio.ogg' });
    const started = performance.now();
    const response = await get('/radio-sync', 9000);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'Icecast is unavailable' });
    assert.ok(performance.now() - started >= 4500);
  });
});

test('paired and unpaired previews report monitor accounting at both stations', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-mirror-stats-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const song = join(dir, 'test.ogg');
  assert.equal(spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440', '-t', '20', '-c:a', 'flac', '-f', 'ogg', song]).status, 0);
  const credentialsPath = join(dir, 'operator.json');
  const password = 'preview-fixture-password';
  await saveCredentials(credentialsPath, await createCredentials('operator', password));
  const key = randomBytes(32).toString('hex');
  const verifier = join(dir, 'verifier');
  await writeFile(verifier, createHash('sha256').update(key).digest('hex'));
  const handler = createAdminHandler({ secure: false, credentialsPath, monitorVerifierPath: verifier, syncInput: song,
    getStatus: async () => ({ state: 'on-air' }) });
  const upstream = createServer(async (req, res) => {
    if (req.url === '/station.json') res.end('{"mount":"/studio.ogg"}');
    else if (req.url === '/radio-status') res.end('{"icestats":{"source":{"listenurl":"http://localhost/studio.ogg","title":"Fixture"}}}');
    else if (!await handler(req, res)) res.writeHead(404).end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const station = 'http://127.0.0.1:' + upstream.address().port;
  const credential = join(dir, 'monitor.json');
  await writeFile(credential, JSON.stringify({ origin: station, key }), { mode: 0o600 });

  async function login(origin) {
    const response = await fetch(origin + '/transmit/login', { method: 'POST', headers: { origin },
      body: new URLSearchParams({ username: 'operator', password }), redirect: 'manual' });
    assert.equal(response.status, 303);
    return response.headers.getSetCookie()[0].split(';')[0];
  }

  async function mirror(paired) {
    const work = join(dir, paired ? 'paired' : 'unpaired');
    await mkdir(work);
    const env = { ...process.env, PORT: '0', L8NITE_BASE_PATH: '', L8NITE_PREVIEW_ORIGIN: station,
      L8NITE_ADMIN_CREDENTIALS: credentialsPath, L8NITE_MUSIC_DIR: work, L8NITE_PROGRAM_DIR: work,
      L8NITE_CONTROL_SOCKET: join(work, 'absent.sock') };
    if (paired) env.L8NITE_PREVIEW_MONITOR_FILE = credential;
    else delete env.L8NITE_PREVIEW_MONITOR_FILE;
    const child = spawn(process.execPath, ['tools/preview.mjs', '--live'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    const done = once(child, 'close');
    t.after(async () => { child.kill(); await done; });
    const lines = createInterface({ input: child.stdout });
    try {
      for await (const line of lines) {
        if (line.startsWith('L8Nite TX preview listening at ')) return new URL(line.split(' at ')[1]).origin;
      }
    } finally { lines.close(); }
    throw new Error('Preview failed to start');
  }

  const preview = await mirror(true);
  const cookie = await login(preview);
  const stationCookie = await login(station);
  const page = await (await fetch(preview + '/transmit', { headers: { cookie } })).text();
  assert.match(page, /excluded from upstream public listener counts/);
  const unpaired = await mirror(false);
  const otherCookie = await login(unpaired);
  assert.match(await (await fetch(unpaired + '/transmit', { headers: { cookie: otherCookie } })).text(),
    /upstream station counts this as a public listen/);
  const monitor = '/transmit/monitor';
  let manifest;
  const deadline = Date.now() + 16000;
  do {
    const response = await fetch(preview + monitor, { headers: { cookie } });
    assert.equal(response.status, 200);
    manifest = await response.json();
    if (manifest.last < 0) await new Promise(resolve => setTimeout(resolve, 150));
  } while (manifest.last < 0 && Date.now() < deadline);
  assert.ok(manifest.last >= 0);
  const block = '/' + manifest.generation + '/' + manifest.last + '.flac';
  async function deliver(origin, path, headers) {
    const res = await fetch(origin + path + block, { headers });
    assert.equal(res.status, 200);
    return Buffer.from(await res.arrayBuffer());
  }
  const monitorAudio = await deliver(preview, monitor, { cookie, 'x-l8nite-session': 'a'.repeat(32) });
  const publicAudio = await deliver(preview, '/radio-sync', { 'x-l8nite-session': 'b'.repeat(32), 'x-l8nite-monitor': 'true' });
  assert.deepEqual(monitorAudio, publicAudio);
  assert.equal(publicAudio.subarray(0, 4).toString(), 'fLaC');
  async function stats(origin, cookie) {
    const res = await fetch(origin + '/transmit/telemetry', { headers: { cookie } });
    assert.equal(res.status, 200);
    return res.json();
  }
  async function waitForSample(origin, auth, listeners, monitors) {
    const end = Date.now() + 7500;
    let data;
    do {
      data = await stats(origin, auth);
      if (data.audience.knownCurrent === listeners && data.studioMonitors.length === monitors) return data;
      await new Promise(resolve => setTimeout(resolve, 200));
    } while (Date.now() < end);
    assert.fail(`Expected ${listeners} listeners and ${monitors} monitors, observed ${data.audience.knownCurrent} and ${data.studioMonitors.length}`);
  }
  for (const [origin, auth] of [[preview, cookie], [station, stationCookie]]) {
    const data = await waitForSample(origin, auth, 1, 1);
    assert.equal(data.audience.knownCurrent, 1);
    assert.equal(data.audience.totalSessions, 1);
    assert.equal(data.studioMonitors.length, 1);
    assert.equal(data.syncListeners.length, 1);
  }
  await deliver(unpaired, monitor, { cookie: otherCookie, 'x-l8nite-session': 'c'.repeat(32) });
  const local = await waitForSample(unpaired, otherCookie, 0, 1);
  assert.equal(local.audience.knownCurrent, 0);
  assert.equal(local.studioMonitors.length, 1);
  assert.equal((await waitForSample(station, stationCookie, 2, 1)).audience.totalSessions, 2);
  await rm(verifier);
  assert.equal((await fetch(preview + monitor, { headers: { cookie } })).status, 401);
});
