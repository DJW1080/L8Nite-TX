import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCredentials, saveCredentials } from '../admin/auth.mjs';
import { createBroadcastCues, trackMetadata } from '../admin/broadcast-cues.mjs';
import { createOperations } from '../admin/operations.mjs';
import { createPlayHistory } from '../admin/play-history.mjs';
import { createAdminHandler, createAdminServer } from '../admin/server.mjs';
import { trackAtSample } from '../public/assets/broadcast-sync.js';

async function directoryFor(t) {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-display-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function station(t, dir, operations) {
  const credentialsPath = join(dir, 'account.json');
  const server = createAdminServer(createAdminHandler({
    credentialsPath, secure: false, operations, programDirectory: dir, settingsPath: join(dir, 'station.json'),
    getStatus: async () => ({ state: 'on-air', title: null }),
  }));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

test('missing artwork retries on the same audible cue, with capped backoff and one lookup in flight', async () => {
  let now = 0, calls = 0, complete;
  const url = '/radio-artwork/' + 'a'.repeat(64) + '.jpg';
  const cue = { sample: 0, path: '/music/show.flac', title: 'Show' };
  const read = async () => ({ session: 1, zero: 0, cues: [cue] });
  const covers = async () => {
    calls++;
    if (calls === 1) throw Error('temporary extraction failure');
    if (calls < 9) return null;
    return new Promise(resolve => { complete = resolve; });
  };
  const journal = createBroadcastCues(read, covers, undefined, () => now);
  journal.anchor(0);
  await journal.refresh();
  for (const interval of [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]) {
    const before = calls;
    now += interval - 1;
    await journal.refresh();
    assert.equal(calls, before);
    now++;
    await journal.refresh();
    assert.equal(calls, before + 1);
  }
  cue.duration = 240;
  now += 60000;
  await journal.refresh();
  assert.equal(calls, 9);
  complete(url);
  await delay(0);
  await journal.refresh();
  assert.deepEqual(journal.window(0, 3), [
    { startSample: 0, title: 'Show', artist: null, duration: 240, artworkUrl: url },
  ]);
  assert.equal(calls, 9);
});

test('a delayed artwork reply for a replaced cue cannot overwrite its new cover', async () => {
  let release;
  const cue = { sample: 0, path: '/music/first.flac' };
  const journal = createBroadcastCues(async () => ({ session: 1, zero: 0, cues: [cue] }),
    path => path.endsWith('first.flac') ? new Promise(resolve => { release = resolve; }) : '/new.jpg');
  journal.anchor(0);
  await journal.refresh();
  cue.path = '/music/second.flac';
  await journal.refresh();
  release('/old.jpg');
  await delay(0);
  assert.equal(journal.window(0, 0)[0].artworkUrl, '/new.jpg');
});

test('an untagged recording has the same public name in idle, audible and recent track views', async t => {
  const dir = await directoryFor(t);
  const path = join(dir, 'private-library', 'Northbound - Night Drive.flac');
  const value = { path, title: '  ', artist: null, elapsed: 2, duration: 120 };
  const socket = createServer(conn => conn.once('data', bytes => {
    assert.equal(bytes.toString(), 'tx.now\n');
    conn.end(JSON.stringify(value) + '\nEND\n');
  }));
  const socketPath = join(dir, 'fixture.sock');
  socket.listen(socketPath);
  await once(socket, 'listening');
  t.after(() => new Promise(resolve => socket.close(resolve)));
  const ops = createOperations({ libraryPath: join(dir, 'music'), controlSocket: socketPath });
  const raw = { session: 1700000000, zero: 0, cues: [{ sample: 0, ...value }] };
  const journal = createBroadcastCues(async () => raw);
  journal.anchor(0);
  await journal.refresh();
  const recent = createPlayHistory({ directory: dir });
  await recent.observeJournal({ ...raw, closedAt: raw.session + 120 });
  const origin = await station(t, dir, { trackTiming: ops.trackTiming });
  const idle = await (await fetch(origin + '/radio-now-playing')).json();
  const audible = trackAtSample(journal.window(0, 2), 44100).track;
  const { recentlyPlayed: [ended] } = await (await fetch(origin + '/radio-program')).json();
  for (const view of [idle, audible, ended]) {
    assert.equal(view.title, 'Night Drive');
    assert.equal(view.artist, 'Northbound');
    assert.doesNotMatch(JSON.stringify(view), /private-library|\.flac|fixture\.sock/);
    assert.equal(Object.hasOwn(view, 'path'), false);
  }
  assert.deepEqual(trackMetadata(null, null, 'C:\\Music\\Echo.wav'), { title: 'Echo', artist: null });
  assert.deepEqual(trackMetadata(' Tagged ', 'Artist', path), { title: 'Tagged', artist: 'Artist' });
  assert.deepEqual(trackMetadata(null, null, null), { title: null, artist: null });
});

test('studio elapsed time includes delayed artwork and other status reads and stops at track duration', async t => {
  const dir = await directoryFor(t);
  const password = 'local-fixture-password';
  await saveCredentials(join(dir, 'account.json'), await createCredentials('fixture', password));
  let sampledAt, elapsed = 20;
  const operations = {
    trackTiming: async () => {
      sampledAt = Date.now();
      return { title: 'Night Drive', path: '/music/show.flac', elapsed, duration: 35 };
    },
    status: async () => { await delay(100); return { transmitter: 'enabled' }; },
    artwork: { forTrack: async () => { await delay(150); return '/radio-artwork/' + 'b'.repeat(64) + '.jpg'; } },
  };
  const origin = await station(t, dir, operations);
  const login = await fetch(origin + '/transmit/login', { method: 'POST', headers: { origin },
    body: new URLSearchParams({ username: 'fixture', password }), redirect: 'manual' });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const status = async () => {
    const reply = await fetch(origin + '/transmit/status', { headers: { cookie } });
    assert.equal(reply.status, 200);
    return reply.json();
  };
  const report = await status();
  assert.ok(report.trackTiming.elapsed >= 20.22, 'includes time spent waiting for both reads');
  assert.ok(Math.abs(report.trackTiming.elapsed - elapsed - (report.clock.unixMs - sampledAt) / 1000) < 0.04);
  elapsed = 34.99;
  assert.deepEqual((await status()).trackTiming, { elapsed: 35, duration: 35 });
});
