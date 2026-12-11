import { join, resolve } from 'node:path';
import { audioDemuxer, audioFileFingerprint, readAudioTags } from './audio-tags.mjs';

const maxWorkers = 2;
const probeRetryDelay = 30_000;
const usefulTags = new Set([
  'title', 'artist', 'album', 'track', 'tracknumber', 'track_number', 'disc', 'discnumber', 'disc_number',
]);

function tagNumber(value) {
  const number = Number(/^([0-9]{1,4})(?:\s*\/\s*[0-9]+)?$/.exec(value ?? '')?.[1]);
  return number > 0 ? number : null;
}

function libraryTags(sources) {
  const tags = new Map();
  for (const source of sources) {
    for (const [name, value] of Object.entries(source?.tags ?? {})) {
      const key = name.toLowerCase();
      if (!usefulTags.has(key) || tags.has(key) || typeof value !== 'string') continue;
      const text = value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 512);
      if (text) tags.set(key, text);
    }
  }
  return {
    title: tags.get('title') ?? null,
    artist: tags.get('artist') ?? null,
    album: tags.get('album') ?? null,
    trackNumber: tagNumber(tags.get('track')) ?? tagNumber(tags.get('tracknumber')) ?? tagNumber(tags.get('track_number')),
    discNumber: tagNumber(tags.get('disc')) ?? tagNumber(tags.get('discnumber')) ?? tagNumber(tags.get('disc_number')),
  };
}

export function createLibraryMetadata(libraryPath, fileInfo) {
  const directory = resolve(libraryPath);
  const cache = new Map();
  const pending = new Map();
  const active = new Set();
  let visible = new Set();
  let probeUnavailableUntil = 0;

  async function scan(key, { path, source }) {
    pending.delete(key);
    active.add(key);
    try {
      if (audioFileFingerprint(await fileInfo(path)) !== source) return;
      const metadata = libraryTags(await readAudioTags(path, audioDemuxer(path)));
      if (audioFileFingerprint(await fileInfo(path)) === source && visible.has(key)) {
        cache.set(key, metadata);
      }
    } catch (error) {
      if (error.syscall?.startsWith('spawn ')) {
        probeUnavailableUntil = Date.now() + probeRetryDelay;
        pending.clear();
      } else if (visible.has(key)) {
        // Retry unreadable tags when the file changes.
        cache.set(key, null);
      }
    } finally {
      active.delete(key);
      startWorkers();
    }
  }

  function startWorkers() {
    while (active.size < maxWorkers && pending.size) {
      const [key, job] = pending.entries().next().value;
      void scan(key, job);
    }
  }

  function describe(tracks) {
    const now = Date.now();
    visible = new Set();
    const described = tracks.map(({ source, ...track }) => {
      const key = `${track.name}\0${source}`;
      visible.add(key);
      if (cache.has(key)) return { ...track, ...cache.get(key) };
      if (now >= probeUnavailableUntil && !active.has(key) && !pending.has(key)) {
        pending.set(key, { path: join(directory, track.name), source });
      }
      return track;
    });
    for (const key of cache.keys()) if (!visible.has(key)) cache.delete(key);
    for (const key of pending.keys()) if (!visible.has(key)) pending.delete(key);
    startWorkers();
    return { tracks: described, metadataPending: pending.size > 0 || [...active].some((key) => visible.has(key)) };
  }

  return { describe };
}
