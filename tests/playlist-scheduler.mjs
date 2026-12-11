import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { libraryFileId } from '../admin/playlist-recordings.mjs';
import test from 'node:test';
import { createPlaylists } from '../admin/playlists.mjs';
import { createCommitQueue } from '../admin/operation-queue.mjs';
import { createProgramSchedule } from '../admin/program-schedule.mjs';
import { createPlaylistScheduler } from '../admin/playlist-scheduler.mjs';
import { createCredentials } from '../admin/auth.mjs';
import { createAdminHandler } from '../admin/server.mjs';

async function libraryTrack(directory, name) {
  const path = join(directory, name);
  await writeFile(path, name);
  return { id: libraryFileId(name, await lstat(path, { bigint: true })), name, bytes: Buffer.byteLength(name) };
}

async function fixture(t, start = '23:00') {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-schedule-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const commands = [];
  const radio = { acceptsSelection: true, reportsSelection: true };
  let selected = { id: '', revision: '', repeat: true };
  const library = [await libraryTrack(directory, 'night-bus.mp3')];
  const playlists = createPlaylists({
    directory, libraryPath: directory, listTracks: async () => ({ tracks: library }),
    commit: createCommitQueue(),
    command: async command => {
      if (command === 'tx.selection') return radio.reportsSelection ? JSON.stringify(selected) : 'null';
      if (command.startsWith('tx.scheduled_start ')) {
        commands.push('tx.scheduled_start');
        const ticket = JSON.parse(command.slice('tx.scheduled_start '.length));
        const candidate = JSON.parse(await readFile(join(directory, 'scheduled.json')));
        assert.equal(candidate.revision, ticket.revision);
        assert.ok(Number.isFinite(ticket.deadline));
        if (radio.reply === 'expired') return 'expired';
        selected = candidate;
        return radio.reply ?? 'ok';
      }
      commands.push(command);
      if (command === 'tx.playlist' && !radio.acceptsSelection) return 'invalid';
      if (command === 'tx.playlist') selected = JSON.parse(await readFile(join(directory, 'active.json')));
      return 'ok';
    },
  });
  await playlists.save({ name: 'Night rotation', trackIds: [library[0].id] });
  const [{ id: playlistId }] = await playlists.choices();
  const settingsPath = join(directory, 'station.json');
  const show = { title: 'The night show', start, end: '01:00' };
  await writeFile(settingsPath, JSON.stringify({ scheduleTimeZone: 'Australia/Melbourne', schedule: [show] }));
  const schedule = createProgramSchedule({ directory, settingsPath, listPlaylistChoices: playlists.choices, commit: playlists.commit });
  const initial = await schedule.get();
  assert.deepEqual(initial.entries, [show]);
  const saved = await schedule.save({ ...initial, entries: [{ ...show, playlistId }] });
  const logs = [];
  const makeWorker = (options = {}) => {
    let currentTime = Date.now();
    const worker = createPlaylistScheduler({
      directory, schedule, playlists, now: () => currentTime, log: (message) => logs.push(message), ...options,
    });
    return { ...worker, tick(at = currentTime) { currentTime = at; return worker.tick(at); } };
  };
  return { directory, commands, radio, library, playlists, playlistId, schedule, saved, makeWorker };
}

test('legacy shows round-trip, and publishing rejects a stale, invalid, missing or conflicting playlist', async (t) => {
  const { saved, schedule, playlists, playlistId } = await fixture(t);
  assert.deepEqual(await schedule.get(), saved);
  await assert.rejects(schedule.save({ ...saved, revision: 'stale' }), { status: 409 });
  const [show] = saved.entries;
  await assert.rejects(schedule.save({ ...saved, entries: [{ ...show, playlistId: '/invalid' }] }), { status: 400 });
  await assert.rejects(schedule.save({ ...saved, entries: [{ ...show, playlistId: randomUUID() }] }), /no longer exists/);
  await assert.rejects(schedule.save({ ...saved, entries: [show, { ...show, title: 'Conflicting show' }] }), /overlaps/);
  await assert.rejects(playlists.remove(playlistId, schedule.get), /The night show/);
  const cleared = await schedule.save({ ...saved, entries: [{ ...show, playlistId: null }] });
  assert.deepEqual(cleared.entries, [{ title: 'The night show', start: '23:00', end: '01:00' }]);
  await playlists.remove(playlistId, schedule.get);
  await assert.rejects(schedule.save({ ...cleared, entries: [show] }), /no longer exists/);
});

