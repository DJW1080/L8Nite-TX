import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAudienceHistory } from '../admin/audience-history.mjs';
import { createSyncAudience } from '../admin/broadcast-sync.mjs';
import { createListenerTelemetry } from '../admin/listener-telemetry.mjs';

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-audience-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const play = n => n.toString(16).padStart(32, '0');
const ids = numbers => numbers.map(id => ({ id: String(id) }));

test('public traffic measures delivered FLAC blocks and retains the bytes after a listener leaves', async () => {
  const clients = createSyncAudience();
  const telemetry = createListenerTelemetry(async () => ({ state: 'on-air' }), clients.read);
  clients.block(play(1), 'Chrome', 1000);
  const first = await telemetry.get();
  assert.equal(first.state, 'live');
  assert.equal(first.totalBytes, 1000);
  assert.equal(first.bytesPerSecond, null);
  clients.block(play(1), 'Chrome', 2000);
  clients.stop(play(1));
  const second = await telemetry.get();
  assert.equal(second.totalBytes, 3000);
  assert.ok(second.bytesPerSecond > 0);
  assert.deepEqual(clients.read().rows, []);
});

test('sync counts playing sessions once until stopped or expired, and flags unidentified clients', () => {
  let tick = 0;
  const clients = createSyncAudience(() => tick);
  clients.block(play(1), 'test Firefox/123', 150);
  tick = 1000;
  clients.block(play(1), 'test Firefox/123', 250);
  clients.block(play(2), 'Chrome/123', 200);
  let view = clients.read();
  assert.deepEqual(view.ids, [play(1), play(2)]);
  assert.equal(view.complete, true);
  assert.deepEqual(view.rows, [
    { id: '1', userAgent: 'Firefox', connectedSeconds: 1, bytesSent: 400 },
    { id: '2', userAgent: 'Chrome', connectedSeconds: 0, bytesSent: 200 },
  ]);
  clients.stop(play(2));
  clients.block(undefined, 'Firefox', 100);
  assert.equal(clients.read().complete, false);
  assert.equal(clients.read().rows.length, 1);
  tick += 11000;
  assert.equal(clients.renew(play(1)), true);
  tick += 1000;
  view = clients.read();
  assert.equal(view.complete, true);
  assert.deepEqual(view.ids, [play(1)]);
  assert.equal(view.rows[0].bytesSent, 400);
  tick += 11000;
  assert.deepEqual(clients.read(), { ids: [], complete: true, rows: [], totalBytes: 700, unattributed: false, trackingFull: false, healthCheck: false });
});

test('renewal requires prior audio delivery on the same timeline', () => {
  let tick = 0;
  const clients = createSyncAudience(() => tick);
  assert.equal(clients.renew(play(1), 'a'), false);
  assert.equal(clients.renew('bad', 'a'), false);
  assert.equal(clients.read().complete, true);
  assert.deepEqual(clients.read().ids, []);
  clients.block(play(1), 'Chrome', 150, 'a');
  assert.equal(clients.renew(play(1), 'a'), true);
  assert.equal(clients.renew(play(1), 'b'), false);
  tick = 13_000;
  assert.equal(clients.renew(play(1), 'a'), false);
  assert.deepEqual(clients.read().ids, []);
});

