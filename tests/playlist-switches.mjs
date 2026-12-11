import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createCredentials } from '../admin/auth.mjs';
import { createCommitQueue } from '../admin/operation-queue.mjs';
import { createPlaylists } from '../admin/playlists.mjs';
import { createAdminHandler } from '../admin/server.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-switch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const libraryPath = join(directory, 'music');
  await mkdir(libraryPath);
  const playlistId = randomUUID();
  const track = { id: '1'.repeat(64), name: 'test.mp3' };
  await writeFile(join(directory, 'saved.json'), JSON.stringify([{ id: playlistId, name: 'Fixture mix', tracks: [track] }]));
  const dispatched = [];
  let selection = { id: '', revision: '', repeat: true };
  let enabled = false;
  let release, entered;
  const gate = new Promise(r => { release = r; });
  const preparing = new Promise(r => { entered = r; });
  const make = () => createPlaylists({
    directory, libraryPath, listTracks: async () => ({ tracks: [track] }), commit: createCommitQueue(),
    recordings: { identify: async () => '2'.repeat(64), prune: async () => {},
      pin: async () => { entered(); await gate; return join(libraryPath, track.name); } },
    command: async name => {
      if (name === 'tx.selection') return JSON.stringify(selection);
      if (name === 'tx.status') return enabled ? 'rotation' : 'stopped';
      dispatched.push(name);
      if (name === 'tx.playlist') selection = JSON.parse(await readFile(join(directory, 'active.json')));
      if (name === 'tx.start') enabled = true;
      return 'ok';
    },
  });
  return { directory, playlistId, dispatched, make, release, preparing };
}

async function settled(api, id) {
  for (let i = 0; i < 250; i++) {
    const rec = await api.get(id);
    if (rec.state !== 'pending') return rec;
    await delay(10);
  }
  assert.fail('Switch did not settle');
}

test('persistent switch receipts deduplicate concurrent and repeated submissions and fence stale requests', async t => {
  const { make, playlistId, release, preparing, dispatched, directory } = await fixture(t);
  const api = make().switches;
  const input = { playlistId, operationId: randomUUID(), previousId: null };
  assert.equal(await api.get(), null);
  const replies = await Promise.all([api.start(input), api.start(input)]);
  await preparing;
  assert.deepEqual(replies.map(r => r.state), ['pending', 'pending']);
  try {
    assert.equal((await api.get(input.operationId)).state, 'pending');
    await assert.rejects(api.start({ ...input, playlistId: null }), { status: 409 });
    await assert.rejects(api.start({ ...input, operationId: randomUUID(), previousId: input.operationId }), { status: 409 });
  } finally { release(); }
  const done = await settled(api, input.operationId);
  assert.equal(done.state, 'confirmed');
  assert.deepEqual(await make().switches.start(input), done);
  assert.deepEqual(dispatched, ['tx.playlist', 'tx.start']);
  // A process stopped after the transmitter acted but before saving the final receipt.
  const receipt = join(directory, 'switches.json');
  await writeFile(receipt, JSON.stringify([{ ...done, state: 'pending' }]));
  assert.equal((await make().switches.get()).state, 'confirmed');
  assert.deepEqual(dispatched, ['tx.playlist', 'tx.start']);
  const interrupted = { ...done, id: randomUUID(), state: 'pending' };
  await writeFile(receipt, JSON.stringify([interrupted]));
  assert.equal((await make().switches.get()).state, 'unconfirmed');
  await assert.rejects(make().switches.start(input), { status: 409 });
  assert.deepEqual(dispatched, ['tx.playlist', 'tx.start']);
  const missing = { ...input, operationId: randomUUID(), previousId: interrupted.id, playlistId: randomUUID() };
  const fresh = make().switches;
  await fresh.start(missing);
  const failed = await settled(fresh, missing.operationId);
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /no longer exists/);
  assert.deepEqual(await fresh.start(missing), failed);
  assert.deepEqual(dispatched, ['tx.playlist', 'tx.start']);
});

const playwright = await import(process.env.L8NITE_PLAYWRIGHT || 'playwright').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && !process.env.L8NITE_PLAYWRIGHT) return null;
  throw error;
});
test('operator can reload and retry after both HTTP deadlines, with one transmission', {
  skip: playwright ? false : 'requires Playwright and Chrome', timeout: 60000,
}, async t => {
  const { directory, make, playlistId, preparing, release, dispatched } = await fixture(t);
  const credentialsPath = join(directory, 'login.json');
  const password = randomUUID();
  await writeFile(credentialsPath, JSON.stringify(await createCredentials('operator', password)));
  const handler = createAdminHandler({ credentialsPath, secure: false, programDirectory: directory,
    operations: { playlists: make(), status: async () => ({}), list: async () => ({ tracks: [] }) },
    getStatus: async () => ({ icestats: {} }) });
  const assets = new URL('../public/assets/', import.meta.url);
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (/^\/assets\/[\w-]+\.(js|css)$/.test(path)) {
      res.writeHead(200, { 'Content-Type': path.endsWith('.js') ? 'text/javascript' : 'text/css' });
      res.end(await readFile(new URL(path.slice(8), assets)));
    } else if (!await handler(req, res)) res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await playwright.chromium.launch({ channel: 'chrome', args: ['--mute-audio'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.request.post(origin + '/transmit/login', { headers: { origin }, form: { username: 'operator', password } });
  await page.goto(origin + '/transmit#playlist');
  const button = page.getByRole('button', { name: 'Broadcast Fixture mix' });
  const url = origin + '/transmit/playlists/activate';
  const reply = page.waitForResponse(r => r.url() === url && r.request().method() === 'POST');
  await button.click();
  const accepted = await reply;
  assert.equal(accepted.status(), 202);
  const input = accepted.request().postDataJSON();
  const status = page.locator('[data-playlist-switch-status]');
  await preparing;
  try {
    await delay(12500);
    await page.reload();
    await status.filter({ hasText: /Waiting for the transmitter/ }).waitFor();
    assert.equal(await button.isDisabled(), true);
    const retry = await page.request.post(url, { headers: { origin }, data: input });
    assert.equal(retry.status(), 202);
    assert.deepEqual(dispatched, []);
  } finally { release(); }
  await status.filter({ hasText: /Transmitter enabled/ }).waitFor();
  const again = await page.request.post(url, { headers: { origin }, data: input });
  assert.equal(again.status(), 200);
  assert.equal((await again.json()).operation.state, 'confirmed');
  assert.deepEqual(dispatched, ['tx.playlist', 'tx.start']);
  const rotation = await page.request.post(url, { headers: { origin }, data: { operationId: randomUUID(),
    previousId: input.operationId, playlistId: null } });
  assert.equal(rotation.status(), 202);
  const rotationId = (await rotation.json()).operation.id;
  await page.waitForFunction(async id => (await (await fetch('/transmit/playlists/activate?id='+id)).json()).operation.state === 'confirmed', rotationId);
  assert.deepEqual(dispatched, ['tx.playlist', 'tx.start', 'tx.playlist']);
  assert.equal((await page.request.post(url, { headers: { origin }, data: { playlistId } })).status(), 400);

  // Drop the reply after the server accepts a new switch. Only status reads should follow it.
  await page.reload();
  await page.route(url, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fetch();
    await route.abort();
  });
  await button.click();
  await status.filter({ hasText: /Transmitter enabled/ }).waitFor();
  assert.deepEqual(dispatched, ['tx.playlist', 'tx.start', 'tx.playlist', 'tx.playlist', 'tx.start']);
});