test('show pictures publish atomically with the schedule and survive renaming and restart', async (t) => {
  const { schedule, saved, directory, playlists } = await fixture(t);
  const pictureUpload = await readFile(new URL('../public/assets/station-cover.jpg', import.meta.url), 'base64');
  const published = await schedule.save({ ...saved, entries: [{ ...saved.entries[0], pictureUpload }] });
  const [show] = published.entries;
  assert.match(show.pictureId, /^[a-f0-9]{64}$/);
  assert.equal(show.pictureUpload, undefined);
  const restarted = createProgramSchedule({ directory, listPlaylistChoices: playlists.choices });
  assert.deepEqual(await restarted.get(), published);
  const image = await restarted.pictureFor(show.pictureId);
  assert.equal(image.readUInt16BE(0), 0xffd8);
  await assert.rejects(restarted.save({ ...published, entries: [{ ...show, pictureUpload: 'invalid' }] }), { status: 400 });
  await assert.rejects(restarted.save({ ...published, entries: [{ ...show, pictureId: '0'.repeat(64) }] }), { status: 400 });
  assert.deepEqual(await restarted.get(), published);
  const renamed = await restarted.save({ ...published, entries: [{ ...show, title: 'Renamed show' }] });
  assert.equal(renamed.entries[0].pictureId, show.pictureId);
  await assert.rejects(schedule.save(published), { status: 409 });
  await restarted.save({ ...renamed, entries: [{ ...show, pictureId: null }] });
  assert.equal(await schedule.pictureFor(show.pictureId), null);
});

function gate() {
  let open;
  const waiting = new Promise(resolve => { open = resolve; });
  return { open, waiting };
}

test('publishing and deleting cannot orphan an assignment in either commit order', async t => {
  const { directory, library, schedule, playlists, saved, playlistId, makeWorker, commands } = await fixture(t);
  await playlists.save({ name: 'Replacement', trackIds: [library[0].id] });
  const replacement = (await playlists.choices()).find(entry => entry.name === 'Replacement').id;
  const checked = gate(), release = gate();
  const publisher = createProgramSchedule({ directory, commit: playlists.commit, listPlaylistChoices: async () => {
    const choices = await playlists.choices();
    checked.open();
    await release.waiting;
    return choices;
  } });
  const show = { ...saved.entries[0], playlistId: replacement };
  const publishing = publisher.save({ ...saved, entries: [show, { ...show, title: 'Morning', start: '01:00', end: '05:00' }] });
  await checked.waiting;
  const deletion = playlists.remove(replacement, schedule.get);
  release.open();
  const updated = await publishing;
  await assert.rejects(deletion, /The night show.*Morning/);

  const deleting = gate(), finish = gate();
  const removal = playlists.remove(playlistId, async () => {
    const current = await schedule.get();
    deleting.open();
    await finish.waiting;
    return current;
  });
  await deleting.waiting;
  const staleAssignment = schedule.save({ ...updated, entries: saved.entries });
  finish.open();
  await removal;
  await assert.rejects(staleAssignment, /no longer exists/);
  assert.deepEqual(await schedule.get(), updated);
  const at = Date.parse('2026-12-08T12:00:00Z');
  await Promise.all([makeWorker().tick(at), makeWorker().tick(at)]);
  assert.deepEqual(commands, ['tx.scheduled_start']);
  assert.equal((await playlists.list()).activePlaylistId, replacement);
});

