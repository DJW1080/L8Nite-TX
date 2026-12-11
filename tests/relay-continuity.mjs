import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createBroadcastSync } from '../admin/broadcast-sync.mjs';

function ffmpeg(args) {
  const result = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', ...args], { maxBuffer: 4 * 1024 * 1024 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr?.toString());
  return result.stdout;
}

test('live relay keeps a single timeline and every sample across the ninth-second cut', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-continuity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, 'studio.ogg');
  ffmpeg(['-f', 'lavfi', '-i', 'anoisesrc=r=44100:seed=371', '-t', '14.5', '-ac', '2',
    '-c:a', 'flac', '-sample_fmt', 's16', '-f', 'ogg', input]);
  const serve = createBroadcastSync(input, { maxMobile: 2, maxMobilePerAddress: 1 });

  function get(path, query = '') {
    let data;
    const response = {
      setHeader() {},
      writeHead(status) { assert.equal(status, 200); return this; },
      end(body) { data = body; },
    };
    assert.ok(serve({ method: 'GET', url: path + query }, response, path, { probe: true }));
    return data;
  }

  const mobileBytes = [];
  const mobile = Object.assign(new EventEmitter(), {
    setHeader() {},
    writeHead(status, headers) {
      assert.equal(status, 200);
      assert.equal(headers['Content-Type'], 'audio/flac');
    },
    flushHeaders() {},
    write(bytes) { mobileBytes.push(bytes); },
    destroy() { this.destroyed = true; this.emit('close'); },
  });
  const mobileId = 'abc1'.repeat(8);
  serve({ method: 'GET', headers: { 'user-agent': 'test mobile' } }, mobile,
    '/radio-sync/mobile-' + mobileId + '.flac', { address: 'fixture-a' });

  const deadline = performance.now() + 20000;
  let timeline;
  let manifest;
  do {
    manifest = JSON.parse(get('/radio-sync'));
    if (manifest.last >= 0) {
      timeline ??= manifest;
      assert.equal(manifest.generation, timeline.generation, 'a contiguous input must keep its timeline');
      assert.equal(manifest.epoch, timeline.epoch);
    }
    if (manifest.last >= 12) break;
    await delay(80);
  } while (performance.now() < deadline);
  assert.ok(manifest.last >= 12, 'expected thirteen complete one-second blocks');
  const blocks = Array.from({ length: 13 }, (_, seq) =>
    get('/radio-sync/' + manifest.generation + '/' + seq + '.flac'));

  const anchor = (id, query) => JSON.parse(get('/radio-sync/mobile-' + id + '.json', query));
  assert.equal(anchor(mobileId).mediaEpoch, timeline.epoch);
  const lateBytes = [];
  const lateId = '2345'.repeat(8);
  const late = Object.assign(new EventEmitter(), {
    setHeader() {}, writeHead() {}, flushHeaders() {}, write(bytes) { lateBytes.push(bytes); },
  });
  const lateRoute = '/radio-sync/mobile-' + lateId + '.flac';
  const rejected = { setHeader() {}, writeHead(status) { assert.equal(status, 503); return this; }, end() {} };
  serve({ method: 'GET', headers: {} }, rejected, lateRoute, { address: 'fixture-a' });
  serve({ method: 'GET', headers: {} }, late, lateRoute, { address: 'fixture-b' });
  const lateClock = anchor(lateId);
  const firstLateSeq = (lateClock.mediaEpoch - timeline.epoch) / 1000;
  assert.ok(Number.isInteger(firstLateSeq) && firstLateSeq > 0);
  assert.ok(Math.abs(lateClock.serverMs - lateClock.mediaEpoch) < 1100);
  // Both slots are occupied. Replacing one cannot evict the other listener.
  serve({ method: 'GET', headers: {} }, rejected, '/radio-sync/mobile-' + 'e'.repeat(32) + '.flac', { address: 'fixture-c' });
  let retired = false;
  late.destroy = () => { retired = true; };
  const replacement = Object.assign(new EventEmitter(), {setHeader() {}, writeHead() {}, flushHeaders() {}, write() {}});
  const query = '?connection=' + 'f'.repeat(32);
  serve({ method: 'GET', headers: {}, url: lateRoute + query }, replacement, lateRoute, { address: 'fixture-c' });
  assert.equal(retired, true);
  late.emit('close');
  assert.equal(anchor(lateId).mediaEpoch, null, 'retired requests cannot read the replacement clock');
  assert.ok(anchor(lateId, query).mediaEpoch);
  assert.ok(serve.audience().ids.includes(lateId));
  replacement.emit('close');
  assert.equal(anchor(lateId).mediaEpoch, null);
  assert.ok(serve.audience().ids.includes(mobileId));
  mobile.destroy();
  assert.ok(!serve.audience().ids.includes(mobileId));
  const monitorId = 'f'.repeat(32);
  const studio = Object.assign(new EventEmitter(), {
    setHeader() {}, writeHead(status, headers) {
      assert.equal(status, 200); assert.equal(headers['Cache-Control'], 'private, no-store'); return this;
    }, end() { this.emit('finish'); },
  });
  serve({ method: 'GET', headers: { 'x-l8nite-session': monitorId } }, studio,
    '/radio-sync/' + manifest.generation + '/12.flac', { monitor: true });
  assert.ok(!serve.audience().ids.includes(monitorId));
  assert.equal(serve.audience().monitorRows.length, 1);
  const check = Object.assign(new EventEmitter(), {
    setHeader() {}, writeHead() { return this; }, end() { this.emit('finish'); },
    flushHeaders() {}, write() {},
  });
  const checkId = 'd'.repeat(32);
  serve({ method: 'GET', headers: {} }, check, '/radio-sync/' + manifest.generation + '/12.flac', { probe: true });
  serve({ method: 'GET', headers: {} }, check, '/radio-sync/mobile-' + checkId + '.flac', { probe: true });
  const measured = serve.audience();
  assert.equal(measured.healthCheck, true);
  assert.equal(measured.unattributed, false);
  assert.equal(measured.ids.includes(checkId), false);
  check.emit('close');
  const mobileFile = join(directory, 'background.flac');
  await writeFile(mobileFile, Buffer.concat(mobileBytes));
  const decodedMobile = ffmpeg(['-i', mobileFile, '-f', 's16le', '-ac', '2', 'pipe:1']);
  assert.ok(decodedMobile.length >= 10 * 44100 * 4, 'native stream delivers continuous decodable stereo audio');

  const pcm = ['-f', 's16le', '-ac', '2', '-ar', '44100', 'pipe:1'];
  const reference = ffmpeg(['-i', input, '-t', '13', ...pcm]);
  const bytesPerSecond = 44100 * 2 * 2;
  assert.ok(decodedMobile.equals(reference.subarray(0, decodedMobile.length)), 'mobile FLAC must preserve every stereo sample');
  await writeFile(mobileFile, Buffer.concat(lateBytes));
  const decodedLate = ffmpeg(['-i', mobileFile, ...pcm]);
  assert.ok(decodedLate.equals(reference.subarray(firstLateSeq * bytesPerSecond,
    firstLateSeq * bytesPerSecond + decodedLate.length)), 'late listener clock must identify its actual PCM samples');
  const filename = join(directory, 'block.flac');
  for (const [seq, bytes] of blocks.entries()) {
    await writeFile(filename, bytes);
    const decoded = ffmpeg(['-i', filename, ...pcm]);
    const expected = reference.subarray(seq * bytesPerSecond, (seq + 1) * bytesPerSecond);
    assert.equal(decoded.length, bytesPerSecond);
    assert.ok(decoded.equals(expected), 'block ' + seq + ' must match the uninterrupted broadcast');
  }
});

