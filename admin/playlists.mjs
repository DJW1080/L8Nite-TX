import { createRecordings } from './playlist-recordings.mjs';
import { createPlaylistSwitches } from './playlist-switches.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { OperationError } from './operation-error.mjs';

const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const trackIdPattern = /^[a-f0-9]{64}$/;
const maxTracks = 100;
const maxPlaylists = 100;
const maxStoredBytes = 8 * 1024 * 1024;
const libraryState = { id: '', revision: '', repeat: true, tracks: [] };

export function validPlaylistId(value) {
  return typeof value === 'string' && idPattern.test(value);
}

function validName(name) {
  return typeof name === 'string' && name.trim() === name && name.length >= 1 && name.length <= 80 &&
    !/[\u0000-\u001f\u007f]/u.test(name);
}

function validTrackName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && name !== '.' && name !== '..' &&
    !/[\\/\u0000-\u001f\u007f]/u.test(name);
}

function validTrack(track) {
  return track && typeof track.id === 'string' && trackIdPattern.test(track.id) && validTrackName(track.name) &&
    (track.digest === undefined || (typeof track.digest === 'string' && trackIdPattern.test(track.digest))) &&
    (track.bytes === undefined || (Number.isSafeInteger(track.bytes) && track.bytes >= 0));
}

function validSaved(value) {
  return Array.isArray(value) && value.length <= maxPlaylists &&
    value.every((entry) => entry && validPlaylistId(entry.id) &&
      (entry.revision === undefined || validPlaylistId(entry.revision) ||
        (typeof entry.revision === 'string' && trackIdPattern.test(entry.revision))) &&
      validName(entry.name) && Array.isArray(entry.tracks) && entry.tracks.length <= maxTracks &&
      entry.tracks.every(validTrack)) && new Set(value.map(({ id }) => id)).size === value.length;
}

function missingPlaylist() {
  return new OperationError(404, 'This playlist no longer exists.');
}

function playlistRevision(entry) {
  // Legacy lists need a stable version even before the offline migration has run.
  return entry.revision ?? createHash('sha256').update(JSON.stringify([entry.name, entry.tracks])).digest('hex');
}

