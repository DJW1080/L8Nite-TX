import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const source = await readFile(new URL('../public/assets/broadcast-sync.js', import.meta.url), 'utf8');
const { trackAtSample, followNativeClock } = await import('data:text/javascript,' + encodeURIComponent(source));
const rate = 44100;
const tracks = [
  { startSample: -30 * rate, title: 'Arrival', artworkUrl: '/radio-artwork/a.jpg', duration: 36.5 },
  { startSample: 6.5 * rate, title: 'Arrival', artworkUrl: '/radio-artwork/b.jpg', duration: 185 },
];

test('an identical title changes artwork and resets progress on its marked audio sample', () => {
  const before = trackAtSample(tracks, 6.5 * rate - 1);
  assert.equal(before.track, tracks[0]);
  assert.equal(before.nextArtwork, tracks[1].artworkUrl);
  assert.equal(before.elapsed, 36.5 - 1 / rate);
  const after = trackAtSample(tracks, 6.5 * rate);
  assert.equal(after.track, tracks[1]);
  assert.equal(after.elapsed, 0);
  assert.equal(trackAtSample(tracks, -31 * rate), null);
  assert.equal(trackAtSample(undefined, rate), null);
});

test('mobile metadata follows the decoder position, including delayed output, seek and stop', async t => {
  const page = Object.assign(new EventTarget(), { hidden: false });
  const previous = globalThis.document;
  globalThis.document = page;
  let stop;
  t.after(() => {
    stop?.();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const audio = Object.assign(new EventTarget(), {
    currentTime: 52, paused: false, readyState: 4, playbackRate: 1,
    buffered: { length: 1, start: () => 51, end: () => 57 }, seekable: { length: 0 },
  });
  const timing = { epoch: 10000, mediaEpoch: 15000, serverMs: 17500, tracks };
  stop = followNativeClock(audio, async () => timing);
  audio.onloadeddata();
  await Promise.resolve();
  assert.equal(stop.nowPlaying().track, tracks[0]);
  assert.equal(stop.nowPlaying().elapsed, 36);
  audio.currentTime = 52.5;
  assert.equal(stop.nowPlaying().track, tracks[1]);
  assert.equal(stop.nowPlaying().elapsed, 0);
  audio.currentTime = 52.4;
  assert.equal(stop.nowPlaying().track, tracks[0]);
  stop();
  assert.equal(stop.nowPlaying(), null);
});
