import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, get } from 'node:http';
import { extname, join } from 'node:path';
import { createBroadcastSync } from '../admin/broadcast-sync.mjs';
import { createAudienceHistory } from '../admin/audience-history.mjs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// Set L8NITE_PLAYWRIGHT to an installed Playwright entry point on machines
// that keep browser QA dependencies outside the station (which ships no npm dependencies).
const playwright = await import(process.env.L8NITE_PLAYWRIGHT || 'playwright').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && !process.env.L8NITE_PLAYWRIGHT) return null;
  throw error;
});
const options = { skip: playwright ? false : 'requires Playwright and Chrome for native FLAC', timeout: 75000 };
const publicFiles = new URL('../public/', import.meta.url);

async function openStation(t, handle = () => false) {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (handle(path, response, request)) return;
    const json = {
      '/radio-status': { icestats: { source: { mount: '/studio.ogg', title: 'Recovery test' } } },
      '/radio-program': { recentlyPlayed: [] }, '/radio-now-playing': {}, '/radio-visit': {},
    }[path];
    if (json) return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(json));
    try {
      const file = new URL('.' + (path === '/' ? '/index.html' : path), publicFiles);
      if (!file.href.startsWith(publicFiles.href)) throw new Error();
      const content = await readFile(file);
      const mime = { '.js': 'text/javascript', '.json': 'application/json', '.html': 'text/html',
        '.css': 'text/css', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' }[extname(file.pathname)];
      response.writeHead(200, { 'Content-Type': mime || 'application/octet-stream' }).end(content);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await playwright.chromium.launch({ channel: 'chrome', args: ['--mute-audio'] });
  t.after(() => browser.close());
  const page = await browser.newPage(playwright.devices['Pixel 7']);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  return { page, origin: 'http://127.0.0.1:' + server.address().port };
}

test('station settings exhaust a bounded retry budget and a manual retry starts one status poll', options, async t => {
  let requests = 0;
  let recover;
  let status;
  let polls = 0;
  const { page, origin } = await openStation(t, (path, response) => {
    if (path === '/station.json') {
      requests++;
      if (requests <= 5) response.writeHead(503).end();
      else recover = () => response.end(JSON.stringify({ mode: 'live', mount: '/studio.ogg', statusUrl: './radio-status' }));
      return true;
    }
    if (path === '/radio-status') {
      polls++;
      status = () => response.end(JSON.stringify({ icestats: { source: { mount: '/studio.ogg' } } }));
      return true;
    }
  });
  await page.clock.install();
  await page.goto(origin);
  const retry = page.locator('#listen').getByRole('button', { name: 'Retry station settings' });
  // Each retry is scheduled after the previous fetch has settled.
  await retry.waitFor();
  for (const [i, backoff] of [1000, 2000, 4000, 8000].entries()) {
    await page.clock.fastForward(backoff);
    await page.waitForFunction(() => !document.querySelector('[data-retry]').disabled);
    assert.equal(requests, i + 2);
  }
  await page.clock.fastForward(60000);
  assert.equal(requests, 5);
  await retry.click();
  const wake = () => page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await wake();
  assert.equal(requests, 6, 'one settings fetch while the manual retry is pending');
  const statusRequest = page.waitForRequest(request => request.url().endsWith('/radio-status'));
  recover();
  await statusRequest;
  await page.waitForFunction(() => !document.querySelector('[data-play]').disabled);
  await wake();
  await wake();
  assert.equal(polls, 1, 'one pending status fetch across repeated visibility/page restore events');
  status();
  await page.getByText('On air', { exact: true }).waitFor();
  assert.equal(await retry.isVisible(), false);
});

function flac(seconds) {
  const result = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440:sample_rate=44100', '-ac', '2', '-t', String(seconds),
    '-c:a', 'flac', '-f', 'flac', 'pipe:1'], { maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr?.toString());
  return result.stdout;
}

