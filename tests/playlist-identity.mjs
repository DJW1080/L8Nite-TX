import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { createPlaylists } from '../admin/playlists.mjs';
import { createRecordings, libraryFileId } from '../admin/playlist-recordings.mjs';
import { createCommitQueue } from '../admin/operation-queue.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-identity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const music = join(dir, 'music'), lists = join(dir, 'playlists');
  await mkdir(music); await mkdir(lists);
  const name = 'on-air.mp3';
  const file = join(music, name);
  await copyFile(new URL('../samples/night-bus.mp3', import.meta.url), file);
  async function listTracks() {
    const tracks = [];
    for (const name of await readdir(music)) {
      const info = await lstat(join(music, name), { bigint: true });
      tracks.push({ name, id: libraryFileId(name, info), bytes: Number(info.size) });
    }
    return { tracks };
  }
  const makeApi = (options = {}) => createPlaylists({ directory: lists, libraryPath: music, listTracks,
    commit: createCommitQueue(), command: async () => 'ok', ...options });
  const api = makeApi();
  const track = (await listTracks()).tracks[0];
  const id = randomUUID();
  const saved = join(lists, 'saved.json'), active = join(lists, 'active.json');
  await writeFile(saved, JSON.stringify([{ id, name: 'Test', tracks: [{ id: track.id, name }] }]));
  await writeFile(active, JSON.stringify({ id, revision: randomUUID(), repeat: true, tracks: [file] }));
  return { api, makeApi, listTracks, id, active, saved, file, dir, music, lists };
}

test('library memberships follow available recordings, playlist edits and repeated entries', async t => {
  const { makeApi, listTracks, file, saved, music } = await fixture(t);
  const api = makeApi({ command: async () => JSON.stringify({ id: '', revision: '', repeat: true }) });
  const original = (await listTracks()).tracks[0];
  await api.save({ name: 'Night shift', trackIds: [original.id, original.id] });
  assert.deepEqual((await api.memberships()).memberships[original.id], ['Test', 'Night shift']);
  const renamed = join(music, 'renamed.mp3');
  await rename(file, renamed);
  await writeFile(file, 'replacement audio');
  const rows = (await listTracks()).tracks;
  const result = await api.memberships();
  assert.deepEqual(result.memberships[rows.find(t => t.name === 'renamed.mp3').id], ['Night shift']);
  assert.equal(result.memberships[rows.find(t => t.name === original.name).id], undefined);
  const second = JSON.parse(await readFile(saved)).find(p => p.name === 'Night shift');
  await api.save({ name: 'After hours', revision: second.revision,
    trackIds: [rows.find(t => t.name === 'renamed.mp3').id] }, second.id);
  assert.deepEqual(Object.values((await api.memberships()).memberships), [['After hours']]);
  await api.remove(second.id, async () => ({ entries: [] }));
  assert.deepEqual(Object.keys((await api.memberships()).memberships), []);
});

test('verified migration preserves the selected recording through restore, replacement and prefetch', async t => {
  const { api, id, active, saved, file, dir } = await fixture(t);
  const original = await readFile(file);
  const before = await readFile(saved);
  const confirm = () => api.activate({ playlistId: id });
  const activePath = async () => JSON.parse(await readFile(active)).tracks[0];
  await api.migrate({ checkOnly: true });
  assert.deepEqual(await readFile(saved), before);
  await api.migrate();
  const path = await activePath();
  assert.notEqual(path, file);
  const prefetched = await open(path);
  t.after(() => prefetched.close());
  await rename(file, join(dir, 'original'));
  await copyFile(join(dir, 'original'), file);
  assert.equal((await api.list()).playlists[0].tracks[0].available, true);
  assert.equal((await confirm()).confirmed, true);
  assert.equal(await activePath(), path);
  await copyFile(new URL('../samples/last-light.mp3', import.meta.url), file);
  assert.equal((await api.list()).playlists[0].tracks[0].available, false);
  await assert.rejects(confirm(), { status: 409 });
  assert.deepEqual(await readFile(await activePath()), original);
  assert.deepEqual(await prefetched.readFile(), original);
  // Restore a configuration backup without the regenerable playout cache.
  await unlink(path);
  await copyFile(join(dir, 'original'), file);
  await api.migrate();
  assert.deepEqual(await readFile(path), original);
  await rename(file, file.replace('on-air', 'renamed'));
  assert.equal((await api.list()).playlists[0].tracks[0].available, true);
  assert.equal((await confirm()).confirmed, true);
  const state = await readFile(active);
  assert.equal((await api.activate({ playlistId: id }, { canStart: () => false })).missed, true);
  assert.deepEqual(await readFile(active), state);
});

