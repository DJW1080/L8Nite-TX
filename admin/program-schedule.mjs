import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OperationError } from './operation-error.mjs';
import { createCommitQueue } from './operation-queue.mjs';
import { validPlaylistId } from './playlists.mjs';
import { pictureIdPattern, prepareShowPicture } from './show-picture.mjs';

export const maxScheduleBytes = 3 * 1024 * 1024;
const defaultTimeZone = 'Australia/Sydney';
const maxEntries = 24;
const maxTitleLength = 80;
const clockTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function normalizeTimeZone(value) {
  if (typeof value !== 'string') return null;
  const zone = value.trim();
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{0,79}$/.test(zone)) return null;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

function normalizeEntry(value) {
  const title = typeof value?.title === 'string' ? value.title.trim() : '';
  const { start, end } = value ?? {};
  if (!title || title.length > maxTitleLength || /[\u0000-\u001f\u007f]/u.test(title) ||
      typeof start !== 'string' || typeof end !== 'string' || !clockTime.test(start) || !clockTime.test(end) || start === end) {
    return null;
  }
  const entry = { title, start, end };
  if (value.pictureId != null) {
    if (typeof value.pictureId !== 'string' || !pictureIdPattern.test(value.pictureId)) {
      throw new OperationError(400, 'Invalid show picture. Choose the picture again.');
    }
    entry.pictureId = value.pictureId;
  }
  if (value.playlistId != null) {
    if (!validPlaylistId(value.playlistId)) return null;
    entry.playlistId = value.playlistId;
  }
  if (value.description === undefined) return entry;
  if (typeof value.description !== 'string') return null;
  const description = value.description.trim();
  if (description.length > 160 || /[\u0000-\u001f\u007f]/u.test(description)) return null;
  return { ...entry, description };
}

function normalizeSchedule(input) {
  const timeZone = normalizeTimeZone(input?.timeZone);
  if (!timeZone) throw new OperationError(400, 'Choose a valid named time zone.');
  if (!Array.isArray(input.entries) || input.entries.length > maxEntries) {
    throw new OperationError(400, 'Use up to 24 schedule entries.');
  }
  const entries = input.entries.map(normalizeEntry);
  if (entries.includes(null)) {
    throw new OperationError(400, 'Each show needs a title of up to 80 characters and distinct start and end times in HH:MM format. Check the optional playlist and one-line description (up to 160 characters).');
  }
  const { revision } = input;
  if (typeof revision !== 'string' || !revision.trim() || revision.length > 128) {
    throw new OperationError(400, 'Reload the schedule before saving.');
  }
  return { timeZone, entries, revision };
}

async function bootstrapSchedule(settingsPath) {
  let settings;
  if (settingsPath) {
    try {
      settings = JSON.parse(await readFile(settingsPath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new OperationError(503, 'The station schedule settings could not be read.');
      }
    }
  }
  const timeZone = normalizeTimeZone(settings?.scheduleTimeZone) ?? defaultTimeZone;
  const entries = Array.isArray(settings?.schedule)
    ? settings.schedule.map(normalizeEntry).filter(Boolean).slice(0, maxEntries)
    : [];
  const revision = createHash('sha256').update(JSON.stringify({ timeZone, entries })).digest('hex');
  return { timeZone, entries, revision };
}

// Daily shows occupy half-open intervals, wrapping at midnight when end < start.
function includesStart(show, time) {
  return show.start < show.end ? show.start <= time && time < show.end : time >= show.start || time < show.end;
}

function checkOverlaps(entries) {
  for (const [i, show] of entries.entries()) {
    const other = entries.slice(i + 1).find(next => includesStart(show, next.start) || includesStart(next, show.start));
    if (other) throw new OperationError(400,
      `“${show.title}” (${show.start}–${show.end}) overlaps “${other.title}” (${other.start}–${other.end}). Adjust their times before publishing.`);
  }
}

export function createProgramSchedule({ directory, settingsPath, listPlaylistChoices, commit = createCommitQueue() }) {
  const path = join(directory, 'schedule.json');
  let cached;

  async function load() {
    try {
      const info = await lstat(path, { bigint: true });
      if (!info.isFile() || info.size > maxScheduleBytes) throw new Error('Invalid schedule file.');
      const key = `${info.ino}:${info.ctimeNs}:${info.size}`;
      if (cached?.key !== key) {
        const data = JSON.parse(await readFile(path, 'utf8'));
        const schedule = normalizeSchedule(data);
        const pictures = data.pictures ?? {};
        if (schedule.entries.some(({ pictureId }) => pictureId && typeof pictures[pictureId] !== 'string')) {
          throw new Error('Missing show picture.');
        }
        cached = { key, schedule, pictures };
      }
      return cached;
    } catch (error) {
      if (error.code === 'ENOENT') return { schedule: await bootstrapSchedule(settingsPath), pictures: {} };
      throw new OperationError(503, 'The saved schedule could not be read.');
    }
  }

  async function get() {
    return (await load()).schedule;
  }

  async function pictureFor(id) {
    if (!pictureIdPattern.test(id)) return null;
    const encoded = (await load()).pictures[id];
    return encoded ? Buffer.from(encoded, 'base64') : null;
  }

  async function write(schedule) {
    const temporary = join(directory, `.schedule-${randomUUID()}.tmp`);
    try {
      await mkdir(directory, { recursive: true, mode: 0o750 });
      await writeFile(temporary, `${JSON.stringify(schedule)}\n`, { flag: 'wx', mode: 0o600 });
      await rename(temporary, path);
    } catch (error) {
      if (error.code === 'ENOSPC' || error.code === 'EDQUOT') {
        throw new OperationError(507, 'The radio server is out of space.');
      }
      throw new OperationError(503, 'The schedule could not be saved.');
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  async function save(input) {
    const proposed = normalizeSchedule(input);
    function checkRevision(current) {
      if (proposed.revision !== current.revision) {
        throw new OperationError(409, 'The schedule changed since you opened it. Reload it before saving.');
      }
    }
    const { schedule, pictures: savedPictures } = await load();
    checkRevision(schedule);
    checkOverlaps(proposed.entries);
    const pictures = {};
    for (const [index, entry] of proposed.entries.entries()) {
      const upload = input.entries[index].pictureUpload;
      if (upload != null) {
        const picture = await prepareShowPicture(upload);
        entry.pictureId = picture.id;
        pictures[picture.id] = picture.encoded;
      } else if (entry.pictureId) {
        const existing = savedPictures[entry.pictureId];
        if (!existing) throw new OperationError(400, 'That show picture is unavailable. Choose it again.');
        pictures[entry.pictureId] = existing;
      }
    }
    return commit(async () => {
      checkRevision(await get());
      const automatic = proposed.entries.filter((entry) => entry.playlistId);
      if (automatic.length) {
        const choices = await listPlaylistChoices();
        const missing = automatic.find(({ playlistId }) => !choices.some(({ id }) => id === playlistId));
        if (missing) throw new OperationError(400, `The playlist for “${missing.title}” no longer exists. Choose another playlist or keep current playback.`);
      }
      const updated = { ...proposed, revision: randomUUID() };
      await write({ ...updated, pictures });
      return updated;
    });
  }

  return { get, save, pictureFor };
}