test('repeated native failures in the background stop at the retry limit', options, async t => {
  const { page, origin } = await openStation(t);
  await page.addInitScript(() => {
    window.playAttempts = 0;
    HTMLMediaElement.prototype.play = () => {
      window.playAttempts++;
      return Promise.reject(new DOMException('Synthetic transport failure', 'NetworkError'));
    };
  });
  await page.clock.install();
  await page.goto(origin);
  await page.getByText('On air', { exact: true }).waitFor();
  await page.locator('#listen [data-play]').click();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  for (const [i, backoff] of [1000, 2000, 4000, 8000].entries()) {
    await page.clock.fastForward(backoff);
    assert.equal(await page.evaluate(() => window.playAttempts), i + 2);
  }
  await page.clock.fastForward(60000);
  assert.equal(await page.evaluate(() => window.playAttempts), 5);
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('#listen').getByRole('button', { name: 'Retry live audio' }).waitFor();
  assert.equal(await page.evaluate(() => window.playAttempts), 5);
});

test('a phone recovers settings and native FLAC, honors Stop, and accepts a gesture after OS rejection', options, async t => {
  const short = flac(3), long = flac(90);
  const streams = new Map();
  const timeReads = new Set();
  const listenerIds = [];
  let interrupt;
  let settings = 0;
  const { page, origin } = await openStation(t, (path, response, request) => {
    if (path === '/station.json' && ++settings === 1) { response.writeHead(503).end(); return true; }
    const match = path.match(/^\/radio-sync\/mobile-([a-f0-9]{32})\.(flac|json)$/);
    if (!match) return false;
    const [, listener, extension] = match;
    const id = new URL(request.url, 'http://localhost').searchParams.get('connection');
    assert.match(id, /^[a-f0-9]{32}$/);
    if (extension === 'json') {
      const mediaEpoch = streams.get(id);
      if (mediaEpoch) timeReads.add(id);
      response.end(JSON.stringify({ mediaEpoch: mediaEpoch ?? null, serverMs: Date.now() }));
    } else {
      listenerIds.push(listener);
      streams.set(id, Date.now());
      response.writeHead(200, { 'Content-Type': 'audio/flac', 'Accept-Ranges': 'none' });
      // Exercise both a clean end and a destroyed socket, as on relay exit.
      if (streams.size === 1) response.end(short);
      else if (streams.size === 2) {
        response.write(short);
        interrupt = () => response.destroy();
      }
      else response.write(long);
    }
    return true;
  });
  await page.addInitScript(() => {
    window.attempts = [];
    window.Audio = class extends Audio {
      play() {
        window.attempts.push(this);
        this.staleDisconnect = this.onended;
        if (window.blockNextPlay) {
          window.blockNextPlay = false;
          return Promise.reject(new DOMException('Synthetic OS gesture requirement', 'NotAllowedError'));
        }
        return super.play();
      }
    };
    const media = navigator.mediaSession;
    window.mediaActions = {};
    const register = media.setActionHandler.bind(media);
    media.setActionHandler = (action, handler) => {
      window.mediaActions[action] = handler;
      register(action, handler);
    };
  });
  await page.goto(origin);
  assert.equal(new URL(page.url()).origin, origin);
  assert.equal(await page.title(), 'L8Nite TX — Live Online Radio');
  await page.locator('#listen').getByRole('button', { name: 'Retry station settings' }).waitFor();
  await page.getByText('On air', { exact: true }).waitFor();
  assert.equal(settings, 2);
  const main = page.locator('#listen');
  const play = main.locator('[data-play]');
  await play.click();
  const playing = attempt => page.waitForFunction(n => {
    const audio = window.attempts[n - 1];
    return audio && !audio.paused && audio.currentTime > .12;
  }, attempt);
  await playing(1);
  await play.click();
  await page.getByRole('dialog').waitFor();
  await playing(2);
  assert.equal(streams.size, 2, 'only the original stream and its replacement started');
  const secondId = [...streams.keys()][1];
  for (let i = 0; i < 25 && !timeReads.has(secondId); i++) await delay(100);
  assert.ok(timeReads.has(secondId), 'replacement samples its own relay anchor');
  await page.waitForFunction(epoch => Math.abs(Date.now() - epoch - 1000 * window.attempts[1].currentTime) < 200,
    streams.get(secondId));
  const restored = await page.evaluate(() => {
    const [first, second] = window.attempts;
    first.staleDisconnect();
    return { retired: first.paused && !first.hasAttribute('src'), volume: second.volume,
      dialog: document.querySelector('dialog').open, state: navigator.mediaSession.playbackState,
      sources: window.attempts.filter(audio => audio.hasAttribute('src')).length };
  });
  assert.deepEqual(restored, { retired: true, volume: .3, dialog: true, state: 'playing', sources: 1 });
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForFunction(() => window.attempts[1].volume === .7);
  await main.locator('[data-mute]').click();
  await page.evaluate(() => { window.blockNextPlay = true; });
  interrupt();
  const retry = main.getByRole('button', { name: 'Retry live audio' });
  await retry.waitFor().catch(async error => {
    t.diagnostic(await page.locator('#listen [data-message]').textContent());
    t.diagnostic(JSON.stringify(await page.evaluate(() => window.attempts.map(audio => ({
      time: audio.currentTime, paused: audio.paused, ended: audio.ended, error: audio.error?.code,
      network: audio.networkState, ready: audio.readyState, source: audio.getAttribute('src'),
    })))));
    throw error;
  });
  assert.equal(await page.evaluate(() => window.attempts.length), 3);
  await retry.click();
  await playing(4);
  assert.equal(await page.evaluate(() => window.attempts.at(-1).muted), true);
  await play.click();
  await page.evaluate(() => window.attempts.at(-1).dispatchEvent(new Event('ended')));
  await page.getByRole('button', { name: 'Stop listening', exact: true }).click();
  await delay(2200);
  assert.equal(await page.evaluate(() => window.attempts.length), 4, 'Stop canceled the queued reconnect');
  assert.equal(await play.getAttribute('aria-label'), 'Play');
  await page.evaluate(() => window.mediaActions.play());
  await playing(5);
  assert.equal(streams.size, 4, 'each successful transport gets its own timing anchor');
  assert.equal(new Set(listenerIds.slice(0, -1)).size, 1, 'automatic and manual retries reuse the listening session');
  assert.notEqual(listenerIds.at(-1), listenerIds[0], 'Play after Stop starts a new tune-in');
  await page.evaluate(() => window.mediaActions.pause());
  assert.equal(await play.getAttribute('aria-label'), 'Play');
  assert.equal(await page.evaluate(() => window.attempts.filter(audio => !audio.paused).length), 0);
});


