import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const minuteMs = 60000;
const dayMs = 24 * 60 * minuteMs;
const runName = /^\d{4}-\d{2}-\d{2}_\d{4}_[a-f0-9]{16}\.json$/;
const missedStart = { state: 'missed', message: 'The scheduled start minute has passed. Playback was left as selected.' };

function stationMinute(at, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  const { year, month, day, hour, minute } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { date: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}

export function createPlaylistScheduler({ directory, schedule, playlists, now = Date.now, log = console.error }) {
  const runs = join(directory, 'schedule-runs');
  let timer;
  let running = false;
  const checks = new Map();
  let lastCheck = Promise.resolve();
  let lastError;
  let failedRecord;

  async function store(path, record, claim = false) {
    const temporary = join(runs, `.${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(record) + '\n');
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Linking a complete claim exclusively protects a slot across restarts and overlapping workers.
      if (claim) {
        try {
          await link(temporary, path);
        } catch (error) {
          if (error.code === 'EEXIST') return false;
          throw error;
        }
      } else await rename(temporary, path);
      if (process.platform !== 'win32') {
        const folder = await open(runs, 'r');
        try { await folder.sync(); } finally { await folder.close(); }
      }
      return true;
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  async function startPlaylist(activate, playlistId, canStart, deadline) {
    if (!canStart()) return missedStart;
    try {
      const result = await activate({ playlistId }, { canStart, deadline });
      if (result.missed) return { state: 'missed', message: result.message ?? missedStart.message };
      return { state: result.confirmed ? 'started' : 'unconfirmed', message: result.message };
    } catch (error) {
      return { state: 'failed', message: error.message };
    }
  }

  async function runPublished(at, minute, activate) {
    const { entries, timeZone } = await schedule.get();
    if (!entries.some((entry) => entry.playlistId)) return;
    const { date, time } = stationMinute(at, timeZone);
    const show = entries.find((entry) => entry.playlistId && entry.start === time);
    if (!show) return;

    const zoneKey = createHash('sha256').update(timeZone).digest('hex').slice(0, 16);
    const path = join(runs, `${date}_${time.replace(':', '')}_${zoneKey}.json`);
    const canStart = () => Math.floor(now() / minuteMs) === minute;
    const record = {
      at: new Date(at).toISOString(), title: show.title, playlistId: show.playlistId, timeZone,
      ...(canStart() ? { state: 'unconfirmed', message: 'The scheduled start has not been confirmed.' } : missedStart),
    };
    try {
      await mkdir(runs, { recursive: true, mode: 0o700 });
      if (!await store(path, record, true)) return;
    } catch (error) {
      failedRecord = { ...record, state: 'failed', message: 'Could not record the scheduled start. Playback was left as selected.' };
      throw error;
    }

    // Never retry an ambiguous start. Replaying it could interrupt a later manual selection.
    if (record.state === 'unconfirmed') {
      Object.assign(record, await startPlaylist(activate, show.playlistId, canStart, (minute + 1) * minuteMs));
      try {
        await store(path, record);
      } catch (error) {
        failedRecord = { ...record, state: 'warning', message: `${record.message} Could not save this result.` };
        throw error;
      }
    }
    failedRecord = null;
    if (record.state !== 'started') log(`Scheduled playlist for "${show.title}": ${record.message}`);

    const cutoff = new Date(at - 8 * dayMs).toISOString().slice(0, 10);
    const files = await readdir(runs);
    await Promise.all(files.filter((name) => runName.test(name) && name.slice(0, 10) < cutoff)
      .map((name) => unlink(join(runs, name)).catch((error) => { if (error.code !== 'ENOENT') throw error; })));
  }

  async function run(at, minute) {
    const { entries, timeZone } = await schedule.get();
    const { time } = stationMinute(at, timeZone);
    if (!entries.some(entry => entry.playlistId && entry.start === time)) return;
    // Publication uses this same queue. Resolve the current slot and claim it only
    // after preceding edits commit, keeping the lock through the transmitter decision.
    await playlists.withScheduledPlayout(activate => runPublished(at, minute, activate));
  }

  function tick(at = now()) {
    const minute = Math.floor(at / minuteMs);
    if (checks.has(minute)) return checks.get(minute);
    // Retain each observed minute while a previous check is awaiting storage or the transmitter.
    lastCheck = lastCheck.then(() => run(at, minute)).then(() => { lastError = null; }).catch((error) => {
      const message = `Playlist automation could not complete its check. ${error.message}`;
      if (lastError?.message !== message) log(message);
      lastError = { state: 'failed', at: new Date(at).toISOString(), message };
    }).finally(() => { checks.delete(minute); });
    checks.set(minute, lastCheck);
    return lastCheck;
  }

  async function status() {
    const issue = failedRecord ?? lastError;
    try {
      const files = (await readdir(runs)).filter((name) => runName.test(name)).sort();
      if (!files.length) return issue ?? null;
      // Include nearby civil dates so zone changes and repeated clock hours sort by the actual instant.
      const latestDate = files.at(-1).slice(0, 10);
      const cutoff = new Date(Date.parse(latestDate) - 2 * dayMs).toISOString().slice(0, 10);
      const recent = await Promise.all(files.filter((file) => file.slice(0, 10) >= cutoff)
        .map(async (file) => JSON.parse(await readFile(join(runs, file), 'utf8'))));
      const latest = recent.sort((a, b) => b.at.localeCompare(a.at))[0];
      return issue && issue.at >= latest.at ? issue : latest;
    } catch (error) {
      if (issue) return issue;
      if (error.code === 'ENOENT') return null;
      return { state: 'failed', message: 'The last scheduled playlist start could not be read.' };
    }
  }

  function start() {
    if (running) return;
    running = true;
    const check = () => {
      if (!running) return;
      void tick();
      timer = setTimeout(check, minuteMs - now() % minuteMs);
      timer.unref();
    };
    check();
  }

  function stop() {
    running = false;
    clearTimeout(timer);
  }

  return { start, stop, tick, status };
}
