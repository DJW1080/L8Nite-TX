import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const moduleSource = await readFile(new URL('../public/assets/broadcast-sync.js', import.meta.url), 'utf8');
const { createPlaybackClock, planBlock, followNativeClock } = await import('data:text/javascript,' + encodeURIComponent(moduleSource));
const close = (a, b, epsilon = 0.00001) => assert.ok(Math.abs(a - b) < epsilon, `${a} vs ${b}`);

test('listeners on separate networks render the same sample despite different join times and output delays', () => {
  // Model the device's actual speaker separately from its scheduling clock.
  const origin = 1700000000000;
  const blockDue = origin + 5800;
  for (const device of [
    { sinceBoot: 50000, requestMs: 11, responseMs: 11, join: 1100, speakerLag: .015 },
    { sinceBoot: 82, requestMs: 145, responseMs: 145, join: 5920, speakerLag: .159 },
  ]) {
    const clock = createPlaybackClock();
    const ticks = t => device.sinceBoot + t;
    clock.sample(origin + 400 + device.requestMs, ticks(400), ticks(400 + device.requestMs + device.responseMs));
    // A jittery, asymmetric response must not displace the better sample.
    clock.sample(origin + 510, ticks(500), ticks(1050));
    const now = device.join;
    const ctx = { currentTime: now / 1000, baseLatency: .01, outputLatency: device.speakerLag - .01 };
    const plan = planBlock(ctx, blockDue, clock.at(ticks(now)), 0, 1);
    const heardAt = .6 + plan.start - plan.offset + device.speakerLag;
    close(heardAt, 6.4);
    if (device.join > 5800) assert.ok(plan.offset > .1);
  }
});

test('recover from a long stall at the current sample, ignoring obsolete blocks', () => {
  const context = { currentTime: 80, outputLatency: .04 };
  assert.equal(planBlock(context, 12000, 20500, 73, 1), null);
  const rejoin = planBlock(context, 20000, 20500, 73, 1);
  close(rejoin.offset, .565);
  close(rejoin.start, 80.025);
});

test('the end of each block touches the next while clock drift is corrected', () => {
  let end = 0;
  for (let n = 0; n < 240; n++) {
    // A device sample clock running 80 ppm fast.
    const context = { currentTime: n * 1.00008, baseLatency: .02 };
    const plan = planBlock(context, 4000 + n * 1000, n * 1000, end, 1);
    if (n) close(plan.start, end);
    assert.ok(Math.abs(plan.end - (context.currentTime + 4.98)) < .001);
    end = plan.end;
  }
});

test('clock samples expire so a device can recover its mapping after sleep', () => {
  const clock = createPlaybackClock();
  clock.sample(1200, 100, 102);
  assert.equal(clock.sample(5000, 200, 6000), false);
  assert.equal(clock.sample(NaN, 200, 201), false);
  clock.sample(104020, 24000, 24040);
  assert.equal(clock.at(24040), 104040);
});

