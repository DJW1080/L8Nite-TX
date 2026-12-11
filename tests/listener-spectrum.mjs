import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const source = await readFile(new URL('../public/assets/listener-spectrum.js', import.meta.url), 'utf8');
const display = await readFile(new URL('../public/assets/spectrum-display.js', import.meta.url), 'utf8');
const moduleUrl = text => 'data:text/javascript;base64,' + Buffer.from(text).toString('base64');
const { mountListenerSpectrum } = await import(moduleUrl(source.replace('./spectrum-display.js?v=peak-response', moduleUrl(display))));

test('reduced-motion draws independent intervening peaks across blocks and clears them on generation or Stop', async t => {
  const generation = 'a'.repeat(24);
  let point = { generation, seconds: .71 };
  const blocks = Array.from({ length: 3 }, () => new Uint8Array(30 * 72).fill(72));
  blocks[0][24 * 72 + 1] = 2;
  blocks[0][29 * 72 + 4] = 2;
  blocks[1][36 + 3] = 3;
  let redraw;
  const figure = {
    querySelector: () => ({}),
    querySelectorAll: () => paths,
  };
  const paths = Array.from({ length: 2 }, () => ({
    setAttribute(name, value) { this[name] = value; }, removeAttribute(name) { delete this[name]; },
    closest: () => ({ querySelector: () => ({}) }),
  }));
  const globals = { window: new EventTarget(), document: new EventTarget(),
    matchMedia: () => ({ matches: true }), cancelAnimationFrame() {},
    IntersectionObserver: class { observe() {} },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  t.mock.method(globalThis, 'fetch', async url => ({
    ok: true, arrayBuffer: () => url.includes(generation) ? blocks[Number(url.match(/(\d+)\.spectrum$/)[1])] : new Uint8Array(2160).fill(72),
  }));
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    if (ms === 250) redraw = callback;
    else assert.equal(ms, 4000);
  });
  const phase = mountListenerSpectrum(figure, new URL('http://localhost/radio-sync'), () => point);
  phase('playing');
  await new Promise(resolve => setImmediate(resolve));
  point.seconds = .96;
  redraw();
  assert.match(paths[0].d, /M11 /);
  assert.equal(paths[1].d, '');
  point.seconds = 1.21;
  redraw();
  assert.match(paths[0].d, /M41 /);
  assert.doesNotMatch(paths[0].d, /M11 /);
  assert.match(paths[1].d, /M31 /);
  point = { generation: 'b'.repeat(24), seconds: .1 };
  redraw();
  assert.equal(paths[0].d, undefined);
  await new Promise(resolve => setImmediate(resolve));
  redraw();
  assert.equal(paths[0].d, '');
  assert.equal(paths[1].d, '');
  phase('idle');
  assert.equal(paths[0].d, undefined);
  assert.equal(paths[1].d, undefined);
});
