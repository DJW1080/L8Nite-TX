import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createOperations } from '../admin/operations.mjs';
import { createRecordings, libraryFileId } from '../admin/playlist-recordings.mjs';
import { uploadTrack } from '../public/assets/upload.js';

test('a slow 150 MiB browser upload keeps its progress deadline and an actual stall aborts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let xhr;
  class Transfer extends EventTarget {
    constructor() { super(); xhr = this; this.upload = new EventTarget(); }
    open() {} setRequestHeader() {} send() {}
    abort() { this.dispatchEvent(new Event('abort')); this.dispatchEvent(new Event('loadend')); }
  }
  const original = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = Transfer;
  t.after(() => { if (original) globalThis.XMLHttpRequest = original; else delete globalThis.XMLHttpRequest; });
  const size = 150 * 1024 * 1024;
  const file = { name: 'show.flac', size };
  const transfer = uploadTrack(file, 'audio/flac', () => {});
  // 600 KiB/s, giving a transfer time of 256 seconds.
  for (let i = 1; i <= 256; i++) {
    t.mock.timers.tick(1000);
    xhr.upload.dispatchEvent(Object.assign(new Event('progress'), { loaded: size * i / 256 }));
  }
  xhr.upload.dispatchEvent(new Event('load'));
  t.mock.timers.tick(65_000);
  xhr.status = 201;
  xhr.response = { rotationConfirmed: true };
  xhr.dispatchEvent(new Event('load')); xhr.dispatchEvent(new Event('loadend'));
  assert.deepEqual(await transfer, { rotationConfirmed: true });
  const stalled = assert.rejects(uploadTrack(file, 'audio/flac', () => {}), /stalled/);
  t.mock.timers.tick(60_001);
  await stalled;
});

test('a failed rotation refresh is retried without repeating the file mutation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-rotation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const music = join(dir, 'music');
  await Promise.all([music, join(dir, 'uploads'), join(dir, 'removed')].map(path => mkdir(path)));
  let acknowledge = false, refreshCount = 0;
  const controlSocket = join(dir, 'control.sock');
  const server = createServer(socket => socket.on('data', data => {
    assert.equal(data.toString().trim(), 'tx.sync_library');
    refreshCount++;
    socket.end((acknowledge ? 'ok' : 'unavailable') + '\nEND\n');
  }));
  server.listen(controlSocket);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const operations = createOperations({ libraryPath: music, controlSocket, probe: async () => {} });
  const request = Readable.from([Buffer.from('fixture')]);
  request.headers = { 'content-type': 'audio/flac', 'x-track-name': 'show.flac' };
  const saved = await operations.upload(request);
  assert.equal(saved.rotationConfirmed, false);
  assert.equal((await operations.list()).rotationPending, true);
  acknowledge = true;
  const deadline = Date.now() + 18_000;
  while ((await operations.list()).rotationPending && Date.now() < deadline) await delay(150);
  assert.equal((await operations.list()).rotationPending, false);
  assert.deepEqual(await readdir(music), ['show.flac']);
  assert.equal(refreshCount, 2);
  const recordings = createRecordings(join(dir, 'playlists'), music);
  const pinned = await recordings.pin(saved.track, await recordings.identify(saved.track));
  const removed = await operations.remove(saved.track.id);
  assert.equal(removed.rotationConfirmed, true);
  assert.deepEqual(await readdir(music), []);
  assert.deepEqual(await readdir(join(dir, 'removed')), []);
  await assert.rejects(readFile(pinned), { code: 'ENOENT' });
  assert.ok((await readdir(recordings.root)).every(name => !name.startsWith('.retire-')));
  await assert.rejects(operations.remove(saved.track.id), { status: 404 });
});