test('a late consecutive FLAC block retires the old phone and anchors its replacement to desktop playout', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-late-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.ogg');
  ffmpeg(['-f', 'lavfi', '-i', 'anoisesrc=r=44100:seed=372', '-t', '17', '-ac', '2',
    '-c:a', 'flac', '-sample_fmt', 's16', '-f', 'ogg', input]);
  let offset = 0;
  const clock = () => performance.timeOrigin + performance.now() + offset;
  const serve = createBroadcastSync(input, { clock });
  const route = '/radio-sync/mobile-' + 'a'.repeat(32);
  const q1 = '?connection=' + '1'.repeat(32), q2 = '?connection=' + '2'.repeat(32);
  function read(path, query = '') {
    let data;
    const res = { setHeader() {}, writeHead(code) { assert.equal(code, 200); return this; }, end(value) { data = value; } };
    serve({ method: 'GET', headers: {}, url: path + query }, res, path, { probe: true });
    return data;
  }
  function connect(query) {
    const res = Object.assign(new EventEmitter(), {
      parts: [], setHeader() {}, writeHead(code) { assert.equal(code, 200); }, flushHeaders() {},
      write(bytes) { this.parts.push(bytes); }, destroy() { this.destroyed = true; this.emit('close'); },
    });
    serve({ method: 'GET', headers: {}, url: route + '.flac' + query }, res, route + '.flac', { probe: true });
    return res;
  }
  const manifest = () => JSON.parse(read('/radio-sync'));
  const timing = q => JSON.parse(read(route + '.json', q));
  async function until(check) {
    const deadline = performance.now() + 10000;
    while (!check()) { assert.ok(performance.now() < deadline, 'relay deadline exceeded'); await delay(30); }
  }
  const old = connect(q1);
  await until(() => old.parts.length > 1);
  const before = manifest(), delivered = old.parts.length;
  offset += 6500;
  await until(() => old.destroyed);
  const reset = manifest();
  assert.equal(reset.first, before.last + 1, 'the reset was caused by a late consecutive block');
  assert.notEqual(reset.generation, before.generation);
  assert.equal(old.parts.length, delivered);
  assert.equal(timing(q1).mediaEpoch, null);
  const phone = connect(q2);
  assert.equal(timing(q2).mediaEpoch, null);
  assert.equal(phone.parts.length, 0);
  await delay(300);
  assert.equal(phone.parts.length, 0, 'the new phone must wait for the new generation deadline');
  await until(() => phone.parts.length > 1);
  const joined = timing(q2);
  const seq = Math.round((joined.mediaEpoch - reset.epoch) / 1000);
  assert.equal(joined.generation, reset.generation);
  assert.ok(seq >= reset.first && joined.mediaEpoch <= joined.serverMs);
  const decode = bytes => {
    const out = spawnSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 's16le', 'pipe:1'], { input: bytes, maxBuffer: 4 << 20 });
    assert.equal(out.status, 0, out.stderr.toString());
    return out.stdout;
  };
  const desktopPcm = decode(read('/radio-sync/' + reset.generation + '/' + seq + '.flac'));
  const phonePcm = decode(Buffer.concat(phone.parts));
  assert.equal(desktopPcm.length, 44100 * 4);
  assert.ok(phonePcm.subarray(0, desktopPcm.length).equals(desktopPcm), 'phone and desktop start at identical stereo samples');
  phone.destroy();
});
