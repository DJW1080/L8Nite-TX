import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { audioFileFingerprint } from './audio-tags.mjs';
import { OperationError } from './operation-error.mjs';

export function libraryFileId(name, stats) {
  return createHash('sha256').update([name, stats.dev, stats.ino, stats.birthtimeNs,
    stats.mtimeNs, stats.size].join('\0')).digest('hex');
}

const digestPattern = /^[a-f0-9]{64}$/;

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const deletionName = new RegExp('^[.]delete-([0-9a-f]{64})-' + uuid + '$');
const legacyRetirement = new RegExp('^[.]retire-' + uuid + '$');
const ownerMarker = /^[.]owner-([a-f0-9]{64})-([a-f0-9]{64})$/;
const nameKey = name => createHash('sha256').update(name).digest('hex');
const ownerKey = info => nameKey([info.dev, info.ino, info.birthtimeNs].join(':'));

async function syncDirectory(path) {
  if (process.platform === 'win32') return;
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await dir.sync(); } finally { await dir.close(); }
}

async function hasDirectory(path) {
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error('Invalid recording storage directory.');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function entriesIfPresent(path) {
  return await hasDirectory(path) ? readdir(path, { withFileTypes: true }) : [];
}

export function createRecordings(directory, libraryPath, stagingPath = join(dirname(libraryPath), 'uploads')) {
  const root = join(directory, 'playout');
  const cache = new Map();
  const hashing = new Map();
  let recoveryNeeded = true;

  async function checksum(path, expectedId) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat({ bigint: true });
      if (!info.isFile() || (expectedId && libraryFileId(basename(path), info) !== expectedId)) {
        throw new OperationError(409, 'Track changed while preparing the playlist. Refresh and retry.');
      }
      const stamp = audioFileFingerprint(info);
      if (expectedId && cache.get(path)?.stamp === stamp) return cache.get(path).hash;
      const key = JSON.stringify([path, stamp]);
      const running = hashing.get(key);
      if (running) return await running;
      const result = (async () => {
        const hash = createHash('sha256');
        for await (const bytes of file.createReadStream({ autoClose: false })) hash.update(bytes);
        if (audioFileFingerprint(await file.stat({ bigint: true })) !== stamp) {
          throw new OperationError(409, 'The recording changed while being read.');
        }
        const digest = hash.digest('hex');
        if (expectedId) {
          if (cache.size >= 4096) cache.delete(cache.keys().next().value);
          cache.set(path, { stamp, hash: digest });
        }
        return digest;
      })();
      hashing.set(key, result);
      try { return await result; }
      finally { hashing.delete(key); }
    } finally {
      await file.close();
    }
  }

  const identify = track => checksum(join(libraryPath, track.name), track.id);

  function pinned(path) {
    const parts = relative(root, path).split(sep);
    return parts.length === 2 && digestPattern.test(parts[0]) &&
      parts[1] && !/[\\/\u0000-\u001f]/u.test(parts[1]) ? { digest: parts[0], name: parts[1] } : null;
  }

  // The inode identity survives a rename. The marker contains no audio and
  // lets retirement distinguish separately owned copies of identical bytes.
  async function markOwner(folder, track, pinName = track.name) {
    const info = await lstat(join(libraryPath, track.name), { bigint: true });
    if (!info.isFile() || libraryFileId(track.name, info) !== track.id) {
      throw new OperationError(409, 'Track changed before it could be queued.');
    }
    const marker = join(folder, '.owner-' + nameKey(pinName) + '-' + ownerKey(info));
    let handle;
    try { handle = await open(marker, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') return; throw error; }
    await handle.close();
    await syncDirectory(folder);
    return marker;
  }

  async function pin(track, digest, created) {
    const folder = join(root, digest);
    const path = join(folder, track.name);
    await mkdir(folder, { recursive: true, mode: 0o750 });
    try {
      if (await checksum(path) === digest) {
        await markOwner(folder, track);
        return path;
      }
      throw new OperationError(503, 'A playout copy failed its recording identity check.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    // A copy also isolates prefetched/repeating audio from an in-place retag or overwrite.
    const temp = join(folder, '.pin-' + randomUUID());
    let newMarker;
    try {
      await copyFile(join(libraryPath, track.name), temp, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      if (await checksum(temp) !== digest) throw new OperationError(409, 'Track changed before it could be queued.');
      await chmod(temp, 0o440);
      newMarker = await markOwner(folder, track);
      await rename(temp, path);
      created?.add(path);
      return path;
    } catch (error) {
      if (newMarker) await unlink(newMarker).catch(e => { if (e.code !== 'ENOENT') throw e; });
      await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; });
      await removeEmptyFolder(folder);
      throw error;
    }
  }

  function removeEmptyFolder(folder) {
    return rmdir(folder).catch(e => { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(e.code)) throw e; });
  }

  async function discard(created, keep) {
    for (const path of created) {
      if (keep.has(path)) continue;
      await unlink(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
      const prefix = '.owner-' + nameKey(basename(path)) + '-';
      for (const entry of await entriesIfPresent(dirname(path))) {
        if (entry.isFile() && entry.name.startsWith(prefix)) await unlink(join(dirname(path), entry.name));
      }
      await removeEmptyFolder(dirname(path));
    }
  }

  async function prune(keep) {
    const keptOwners = new Set([...keep].map(path => join(dirname(path), nameKey(basename(path)))));
    const folders = await readdir(root, { withFileTypes: true }).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    for (const folder of folders) {
      if (!folder.isDirectory() || !digestPattern.test(folder.name)) continue;
      const dir = join(root, folder.name);
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        const marker = ownerMarker.exec(entry.name);
        const retained = marker ? keptOwners.has(join(dir, marker[1])) : keep.has(path);
        if (entry.isFile() && !retained) await unlink(path);
      }
      await rmdir(dir).catch(e => { if (e.code !== 'ENOTEMPTY') throw e; });
    }
  }

  async function liveOwner(name, digest) {
    const path = join(libraryPath, name);
    try {
      const info = await lstat(path, { bigint: true });
      if (!info.isFile()) return null;
      const track = { name, id: libraryFileId(name, info) };
      return await identify(track) === digest ? track : null;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  // On upgrade, older pins have only their filename and the saved playlist
  // reference. The old ID can still identify a renamed original inode.
  async function adoptPin(path, available, saved) {
    const { name, digest } = pinned(path);
    let owner = await liveOwner(name, digest);
    if (!owner && saved) {
      for (const track of available.values()) {
        if (track.bytes !== saved.bytes) continue;
        const info = await lstat(join(libraryPath, track.name), { bigint: true });
        if (libraryFileId(name, info) === saved.id && await identify(track) === digest) {
          owner = track;
          break;
        }
      }
    }
    if (owner) await markOwner(dirname(path), owner, name);
  }

  async function finishDeletion(staged, digest) {
    if (await hasDirectory(root)) {
      const folder = join(root, digest);
      if (await hasDirectory(folder)) {
        const entries = await readdir(folder, { withFileTypes: true });
        const markers = entries.filter(entry => ownerMarker.test(entry.name));
        const liveOwners = new Map();
        let retiredOwner;
        if (markers.length) {
          const deleted = await lstat(staged, { bigint: true });
          retiredOwner = ownerKey(deleted);
          for (const item of await readdir(libraryPath, { withFileTypes: true })) {
            if (!item.isFile()) continue;
            const info = await lstat(join(libraryPath, item.name), { bigint: true }).catch(error => {
              if (error.code !== 'ENOENT') throw error;
            });
            if (info?.isFile() && info.size === deleted.size) {
              liveOwners.set(ownerKey(info), item.name);
            }
          }
        }
        const keptPins = new Set();
        for (const entry of entries) {
          if (!entry.isFile()) throw new Error('Unexpected entry in the recording cache.');
          if (ownerMarker.test(entry.name)) continue;
          const key = nameKey(entry.name);
          let owner = await liveOwner(entry.name, digest);
          for (const marker of markers) {
            if (owner) break;
            const [, pinKey, sourceKey] = ownerMarker.exec(marker.name);
            const name = liveOwners.get(sourceKey);
            if (pinKey === key && sourceKey !== retiredOwner && name) owner = await liveOwner(name, digest);
          }
          if (owner) keptPins.add(key);
          else await unlink(join(folder, entry.name));
        }
        for (const marker of markers) {
          const [, pinKey, sourceKey] = ownerMarker.exec(marker.name);
          if (!keptPins.has(pinKey) || !liveOwners.has(sourceKey)) await unlink(join(folder, marker.name));
        }
        await syncDirectory(folder);
        await removeEmptyFolder(folder);
      }
      await syncDirectory(root);
    }
    await unlink(staged);
    await syncDirectory(stagingPath);
  }

  async function recoverDeletions(readActive) {
    if (!recoveryNeeded) return;
    const staged = await entriesIfPresent(stagingPath);
    const pins = await entriesIfPresent(root);
    for (const entry of staged) {
      const match = deletionName.exec(entry.name);
      if (match && entry.isFile()) {
        await syncDirectory(stagingPath);
        await syncDirectory(libraryPath);
        await finishDeletion(join(stagingPath, entry.name), match[1]);
      }
    }
    // Older releases could stop after moving a pin but before unlinking the
    // source. Recreate a still-selected pin only from its surviving owner.
    const legacy = pins.filter(entry => entry.isFile() && legacyRetirement.test(entry.name));
    if (legacy.length) {
      const { tracks } = await readActive();
      for (const entry of legacy) {
        const path = join(root, entry.name);
        const digest = await checksum(path);
        for (const ref of tracks.map(pinned)) {
          if (ref?.digest !== digest) continue;
          const owner = await liveOwner(ref.name, digest);
          if (owner) {
            await pin(owner, digest);
            await syncDirectory(join(root, digest));
          }
        }
        await unlink(path);
      }
      await syncDirectory(root);
    }
    recoveryNeeded = false;
  }

  async function retire(track) {
    const path = join(libraryPath, track.name);
    const digest = await identify(track);
    await mkdir(stagingPath, { recursive: true, mode: 0o750 });
    if (!(await lstat(stagingPath)).isDirectory()) throw new Error('Invalid upload staging directory.');
    const staged = join(stagingPath, '.delete-' + digest + '-' + randomUUID());
    const info = await lstat(path, { bigint: true });
    if (libraryFileId(track.name, info) !== track.id) throw new OperationError(409, 'Track changed before deletion.');
    // This same-filesystem rename commits the deletion and leaves an identity
    // for recovery. Recovery never unlinks a new upload at the original name.
    await rename(path, staged);
    recoveryNeeded = true;
    cache.delete(path);
    try {
      await syncDirectory(stagingPath);
      await syncDirectory(libraryPath);
      await finishDeletion(staged, digest);
      recoveryNeeded = false;
    } catch (error) {
      console.warn('Recording deletion cleanup pending:', error.code ?? error.message);
      throw new OperationError(503, 'Track removed from the library. Permanent deletion is awaiting storage cleanup.');
    }
  }
  return { identify, pinned, pin, adoptPin, prune, discard, retire, recoverDeletions, root, checksum };
}