test('oversized and interrupted library uploads leave no partial track', async t => {
  const root = await mkdtemp(join(tmpdir(), 'l8nite-partial-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const music = join(root, 'music');
  const staging = join(root, 'uploads');
  await Promise.all([mkdir(music), mkdir(staging)]);
  const operations = createOperations({ libraryPath: music });
  const headers = { 'content-type': 'audio/flac', 'x-track-name': 'partial.flac' };
  const oversized = Readable.from([]);
  oversized.headers = { ...headers, 'content-length': String(150 * 1024 * 1024 + 1) };
  await assert.rejects(operations.upload(oversized), { status: 413 });
  const interrupted = Readable.from((async function* () {
    yield Buffer.from('partial audio');
    throw new Error('connection closed');
  })());
  interrupted.headers = headers;
  await assert.rejects(operations.upload(interrupted));
  assert.deepEqual(await readdir(staging), []);
  assert.deepEqual(await readdir(music), []);
});

async function deletionFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-retirement-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const music = join(dir, 'music'), staging = join(dir, 'uploads'), playlists = join(dir, 'playlists');
  await Promise.all([music, staging, playlists].map(path => mkdir(path)));
  const pins = createRecordings(playlists, music);
  const studio = () => createOperations({ libraryPath: music, controlSocket: join(dir, 'unused.sock') });
  const track = async name => ({ name, id: libraryFileId(name, await lstat(join(music, name), { bigint: true })) });
  async function add(name, content = 'same recording') {
    await writeFile(join(music, name), content);
    const recording = await track(name);
    return pins.pin(recording, await pins.identify(recording));
  }
  return { music, staging, playlists, pins, studio, track, add };
}

test('Library delete clears renamed queued aliases and preserves a separate equal recording', async t => {
  const f = await deletionFixture(t);
  const original = await f.add('original.wav');
  const duplicate = await f.add('duplicate.wav');
  await rename(join(f.music, 'duplicate.wav'), join(f.music, 'retained.wav'));
  await rename(join(f.music, 'original.wav'), join(f.music, 'renamed.wav'));
  const renamed = await f.track('renamed.wav');
  const renamedPin = await f.pins.pin(renamed, await f.pins.identify(renamed));
  const ops = f.studio();
  await ops.remove(renamed.id);
  for (const path of [original, renamedPin, join(f.music, 'renamed.wav')]) {
    await assert.rejects(lstat(path), { code: 'ENOENT' });
  }
  assert.equal(await readFile(duplicate, 'utf8'), 'same recording');
  assert.equal(await readFile(join(f.music, 'retained.wav'), 'utf8'), 'same recording');
  assert.deepEqual(await readdir(f.staging), []);
  await assert.rejects(ops.remove(renamed.id), { status: 404 });
  await ops.list();
});

test('an interrupted committed delete resumes on restart without deleting a replacement upload', async t => {
  const f = await deletionFixture(t);
  const oldPin = await f.add('selected.wav');
  const original = await f.track('selected.wav');
  const obstruction = join(oldPin, '..', 'unexpected-directory');
  await mkdir(obstruction);
  await assert.rejects(f.pins.retire(original), /awaiting storage cleanup/);
  await assert.rejects(lstat(join(f.music, 'selected.wav')), { code: 'ENOENT' });
  assert.equal((await readdir(f.staging)).filter(name => name.startsWith('.delete-')).length, 1);
  const replacement = await f.add('selected.wav', 'replacement audio');
  await rm(obstruction, { recursive: true });
  await f.studio().recoverDeletions();
  await f.studio().recoverDeletions();
  await assert.rejects(lstat(oldPin), { code: 'ENOENT' });
  assert.equal(await readFile(replacement, 'utf8'), 'replacement audio');
  assert.equal(await readFile(join(f.music, 'selected.wav'), 'utf8'), 'replacement audio');
  assert.deepEqual(await readdir(f.staging), []);
});

test('upgrade identifies a previously queued and renamed duplicate from the saved reference', async t => {
  const f = await deletionFixture(t);
  await f.add('delete.wav');
  const path = await f.add('prior.wav');
  const source = await f.track('prior.wav');
  const digest = await f.pins.identify(source);
  const folder = join(f.pins.root, digest);
  for (const n of await readdir(folder)) if (n.startsWith('.owner-')) await rm(join(folder, n));
  const bytes = (await lstat(path)).size;
  await rename(join(f.music, source.name), join(f.music, 'surviving.wav'));
  const survivor = { ...await f.track('surviving.wav'), bytes };
  await f.pins.adoptPin(path, new Map([[survivor.id, survivor]]), { ...source, digest, bytes });
  const ops = f.studio();
  await ops.remove((await f.track('delete.wav')).id);
  assert.equal(await readFile(path, 'utf8'), 'same recording');
  await ops.list();
});

test('failure before the deletion rename preserves the library file and pin', async t => {
  const f = await deletionFixture(t);
  const pin = await f.add('still-here.wav');
  const original = await f.track('still-here.wav');
  await rm(f.staging, { recursive: true });
  await writeFile(f.staging, 'fixture unavailable staging');
  await assert.rejects(f.pins.retire(original));
  assert.equal(await readFile(join(f.music, original.name), 'utf8'), 'same recording');
  assert.equal(await readFile(pin, 'utf8'), 'same recording');
});

test('legacy retirement restores a still-selected library owner and clears already deleted bytes', async t => {
  const f = await deletionFixture(t);
  const kept = await f.add('kept.wav');
  const gone = await f.add('gone.wav', 'deleted recording');
  await writeFile(join(f.playlists, 'active.json'), JSON.stringify({
    id: '', revision: '', repeat: true, tracks: [kept, gone],
  }));
  for (const path of [kept, gone]) await rename(path, join(f.pins.root, '.retire-' + randomUUID()));
  await rm(join(f.music, 'gone.wav'));
  await f.studio().recoverDeletions();
  assert.equal(await readFile(kept, 'utf8'), 'same recording');
  await assert.rejects(lstat(gone), { code: 'ENOENT' });
  assert.ok((await readdir(f.pins.root)).every(name => !name.startsWith('.retire-')));
});
