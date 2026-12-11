import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { audioDemuxer, audioFileFingerprint } from './audio-tags.mjs';

const run = promisify(execFile);
export const levelLimits = { loudness: -14, truePeak: -1 };

export async function measureLevels(path) {
  const demuxer = audioDemuxer(path);
  const input = ['-protocol_whitelist', 'file', '-f', demuxer];
  if (demuxer === 'mov') input.push('-enable_drefs', '0');
  const ffmpeg = process.env.L8NITE_FFMPEG || 'ffmpeg';
  const args = ['-nostdin', '-hide_banner', '-nostats', '-v', 'info', '-xerror',
    '-threads', '1', '-filter_threads', '1', ...input, '-i', path, '-map', '0:a:0', '-map_metadata', '-1',
    '-af', 'ebur128=peak=true:framelog=verbose', '-f', 'null', '-'];
  const lowPriority = process.platform === 'linux';
  const { stderr } = await run(lowPriority ? 'nice' : ffmpeg, lowPriority ? ['-n', '15', ffmpeg, ...args] : args,
    { timeout: 2 * 60 * 60_000, maxBuffer: 1024 * 1024, windowsHide: true });
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const integrated = /Integrated loudness:\s*I:\s*(-?\d+\.\d+|-inf) LUFS/.exec(summary);
  const peak = /True peak:\s*Peak:\s*(-?\d+\.\d+|-inf) dBFS/.exec(summary);
  if (!integrated || !peak) throw new Error('No EBU R128 summary');
  const loudness = Number(integrated[1]);
  return { loudness: loudness > -70 ? loudness : null, truePeak: peak[1] === '-inf' ? null : Number(peak[1]) };
}

export function createLibraryLevels(libraryPath, cacheFile, fileInfo) {
  const results = new Map();
  const queue = new Map();
  let wanted = new Map();
  let active;
  let loading;
  let dirty = false;
  let writing = false;
  let saveTimer;

  async function load() {
    try {
      const cache = JSON.parse(await readFile(cacheFile, 'utf8'));
      if (cache.version === 1) {
        for (const [id, row] of Object.entries(cache.tracks)) {
          if (typeof row?.source === 'string' && (Number.isFinite(row.failedAt) ||
            [row.loudness, row.truePeak].every(n => n === null || Number.isFinite(n)))) results.set(id, row);
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Rebuilding the library loudness cache.');
    }
  }

  function saveSoon(delay = 1000) {
    dirty = true;
    if (saveTimer || writing) return;
    saveTimer = setTimeout(async () => {
      saveTimer = undefined;
      writing = true;
      dirty = false;
      const temp = cacheFile + '.' + randomUUID();
      try {
        await mkdir(dirname(cacheFile), { recursive: true, mode: 0o700 });
        await writeFile(temp, JSON.stringify({ version: 1, tracks: Object.fromEntries(results) }), { mode: 0o600, flag: 'wx' });
        await rename(temp, cacheFile);
      } catch (error) {
        dirty = true;
        console.warn('Could not save library loudness cache:', error.code);
        await unlink(temp).catch(() => {});
      } finally {
        writing = false;
        if (dirty) saveSoon(5000);
      }
    }, delay);
    saveTimer.unref();
  }

  async function drain() {
    if (active) return;
    for (const [id, track] of queue) {
      queue.delete(id);
      active = track;
      const path = join(libraryPath, track.name);
      try {
        if (audioFileFingerprint(await fileInfo(path)) !== track.source) continue;
        const values = await measureLevels(path);
        if (wanted.get(id) === track.source && audioFileFingerprint(await fileInfo(path)) === track.source) {
          results.set(id, { source: track.source, ...values });
          saveSoon();
        }
      } catch {
        if (wanted.get(id) === track.source) {
          results.set(id, { source: track.source, failedAt: Date.now() });
          saveSoon();
        }
      } finally {
        active = undefined;
      }
    }
  }

  function describe(tracks) {
    wanted = new Map(tracks.map(t => [t.id, t.source]));
    for (const [id, row] of results) {
      if (wanted.get(id) !== row.source || (row.failedAt && Date.now() - row.failedAt >= 3_600_000)) {
        results.delete(id);
        saveSoon();
      }
    }
    for (const [id, t] of queue) if (wanted.get(id) !== t.source) queue.delete(id);
    const levels = new Map();
    for (const track of tracks) {
      const row = results.get(track.id);
      if (row?.failedAt) {
        levels.set(track.id, { state: 'failed' });
      } else if (row) {
        const { loudness, truePeak } = row;
        levels.set(track.id, { state: 'ready', loudness, truePeak,
          loud: loudness !== null && loudness > levelLimits.loudness,
          highPeak: truePeak !== null && truePeak > levelLimits.truePeak });
      } else {
        const scanning = active?.id === track.id && active.source === track.source;
        levels.set(track.id, { state: scanning ? 'scanning' : 'queued' });
        if (!scanning) queue.set(track.id, track);
      }
    }
    void drain();
    return levels;
  }

  return { ready: () => loading ??= load(), describe };
}
