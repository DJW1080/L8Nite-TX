import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const sampleMs = 5000;
const bucketMinutes = 5;
const historyHours = 24;
const bucketMs = bucketMinutes * 60000;
const bucketCount = historyHours * 60 / bucketMinutes;
const syncMemory = 8192;
const maxDirect = 10000;
const maxBytes = 1024 * 1024;
const count = value => Number.isSafeInteger(value) && value >= 0;
const iso = ms => ms === null ? null : new Date(ms).toISOString();

function emptyState() {
  return { version: 1, since: null, totalSessions: 0, peak: null, peakAt: null,
    sourceId: null, directIds: [], syncIds: [], buckets: [] };
}

function validState(state) {
  const time = value => value === null || (count(value) && Number.isFinite(new Date(value).getTime()));
  const ids = (array, max, pattern) => Array.isArray(array) && array.length <= max &&
    array.every(id => typeof id === 'string' && pattern.test(id));
  return state?.version === 1 && time(state.since) && count(state.totalSessions) &&
    (state.peak === null || count(state.peak)) && time(state.peakAt) &&
    (state.sourceId === null || /^[a-f0-9]{64}$/.test(state.sourceId)) &&
    ids(state.directIds, maxDirect, /^\d{1,20}$/) && ids(state.syncIds, syncMemory, /^[a-f0-9]{32}$/) &&
    Array.isArray(state.buckets) && state.buckets.length <= bucketCount &&
    state.buckets.every(b => count(b?.at) && b.at % bucketMs === 0 &&
      (b.peak === null || count(b.peak)) && count(b.sessions));
}

async function load(file) {
  let handle;
  try {
    handle = await open(file, 'r');
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid audience history file');
    const state = JSON.parse(await handle.readFile('utf8'));
    if (!validState(state)) throw new Error('Invalid audience history format');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    throw error;
  } finally {
    await handle?.close();
  }
}

async function save(directory, file, state) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = join(directory, '.audience-' + randomUUID() + '.tmp');
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(state) + '\n');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temp, file);
  } finally {
    await handle?.close();
    await unlink(temp).catch(() => {});
  }
}

// Persist the last Icecast client list and a bounded set of recent random play
// IDs. A process restart, relay generation change or repeated sample does not
// itself create a tune-in. Neither source can identify a person.
function observe(state, tick, source, directIds, sync, current, partial) {
  let added = 0;
  let changed = false;
  if (directIds !== null) {
    const old = new Set(source && state.sourceId && state.sourceId !== source ? [] : state.directIds);
    const starts = directIds.filter(id => !old.has(id)).length;
    added += starts;
    if (starts || directIds.length !== state.directIds.length || (source && state.sourceId !== source)) {
      state.directIds = directIds;
      state.sourceId = source ?? state.sourceId;
      changed = true;
    }
  }

  const seen = new Set(state.syncIds);
  const newSync = sync.ids.filter(id => !seen.has(id));
  if (newSync.length) {
    const active = new Set(sync.ids);
    state.syncIds = [...state.syncIds.filter(id => !active.has(id)), ...active].slice(-syncMemory);
    added += newSync.length;
    changed = true;
  }
  if (current === null && !added) return changed;
  state.since ??= tick;
  state.totalSessions += added;
  if (current !== null && (state.peak === null || current > state.peak)) {
    state.peak = current;
    state.peakAt = tick;
    changed = true;
  }
  const at = Math.floor(tick / bucketMs) * bucketMs;
  let bucket = state.buckets.find(b => b.at === at);
  if (!bucket) {
    state.buckets = state.buckets.filter(b => b.at > at - bucketCount * bucketMs && b.at < at);
    bucket = { at, sessions: 0, peak: null };
    state.buckets.push(bucket);
    changed = true;
  }
  if (partial && (!state.peakIsLowerBound || !bucket.peakIsLowerBound)) {
    state.peakIsLowerBound = true;
    bucket.peakIsLowerBound = true;
    changed = true;
  }
  bucket.sessions += added;
  if (current !== null && (bucket.peak === null || current > bucket.peak)) {
    bucket.peak = current;
    changed = true;
  }
  return changed;
}

