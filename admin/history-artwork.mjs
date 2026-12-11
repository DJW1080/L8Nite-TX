import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { audioDemuxer, audioFileFingerprint, readAudioTags } from './audio-tags.mjs';

const retryDelay = 30_000;
const coverPath = /^\/radio-artwork\/([a-f0-9]{64})\.jpg$/;

function normalize(value) {
  return typeof value === 'string'
    ? value.trim().replace(/\s+/gu, ' ').toLowerCase().normalize('NFC')
    : '';
}

function tagsOf(item, name) {
  return new Set(Object.entries(item?.tags ?? {}).flatMap(([key, value]) => {
    if (key.toLowerCase() !== name) return [];
    const text = normalize(value);
    return text ? [text] : [];
  }));
}

function tagKey(artist, title) {
  return JSON.stringify([artist, title]);
}

async function probeTags(path, format) {
  const keys = new Set();
  for (const item of await readAudioTags(path, format)) {
    const artists = tagsOf(item, 'artist');
    const titles = tagsOf(item, 'title');
    for (const artist of artists) {
      for (const title of titles) keys.add(tagKey(artist, title));
    }
  }
  return keys;
}

async function fingerprint(path) {
  try {
    const info = await lstat(path, { bigint: true });
    return info.isFile() ? audioFileFingerprint(info) : null;
  } catch {
    return null;
  }
}

function historyTargets(entries) {
  const unique = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || entry.artworkId || typeof entry.endedAt !== 'string' || !Number.isFinite(Date.parse(entry.endedAt))) continue;
    const artist = normalize(entry.artist);
    const title = normalize(entry.title);
    if (artist && title) unique.set(JSON.stringify([entry.title, entry.artist, entry.endedAt]), {
      title: entry.title, artist: entry.artist, endedAt: entry.endedAt, key: tagKey(artist, title),
    });
  }
  return [...unique.values()];
}

export function createHistoryArtwork({ libraryPath, listTracks, artwork }) {
  const directory = resolve(libraryPath);
  let cache = new Map();
  let recovering = false;

  async function libraryFiles() {
    const { tracks } = await listTracks();
    const files = new Map();
    for (const { name, id } of tracks) {
      if (typeof name !== 'string' || name.startsWith('.') || /[\\/\u0000-\u001f\u007f]/u.test(name)) continue;
      const format = audioDemuxer(name);
      if (!format) continue;
      if (typeof id !== 'string' || !id || (files.has(name) && files.get(name).id !== id)) {
        throw new Error('The music library snapshot is incomplete.');
      }
      files.set(name, { id, name, path: join(directory, name), format });
    }
    return files;
  }

  async function scan(file) {
    const source = await fingerprint(file.path);
    const cached = cache.get(file.name);
    if (cached?.id === file.id && cached.source === source && cached.retryAfter > Date.now()) return cached;

    let keys = null;
    if (source) {
      try {
        const tags = await probeTags(file.path, file.format);
        if (await fingerprint(file.path) === source) keys = tags;
      } catch {
        // An unverified candidate could have the same tags as a successful probe.
      }
    }
    return { ...file, source, keys, retryAfter: keys ? Infinity : Date.now() + retryDelay };
  }

  async function indexFiles(files) {
    const iterator = files.values();
    const next = new Map();
    async function worker() {
      for (const file of iterator) next.set(file.name, await scan(file));
    }
    await Promise.all([worker(), worker()]);
    cache = next;
    return next;
  }

  async function recover(entries) {
    const targets = historyTargets(entries);
    if (!targets.length || recovering || typeof artwork?.forTrack !== 'function') return [];

    recovering = true;
    try {
      const files = await libraryFiles();
      const indexed = await indexFiles(files);
      const wanted = new Set(targets.map(({ key }) => key));
      const matches = new Map();
      for (const file of indexed.values()) {
        if (!file.keys) return [];
        for (const key of file.keys) {
          if (wanted.has(key)) matches.set(key, matches.has(key) || file.keys.size !== 1 ? null : file);
        }
      }

      const recovered = new Map();
      // Reserve the other artwork worker for the currently playing track.
      for (const [key, file] of matches) {
        if (!file || await fingerprint(file.path) !== file.source) continue;
        try {
          const url = await artwork.forTrack(file.path, { persist: true });
          const id = typeof url === 'string' ? coverPath.exec(url)?.[1] : null;
          if (id && await fingerprint(file.path) === file.source) recovered.set(key, id);
        } catch {
          // A missing cover or temporary extraction failure can be tried on a later pass.
        }
      }
      if (!recovered.size) return [];

      const current = await libraryFiles();
      if (current.size !== files.size || [...files].some(([name, file]) => current.get(name)?.id !== file.id)) return [];
      return targets.flatMap(({ title, artist, endedAt, key }) => {
        const artworkId = recovered.get(key);
        return artworkId ? [{ title, artist, endedAt, artworkId }] : [];
      });
    } finally {
      recovering = false;
    }
  }

  return { recover };
}
