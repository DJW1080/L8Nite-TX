import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

// The listener modules are served directly as ES modules, including on Node 18 installations.
const source = await readFile(new URL('../public/assets/radio-clock.js', import.meta.url), 'utf8');
const { createStationClock } = await import('data:text/javascript,' + encodeURIComponent(source));

test('station time survives a device clock change and ignores a late response', (t) => {
  let ticks = 1000;
  const station = Date.UTC(2026, 11, 6);
  const wall = t.mock.method(Date, 'now', () => station + 3600000);
  t.mock.method(performance, 'now', () => ticks);
  const clock = createStationClock();
  assert.equal(clock.now(), station + 3600000);

  // 1 second round trip, including 800 ms of server processing.
  assert.equal(clock.sync({ unixMs: station, processingMs: 800 }, 0), 100);
  assert.equal(clock.now(), station + 100);
  wall.mock.mockImplementation(() => station - 3600000);
  ticks += 3000;
  assert.equal(clock.now(), station + 3100);

  clock.sync({ unixMs: station + 4000, processingMs: 50 }, 3900);
  const fresh = clock.now();
  clock.sync({ unixMs: station - 30000, processingMs: 1 }, 3800);
  clock.sync(undefined, ticks);
  assert.equal(clock.now(), fresh);
  ticks += 20000;
  clock.sync({ unixMs: station, processingMs: 0 }, ticks - 20000);
  assert.equal(clock.now(), fresh + 20000);
});
