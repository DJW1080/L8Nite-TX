import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSkipReceipts } from '../admin/skip-receipts.mjs';
import { createCommitQueue } from '../admin/operation-queue.mjs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const playwright = await import(process.env.L8NITE_PLAYWRIGHT || 'playwright').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && !process.env.L8NITE_PLAYWRIGHT) return null;
  throw error;
});
const options = { skip: playwright ? false : 'requires Playwright and Chrome', timeout: 60000 };
const assets = new URL('../public/assets/', import.meta.url);

async function fixture(t, html, handle, fakeMicrophone = false) {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/') return response.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
    if (/^\/assets\/[\w-]+\.js$/.test(path)) {
      return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(await readFile(new URL(path.slice(8), assets)));
    }
    await handle(request, response, path);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const args = ['--mute-audio'];
  if (fakeMicrophone) args.push('--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream');
  const browser = await playwright.chromium.launch({ channel: 'chrome', args });
  t.after(() => browser.close());
  const page = await browser.newPage(fakeMicrophone ? { permissions: ['microphone'] } : {});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto('http://127.0.0.1:' + server.address().port);
  return page;
}

test('Chrome plays consecutive FLAC buffers through late or failed middle and last block requests', options, async t => {
  const blocks = Array.from({ length: 4 }, (_, seq) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error',
    '-f', 'lavfi', '-i', 'aevalsrc=' + (seq + 1) / 10 + ':s=44100:d=1', '-ac', '2', '-c:a', 'flac', '-f', 'flac', 'pipe:1']));
  for (const [slow, mode] of [[2, 'fail'], [2, 'delay'], [1, 'delay'], [1, 'expire']]) {
    await t.test(`${mode} block ${slow}`, async t => {
      let epoch, waiting, allow = false, extend = false;
      const requests = [];
      const page = await fixture(t, '<button>Play</button>', async (request, response, path) => {
        if (request.method === 'HEAD') return response.writeHead(200).end();
        if (path === '/radio-sync') {
          epoch ??= Date.now() + 150;
          return response.writeHead(200, extend ? { 'X-L8Nite-Confirm-Delivery': 'required' } : {}).end(
            JSON.stringify({ serverMs: Date.now(), epoch, generation: 'a'.repeat(24), first: 0, last: extend ? 3 : 2 }));
        }
        const seq = Number(path.match(/(\d+)\.flac$/)?.[1]);
        if (!Number.isInteger(seq)) return response.writeHead(404).end();
        requests.push({ seq, url: request.url });
        if (seq === slow && !allow) {
          if (mode === 'delay') await new Promise(resolve => { waiting = resolve; });
          else return response.writeHead(503).end();
        }
        response.writeHead(200, { 'Content-Type': 'audio/flac' }).end(blocks[seq]);
      });
      await page.evaluate(async () => {
        const { startBroadcastSync } = await import('/assets/broadcast-sync.js');
        document.querySelector('button').onclick = () => {
          const context = new AudioContext();
          window.scheduled = [];
          const create = context.createBufferSource.bind(context);
          context.createBufferSource = () => {
            const source = create();
            const start = source.start.bind(source);
            source.start = (...args) => {
              // ffmpeg mixes mono into stereo at -3 dB on each channel.
              const level = source.buffer.getChannelData(0)[100];
              window.scheduled.push(Math.round(level * Math.SQRT2 * 10) - 1);
              start(...args);
            };
            return source;
          };
          window.player = startBroadcastSync(context, new URL('/radio-sync', location.href), 0, 0, () => {},
            message => { throw new Error(message); });
        };
      });
      await page.getByRole('button').click();
      await page.waitForFunction(n => window.scheduled.length === n && window.player.position(), slow);
      assert.deepEqual(await page.evaluate(() => window.scheduled), slow === 1 ? [0] : [0, 1]);
      if (mode !== 'expire') {
        allow = true;
        waiting?.();
        await page.waitForFunction(() => window.scheduled.length === 3);
        assert.deepEqual(await page.evaluate(() => window.scheduled), [0, 1, 2]);
      } else {
        await page.waitForFunction(() => window.player.position()?.seconds >= 2);
        const error = await page.evaluate(epoch => window.player.position().seconds - (Date.now() - epoch) / 1000, epoch);
        assert.ok(Math.abs(error) < .15, 'rejoins at the current station sample');
        assert.deepEqual(await page.evaluate(() => window.scheduled), [0, 2]);
        assert.equal(requests.filter(r => r.seq === 2).length, 1);
      }
      assert.match(requests.find(r => r.seq === 0).url, /\?join=[a-f0-9]{32}$/);
      assert.ok(requests.filter(r => r.seq > 0).every(r => !r.url.includes('?join=')));
      extend = true;
      await page.waitForFunction(() => window.scheduled.includes(3));
      assert.match(requests.find(r => r.seq === 3).url, /\?join=[a-f0-9]{32}$/);
      await page.evaluate(() => window.player.stop());
    });
  }
});

