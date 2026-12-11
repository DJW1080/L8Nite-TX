import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPlaylistScheduler } from '../admin/playlist-scheduler.mjs';

const noon = Date.parse('2026-12-08T12:00:00Z');
const minute = 60_000;

function gate() {
  let open;
  const waiting = new Promise((resolve) => { open = resolve; });
  return { waiting, open };
}

async function fixture(t, starts) {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-delayed-schedule-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const clock = { time: noon - minute };
  const startsSent = [];
  const schedule = {
    get: async () => ({
      timeZone: 'UTC', entries: starts.map((start) => ({ start, title: start, playlistId: start })),
    }),
  };
  const createWorker = (options = {}) => createPlaylistScheduler({
    directory, now: () => clock.time, schedule, log: () => {},
    playlists: { withScheduledPlayout: run => run(async ({ playlistId }) => {
      startsSent.push(playlistId);
      return { confirmed: true, message: 'Started.' };
    }) }, ...options,
  });
  function withDelayedRead() {
    const entered = gate();
    const release = gate();
    let first = true;
    const worker = createWorker({ schedule: { async get() {
      if (first) {
        first = false;
        entered.open();
        await release.waiting;
      }
      return schedule.get();
    } } });
    return { worker, reading: entered.waiting, resume: release.open };
  }
  return { clock, startsSent, createWorker, withDelayedRead, directory };
}

for (const workers of [1, 2]) {
  test(`a delayed 11:59 check retains noon and starts it once with ${workers} worker(s)`, async (t) => {
    const { clock, startsSent, createWorker, withDelayedRead } = await fixture(t, ['12:00']);
    const delayed = Array.from({ length: workers }, withDelayedRead);
    const earlier = delayed.map(({ worker }) => worker.tick());
    await Promise.all(delayed.map(({ reading }) => reading));
    clock.time = noon;
    const queued = delayed.map(({ worker }) => worker.tick());
    clock.time = noon + minute - 1;
    for (const [index, { worker, resume }] of delayed.entries()) {
      assert.equal(worker.tick(), queued[index]); // Duplicate checks of the same minute coalesce.
      resume();
    }
    await Promise.all([...earlier, ...queued]);
    assert.deepEqual(startsSent, ['12:00']);
    const restarted = createWorker();
    await restarted.tick();
    assert.deepEqual(startsSent, ['12:00']);
    assert.equal((await restarted.status()).state, 'started');
  });
}

test('expired minutes get persistent missed claims across workers and restarts', async (t) => {
  const { clock, startsSent, createWorker, withDelayedRead, directory } = await fixture(t, ['11:59', '12:00']);
  const delayed = [withDelayedRead(), withDelayedRead()];
  const earlier = delayed.map(({ worker }) => worker.tick());
  await Promise.all(delayed.map(({ reading }) => reading));
  clock.time = noon;
  const queued = delayed.map(({ worker }) => worker.tick());
  clock.time = noon + minute;
  const current = delayed.map(({ worker }) => worker.tick());
  delayed.forEach(({ resume }) => resume());
  await Promise.all([...earlier, ...queued, ...current]);

  const runs = join(directory, 'schedule-runs');
  const files = await readdir(runs);
  const records = await Promise.all(files.sort().map(async (name) => JSON.parse(await readFile(join(runs, name)))));
  assert.deepEqual(records.map(({ title, state }) => [title, state]), [['11:59', 'missed'], ['12:00', 'missed']]);
  const restarted = createWorker();
  assert.equal((await restarted.status()).state, 'missed');
  assert.match((await restarted.status()).message, /start minute has passed/);
  clock.time = noon; // Even a clock rollback into the start minute cannot replay a missed slot.
  await restarted.tick();
  assert.deepEqual(startsSent, []);
});

test('expiry during playlist preparation is visible as a missed start', async (t) => {
  const { clock, createWorker } = await fixture(t, ['12:00']);
  clock.time = noon;
  const worker = createWorker({ playlists: { withScheduledPlayout: run => run(async (input, { canStart }) => {
    assert.equal(canStart(), true);
    clock.time += minute;
    assert.equal(canStart(), false);
    return { missed: true, confirmed: false };
  }) } });
  await worker.tick();
  assert.equal((await createWorker().status()).state, 'missed');
});