test('overnight and nested show conflicts remain readable and can be repaired', async t => {
  const { directory, schedule, saved } = await fixture(t);
  const [night] = saved.entries;
  const morning = { title: 'Morning', start: '00:59', end: '08:00' };
  const legacy = { ...saved, entries: [morning, night] };
  await writeFile(join(directory, 'schedule.json'), JSON.stringify(legacy));
  assert.deepEqual(await schedule.get(), legacy);
  await assert.rejects(schedule.save(legacy), /Morning.*overlaps.*The night show/);
  await assert.rejects(schedule.save({ ...legacy, entries: [night, { ...morning, start: '23:20', end: '23:25' }] }), /overlaps/);
  const corrected = await schedule.save({ ...legacy, entries: [{ ...morning, start: '01:00' }, night] });
  assert.deepEqual(await schedule.get(), corrected);
});

for (const change of ['replace', 'cancel', 'change zone']) {
  test(`a waiting start honours a published schedule edit: ${change}`, async t => {
    const { makeWorker, playlists, saved, schedule, commands, library, playlistId } = await fixture(t);
    await playlists.save({ name: 'New order', trackIds: [library[0].id] });
    const replacement = (await playlists.choices()).find(p => p.id !== playlistId).id;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const worker = makeWorker({ playlists: { async withScheduledPlayout(run) {
      entered.resolve();
      await release.promise;
      return playlists.withScheduledPlayout(run);
    } } });
    const at = Date.parse('2026-12-08T12:00:00Z');
    const tick = worker.tick(at);
    await entered.promise;
    const [show] = saved.entries;
    const edited = await schedule.save({ ...saved,
      timeZone: change === 'change zone' ? 'UTC' : saved.timeZone,
      entries: [{ ...show, playlistId: change === 'cancel' ? null : replacement }],
    });
    release.resolve();
    await tick;
    if (change !== 'replace') {
      assert.deepEqual(commands, []);
      await schedule.save({ ...edited, timeZone: saved.timeZone, entries: [{ ...show, playlistId: replacement }] });
    }
    await makeWorker().tick(at);
    assert.deepEqual(commands, ['tx.scheduled_start']);
    assert.equal((await worker.status()).playlistId, replacement);
  });
}

test('expiry during staging or at the transmitter preserves the last selection and reports partial selection', async t => {
  const { playlists, playlistId, directory, radio, commands } = await fixture(t);
  await playlists.activate({ playlistId: null });
  const before = await readFile(join(directory, 'active.json'), 'utf8');
  const run = canStart => playlists.withScheduledPlayout(activate => activate({ playlistId }, { canStart, deadline: Date.now()+30000 }));
  let checks = 0;
  assert.equal((await run(() => ++checks === 1)).missed, true);
  assert.deepEqual(commands, ['tx.playlist']);
  radio.reply = 'expired';
  assert.equal((await run(() => true)).missed, true);
  assert.equal(await readFile(join(directory, 'active.json'), 'utf8'), before);
  radio.reply = 'selected-expired';
  const partial = await run(() => true);
  assert.equal(partial.missed, true);
  assert.match(partial.message, /playlist was selected/i);
  assert.equal(JSON.parse(await readFile(join(directory, 'active.json'))).id, playlistId);
  assert.deepEqual(commands, ['tx.playlist', 'tx.scheduled_start', 'tx.scheduled_start']);
});

