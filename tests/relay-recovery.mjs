import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCredentials } from '../admin/auth.mjs';
import { createPlaylistScheduler } from '../admin/playlist-scheduler.mjs';
import { createAdminHandler, createAdminServer } from '../admin/server.mjs';

async function listen(t, handler) {
  const server = createAdminServer(handler);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return path => fetch(new URL(path, 'http://127.0.0.1:' + server.address().port));
}

async function until(check, message) {
  const deadline = performance.now() + 10000;
  do {
    const value = await check();
    if (value) return value;
    await delay(50);
  } while (performance.now() < deadline);
  assert.fail(message);
}

test('relay setup failures isolate playback, release scratch space and recover after backoff', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-relay-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const credentialsPath = join(directory, 'admin-login.json');
  await writeFile(credentialsPath, JSON.stringify(await createCredentials('operator', 'test-fixture-password')));
  const input = join(directory, 'studio.ogg');
  const encoded = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440', '-t', '3', '-c:a', 'flac', '-f', 'ogg', input]);
  assert.equal(encoded.status, 0, encoded.error?.message ?? encoded.stderr?.toString());

  const get = await listen(t, createAdminHandler({ credentialsPath, secure: false, syncInput: input }));
  const scratch = join(directory, 'scratch');
  const previousTmp = process.env.TMPDIR;
  const previousPath = process.env.PATH;
  t.after(() => {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    process.env.PATH = previousPath;
  });
  // The missing parent makes the real temporary-directory allocator fail.
  process.env.TMPDIR = scratch;
  const mobile = '/radio-sync/mobile-' + 'f'.repeat(32) + '.flac';
  async function unavailable(path) {
    const response = await get(path);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '2');
    await response.text();
  }
  await unavailable('/radio-sync');
  await mkdir(scratch);
  await unavailable(mobile);
  assert.deepEqual(await readdir(scratch), [], 'mobile shares the manifest retry delay');

  const studio = await get('/transmit');
  assert.equal(studio.status, 200);
  assert.match(await studio.text(), /<form/);
  const at = Date.parse('2026-12-10T12:00:00Z');
  const entries = [{ start: '12:00', title: 'Noon', playlistId: 'noon' }];
  const starts = [];
  const scheduler = createPlaylistScheduler({ directory, now: () => at,
    schedule: { get: async () => ({ entries, timeZone: 'UTC' }) },
    playlists: { withScheduledPlayout: run => run(async ({ playlistId }) => {
      starts.push(playlistId);
      return { confirmed: true, message: 'Started.' };
    }) },
  });
  await scheduler.tick(at);
  assert.deepEqual(starts, ['noon']);
  assert.equal((await scheduler.status()).state, 'started');

  // After allocation succeeds, a missing decoder must release its new directory.
  await delay(2050);
  process.env.PATH = scratch;
  await unavailable(mobile);
  process.env.PATH = previousPath;
  await unavailable('/radio-sync');
  await until(async () => (await readdir(scratch)).length === 0, 'failed decoder left scratch files');

  await delay(2050);
  const manifest = await until(async () => {
    const response = await get('/radio-sync');
    assert.equal(response.status, 200);
    const data = await response.json();
    return data.last >= 0 && data;
  }, 'the recovered relay produced no complete audio');
  const block = await get('/radio-sync/' + manifest.generation + '/' + manifest.first + '.flac');
  assert.equal(block.status, 200);
  const decoded = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', 'pipe:0', '-f', 's16le', 'pipe:1'],
    { input: Buffer.from(await block.arrayBuffer()) });
  assert.equal(decoded.status, 0, decoded.stderr?.toString());
  assert.equal(decoded.stdout.length, 44100 * 2 * 2);
  await until(async () => (await readdir(scratch)).length === 0, 'finished decoder left scratch files');
});

test('unexpected HTTP failures finish the request and leave the server available', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const get = await listen(t, async (request, response) => {
    if (request.url === '/missing') return false;
    if (request.url === '/streaming') response.write('Audio');
    throw new Error('fixture failure');
  });
  const failure = await get('/failure');
  assert.equal(failure.status, 500);
  assert.doesNotMatch(await failure.text(), /fixture failure/);
  await assert.rejects(async () => (await get('/streaming')).arrayBuffer());
  assert.equal(log.mock.callCount(), 2);
  const missing = await get('/missing');
  assert.equal(missing.status, 404);
  await missing.text();
});
