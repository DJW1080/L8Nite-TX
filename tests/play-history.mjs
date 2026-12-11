import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPlayHistory } from '../admin/play-history.mjs';

const session = 1700000000;
const iso = seconds => new Date((session + seconds) * 1000).toISOString();
const zero = 4410;
const mark = (seconds, title, path) => ({ sample: zero + Math.round(seconds * 44100), title, path });
const journal = (cues, closedAt) => ({ session, zero, cues: [...cues].reverse(), closedAt });
async function directoryFor(t) {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-history-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('short jingles, same-tag replays and an untagged live takeover end on their source sample', async t => {
  const directory = await directoryFor(t);
  let history = createPlayHistory({ directory });
  const cues = [mark(-2, 'Before connection'), mark(-.05, 'Arrival', '/music/a.flac'),
    mark(0.3, 'Ident'), mark(0.45, 'Arrival', '/music/b.flac'), mark(.8, 'Arrival', '/music/c.flac'),
    mark(1.9, null), mark(2.2, 'DJ - Cut')];
  await history.observeJournal(journal(cues.slice(0, 2)));
  const [beforeArtwork] = await history.missingArtwork();
  await history.observeJournal(journal(cues));
  const artworks = (await history.missingArtwork()).filter(track => track.path);
  assert.equal(artworks.length, 3);
  assert.equal(artworks.at(-1).key, beforeArtwork.key);
  const artworkId = 'b'.repeat(64);
  await history.rememberArtwork([{ ...beforeArtwork, artworkId }]);
  const closed = journal(cues, session + 2.9);
  await history.observeJournal([closed]);
  history = createPlayHistory({ directory });
  await history.observeJournal([closed]);
  const after = await history.get();
  assert.deepEqual(after, [
    { title: 'Cut', artist: 'DJ', endedAt: iso(2.9) },
    { title: 'Arrival', artist: '', endedAt: iso(1.9) },
    { title: 'Arrival', artist: '', endedAt: iso(.8) },
    { title: 'Ident', artist: '', endedAt: iso(.45) },
    { title: 'Arrival', artist: '', endedAt: iso(.3), artworkId },
  ]);
  const reconnect = { ...journal([mark(-.05, 'Arrival'), mark(.25, 'Next')]), session: session + 12 };
  await history.observeJournal([closed, reconnect]);
  assert.deepEqual((await history.get()).slice(1), after);
  assert.equal((await history.get())[0].endedAt, iso(12.25));
});

test('v1 history survives upgrade and recovered source marks replace provisional status samples', async t => {
  const directory = await directoryFor(t);
  const old = { title: 'Archive', artist: 'DJ', endedAt: iso(-20), artworkId: 'a'.repeat(64) };
  await writeFile(join(directory, 'play-history.json'), JSON.stringify({ version: 1, recent: [old], active: null }));
  let history = createPlayHistory({ directory });
  assert.equal(await history.observeJournal(null), false);
  const status = title => ({ state: 'on-air', title, startedAt: iso(0) });
  await history.observe(status('Track One'), { elapsed: 2, path: '/music/one.flac' }, (session + 2) * 1000);
  await history.observe(status('Track Two'), { elapsed: 1 }, (session + 5) * 1000);
  assert.equal((await history.get())[0].endedAt, iso(4));
  const cues = [mark(-.05, 'Track One'), mark(3, 'Ident'), mark(3.25, 'Track Two')];
  await history.observeJournal(journal(cues));
  await history.observe(status('Track Three'), { elapsed: .2 }, (session + 8) * 1000);
  assert.equal((await history.get())[0].endedAt, iso(7.8));
  history = createPlayHistory({ directory });
  await history.observeJournal(journal([...cues, mark(7.5, 'Track Three')]));
  assert.deepEqual((await history.get()).map(track => [track.title, track.endedAt]), [
    ['Track Two', iso(7.5)], ['Ident', iso(3.25)], ['Track One', iso(3)], ['Archive', iso(-20)],
  ]);
  assert.equal(JSON.parse(await readFile(join(directory, 'play-history.json'))).sampled, undefined);
});

test('the service persists the next transition while a cover for the previous track is still loading', async t => {
  const { createAdminHandler } = await import('../admin/server.mjs');
  const directory = await directoryFor(t);
  let snapshot = journal([mark(0, 'Slow cover', '/music/slow.flac')]);
  let finishCover, startedCover;
  const coverStarted = new Promise(resolve => { startedCover = resolve; });
  let nextPoll, polled;
  const scheduled = new Promise(resolve => { polled = resolve; });
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (callback.name !== 'observeBroadcast') return timer(callback, delay, ...args);
    nextPoll = callback;
    polled();
    return { unref() {} };
  });
  createAdminHandler({ programDirectory: directory, runStudio: false, monitorHistory: true,
    operations: { broadcastCues: () => snapshot, artwork: { forTrack: (_path, options) => {
      assert.equal(options.persist, true);
      startedCover();
      return new Promise(resolve => { finishCover = resolve; });
    } } } });
  await Promise.all([coverStarted, scheduled]);
  snapshot = journal([mark(0, 'Slow cover', '/music/slow.flac'), mark(.15, 'Ident'), mark(.28, null)]);
  await nextPoll();
  const read = () => createPlayHistory({ directory }).get();
  assert.deepEqual((await read()).map(track => track.endedAt), [iso(.28), iso(.15)]);
  const artworkId = 'c'.repeat(64);
  finishCover('/radio-artwork/' + artworkId + '.jpg');
  const deadline = performance.now() + 2000;
  while ((await read())[1].artworkId !== artworkId && performance.now() < deadline) {
    await new Promise(resolve => timer(resolve, 10));
  }
  assert.equal((await read())[1].artworkId, artworkId);
});