test('the background worker activates the saved order once at station time, and preserves a manual override', async (t) => {
  const { commands, directory, library, makeWorker, playlists, playlistId } = await fixture(t);
  const start = Date.parse('2026-12-08T12:00:00Z'); // 23:00 in Melbourne.
  const worker = makeWorker({ now: () => start });
  await worker.tick(start - 60000);
  assert.deepEqual(commands, []);
  worker.start();
  t.after(() => worker.stop());
  await Promise.all([worker.tick(start), makeWorker().tick(start)]);
  assert.deepEqual(commands, ['tx.scheduled_start']);
  const active = JSON.parse(await readFile(join(directory, 'active.json')));
  assert.equal(active.id, playlistId);
  assert.deepEqual(active.tracks.map(path => basename(path)), [library[0].name]);
  assert.equal((await makeWorker().status()).state, 'started');

  await playlists.activate({ playlistId: null });
  const restarted = makeWorker();
  await restarted.tick(start + 50000);
  await restarted.tick(start + 60 * 60000); // Midnight, during the same overnight show.
  assert.deepEqual(commands, ['tx.scheduled_start', 'tx.playlist']);
  assert.equal((await playlists.list()).activePlaylistId, null);
  // An updated playlist supplies its current order at the next scheduled start.
  library.push(await libraryTrack(directory, 'last-light.mp3'));
  const [{ revision }] = (await playlists.list()).playlists;
  await playlists.save({ name: 'Night rotation', revision, trackIds: [library[1].id, library[0].id] }, playlistId);
  await restarted.tick(start + 86400000);
  assert.equal((await playlists.list()).activePlaylistId, playlistId);
  const order = JSON.parse(await readFile(join(directory, 'active.json'))).tracks;
  assert.deepEqual(order.map(path => basename(path)), [library[1].name, library[0].name]);
  for (const path of order) assert.ok(path.startsWith(join(directory, 'playout') + '/'));
});

test('a repeated station minute triggers once, and a nonexistent spring-forward minute is skipped', async (t) => {
  const { commands, makeWorker } = await fixture(t, '02:30');
  const worker = makeWorker();
  await worker.tick(Date.parse('2026-04-04T15:30:00Z'));
  await makeWorker().tick(Date.parse('2026-04-04T16:30:00Z'));
  assert.deepEqual(commands, ['tx.scheduled_start']);
  await worker.tick(Date.parse('2026-10-03T15:59:00Z')); // 01:59.
  await worker.tick(Date.parse('2026-10-03T16:00:00Z')); // 03:00.
  assert.deepEqual(commands, ['tx.scheduled_start']);
  await worker.tick(Date.parse('2026-10-04T15:30:00Z')); // 02:30 the next day.
  assert.deepEqual(commands, ['tx.scheduled_start', 'tx.scheduled_start']);
});

test('operators can distinguish a previously orphaned assignment and an unconfirmed transmitter start', async (t) => {
  const { makeWorker, playlists, directory, library, commands } = await fixture(t);
  const unconfirmed = createPlaylists({
    directory, libraryPath: directory, listTracks: async () => ({ tracks: library }),
    commit: (operation) => operation(), command: async (command) => command === 'tx.playlist' ? 'ok' : 'unavailable',
  });
  const start = Date.parse('2026-12-08T12:00:00Z');
  await makeWorker({ playlists: unconfirmed }).tick(start);
  const first = await makeWorker().status();
  assert.equal(first.state, 'unconfirmed');
  assert.match(first.message, /did not confirm starting/);
  await playlists.activate({ playlistId: null });
  // Simulate a legacy orphan from a backup created before deletion guards.
  await writeFile(join(directory, 'saved.json'), '[]');
  await makeWorker().tick(start + 86400000);
  const latest = await makeWorker().status();
  assert.equal(latest.state, 'failed');
  assert.match(latest.message, /no longer exists/);
  assert.deepEqual(commands, ['tx.playlist']);
});

test('a second process skips a claimed start even if the first process has not recorded a result', async (t) => {
  const { makeWorker, commands } = await fixture(t);
  let reportClaim;
  const claimed = new Promise((resolve) => { reportClaim = resolve; });
  let finish;
  const inFlight = new Promise((resolve) => { finish = resolve; });
  const worker = makeWorker({ playlists: { withScheduledPlayout: run => run(async () => { reportClaim(); return inFlight; }) } });
  const start = Date.parse('2026-12-08T12:00:00Z');
  const first = worker.tick(start);
  await claimed;
  try {
    const second = makeWorker();
    await second.tick(start);
    assert.equal((await second.status()).state, 'unconfirmed');
    assert.deepEqual(commands, []);
  } finally {
    finish({ confirmed: true, message: 'Transmitter enabled.' });
    await first;
  }
});