test('combined observations persist sessions and first peak, leave gaps, and survive restarts', async t => {
  const directory = await temporaryDirectory(t);
  const origin = Date.UTC(2026, 0, 1);
  let tick = origin;
  let direct = ids([1, 2]);
  let sync = { ids: [play(1)], complete: true };
  let sourceId = 'mount-a';
  let reads = 0;
  const options = { directory, now: () => tick, syncAudience: () => sync, listenerTelemetry: {
    async get() { reads++; return { state: 'live', listeners: direct, sourceId }; },
  } };
  let recorder = createAudienceHistory(options);
  const [first, simultaneous] = await Promise.all([recorder.get(), recorder.get()]);
  assert.deepEqual(simultaneous, first);
  assert.equal(reads, 1);
  assert.equal(first.audience.current, 3);
  assert.equal(first.audience.totalSessions, 3);
  assert.equal(first.audience.peakAt, new Date(origin).toISOString());
  assert.equal(first.audience.series.length, 288);
  assert.deepEqual(first.audience.series.at(-1), { at: new Date(origin).toISOString(), sessions: 3, peak: 3 });

  // The relay starts cold after an admin restart. The same tab keeps its
  // play ID, and Icecast's active client IDs survive the service restart.
  recorder = createAudienceHistory(options);
  sync = { ids: [], complete: true };
  tick += 5000;
  assert.equal((await recorder.get()).audience.totalSessions, 3);
  sync = { ids: [play(1)], complete: true };
  tick += 5000;
  assert.equal((await recorder.get()).audience.totalSessions, 3);

  direct = null;
  tick += 5 * 60000;
  const partial = (await recorder.get()).audience;
  assert.equal(partial.current, null);
  assert.equal(partial.totalSessions, 3);
  assert.equal(partial.knownCurrent, 1);
  assert.equal(partial.series.at(-1).peakIsLowerBound, true);
  assert.equal(partial.series.at(-1).sessions, 0);

  direct = ids([2, 3]);
  sync = { ids: [play(1), play(2)], complete: true };
  tick += 5 * 60000;
  const next = (await recorder.get()).audience;
  assert.equal(next.totalSessions, 5);
  assert.equal(next.current, 4);
  assert.equal(next.peak, 4);
  assert.equal(next.peakAt, new Date(tick).toISOString());
  assert.equal(next.series.at(-1).sessions, 2);
  assert.equal(next.series.at(-2).peak, 1);
  assert.equal(next.peakIsLowerBound, true);
  assert.equal(next.series.at(-3).peak, 3);

  direct = ids([2]);
  sourceId = 'mount-b';
  tick += 24 * 60 * 60000;
  const later = (await recorder.get()).audience;
  assert.equal(later.current, 3);
  assert.equal(later.totalSessions, 6);
  assert.equal(later.peakAt, next.peakAt);
  assert.equal(later.series.filter(b => b.peak !== null).length, 1);
  const disk = JSON.parse(await readFile(join(directory, 'audience-history.json')));
  assert.equal(disk.buckets.length, 1);
});

test('background sampling records without dashboard requests and empty coverage stays unknown', async t => {
  const directory = await temporaryDirectory(t);
  let direct = null;
  const options = { directory, syncAudience: () => ({ ids: [], complete: true }), listenerTelemetry: {
    async get() { return { state: direct ? 'off-air' : 'unavailable', listeners: direct }; },
  } };
  const unknown = (await createAudienceHistory(options).get()).audience;
  assert.equal(unknown.totalSessions, null);
  assert.equal(unknown.current, null);
  assert.equal(unknown.peak, null);
  assert.ok(unknown.series.every(b => b.sessions === null && b.peak === null));
  direct = [];
  const recorder = createAudienceHistory(options);
  recorder.start();
  t.after(recorder.stop);
  const file = join(directory, 'audience-history.json');
  let recorded;
  for (let i = 0; i < 100 && !recorded; i++) {
    await delay(10);
    recorded = await readFile(file, 'utf8').catch(() => null);
  }
  assert.ok(recorded, 'no dashboard polling was needed');
  assert.equal(JSON.parse(recorded).peak, 0);
});

test('known listeners and uncertain peaks survive unattributed delivery, capacity and restarts', async t => {
  const directory = await temporaryDirectory(t);
  let tick = 100000;
  const clients = createSyncAudience(() => tick, 2);
  const options = { directory, now: () => tick, syncAudience: clients.read,
    listenerTelemetry: { get: () => ({ listeners: ids([3]) }) } };
  clients.block(play(1), 'Chrome', 10);
  clients.probe(40);
  const history = createAudienceHistory(options);
  const clean = (await history.get()).audience;
  assert.deepEqual([clean.current, clean.healthCheck, clean.totalSessions, clean.peakIsLowerBound], [2, true, 2, false]);
  tick += 5000;
  clients.block(play(2), 'Chrome', 20);
  clients.block(null, 'Other', 20);
  const partial = (await history.get()).audience;
  assert.deepEqual([partial.current, partial.knownCurrent, partial.knownSynced, partial.peak, partial.peakIsLowerBound],
    [null, 3, 2, 3, true]);
  assert.equal(partial.unattributed, true);
  assert.equal(partial.trackingFull, false);
  clients.block(play(4), 'Chrome', 20);
  assert.equal(clients.read().trackingFull, true);
  tick += 15000;
  const next = (await createAudienceHistory(options).get()).audience;
  assert.deepEqual([next.current, next.peak, next.peakIsLowerBound, next.healthCheck], [1, 3, true, false]);
  assert.equal(next.series.at(-1).peakIsLowerBound, true);
});
