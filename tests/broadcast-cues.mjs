import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBroadcastSync } from '../admin/broadcast-sync.mjs';
import { createBroadcastCues, firstFlacSample } from '../admin/broadcast-cues.mjs';

test('a cold Icecast join uses the first decoded FLAC packet, including two changes within one block', async t => {
  const result = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'anoisesrc=r=44100:seed=94', '-t', '10', '-c:a', 'flac', '-sample_fmt', 's16', '-f', 'ogg', 'pipe:1'],
    { maxBuffer: 2 ** 21 });
  assert.equal(result.status, 0, result.stderr?.toString());
  const ogg = result.stdout;
  const pages = [];
  for (let i = 0; i < ogg.length;) {
    assert.equal(ogg.toString('ascii', i, i + 4), 'OggS');
    const lacing = ogg.subarray(i + 27, i + 27 + ogg[i + 26]);
    const end = i + 27 + lacing.length + lacing.reduce((total, byte) => total + byte, 0);
    pages.push(ogg.subarray(i, end));
    i = end;
  }
  const cut = Math.floor(pages.length / 2);
  assert.ok(cut > 2);
  const origin = Number(pages[cut - 1].readBigInt64LE(6));
  const server = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/ogg' });
    // A real Icecast receiver gets the mapping and comment headers, then
    // starts at a complete page near the live end of the logical stream.
    response.write(Buffer.concat([...pages.slice(0, 2), ...pages.slice(cut)]));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const path = '/var/lib/l8nite-tx/playlists/playout/private-digest/private-name.flac';
  const artworkUrl = '/l8nite-tx/radio-artwork/' + 'a'.repeat(64) + '.jpg';
  const zero = 882;
  const raw = { session: 42, zero, cues: [
    { sample: zero + origin + 5019, title: null, artist: null, path: null, duration: null },
    { sample: zero + origin + 2023, title: 'Second', artist: 'Band', path, duration: 3.1 },
    { sample: zero + origin - 37021, title: 'DJ - First', artist: null, path: null, duration: null },
  ] };
  const serve = createBroadcastSync('http://127.0.0.1:' + server.address().port + '/studio.ogg', {
    readCues: async () => raw,
    artworkFor: async file => { assert.equal(file, path); return artworkUrl; },
  });
  function get(route) {
    let data;
    serve({ method: 'GET', headers: {} }, { setHeader() {}, writeHead() { return this; }, end(body) { data = JSON.parse(body); } }, route);
    return data;
  }
  let info;
  const deadline = performance.now() + 7000;
  do { info = get('/radio-sync'); if (info.tracks?.[1]?.artworkUrl) break; await delay(40); } while (performance.now() < deadline);
  assert.deepEqual(info.tracks, [
    { startSample: -37021, title: 'First', artist: 'DJ', duration: null, artworkUrl: null },
    { startSample: 2023, title: 'Second', artist: 'Band', duration: 3.1, artworkUrl },
    { startSample: 5019, title: null, artist: null, duration: null, artworkUrl: null },
  ]);
  assert.ok(!JSON.stringify(info).includes('private'));
  const mobile = get('/radio-sync/mobile-' + 'a'.repeat(32) + '.json');
  assert.deepEqual(mobile.tracks, info.tracks);
  assert.equal(mobile.epoch, info.epoch);
  assert.equal(mobile.generation, info.generation);
});

test('the decoder discards a replacement encoder session and handles short constant FLAC frames', async () => {
  const header = Buffer.from('fff85918006b0189810189817616', 'hex');
  assert.equal(firstFlacSample(header), 0);
  // A three-byte frame number, including a 6-bit continuation with value zero.
  assert.equal(firstFlacSample(Buffer.from('fff85918e180810000', 'hex')), 4097 * 4608);
  assert.equal(firstFlacSample(Buffer.from('fff95918e180810000', 'hex')), 4097);
  assert.equal(firstFlacSample(Buffer.from('fff85918e17f810000', 'hex')), null);
  let session = 1;
  let changed = 0;
  const journal = createBroadcastCues(async () => ({ session, zero: 1, cues: [
    { sample: 1, title: 'Session ' + session, path: null },
  ] }), undefined, () => { changed++; });
  journal.anchor(0);
  await journal.refresh();
  session++;
  await journal.refresh();
  assert.equal(changed, 1);
  assert.equal(journal.window(0, 0)[0].title, 'Session 1');
});