test('a failed claim leaves playback alone and the operator can still see the missed start later', async (t) => {
  const { commands, directory, makeWorker } = await fixture(t);
  await writeFile(join(directory, 'schedule-runs'), 'unavailable');
  const start = Date.parse('2026-12-08T12:00:00Z');
  const worker = makeWorker();
  await worker.tick(start);
  await worker.tick(start + 60000);
  const result = await worker.status();
  assert.equal(result.state, 'failed');
  assert.match(result.message, /Could not record/);
  assert.deepEqual(commands, []);
});

test('authenticated Schedule and playlist choices expose the current saved state and public shows omit the assignment', async (t) => {
  const { directory, library, makeWorker, playlists, playlistId } = await fixture(t);
  const credentialsPath = join(directory, 'admin-login.json');
  const password = randomUUID();
  await writeFile(credentialsPath, JSON.stringify(await createCredentials('operator', password)));
  const handle = createAdminHandler({ credentialsPath, secure: false, programDirectory: directory, operations: { playlists } });
  const server = createServer(handle);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = (path) => new URL(path, origin);
  assert.equal((await fetch(url('/transmit/playlists/choices'))).status, 401);
  const login = await fetch(url('/transmit/login'), { method: 'POST', headers: { origin }, redirect: 'manual',
    body: new URLSearchParams({ username: 'operator', password }) });
  assert.equal(login.status, 303);
  const headers = { origin, cookie: login.headers.get('set-cookie').split(';')[0], 'content-type': 'application/json' };
  async function api(path, method = 'GET', body) {
    const response = await fetch(url(path), { method, headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200, path);
    return response.json();
  }
  const choicesPath = '/transmit/playlists/choices';
  assert.deepEqual(await api(choicesPath), { playlists: [{ id: playlistId, name: 'Night rotation' }] });
  const { revision } = (await api('/transmit/playlists')).playlists[0];
  await api(`/transmit/playlists/${playlistId}`, 'PUT', { name: 'Overnight rotation', revision, trackIds: [library[0].id] });
  const deletion = await fetch(url(`/transmit/playlists/${playlistId}`), { method: 'DELETE', headers });
  assert.equal(deletion.status, 409);
  assert.match((await deletion.json()).error, /The night show/);
  assert.deepEqual(await api(choicesPath), { playlists: [{ id: playlistId, name: 'Overnight rotation' }] });
  const schedulePath = '/transmit/schedule';
  const schedule = await api(schedulePath);
  assert.equal(schedule.automation, null);
  await api(schedulePath, 'PUT', { ...schedule, entries: [{ ...schedule.entries[0], title: 'Late night' }] });
  await makeWorker().tick(Date.parse('2026-12-08T12:00:00Z'));
  const updated = await api(schedulePath);
  assert.equal(updated.automation.state, 'started');
  assert.equal(updated.automation.title, 'Late night');
  assert.equal(updated.entries[0].playlistId, playlistId);
  const published = await (await fetch(url('/radio-program'))).json();
  assert.deepEqual(published.schedule.entries, [{ title: 'Late night', start: '23:00', end: '01:00' }]);
});

const playwright = await import(process.env.L8NITE_PLAYWRIGHT || 'playwright').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && !process.env.L8NITE_PLAYWRIGHT) return null;
  throw error;
});