export function createPlaylists({ directory, libraryPath, listTracks, commit, command, getLibraryVersion = () => 0, recordings = createRecordings(directory, libraryPath) }) {
  const savedFile = join(directory, 'saved.json');
  const activeFile = join(directory, 'active.json');
  const scheduledFile = join(directory, 'scheduled.json');

  function validActive(value) {
    return value && (value.id === '' || validPlaylistId(value.id)) &&
      (value.revision === '' || validPlaylistId(value.revision)) &&
      typeof value.repeat === 'boolean' && Array.isArray(value.tracks) && value.tracks.length <= maxTracks &&
      value.tracks.every((path) => typeof path === 'string' && isAbsolute(path) &&
        (validTrackName(relative(libraryPath, path)) || recordings.pinned(path)));
  }

  async function readState(file, fallback, validate) {
    try {
      if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid playlist directory');
      const info = await lstat(file).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!info) return fallback;
      if (!info.isFile() || info.size > maxStoredBytes) throw new Error('Invalid playlist file');
      const state = JSON.parse(await readFile(file, 'utf8'));
      if (!validate(state)) throw new Error('Invalid playlist data');
      return state;
    } catch {
      throw new OperationError(503, 'The saved playlist storage could not be read.');
    }
  }

  async function writeState(file, value) {
    const temporary = join(directory, `.write-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o640 });
      await rename(temporary, file);
    } catch (error) {
      if (error.code === 'ENOSPC' || error.code === 'EDQUOT') {
        throw new OperationError(507, 'The radio server is out of space.');
      }
      throw new OperationError(503, 'The saved playlist storage could not be updated.');
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  const saved = () => readState(savedFile, [], validSaved);
  const active = () => readState(activeFile, libraryState, validActive);

  async function liveSelection() {
    try {
      const value = JSON.parse(await command('tx.selection'));
      if (value && (value.id === '' || validPlaylistId(value.id)) &&
          (value.revision === '' || validPlaylistId(value.revision)) && typeof value.repeat === 'boolean') return value;
    } catch {
      // A disconnected or older transmitter cannot identify its current selection.
    }
    return null;
  }

  function matchesSelection(current, live) {
    return live && live.id === current.id && live.revision === current.revision && live.repeat === current.repeat;
  }

  async function choices() {
    return (await saved()).map(({ id, name }) => ({ id, name }));
  }

  async function library() {
    const { tracks } = await listTracks();
    return { byId: new Map(tracks.map(track => [track.id, track])),
      byName: new Map(tracks.map(track => [track.name, track])) };
  }

  async function reference(track) {
    return { id: track.id, name: track.name, digest: await recordings.identify(track), bytes: track.bytes };
  }

  async function resolveTrack(ref, library, identify = recordings.identify) {
    if (!ref.digest) return library.byId.get(ref.id);
    const named = library.byName.get(ref.name);
    if (named && await identify(named) === ref.digest) return named;
    // Also recover a renamed byte-identical recording. Size avoids unrelated file reads.
    for (const candidate of library.byId.values()) {
      if (candidate !== named && candidate.bytes === ref.bytes &&
          await identify(candidate) === ref.digest) return candidate;
    }
  }

  // Only display reads share this snapshot. Playout still verifies the pinned bytes.
  let pendingIndex;
  let lastIndex;
  async function readIndex() {
    const version = getLibraryVersion();
    if (pendingIndex?.version === version) return pendingIndex.result;
    const result = (async () => {
      const { tracks } = await listTracks(true);
      if (version !== getLibraryVersion()) return readIndex();
      const revision = createHash('sha256').update(JSON.stringify(tracks.map(t => [t.id, t.source]))).digest('hex');
      if (lastIndex?.revision === revision) return lastIndex;
      lastIndex = { revision, byId: new Map(tracks.map(t => [t.id, t])),
        byName: new Map(tracks.map(t => [t.name, t])), digests: new Map(), rows: new Map() };
      return lastIndex;
    })();
    pendingIndex = { version, result };
    try { return await result; }
    finally { if (pendingIndex?.result === result) pendingIndex = undefined; }
  }

  function cached(map, key, calculate) {
    if (map.has(key)) return map.get(key);
    const result = calculate().catch(error => {
      if (map.get(key) === result) map.delete(key);
      throw error;
    });
    if (map.size >= maxPlaylists * maxTracks) map.delete(map.keys().next().value);
    map.set(key, result);
    return result;
  }

  function displayRow(ref, index) {
    const key = JSON.stringify([ref.id, ref.name, ref.digest, ref.bytes]);
    return cached(index.rows, key, async () => {
      const track = await resolveTrack(ref, index, candidate =>
        cached(index.digests, candidate.id, () => recordings.identify(candidate)));
      return { id: track?.id ?? ref.id, name: track?.name ?? ref.name, available: Boolean(track) };
    });
  }

  async function detailedPage(entries) {
    if (!entries.some(entry => entry.tracks.length)) return new Map(entries.map(entry => [entry.id, []]));
    const index = await readIndex();
    const page = new Map();
    for (const entry of entries) {
      const rows = [];
      for (const ref of entry.tracks) rows.push(await displayRow(ref, index));
      page.set(entry.id, rows);
    }
    return page;
  }

  // A poll resumes one snapshot, even if indexing alone takes longer than the response budget.
  const pendingReads = new Map();
  async function readDetails(requested, progressive, cursor) {
    let details, nextCursor;
    if (progressive) {
      const version = getLibraryVersion();
      const signature = JSON.stringify(requested.map(entry => [entry.id, playlistRevision(entry)]));
      const previous = pendingReads.get(cursor);
      const resume = previous?.version === version && previous.signature === signature && previous.expires > Date.now();
      const work = resume ? previous.work : detailedPage(requested);
      let timer;
      try {
        details = await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, 300, null); })]);
      } finally {
        clearTimeout(timer);
        if (resume) pendingReads.delete(cursor);
      }
      if (!details) {
        nextCursor = resume ? cursor : randomUUID();
        for (const [key, item] of pendingReads) {
          if (item.expires <= Date.now()) pendingReads.delete(key);
        }
        if (pendingReads.size >= 32) pendingReads.delete(pendingReads.keys().next().value);
        pendingReads.set(nextCursor, { work, signature, version, expires: Date.now() + 60000 });
      }
    } else {
      details = await detailedPage(requested);
    }
    return { details, nextCursor };
  }

  async function memberships(cursor) {
    const entries = await saved();
    const { details, nextCursor } = await readDetails(entries, true, cursor);
    if (!details) return { cursor: nextCursor };
    const memberships = Object.create(null);
    for (const entry of entries) {
      const availableIds = new Set(details.get(entry.id).filter(row => row.available).map(row => row.id));
      for (const id of availableIds) (memberships[id] ??= []).push(entry.name);
    }
    return { memberships };
  }

  async function list({ page, selected, progressive = false, cursor } = {}) {
    const [entries, current, live] = await Promise.all([saved(), active(), liveSelection()]);
    const offset = Math.min(page ?? 0, Math.max(0, Math.ceil(entries.length / 10) - 1)) * 10;
    const requested = entries.filter((entry, i) =>
      page === undefined || (i >= offset && i < offset + 10) || entry.id === selected);
    const { details, nextCursor } = await readDetails(requested, progressive, cursor);
    const playlists = entries.map(entry => ({
      id: entry.id, name: entry.name, revision: playlistRevision(entry), trackCount: entry.tracks.length,
      ...(details?.has(entry.id) && { tracks: details.get(entry.id) }),
    }));
    return { playlists, ...(progressive && { detailsPending: !details }), ...(nextCursor && { cursor: nextCursor }), activePlaylistId: live?.id || null, requestedPlaylistId: current.id || null,
      selectionStatus: !live ? 'unknown' : matchesSelection(current, live) ? 'confirmed' : 'unconfirmed',
      autoRepeat: live?.repeat ?? null };
  }

  async function save(input, id) {
    const name = typeof input?.name === 'string' ? input.name.trim() : null;
    const trackIds = input?.trackIds;
    if (!validName(name)) throw new OperationError(400, 'Choose a playlist name of up to 80 characters.');
    if (!Array.isArray(trackIds) || trackIds.length > maxTracks ||
      !trackIds.every((trackId) => typeof trackId === 'string' && trackIdPattern.test(trackId))) {
      throw new OperationError(400, 'Choose up to 100 valid tracks for the playlist.');
    }

    return commit(async () => {
      const entries = await saved();
      const index = entries.findIndex((entry) => entry.id === id);
      if (id && index === -1) throw missingPlaylist();
      if (id && input.revision !== playlistRevision(entries[index])) {
        throw new OperationError(409, 'This playlist changed since you opened it. Review the saved version before saving your draft.');
      }
      if (!id && entries.length >= maxPlaylists) {
        throw new OperationError(409, 'The station already has 100 saved playlists.');
      }

      const available = await library();
      const previous = new Map(entries[index]?.tracks.map((track) => [track.id, track]));
      const tracks = [];
      for (const trackId of trackIds) {
        const live = available.byId.get(trackId);
        const track = live ? await reference(live) : previous.get(trackId);
        if (!track) throw new OperationError(409, 'A selected track is no longer in the library. Refresh and try again.');
        tracks.push(track);
      }
      const playlist = { id: id ?? randomUUID(), name, tracks, revision: randomUUID() };
      const selected = id ? (await active()).id === id : false;
      if (index === -1) entries.push(playlist);
      else entries[index] = playlist;
      await writeState(savedFile, entries);
      return { message: selected ? 'Playlist saved. Play it again to apply the changes.' : 'Playlist saved.' };
    });
  }

  async function remove(id, readSchedule) {
    return commit(async () => {
      const [entries, current, schedule] = await Promise.all([saved(), active(), readSchedule()]);
      const remaining = entries.filter((entry) => entry.id !== id);
      if (remaining.length === entries.length) throw missingPlaylist();
      const referenced = schedule.entries.filter(show => show.playlistId === id);
      if (referenced.length) {
        throw new OperationError(409, `Reassign or remove this playlist in the published schedule first: ${referenced.map(show => '“' + show.title + '”').join(', ')}.`);
      }
      const live = await liveSelection();
      if (current.id === id || live?.id === id) {
        throw new OperationError(409, 'Switch to the library or a different playlist before deleting this one.');
      }
      if (!live && current.revision) {
        throw new OperationError(503, 'The current broadcast source could not be checked. Try again when the transmitter is available.');
      }
      await writeState(savedFile, remaining);
      return { message: 'Playlist deleted.' };
    });
  }

  async function confirmSelection(state, message, { start = false } = {}) {
    const confirmation = await command('tx.playlist').catch(() => null);
    if (confirmation !== 'ok') return { confirmed: false, message: 'The selection was requested. The transmitter did not confirm the change.' };
    await recordings.prune(new Set(state.tracks)).catch(e => console.warn('Playout cache cleanup deferred:', e.code));
    if (!start) return { confirmed: true, message };

    const started = await command('tx.start').catch(() => null);
    return {
      confirmed: started === 'ok',
      message: started === 'ok' ? `${message} Transmitter enabled.` : `${message} The transmitter did not confirm starting.`,
    };
  }

  async function activateLocked(input, { canStart = () => true, revision = randomUUID(), deadline } = {}) {
    const id = input?.playlistId;
    if (id !== null && !validPlaylistId(id)) {
      throw new OperationError(400, 'Choose a saved playlist or the library rotation.');
    }

    const current = await active();
    const state = { ...current, id: id ?? '', revision, tracks: [] };
    let message = 'Library rotation selected.';
    const created = new Set();
    let written = false;
    try {
      if (id !== null) {
        const playlist = (await saved()).find(entry => entry.id === id);
        if (!playlist) throw missingPlaylist();
        const available = await library();
        for (const ref of playlist.tracks) {
          const track = await resolveTrack(ref, available);
          if (track) state.tracks.push(await recordings.pin(track, ref.digest ?? await recordings.identify(track), created));
        }
        if (!canStart()) return { missed: true, confirmed: false, message: 'The scheduled start minute has passed. Playback was left as selected.' };
        if (!state.tracks.length) throw new OperationError(409, 'This playlist has no available tracks.');
        message = state.tracks.length < playlist.tracks.length ? 'Playlist selected. Unavailable tracks were skipped.' : 'Playlist selected.';
      }
      if (deadline !== undefined) {
        await writeState(scheduledFile, state);
        if (!canStart()) {
          await unlink(scheduledFile);
          return { missed: true, confirmed: false };
        }
        // The candidate is never the startup playlist until selection is acknowledged.
        written = true;
        const ticket = JSON.stringify({ revision, deadline: deadline / 1000 });
        const reply = await command('tx.scheduled_start ' + ticket).catch(() => null);
        if (reply === 'expired' || reply === 'invalid') {
          written = false;
          await unlink(scheduledFile);
          if (reply === 'expired') return { missed: true, confirmed: false };
          throw new OperationError(503, 'The transmitter rejected the scheduled playlist.');
        }
        const selected = reply === 'ok' || reply === 'selected-expired' || matchesSelection(state, await liveSelection());
        if (!selected) return { confirmed: false, message: 'The transmitter did not confirm starting the scheduled playlist.' };
        try {
          await rename(scheduledFile, activeFile);
        } catch {
          return { confirmed: false, message: 'The transmitter selected the playlist, but the studio could not save it as the active selection.' };
        }
        await recordings.prune(new Set(state.tracks)).catch(e => console.warn('Playout cache cleanup deferred:', e.code));
        if (reply === 'selected-expired') return { missed: true, confirmed: false,
          message: 'The playlist was selected. Its start minute ended before the transmitter could enable the broadcast.' };
        if (reply !== 'ok') return { confirmed: false, message: 'Playlist selection confirmed. The transmitter did not confirm starting.' };
        return { confirmed: true, message: message + ' Transmitter enabled.' };
      }
      await writeState(activeFile, state);
      written = true;
    } finally {
      if (!written && created.size) {
        await recordings.discard(created, new Set(current.tracks)).catch(e => console.warn('Unused playout copy cleanup deferred:', e.code));
      }
    }
    return confirmSelection(state, message, { start: id !== null });
  }

  function activate(input, options) {
    return commit(() => activateLocked(input, options));
  }

  function withScheduledPlayout(task) {
    return commit(() => task(activateLocked));
  }

  async function repeat(input) {
    if (typeof input?.enabled !== 'boolean') throw new OperationError(400, 'Choose whether to repeat the playlist.');
    return commit(async () => {
      const current = await active();
      if (!matchesSelection(current, await liveSelection())) {
        throw new OperationError(409, 'Confirm the broadcast source before changing auto-repeat.');
      }
      const state = { ...current, repeat: input.enabled };
      await writeState(activeFile, state);
      return confirmSelection(state, input.enabled ? 'Auto-repeat enabled.' : 'Auto-repeat disabled.');
    });
  }

  // Run offline before Liquidsoap reads an existing active.json on upgrade/restore.
  async function migrate({ checkOnly = false } = {}) {
    const entries = await saved();
    const current = await active();
    const available = await library();
    let changed = false;
    let unresolved = 0;
    for (const entry of entries) {
      if (!entry.revision) { entry.revision = playlistRevision(entry); changed = true; }
      for (let i = 0; i < entry.tracks.length; i++) {
        const ref = entry.tracks[i];
        if (ref.digest) continue;
        const track = available.byId.get(ref.id);
        if (track) { entry.tracks[i] = await reference(track); changed = true; }
        else unresolved++;
      }
    }
    const selected = entries.find(entry => entry.id === current.id);
    const paths = [];
    for (const path of current.tracks) {
      const pinRef = recordings.pinned(path);
      if (pinRef) {
        try {
          if (await recordings.checksum(path) !== pinRef.digest) throw new Error('Damaged active playout copy');
          if (!checkOnly) {
            const savedRef = selected?.tracks.find(item => item.name === pinRef.name && item.digest === pinRef.digest);
            await recordings.adoptPin(path, available.byId, savedRef);
          }
          paths.push(path);
          continue;
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      const name = basename(path);
      let track = available.byName.get(name);
      const ref = pinRef ?? selected?.tracks.find(t => t.name === name && t.id === track?.id);
      if (pinRef && (!track || await recordings.identify(track) !== pinRef.digest)) {
        const savedRef = selected?.tracks.find(item => item.digest === pinRef.digest);
        track = savedRef && await resolveTrack(savedRef, available);
        if (!track) {
          // A removed recording may legitimately leave an unavailable immutable path.
          paths.push(path);
          unresolved++;
          continue;
        }
      }
      if (!track || !ref?.digest || await recordings.identify(track) !== ref.digest) {
        throw new OperationError(409, 'Cannot verify active recording: ' + name + '. Review the active playlist before updating.');
      }
      paths.push(checkOnly ? path : await recordings.pin(track, ref.digest));
    }
    if (!checkOnly) {
      if (changed) await writeState(savedFile, entries);
      if (paths.some((path, i) => path !== current.tracks[i])) {
        await writeState(activeFile, { ...current, tracks: paths, revision: randomUUID() });
      }
    }
    return { playlists: entries.length, activeTracks: paths.length, unresolvedLegacyTracks: unresolved };
  }

  const switchFile = join(directory, 'switches.json');
  const validReceipt = record => record && validPlaylistId(record.id) &&
    (record.playlistId === null || validPlaylistId(record.playlistId)) &&
    (record.previousId === null || validPlaylistId(record.previousId)) &&
    ['pending', 'confirmed', 'unconfirmed', 'failed'].includes(record.state) && typeof record.message === 'string';
  const switches = createPlaylistSwitches({
    validId: validPlaylistId, activate,
    read: () => readState(switchFile, [], rows => Array.isArray(rows) && rows.length <= 32 && rows.every(validReceipt)),
    write: rows => writeState(switchFile, rows),
    observe: async record => {
      const live = await liveSelection();
      if (live?.revision !== record.id || live.id !== (record.playlistId ?? '')) return false;
      return record.playlistId === null || ['studio', 'rotation', 'waiting'].includes(await command('tx.status').catch(() => null));
    },
  });
  return { list, memberships, choices, save, remove, active, activate, withScheduledPlayout, switches, repeat, migrate, commit };
}