test('ambiguous legacy active path blocks migration without overwriting the selection', async t => {
  const { api, file, active, saved, dir } = await fixture(t);
  const before = [await readFile(active), await readFile(saved)];
  await rename(file, join(dir, 'removed'));
  await copyFile(new URL('../samples/last-light.mp3', import.meta.url), file);
  await assert.rejects(api.migrate(), /Cannot verify active recording/);
  assert.deepEqual([await readFile(active), await readFile(saved)], before);
  await api.activate({ playlistId: null });
  assert.equal((await api.migrate()).unresolvedLegacyTracks, 1);
  assert.equal((await api.list()).playlists[0].tracks[0].available, false);
});

test('legacy lists get a stable revision and only one editor can save against that revision', async t => {
  const { api, id, makeApi, listTracks, saved } = await fixture(t);
  const [{ revision }] = (await api.list()).playlists;
  assert.equal((await makeApi().list()).playlists[0].revision, revision);
  await api.migrate();
  assert.equal(JSON.parse(await readFile(saved))[0].revision, revision);
  const trackIds = (await listTracks()).tracks.map(track => track.id);
  const first = api.save({ name: 'New order', trackIds, revision }, id);
  const second = api.save({ name: 'Stale tab', trackIds: [], revision }, id);
  await first;
  await assert.rejects(second, { status: 409 });
  await assert.rejects(api.save({ name: 'Older client', trackIds: [] }, id), { status: 409 });
  const [current] = (await api.list()).playlists;
  assert.equal(current.name, 'New order');
  assert.deepEqual(current.tracks.map(track => track.id), trackIds);
  assert.notEqual(current.revision, revision);
});

test('failed and expired preparations reclaim only their new pins and display the live selection', async t => {
  const { makeApi, id, music, lists, listTracks, active } = await fixture(t);
  const recordings = createRecordings(lists, music);
  let live;
  let answer = 'ok';
  let respondToReads = true;
  let interruptName;
  const changes = [];
  const api = makeApi({ recordings: { ...recordings, async pin(track, ...rest) {
    if (track.name === interruptName) throw new Error('Interrupted preparation');
    return recordings.pin(track, ...rest);
  } }, command: async name => {
    if (name === 'tx.selection') return respondToReads ? JSON.stringify(live) : null;
    changes.push(name);
    if (name === 'tx.start') return 'ok';
    if (answer === 'invalid') return answer;
    live = JSON.parse(await readFile(active));
    if (answer === 'lost') throw new Error('Connection lost');
    return 'ok';
  } });
  await api.migrate();
  await api.activate({ playlistId: id });
  const [onAir] = live.tracks;
  const original = await readFile(onAir);
  const prefetched = await open(onAir);
  t.after(() => prefetched.close());
  async function cached() {
    const rows = [];
    for (const folder of await readdir(recordings.root)) {
      const names = await readdir(join(recordings.root, folder));
      assert.ok(names.length, 'no empty cache folder left behind');
      for (const name of names) {
        const path = join(recordings.root, folder, name);
        rows.push([path, (await lstat(path)).size]);
      }
    }
    return rows.sort();
  }
  async function makeList(name, names) {
    const { tracks } = await listTracks();
    await api.save({ name, trackIds: names.map(name => tracks.find(track => track.name === name).id) });
    return (await api.choices()).find(list => list.name === name).id;
  }
  for (const name of ['a.mp3', 'b.mp3', 'c.mp3']) await writeFile(join(music, name), name.repeat(8192));
  const a = await makeList('A', ['on-air.mp3', 'a.mp3']);
  const b = await makeList('B', ['b.mp3']);
  const c = await makeList('C', ['a.mp3', 'b.mp3', 'c.mp3']);
  const baseline = await cached();
  for (const playlistId of [a, b, c]) {
    assert.equal((await api.activate({ playlistId }, { canStart: () => false })).missed, true);
    assert.deepEqual(await cached(), baseline);
  }
  interruptName = 'b.mp3';
  await assert.rejects(api.activate({ playlistId: c }), /Interrupted/);
  assert.deepEqual(await cached(), baseline);
  interruptName = undefined;
  answer = 'invalid';
  assert.equal((await api.activate({ playlistId: a })).confirmed, false);
  let listed = await api.list();
  assert.equal(listed.activePlaylistId, id);
  assert.equal(listed.requestedPlaylistId, a);
  assert.equal(listed.selectionStatus, 'unconfirmed');
  const ambiguous = await cached();
  const audio = ambiguous.filter(([path]) => !basename(path).startsWith('.'));
  assert.deepEqual(audio.map(([path]) => basename(path)).sort(), ['a.mp3', 'on-air.mp3']);
  for (const [path] of audio) {
    const marks = ambiguous.filter(([entry]) => dirname(entry) === dirname(path) && basename(entry).startsWith('.'));
    assert.equal(marks.length, 1);
    assert.match(basename(marks[0][0]), /^\.owner-[0-9a-f]{64}-[0-9a-f]{64}$/);
    assert.equal(marks[0][1], 0);
  }
  assert.equal(ambiguous.length, audio.length * 2);
  await api.activate({ playlistId: c }, { canStart: () => false });
  assert.deepEqual(await cached(), ambiguous);
  assert.deepEqual(await prefetched.readFile(), original);
  answer = 'lost';
  assert.equal((await api.activate({ playlistId: b })).confirmed, false);
  respondToReads = false;
  listed = await api.list();
  assert.equal(listed.selectionStatus, 'unknown');
  assert.equal(listed.activePlaylistId, null);
  assert.equal(listed.requestedPlaylistId, b);
  respondToReads = true;
  listed = await api.list();
  assert.equal(listed.selectionStatus, 'confirmed');
  assert.equal(listed.activePlaylistId, b);
  assert.deepEqual(changes, ['tx.playlist', 'tx.start', 'tx.playlist', 'tx.playlist']);
});