function series(state, tick) {
  const buckets = new Map(state?.buckets.map(b => [b.at, b]));
  const latest = Math.floor(tick / bucketMs) * bucketMs;
  return Array.from({ length: bucketCount }, (_, index) => {
    const at = latest - (bucketCount - 1 - index) * bucketMs;
    const bucket = buckets.get(at);
    return { at: iso(at), peak: bucket?.peak ?? null, sessions: bucket?.sessions ?? null,
      ...(bucket?.peakIsLowerBound && { peakIsLowerBound: true }) };
  });
}

export function createAudienceHistory({ directory, listenerTelemetry, syncAudience, now = Date.now }) {
  const file = join(directory, 'audience-history.json');
  let state;
  let dirty = false;
  let storageError = false;
  let pending;
  let cached;
  let sampled;
  let polling;
  let timer;

  async function sample() {
    const raw = await Promise.resolve().then(() => listenerTelemetry.get()).catch(() => ({
      state: 'unavailable', listeners: null, bytesPerSecond: null, totalBytes: null, sampledAt: null,
    }));
    const { sourceId, ...traffic } = raw;
    const sync = syncAudience();
    const tick = now();
    const directIds = Array.isArray(traffic.listeners) && traffic.listeners.length <= maxDirect
      ? [...new Set(traffic.listeners.map(row => row.id))] : null;
    const direct = directIds?.length ?? null;
    const synced = sync.complete ? sync.ids.length : null;
    const current = direct !== null && synced !== null ? direct + synced : null;
    const knownCurrent = (direct ?? 0) + sync.ids.length;
    const measured = current ?? (knownCurrent || (sync.unattributed || sync.trackingFull ? 0 : null));
    const source = sourceId ? createHash('sha256').update(sourceId).digest('hex') : null;

    try {
      state ??= await load(file);
      if (observe(state, tick, source, directIds, sync, measured, current === null)) dirty = true;
      if (dirty) {
        await save(directory, file, state);
        dirty = false;
      }
      storageError = false;
    } catch (error) {
      if (!storageError) console.error('Could not persist audience history:', error.message);
      storageError = true;
    }
    cached = { ...traffic, syncListeners: sync.rows ?? [], studioMonitors: sync.monitorRows ?? [], syncComplete: sync.complete, audience: { current, direct, synced, knownCurrent, knownSynced: sync.ids.length,
      unattributed: Boolean(sync.unattributed), trackingFull: Boolean(sync.trackingFull), healthCheck: Boolean(sync.healthCheck),
      peakIsLowerBound: Boolean(state?.peakIsLowerBound),
      totalSessions: state?.since != null ? state.totalSessions : null,
      peak: state?.peak ?? null, peakAt: iso(state?.peakAt ?? null), since: iso(state?.since ?? null),
      sampledAt: iso(tick), bucketMinutes, historyHours, series: series(state, tick), storageAvailable: !storageError } };
    sampled = tick;
    return cached;
  }

  function refresh() {
    pending ??= sample().finally(() => { pending = undefined; });
    return pending;
  }
  function get() {
    const tick = now();
    return pending ?? (cached && tick >= sampled && tick - sampled < sampleMs ? Promise.resolve(cached) : refresh());
  }
  async function poll(token) {
    try { await refresh(); }
    catch (error) { console.error('Could not sample audience:', error.message); }
    finally { if (polling === token) timer = setTimeout(poll, sampleMs, token).unref(); }
  }
  function start() {
    if (polling) return;
    polling = Symbol();
    void poll(polling);
  }
  function stop() { polling = undefined; clearTimeout(timer); }

  return { get, start, stop };
}
