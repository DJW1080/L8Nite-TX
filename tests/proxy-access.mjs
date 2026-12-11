import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { createCredentials, saveCredentials } from '../admin/auth.mjs';
import { createAdminHandler, createAdminServer } from '../admin/server.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-access-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const credentialsPath = join(directory, 'preview.json');
  const password = 'fixture-password';
  await saveCredentials(credentialsPath, await createCredentials('fixture', password));
  return { directory, credentialsPath, password };
}

test('only the configured Unix listener accepts forwarded HTTPS and per-client login identity', async t => {
  const { directory, credentialsPath, password } = await fixture(t);
  const socketPath = join(directory, 'admin.sock');
  const handler = createAdminHandler({ credentialsPath, proxySocketPath: socketPath });
  const trusted = createAdminServer(handler);
  const direct = createAdminServer(handler);
  for (const server of [trusted, direct]) t.after(() => server.listening &&
    new Promise(resolve => server.close(resolve)));
  trusted.listen(socketPath);
  await once(trusted, 'listening');
  direct.listen(0, '127.0.0.1');
  await once(direct, 'listening');

  function login(transport, ip, value) {
    return new Promise((resolve, reject) => {
      const req = request({ ...transport, path: '/transmit/login', method: 'POST', agent: false, headers: {
        host: 'station.test', origin: 'https://station.test', 'x-forwarded-proto': 'https',
        'x-real-ip': ip, 'content-type': 'application/x-www-form-urlencoded',
      } }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end(new URLSearchParams({ username: 'fixture', password: value }).toString());
    });
  }
  assert.equal(await login({ host: '127.0.0.1', port: direct.address().port }, '192.0.2.1', password), 403);
  for (let i = 0; i < 8; i++) assert.equal(await login({ socketPath }, '192.0.2.1', 'short'), 401);
  assert.equal(await login({ socketPath }, '192.0.2.1', password), 429);
  assert.equal(await login({ socketPath }, '192.0.2.2', password), 303);
});

test('preview warns about broad verifier permissions and accepts the fixture account over localhost', async t => {
  const { credentialsPath, directory, password } = await fixture(t);
  await chmod(credentialsPath, 0o664);
  const child = spawn(process.execPath, ['tools/preview.mjs'], { env: {
    ...process.env, PORT: '0', L8NITE_BASE_PATH: '', L8NITE_ADMIN_CREDENTIALS: credentialsPath,
    L8NITE_MUSIC_DIR: directory, L8NITE_PROGRAM_DIR: directory, L8NITE_CONTROL_SOCKET: join(directory, 'control'),
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  let warning = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { warning += chunk; });
  const lines = createInterface({ input: child.stdout });
  let origin;
  for await (const line of lines) {
    if (line.startsWith('L8Nite TX preview listening at ')) {
      origin = new URL(line.split(' at ')[1]).origin;
      break;
    }
  }
  assert.ok(origin);
  const monitor = origin + '/transmit/monitor';
  assert.equal((await fetch(monitor, { method: 'HEAD' })).status, 401);
  const audioBlock = monitor + '/' + 'a'.repeat(24) + '/0.flac';
  assert.equal((await fetch(audioBlock, { method: 'HEAD' })).status, 401);
  const response = await fetch(origin + '/transmit/login', { method: 'POST', redirect: 'manual', headers: { origin },
    body: new URLSearchParams({ username: 'fixture', password }) });
  assert.equal(response.status, 303);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const authorised = await fetch(monitor, { method: 'HEAD', headers: { cookie } });
  assert.equal(authorised.status, 200);
  assert.match(authorised.headers.get('cache-control'), /no-store/);
  assert.match(warning, /permissions to 0600/);
});

test('viewer login unlocks balance and Neon themes without changing studio permissions', async t => {
  const { credentialsPath, password } = await fixture(t);
  const basePath = '/projects/test';
  const server = createAdminServer(createAdminHandler({ credentialsPath, basePath, secure: false,
    operations: { list: async () => ({ tracks: [] }), playlists: { list: async () => ({ playlists: [] }) } },
  }));
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const send = (path, method = 'GET', cookie = '', body) => fetch(origin + basePath + '/transmit' + path,
    { method, headers: { cookie, origin }, redirect: 'manual', body });
  const signIn = (username, password, theme = 'dark') => send('/login', 'POST', '', new URLSearchParams({ username, password, theme }));
  const session = response => response.headers.getSetCookie()[0].split(';')[0];

  const rejected = await signIn('l8nite', 'wrong!', 'neon');
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers.getSetCookie().length, 0);
  const viewer = await signIn('l8nite', 'l8nite');
  assert.equal(viewer.status, 303);
  assert.equal(viewer.headers.getSetCookie().length, 2);
  const [sessionHeader, unlock] = viewer.headers.getSetCookie();
  assert.match(sessionHeader, /Path=\/projects\/test\/transmit; HttpOnly/);
  assert.match(unlock, /l8nite-balance=1; Path=\/projects\/test\/;.*Max-Age=31536000/);
  const cookie = session(viewer);
  assert.match(await (await send('', 'GET', cookie)).text(), /data-studio-role="viewer"/);
  for (const method of ['GET', 'HEAD']) assert.equal((await send('/library', method, cookie)).status, 200);
  assert.equal((await send('/visitors', 'GET', cookie)).status, 403);
  for (const [route, method] of [
    ['/control', 'POST'], ['/account/password','POST'], ['/library/upload','POST'],
    ['/library/' + 'a'.repeat(64), 'DELETE'], ['/schedule','PUT'], ['/playlists','POST'],
    ['/playlists/activate','GET'], ['/playlists/activate','POST'], ['/playlists/repeat','POST'],
    ['/playlists/abcdef01-1234-1234-1234-123456789012', 'PUT'],
    ['/playlists/abcdef01-1234-1234-1234-123456789012', 'DELETE'],
    ...['POST','PUT','DELETE'].map(method => ['/microphone',method]),
  ]) assert.equal((await send(route, method, cookie)).status, 403, method + ' ' + route);
  const logout = await send('/logout', 'POST', cookie);
  assert.equal(logout.status, 303);
  assert.equal(logout.headers.getSetCookie().length, 1);
  assert.match(logout.headers.getSetCookie()[0], /l8nite-admin=;.*Max-Age=0/);
  assert.equal((await send('/library','GET',cookie)).status, 401);
  assert.equal((await send('/library','GET','l8nite-balance=1')).status, 401);
  const neon = await signIn('l8nite', 'l8nite', 'neon');
  assert.match(neon.headers.getSetCookie()[2], /^l8nite-bonus-themes=1; Path=\/projects\/test\/;.*Max-Age=31536000/);
  const neonLogout = await send('/logout', 'POST', session(neon));
  assert.deepEqual(neonLogout.headers.getSetCookie(), logout.headers.getSetCookie());
  assert.equal((await send('/library', 'GET', 'l8nite-bonus-themes=1')).status, 401);
  const admin = await signIn('fixture',password, 'neon');
  assert.equal(admin.status,303);
  assert.equal(admin.headers.getSetCookie().length, 1);
  assert.match(await (await send('','GET',session(admin))).text(), /data-studio-role="admin"/);
});

test('viewer verifications leave a slot for operator sign-in and password changes', async t => {
  const { credentialsPath, password } = await fixture(t);
  let entered = 0, ready, release;
  const occupied = new Promise(resolve => { ready = resolve; });
  const proceed = new Promise(resolve => { release = resolve; });
  const server = createAdminServer(createAdminHandler({ credentialsPath, secure: false,
    async verifyPassword(record, username, value) {
      if (username === 'l8nite') {
        if (++entered === 3) ready();
        await proceed;
        return value === 'l8nite';
      }
      return record.username === username && value === password;
    },
  }));
  t.after(() => { release(); server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const login = (username, value) => fetch(origin + '/transmit/login', { method: 'POST',
    headers: { origin }, body: new URLSearchParams({ username, password: value }), redirect: 'manual' });
  const viewers = Promise.all(Array.from({ length: 3 }, () => login('l8nite', 'l8nite')));
  try {
    await occupied;
    assert.equal((await login('l8nite', 'l8nite')).status, 429);
    const operator = await login('fixture', password);
    assert.equal(operator.status, 303);
    const changed = await fetch(origin + '/transmit/account/password', { method: 'POST', headers: {
      origin, cookie: operator.headers.getSetCookie()[0].split(';')[0], 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: password, newPassword: 'updated-test-password', confirmPassword: 'updated-test-password' }) });
    assert.equal(changed.status, 200);
  } finally { release(); }
  assert.deepEqual((await viewers).map(response => response.status), [303, 303, 303]);
  for (let i = 0; i < 5; i++) assert.equal((await login('l8nite', 'l8nite')).status, 303);
  const limited = await login('l8nite', 'l8nite');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) > 0);
  assert.equal(entered, 8);
});

test('visitor admission uses the ingress address and returns the storage retry interval', async t => {
  const { directory, credentialsPath } = await fixture(t);
  const socketPath = join(directory, 'ingress.sock');
  const addresses = [];
  const handler = createAdminHandler({ credentialsPath, secure: false, proxySocketPath: socketPath,
    visitors: { record(_id, _agent, address) { addresses.push(address); return 45; } } });
  const proxy = createAdminServer(handler), direct = createAdminServer(handler);
  for (const server of [proxy, direct]) t.after(() => new Promise(resolve => server.close(resolve)));
  proxy.listen(socketPath); await once(proxy, 'listening');
  direct.listen(0, '127.0.0.1'); await once(direct, 'listening');
  for (const route of [{ socketPath }, { host: '127.0.0.1', port: direct.address().port }]) {
    await new Promise((resolve, reject) => {
      const req = request({ ...route, path: '/radio-visit', method: 'POST', agent: false,
        headers: { host: 'station.test', origin: 'http://station.test', 'x-real-ip': '192.0.2.8' } }, res => {
        res.resume();
        res.once('end', () => resolve([res.statusCode, res.headers['retry-after']]));
      });
      req.once('error', reject); req.end();
    }).then(reply => assert.deepEqual(reply, [429, '45']));
  }
  assert.deepEqual(addresses, ['192.0.2.8', '127.0.0.1']);
});

test('a registered local feed check delivers audio without adding a listener', async t => {
  const { directory, credentialsPath } = await fixture(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { randomBytes, createHash } = await import('node:crypto');
  const proxyDir = join(directory, 'proxy');
  await mkdir(proxyDir);
  const socketPath = join(proxyDir, 'http.sock');
  const server = createAdminServer(createAdminHandler({ credentialsPath, proxySocketPath: socketPath,
    secure: true, syncInput: new URL('../samples/night-bus.mp3', import.meta.url).pathname,
    getStatus: async () => ({ state: 'on-air' }) }));
  server.listen(socketPath); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  function send(path, { headers = {}, method = 'GET', body } = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, path, method, agent: false,
        headers: { host: 'station.test', origin: 'https://station.test', 'x-forwarded-proto': 'https', 'x-real-ip': '127.0.0.1', ...headers } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.once('error', reject); req.end(body);
    });
  }
  const signed = await send('/transmit/login', { method: 'POST', headers: { 'content-type':'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username:'l8nite', password:'l8nite' }).toString() });
  assert.equal(signed.status, 303);
  const cookie = signed.headers['set-cookie'][0].split(';')[0];
  const ticket = randomBytes(16).toString('hex');
  await writeFile(join(directory, 'feed-check-' + createHash('sha256').update(ticket).digest('hex')), '', { mode: 0o600 });
  let manifest;
  for (let i = 0; i < 100; i++) {
    manifest = JSON.parse((await send('/radio-sync')).body);
    if (manifest.last >= 0) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(manifest.last >= 0);
  const block = '/radio-sync/' + manifest.generation + '/' + manifest.last + '.flac';
  const audio = await send(block, { headers: { 'x-l8nite-feed-check': ticket } });
  assert.equal(audio.status, 200);
  assert.equal(audio.body.toString('ascii', 0, 4), 'fLaC');
  const report = async () => JSON.parse((await send('/transmit/telemetry', { headers: { cookie } })).body).audience;
  const clean = await report();
  assert.deepEqual([clean.current, clean.totalSessions, clean.healthCheck, clean.unattributed], [0, 0, true, false]);
  await send(block, { headers: { 'user-agent':'L8Nite-TX-deploy/1' } });
  await new Promise(resolve => setTimeout(resolve, 5100));
  assert.equal((await report()).unattributed, true, 'ordinary delivery retains its audience classification');
});