test('the mobile player replaces its occupied relay slot and counts one tune-in across a network change', options, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-phone-relay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'programme.flac');
  await writeFile(source, flac(22));
  const relay = createBroadcastSync(source, { maxMobile: 1, maxMobilePerAddress: 1 });
  let sampleTime = Date.now();
  const stats = createAudienceHistory({ directory: dir, syncAudience: relay.audience, now: () => sampleTime,
    listenerTelemetry: { get: () => ({ listeners: [] }) } });
  const transports = [];
  const service = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    return relay(req, res, url.pathname, { address: transports.length < 2 ? 'wifi' : 'cellular' });
  });
  await new Promise(r => service.listen(0, '127.0.0.1', r));
  t.after(() => { service.closeAllConnections(); return new Promise(r => service.close(r)); });
  const upstream = 'http://127.0.0.1:' + service.address().port;
  const { page, origin } = await openStation(t, (path, response, request) => {
    if (!path.startsWith('/radio-sync')) return false;
    if (path.endsWith('.flac')) transports.push(new URL(request.url, upstream));
    // Keep the old upstream socket alive after the simulated handset disconnects.
    // The relay must admit and retire it itself while the single slot is occupied.
    get(upstream + request.url, incoming => {
      response.writeHead(incoming.statusCode, incoming.headers);
      incoming.on('error', () => response.destroy());
      incoming.pipe(response);
      response.once('close', () => { incoming.unpipe(response); incoming.resume(); });
    }).on('error', () => response.destroy());
    return true;
  });
  await page.addInitScript(() => {
    window.receivers = [];
    window.Audio = class extends Audio {
      play() { window.receivers.push(this); return super.play(); }
    };
  });
  await page.goto(origin);
  await page.getByText('On air', { exact: true }).waitFor();
  await page.locator('#listen [data-play]').click();
  const playing = n => page.waitForFunction(i => {
    const player = window.receivers[i];
    return player && !player.paused && player.currentTime > .2;
  }, n);
  await playing(0);
  const before = (await stats.get()).audience;
  assert.deepEqual([before.current, before.totalSessions], [1, 1]);
  const denied = await fetch(upstream + '/radio-sync/mobile-' + 'a'.repeat(32) + '.flac');
  assert.equal(denied.status, 503);
  await denied.body.cancel();
  await page.evaluate(() => window.receivers[0].dispatchEvent(new Event('ended')));
  await playing(1);
  assert.equal(transports.length, 2);
  const [first, second] = transports;
  assert.equal(first.pathname, second.pathname);
  assert.notEqual(first.search, second.search);
  async function anchor(url) {
    return (await (await fetch(upstream + url.pathname.replace('.flac', '.json') + url.search)).json()).mediaEpoch;
  }
  assert.equal(await anchor(first), null);
  assert.ok(Number.isFinite(await anchor(second)));
  sampleTime += 6000;
  const after = (await stats.get()).audience;
  assert.deepEqual([after.current, after.totalSessions, after.peak], [1, 1, 1]);
  await page.locator('#listen [data-play]').click();
  await page.getByRole('button', { name: 'Stop listening', exact: true }).click();
});