test('Transmit meters follow the monitored stereo samples and clear when monitoring stops', options, async t => {
  const dashboard = await readFile(new URL('../admin/dashboard.html', import.meta.url), 'utf8');
  const html = dashboard.replace(/<link\b[^>]+>|<script\b[^>]*><\/script>/g, '') +
    '<style>.programme-spectrum{position:fixed;top:0;right:0;width:250px;pointer-events:none}</style>' +
    '<script type="module" src="/assets/transmit.js"></script>';
  const generation = 'a'.repeat(24);
  const flac = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    'aevalsrc=0.5*lt(t\\,0.5)|0.5*gte(t\\,0.5):s=44100:d=1', '-c:a', 'flac', '-f', 'flac', 'pipe:1']);
  const levels = Buffer.alloc(30 * 72, 72);
  for (let frame = 0; frame < 30; frame++) levels[frame * 72 + (frame < 15 ? 0 : 36)] = 6;

  let epoch, sendAudio = false, spectrumRequests = 0, liveEventRequests = 0;
  const page = await fixture(t, html, async (request, response, path) => {
    if (path === '/transmit/status') return response.end(JSON.stringify({ state: 'on-air', transmitter: 'enabled' }));
    if (path === '/transmit/monitor') {
      if (request.method === 'HEAD') return response.end();
      epoch ??= Date.now() + 300;
      return response.end(JSON.stringify({ serverMs: Date.now(), epoch, generation, first: 0, last: 120 }));
    }
    if (path.startsWith('/transmit/monitor/' + generation + '/') && path.endsWith('.flac')) {
      if (!sendAudio) return response.writeHead(503).end();
      return response.writeHead(200, { 'Content-Type': 'audio/flac' }).end(flac);
    }
    if (path.startsWith('/radio-sync/' + generation + '/') && path.endsWith('.spectrum')) {
      spectrumRequests++;
      return response.end(levels);
    }
    if (path === '/transmit/spectrum') liveEventRequests++;
    return response.writeHead(404).end();
  });
  await page.evaluate(() => {
    window.monitorSources = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function(when, offset) {
      window.monitorSources.push({ source: this, when, offset });
      return start.apply(this, arguments);
    };
  });
  const button = page.locator('[data-monitor]');
  const status = page.locator('[data-spectrum-status]');
  await page.waitForFunction(() => !document.querySelector('[data-monitor]').disabled);
  assert.equal(await status.textContent(), 'Standby');
  assert.equal(spectrumRequests, 0);
  const firstBlock = page.waitForResponse(r => r.url().includes('.flac'));
  await button.click();
  await firstBlock;
  assert.equal(await status.textContent(), 'Buffering');
  await button.click();
  assert.equal(await status.textContent(), 'Standby');
  assert.equal(spectrumRequests, 0);

  sendAudio = true;
  await button.click();
  for (const channel of [0, 1, 0]) {
    await page.waitForFunction(channel => {
      const paths = [...document.querySelectorAll('[data-spectrum-bars]')];
      return window.monitorSources.some(({ source, when, offset }) => {
        const seconds = offset + (source.context.currentTime - when) * source.playbackRate.value;
        // Compare in the middle of each channel's pulse, away from the transition.
        const withinPulse = seconds - channel * 0.5;
        if (withinPulse < 0.15 || withinPulse > 0.35) return false;
        const sample = Math.floor(seconds * source.buffer.sampleRate);
        return source.buffer.getChannelData(channel)[sample] > 0.4 &&
          !!paths[channel].getAttribute('d') && !paths[1 - channel].getAttribute('d');
      });
    }, channel, { timeout: 8000 });
  }
  assert.ok(spectrumRequests > 0);
  await page.evaluate(() => { document.querySelector('[data-monitor-audio]').muted = true; });
  await page.waitForFunction(() => document.querySelector('[data-spectrum-status]').textContent === 'Standby');
  await page.evaluate(() => { document.querySelector('[data-monitor-audio]').muted = false; });
  await page.waitForFunction(() => document.querySelector('[data-spectrum-status]').textContent === 'Live');
  await button.click();
  await page.evaluate(async () => { await (await import('/assets/transmit.js')).refreshStatus(); });
  assert.equal(await status.textContent(), 'Standby');
  assert.equal(await page.locator('[data-spectrum-bars][d]').count(), 0);
  assert.equal(liveEventRequests, 0);
});

