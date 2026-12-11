import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { trackMetadata } from './broadcast-cues.mjs';

const maxStoredBytes = 4 * 1024 * 1024;

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 512) : '';
}

function isoTime(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function readArtworkId(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value) ? value : undefined;
}

function readTrack(value) {
  const title = cleanText(value?.title);
  if (!title) return null;
  const track = { title, artist: cleanText(value.artist) };
  const artworkId = readArtworkId(value.artworkId);
  if (artworkId) track.artworkId = artworkId;
  if (typeof value.key === 'string') track.key = value.key.slice(0, 100);
  if (typeof value.path === 'string') track.path = value.path.slice(0, 4096);
  return track;
}

function sameTrack(a, b) {
  return a?.title === b?.title && a?.artist === b?.artist;
}

function historyKey({ endedAt, title, artist }) {
  return JSON.stringify([endedAt, title, artist]);
}

function validSession(value) {
  return Number.isFinite(value) && value > 0 && value < 8.64e12;
}

export function createPlayHistory({ directory, maxEntries = 24 }) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError('maxEntries must be a positive integer.');

  const file = join(directory, 'play-history.json');
  let pending = Promise.resolve();
  let state;
  let lastElapsed = null;

  function enqueue(operation) {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }

  function readList(document) {
    const active = readTrack(document?.active);
    const recent = [];
    for (const entry of Array.isArray(document?.recent) ? document.recent : []) {
      const track = readTrack(entry);
      const endedAt = isoTime(entry?.endedAt);
      if (track && endedAt) recent.push({ ...track, endedAt });
      if (recent.length === maxEntries) break;
    }
    return { active: active && { ...active, startedAt: isoTime(document.active.startedAt) }, recent };
  }

  async function load() {
    if (state) return state;
    let document;
    try {
      const info = await lstat(file);
      if (info.isFile() && info.size <= maxStoredBytes) document = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    if (document?.version !== 1) document = {};
    state = readList(document);
    const cursor = document.cursor;
    if (validSession(cursor?.session) && Number.isSafeInteger(cursor.sample)) {
      state.cursor = { session: cursor.session, sample: cursor.sample, closed: cursor.closed === true };
      if (document.sampled) state.sampled = readList(document.sampled);
    }
    return state;
  }

  async function save(next) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.history-${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify({ version: 1, ...next })}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, file);
      state = next;
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  function finish(active, endedAt, recent) {
    if (!active) return recent;
    const { startedAt, ...track } = active;
    return [{ ...track, endedAt }, ...recent].slice(0, maxEntries);
  }

  // Each encoder session anchors its sample zero to wall time. Its journal can
  // include older pre-connect marks: only the last of those was on this output.
  function observeJournal(raw) {
    return enqueue(async () => {
      const journals = (Array.isArray(raw) ? raw : [raw]).filter(item =>
        validSession(item?.session) && Number.isSafeInteger(item.zero) && item.zero >= 0 && Array.isArray(item.cues));
      if (!journals.length) return false;
      await load();
      let next = state;
      for (const journal of journals) {
        const { session, zero, closedAt } = journal;
        const cursor = next.cursor;
        if (cursor && (session < cursor.session || (session === cursor.session && cursor.closed))) continue;
        const continuing = cursor?.session === session;
        const marks = new Map();
        for (const cue of [...journal.cues].reverse()) {
          if (!Number.isSafeInteger(cue?.sample)) continue;
          const sample = Math.max(zero, cue.sample);
          // Liquidsoap returns newest first; later marks before zero replace earlier ones.
          if (!continuing || sample >= cursor.sample) marks.set(sample, cue);
        }
        if (!marks.size && !validSession(closedAt)) continue;
        let { active, recent } = !continuing && next.sampled ? next.sampled : next;
        let last = continuing ? cursor.sample : zero;
        let changed = !continuing || Boolean(next.sampled);
        let firstMark = true;
        for (const [sample, cue] of [...marks].sort((a, b) => a[0] - b[0])) {
          const key = `cue:${session}:${sample}`;
          const at = new Date(Math.round(session * 1000 + (sample - zero) / 44.1)).toISOString();
          const track = readTrack({ ...trackMetadata(cue.title, cue.artist, cue.path), key, path: cue.path });
          if (continuing && sample === cursor.sample) {
            // The source can fill in metadata for an existing mark.
            if (!sameTrack(active, track) || active?.path !== track?.path) {
              active = track && { ...track, startedAt: at };
              changed = true;
            }
          } else {
            if (!continuing && firstMark && (!cursor || next.sampled)) {
              // Replace overlapping status observations on upgrade to source timing.
              recent = recent.filter(entry => entry.endedAt < at);
              if (!cursor || !active?.startedAt || active.startedAt >= at) active = null;
            }
            recent = finish(active, at, recent);
            active = track && { ...track, startedAt: at };
            changed = true;
          }
          last = sample;
          firstMark = false;
        }
        const closed = validSession(closedAt);
        if (closed) {
          recent = finish(active, new Date(Math.round(closedAt * 1000)).toISOString(), recent);
          active = null;
        }
        if (changed || closed) next = { active, recent, cursor: { session, sample: last, closed } };
      }
      if (next !== state) {
        await save(next);
        lastElapsed = null;
      }
      return true;
    });
  }

  // A legacy transmitter or a temporarily unavailable control socket can supply
  // only status observations. Keep a checkpoint so recovered cues supersede estimates.
  function observe(status, current, observedAt = Date.now()) {
    return enqueue(async () => {
      const signal = status?.state;
      if (signal !== 'on-air' && signal !== 'off-air') return;
      await load();
      const { active, recent } = state.sampled ?? state;
      const track = signal === 'on-air' ? readTrack(status) : null;
      const startedAt = signal === 'on-air' ? isoTime(status.startedAt) : null;
      const elapsed = Number.isFinite(current?.elapsed) && current.elapsed >= 0 ? current.elapsed : null;
      const replayed = elapsed !== null && elapsed < 5 && lastElapsed !== null && lastElapsed - elapsed > 1;
      const newBroadcast = active?.startedAt && startedAt && !active.key?.startsWith('cue:') && active.startedAt !== startedAt;
      const finished = active && (signal === 'off-air' || newBroadcast || (track && (!sameTrack(active, track) || replayed)));
      const nextTrack = track && (!active || finished) ? { ...track, key: randomUUID(), startedAt } : finished ? null : active;
      const path = current?.path;
      if (nextTrack === active && !finished && !(path && nextTrack && nextTrack.path !== path)) {
        lastElapsed = elapsed ?? lastElapsed;
        return;
      }
      const next = {
        active: nextTrack && { ...nextTrack, ...(path && { path }) },
        recent: finished ? finish(active, new Date(observedAt - (track && elapsed !== null ? elapsed * 1000 : 0)).toISOString(), recent) : recent,
      };
      await save(state.cursor ? { ...state, sampled: next } : next);
      lastElapsed = elapsed;
    });
  }

  function get() {
    return enqueue(async () => {
      await load();
      return (state.sampled ?? state).recent.map(({ title, artist, endedAt, artworkId }) =>
        ({ title, artist, endedAt, ...(artworkId && { artworkId }) }));
    });
  }

  function missingArtwork() {
    return enqueue(async () => {
      await load();
      const { active, recent } = state.sampled ?? state;
      return [active, ...recent].filter(track => track && !track.artworkId).map(track => ({ ...track }));
    });
  }

  function rememberArtwork(entries) {
    return enqueue(async () => {
      await load();
      const updates = new Map(entries.filter(entry => readArtworkId(entry?.artworkId))
        .map(entry => [entry.key ?? historyKey(entry), entry.artworkId]));
      let changed = false;
      function enrich(track) {
        if (!track || track.artworkId) return track;
        const id = updates.get(track.key) ?? updates.get(historyKey(track));
        if (!id) return track;
        changed = true;
        return { ...track, artworkId: id };
      }
      const apply = list => ({ active: enrich(list.active), recent: list.recent.map(enrich) });
      const next = { ...state, ...apply(state) };
      if (state.sampled) next.sampled = apply(state.sampled);
      if (changed) await save(next);
    });
  }

  return { observe, observeJournal, get, missingArtwork, rememberArtwork };
}