test('native playback coasts through hidden callbacks and reacquires timing on return', async t => {
  const page = Object.assign(new EventTarget(), { hidden: false });
  t.mock.method(globalThis.performance, 'now', () => 1000);
  const previousDocument = globalThis.document;
  globalThis.document = page;
  let stop;
  t.after(() => {
    stop?.();
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });
  const audio = Object.assign(new EventTarget(), {
    paused: false, readyState: 4, currentTime: 0.6, playbackRate: 1,
    buffered: { length: 1, start: () => 0, end: () => 10 },
    seekable: { length: 1, start: () => 0, end: () => 10 },
  });
  const pending = [];
  stop = followNativeClock(audio, () => new Promise(resolve => pending.push(resolve)));
  const visible = value => {
    page.hidden = !value;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  async function answer(resolve, serverMs) {
    resolve({ mediaEpoch: 10000, serverMs });
    await Promise.resolve();
  }
  audio.onloadeddata();
  await answer(pending.shift(), 11000);
  assert.ok(audio.playbackRate > 1, 'catching up before lock');
  visible(false);
  audio.ontimeupdate();
  assert.equal(audio.playbackRate, 1, 'late timeupdate cannot accelerate background audio');
  audio.currentTime = 0.1;
  audio.ontimeupdate();
  assert.equal(audio.currentTime, 0.1, 'hidden audio never seeks');
  visible(true);
  assert.equal(pending.length, 1, 'return samples the clock immediately');
  const stale = pending.shift();
  visible(false);
  await answer(stale, 18000);
  assert.equal(audio.currentTime, 0.1, 'a previous foreground response cannot seek while hidden');
  visible(true);
  audio.ontimeupdate();
  assert.equal(audio.currentTime, 0.1, 'wait for a fresh timing anchor');
  await answer(pending.shift(), 12000);
  assert.equal(audio.currentTime, 2, 'resumes alignment on the same element');
  visible(false);
  visible(true);
  stop();
  await answer(pending.shift(), 15000);
  assert.equal(audio.currentTime, 2, 'stop ignores an outstanding timing request');
});

test('native sync holds a gentle correction, coasts through clock jitter and avoids buffer holes', async t => {
  const previous = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const ranges = entries => ({
    length: entries.length, start: i => entries[i][0], end: i => entries[i][1],
  });
  const audio = Object.assign(new EventTarget(), {
    paused: false, readyState: 4, currentTime: 0.6, playbackRate: 1,
    buffered: ranges([[0, 3]]), seekable: ranges([]),
  });
  const stop = followNativeClock(audio, async () => ({ mediaEpoch: 0, serverMs: now }));
  t.after(() => {
    stop();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  audio.onloadeddata();
  await Promise.resolve();
  assert.equal(audio.playbackRate, 1.02);
  for (const [position, rate] of [[0.75, 1.02], [0.9, 1.02], [0.99, 1], [0.975, 1], [1.03, 1], [1.08, 0.98]]) {
    audio.currentTime = position;
    audio.ontimeupdate();
    assert.equal(audio.playbackRate, rate);
  }
  now = 4000;
  audio.seekable = ranges([[0, 12]]);
  audio.buffered = ranges([[0, 1.2], [5, 12]]);
  audio.ontimeupdate();
  assert.equal(audio.currentTime, 1.08, 'a seekable but unbuffered target does not interrupt playback');
  assert.equal(audio.playbackRate, 1, 'do not speed up at the end of playable audio');
  now = 6000;
  audio.ontimeupdate();
  assert.equal(audio.currentTime, 6, 'rejoin the station in the second buffered range');
  audio.currentTime = 5.3;
  now += 200;
  audio.ontimeupdate();
  assert.equal(audio.currentTime, 5.3, 'do not repeat a seek while the decoder settles');
  assert.equal(audio.playbackRate, 1);
});

test('a phone returning with audio buffered from an old generation requests one fresh connection', async t => {
  const previous = globalThis.document;
  const page = Object.assign(new EventTarget(), { hidden: false });
  globalThis.document = page;
  let stop, joins = 0;
  t.after(() => {
    stop?.();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const audio = Object.assign(new EventTarget(), { paused: false, readyState: 4, currentTime: 0, playbackRate: 1,
    buffered: { length: 1, start: () => 0, end: () => 6 }, seekable: { length: 0 } });
  let info = { generation: 'old', epoch: 1000, mediaEpoch: 1000, serverMs: 1000 };
  stop = followNativeClock(audio, async () => info, () => joins++);
  await Promise.resolve();
  audio.onloadeddata();
  assert.equal(stop.position().generation, 'old');
  page.hidden = true;
  page.dispatchEvent(new Event('visibilitychange'));
  info = { generation: 'new', epoch: 6000, mediaEpoch: null, serverMs: 2000 };
  page.hidden = false;
  page.dispatchEvent(new Event('visibilitychange'));
  await Promise.resolve();
  assert.equal(stop.position(), null);
  assert.equal(joins, 1);
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(joins, 1);
});