test('two open Playlist tabs retain conflicting drafts and refresh external source changes', {
  skip: playwright ? false : 'requires Playwright and Chrome',
}, async t => {
  const { radio, library, playlists, commands, makeWorker } = await fixture(t);
  const browser = await playwright.chromium.launch({ channel: 'chrome', args: ['--mute-audio'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const dashboard = await readFile(new URL('../admin/dashboard.html', import.meta.url), 'utf8');
  const modules = new Set(['studio-pages.js', 'playlists.js', 'transmit-api.js', 'pagination.js', 'track-search.js']);
  let pendingOnce = true;
  await context.route('http://station.test/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const name = basename(path);
    try {
      if (path === '/transmit') return route.fulfill({ contentType: 'text/html', body: dashboard });
      if (path === '/transmit/library') return route.fulfill({ json: { tracks: library } });
      if (path === '/transmit/playlists') {
        const result = await playlists.list();
        if (pendingOnce && new URL(request.url()).searchParams.get('details') === 'progressive') {
          pendingOnce = false;
          result.detailsPending = true;
          result.playlists = result.playlists.map(({ tracks, ...summary }) => summary);
        }
        return route.fulfill({ json: result });
      }
      if (request.method() === 'PUT') return route.fulfill({ json: await playlists.save(request.postDataJSON(), name) });
      if (modules.has(name)) return route.fulfill({ contentType: 'text/javascript',
        body: await readFile(new URL('../public/assets/' + name, import.meta.url)) });
      if (name === 'transmit.js') return route.fulfill({ contentType: 'text/javascript', body: 'export function refreshStatus() {}' });
      return route.fulfill({ contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript', body: '' });
    } catch (error) {
      return route.fulfill({ status: error.status || 500, json: { error: error.message } });
    }
  });
  async function openDraft(name) {
    const page = await context.newPage();
    await page.clock.install();
    await page.goto('http://station.test/transmit#playlist');
    if (name === 'First edit') {
      await page.getByText(/Checking availability/).first().waitFor();
      assert.equal(await page.getByRole('button', { name: 'Edit Night rotation' }).count(), 0);
      await page.clock.fastForward(1600);
    }
    await page.getByRole('button', { name: 'Edit Night rotation' }).click();
    await page.locator('#playlist-name').fill(name);
    return page;
  }
  const one = await openDraft('First edit');
  const two = await openDraft('Second edit');
  await one.locator('[data-save-playlist]').click();
  await one.locator('[data-playlist-editor]').waitFor({ state: 'hidden' });
  await two.locator('[data-save-playlist]').click();
  await two.locator('[data-playlist-conflict]').waitFor();
  assert.match(await two.locator('[data-playlist-saved-version]').textContent(), /First edit.*night-bus/);
  assert.equal(await two.locator('#playlist-name').inputValue(), 'Second edit');
  assert.equal(await two.locator('[data-save-playlist]').isDisabled(), true);

  await makeWorker().tick(Date.parse('2026-12-08T12:00:00Z'));
  await two.bringToFront();
  await two.evaluate(() => window.dispatchEvent(new Event('focus')));
  const source = two.locator('[data-playlist-source]');
  await source.filter({ hasText: 'Broadcast source · First edit' }).waitFor();
  assert.deepEqual(commands, ['tx.scheduled_start']);
  assert.equal(await two.locator('#playlist-name').inputValue(), 'Second edit');
  await two.locator('[data-playlist-review]').click();
  await two.locator('[data-save-playlist]').click();
  await two.locator('[data-playlist-editor]').waitFor({ state: 'hidden' });
  assert.equal((await playlists.list()).playlists[0].name, 'Second edit');

  radio.acceptsSelection = false;
  await playlists.activate({ playlistId: null });
  await two.clock.fastForward(30000);
  await source.filter({ hasText: 'Second edit · Requested: Library rotation (unconfirmed)' }).waitFor();
  radio.reportsSelection = false;
  await two.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await source.filter({ hasText: 'Broadcast source · Unknown' }).waitFor();
  radio.acceptsSelection = radio.reportsSelection = true;
  await playlists.activate({ playlistId: null });
  await two.getByRole('link', { name: 'Transmit', exact: true }).click();
  await two.getByRole('link', { name: 'Playlist', exact: true }).click();
  await source.filter({ hasText: /^Broadcast source · Library rotation$/ }).waitFor();
  assert.deepEqual(commands, ['tx.scheduled_start', 'tx.playlist', 'tx.playlist']);
});