test('listener controls have distinct names and both views use the published schedule zone across midnight', options, async t => {
  const entries = [{ title: 'Late set', start: '18:00', end: '00:00' }, { title: 'Early set', start: '00:00', end: '06:00' }];
  const { page, origin } = await openStation(t, (path, res) => {
    if (path !== '/radio-program') return false;
    res.end(JSON.stringify({ schedule: { timeZone: 'UTC', entries } }));
    return true;
  });
  await page.clock.install({ time: new Date('2026-12-10T23:59:00Z') });
  await page.goto(origin);
  const mute = page.getByRole('button', { name: 'Mute', exact: true });
  assert.equal((await mute.innerText()).trim(), 'Mute');
  await mute.focus();
  await page.keyboard.press('Space');
  assert.equal(await mute.getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('Enter');
  assert.equal(await mute.getAttribute('aria-pressed'), 'false');
  await page.keyboard.press('Tab');
  assert.ok(await page.getByRole('slider', { name: 'Volume', exact: true }).evaluate(el => el === document.activeElement));
  await page.getByRole('link', { name: 'Schedule', exact: true }).first().click();
  const caption = page.locator('[data-schedule-zone]');
  await page.waitForFunction(() => document.querySelector('[data-schedule-zone]').textContent.includes('UTC'));
  assert.match(await caption.innerText(), /Thursday,? 10 December 2026 · UTC/);
  await page.clock.fastForward(61000);
  assert.match(await caption.innerText(), /Friday,? 11 December 2026 · UTC/);
  assert.match(await page.locator('.schedule-row[data-active]').innerText(), /Early set/);
  await page.getByRole('link', { name: 'About', exact: true }).click();
  assert.equal((await page.locator('[data-about-zone]').innerText()).trim(), 'Programme times are shown in UTC.');
});