test('two playlist pages share distinct recording lookups and refresh after replacement', async t => {
  const f = await fixture(t);
  const extra = 'later.mp3';
  await copyFile(new URL('../samples/last-light.mp3', import.meta.url), join(f.music, extra));
  const real = createRecordings(f.lists, f.music);
  const refs = [];
  for (const track of (await f.listTracks()).tracks) refs.push({ ...track, digest: await real.identify(track) });
  const entries = Array.from({ length: 11 }, (_, i) => ({ id: randomUUID(), name: 'List ' + i,
    tracks: Array(100).fill(refs.find(r => r.name === (i === 10 ? extra : 'on-air.mp3'))) }));
  await writeFile(f.saved, JSON.stringify(entries));
  const opened = [];
  let scans = 0;
  const api = f.makeApi({ listTracks: async () => {
    scans++;
    await new Promise(resolve => setTimeout(resolve, 30));
    return f.listTracks();
  }, recordings: { ...real, identify: track => { opened.push(track.name); return real.identify(track); } } });
  const [first, second] = await Promise.all([api.list({ page: 0 }), api.list({ page: 0 })]);
  assert.deepEqual(first, second);
  assert.equal(scans, 1);
  assert.deepEqual(opened, ['on-air.mp3']);
  assert.equal(first.playlists[10].tracks, undefined);
  const last = await api.list({ page: 1, selected: entries[0].id });
  assert.equal(last.playlists[0].tracks.length, 100);
  assert.equal(last.playlists[1].tracks, undefined);
  assert.equal(last.playlists[10].tracks.length, 100);
  assert.deepEqual(opened, ['on-air.mp3', extra]);
  await rename(f.file, join(f.dir, 'old.mp3'));
  await copyFile(join(f.music, extra), f.file);
  assert.equal((await api.list({ page: 0 })).playlists[0].tracks[0].available, false);
});

test('a cold page returns counts before verification finishes and polls share the work', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.api.migrate();
  const real = createRecordings(f.lists, f.music);
  let finishCheck;
  const gate = new Promise(resolve => { finishCheck = resolve; });
  let opened = 0;
  const api = f.makeApi({ recordings: { ...real, identify: async track => {
    opened++;
    await gate;
    return real.identify(track);
  } } });
  const options = { page: 0, progressive: true };
  const [left, right] = await Promise.all([api.list(options), api.list(options)]);
  assert.deepEqual(left.playlists, right.playlists);
  assert.ok(left.cursor && right.cursor);
  assert.equal(left.detailsPending, true);
  assert.equal(left.playlists[0].trackCount, 1);
  assert.equal(left.playlists[0].tracks, undefined);
  assert.equal(opened, 1);
  finishCheck();
  const ready = await api.list({ ...options, cursor: left.cursor });
  assert.equal(ready.detailsPending, false);
  assert.equal(ready.playlists[0].tracks[0].available, true);
  assert.equal(opened, 1);
  await rename(f.file, join(f.dir, 'removed'));
  assert.equal((await api.list(options)).playlists[0].tracks[0].available, false);
});