test('a live microphone keeps sending frames across a failed status poll and ends on release, revocation or off-air', options, async t => {
  const dashboard = await readFile(new URL('../admin/dashboard.html', import.meta.url), 'utf8');
  const html = dashboard.replace(/<link\b[^>]+>|<script\b[^>]*><\/script>/g, '') +
    '<script type="module" src="/assets/transmit.js"></script>';
  let state = 'on-air', revoked = false, rejectedFrames = 0;
  const frames = new Map(), ended = [];
  const page = await fixture(t, html, async (request, response, path) => {
    if (path === '/transmit/status') return response.writeHead(state === 'error' ? 503 : 200).end(JSON.stringify(
      { state, microphoneAvailable: true, transmitter: state === 'off-air' ? 'disabled' : 'enabled', source: 'rotation' }));
    if (path === '/transmit') return response.writeHead(200, { 'Content-Type': 'text/html' }).end('Sign in');
    if (path === '/transmit/microphone') {
      const id = request.headers['x-talk-id'];
      if (request.method === 'POST') frames.set(id, 0);
      if (request.method === 'PUT') {
        if (revoked) {
          rejectedFrames++;
          return response.writeHead(401).end(JSON.stringify({ error: 'Session expired.' }));
        }
        assert.ok(Number(request.headers['content-length']) > 0);
        frames.set(id, frames.get(id) + 1);
      }
      if (request.method === 'DELETE') ended.push(id);
      return response.end('{}');
    }
    return response.writeHead(204).end();
  }, true);
  await page.locator('[data-mic-enable]').click();
  await page.waitForFunction(() => document.querySelector('[data-mic-state]').textContent === 'Ready', null, { timeout: 8000 })
    .catch(async error => { t.diagnostic(await page.locator('[data-mic-feedback]').textContent()); throw error; });
  const talk = page.locator('[data-mic-talk]');
  await talk.focus();
  const press = async () => {
    const first = page.waitForResponse(response => response.request().method() === 'PUT');
    await page.keyboard.down('Space');
    await first;
    return [...frames.keys()].at(-1);
  };
  const poll = () => page.evaluate(async () => { const { refreshStatus } = await import('/assets/transmit.js'); await refreshStatus(); });
  const first = await press();
  state = 'error';
  await poll();
  const before = frames.get(first);
  await page.waitForResponse(response => response.request().method() === 'PUT');
  assert.ok(frames.get(first) > before);
  assert.equal(await talk.getAttribute('aria-pressed'), 'true');
  const release = page.waitForRequest(request => request.method() === 'DELETE');
  await page.keyboard.up('Space');
  await release;
  assert.equal(await talk.getAttribute('aria-pressed'), 'false');
  state = 'on-air';
  await poll();
  const second = await press();
  state = 'off-air';
  const stopped = page.waitForResponse(response => response.request().method() === 'DELETE');
  await poll();
  await stopped;
  assert.ok(ended.includes(second));
  assert.equal(await talk.isDisabled(), true);
  assert.equal(await page.locator('[data-mic-state]').textContent(), 'Off');
  await page.keyboard.up('Space');
  state = 'on-air';
  await poll();
  await page.locator('[data-mic-enable]').click();
  await page.waitForFunction(() => document.querySelector('[data-mic-state]').textContent === 'Ready');
  await talk.focus();
  const third = await press();
  const redirected = page.waitForURL('**/transmit');
  revoked = true;
  await redirected;
  await delay(500); // More than three capture intervals after the rejected frame.
  assert.ok(frames.get(third) > 0);
  assert.equal(rejectedFrames, 1);
});

test('a studio skip with a lost response becomes a status check across a reload', options, async t => {
  const dashboard = await readFile(new URL('../admin/dashboard.html', import.meta.url), 'utf8');
  const html = dashboard.replace(/<link\b[^>]+>|<script\b[^>]*><\/script>/g, '') +
    '<script type="module" src="/assets/transmit.js"></script>';
  const actions = [];
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-studio-skip-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let advances = 0;
  const skips = createSkipReceipts(join(directory, 'receipts'), createCommitQueue(), async () => { advances++; return 'ok'; });
  const page = await fixture(t, html, async (request, response, path) => {
    if (path === '/transmit/status') return response.end(JSON.stringify({
      state: 'on-air', transmitter: 'enabled', source: 'rotation', clock: { unixMs: Date.now(), processingMs: 0 },
    }));
    if (path !== '/transmit/control') return response.writeHead(404).end();
    let bytes = '';
    for await (const chunk of request) bytes += chunk;
    const body = JSON.parse(bytes);
    actions.push(body);
    if (body.action === 'skip') {
      await skips.start(body.operationId);
      return response.destroy();
    }
    response.end(JSON.stringify(await skips.status(body.operationId)));
  });
  // The isolated fixture omits the studio tab switcher, so reveal its Transmit pane.
  await page.evaluate(() => document.querySelectorAll('[hidden]').forEach(el => el.removeAttribute('hidden')));
  const button = page.locator('[data-skip]');
  await button.click();
  await page.waitForFunction(() => document.querySelector('[data-skip]').textContent.includes('Check skip status'));
  await page.reload();
  await page.evaluate(() => document.querySelectorAll('[hidden]').forEach(el => el.removeAttribute('hidden')));
  await page.getByRole('button', { name: 'Check skip status' }).click();
  await page.waitForFunction(() => document.querySelector('[data-control-feedback]').textContent === 'Skipped the current track.');
  assert.equal(actions[0].action, 'skip');
  assert.equal(actions.at(-1).action, 'skip-status');
  assert.equal(new Set(actions.map(row => row.operationId)).size, 1);
  assert.equal(advances, 1, 'transport retries and the operator status check must never advance a second track');
});
