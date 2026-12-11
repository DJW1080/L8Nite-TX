import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, unlink, utimes } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const formats = new Map([
  ['.mp3', 'mp3'], ['.m4a', 'mov'], ['.flac', 'flac'],
  ['.ogg', 'ogg'], ['.oga', 'ogg'], ['.opus', 'ogg'], ['.wav', 'wav'], ['.aac', 'aac'],
]);
const maxEntries = 96;
const maxImageBytes = 512 * 1024;
const coverId = /^[a-f0-9]{64}$/;
const coverFilename = /^[a-f0-9]{64}\.jpg$/;

function inside(directory, file) {
  const path = relative(directory, file);
  return path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function fileKey(path, info) {
  return createHash('sha256')
    .update([path, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('\0'))
    .digest('hex');
}

export function validJpeg(image) {
  if (image.length < 16 || image.length > maxImageBytes || image.readUInt16BE(0) !== 0xffd8 ||
      image.readUInt16BE(image.length - 2) !== 0xffd9) return false;

  let offset = 2;
  let hasFrame = false;
  while (offset + 3 < image.length) {
    if (image[offset++] !== 0xff) return false;
    while (image[offset] === 0xff) offset += 1;
    const marker = image[offset++];
    if (offset + 2 > image.length) return false;
    const size = image.readUInt16BE(offset);
    if (size < 2 || offset + size > image.length - 2) return false;
    if (marker === 0xda) return hasFrame;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (size < 8) return false;
      const height = image.readUInt16BE(offset + 3);
      const width = image.readUInt16BE(offset + 5);
      hasFrame = height > 0 && height <= 480 && width > 0 && width <= 480;
    }
    offset += size;
  }
  return false;
}

async function readDiskCover(directory, id) {
  if (!directory) return null;
  try {
    if (!(await lstat(directory)).isDirectory()) return null;
    const path = join(directory, `${id}.jpg`);
    const info = await lstat(path);
    if (!info.isFile() || info.size < 16 || info.size > maxImageBytes) return null;
    const file = await open(path, 'r');
    try {
      const buffer = Buffer.alloc(info.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== info.size) return null;
      const image = buffer.subarray(0, offset);
      return validJpeg(image) ? image : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

async function makeRoom(directory, incoming) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile() && coverFilename.test(entry.name));
  const alreadyExists = files.some((entry) => entry.name === incoming);
  const excess = files.length + (alreadyExists ? 0 : 1) - maxEntries;
  if (excess <= 0) return;

  const details = await Promise.all(files.filter(({ name }) => name !== incoming).map(async ({ name }) => {
    const path = join(directory, name);
    const info = await lstat(path);
    return info.isFile() ? { path, modified: info.mtimeMs } : null;
  }));
  const oldest = details.filter(Boolean).sort((a, b) => a.modified - b.modified);
  if (oldest.length < excess) throw new Error('Could not limit the artwork cache size.');
  for (const { path } of oldest.slice(0, excess)) await unlink(path);
}

async function saveDiskCover(directory, id, image, alreadySaved) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) return false;
  const filename = `${id}.jpg`;
  const destination = join(directory, filename);
  const target = await lstat(destination).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (target && !target.isFile()) return false;
  const existing = await readDiskCover(directory, id);
  if (alreadySaved && existing) return true;

  if (existing) {
    await makeRoom(directory, filename);
    const now = new Date();
    await utimes(destination, now, now);
    return true;
  }

  const temporary = join(directory, `.cover-${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(image);
      await file.sync();
    } finally {
      await file.close();
    }
    await makeRoom(directory, filename);
    await rename(temporary, destination);
    return true;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function extractCover(path, format) {
  const input = ['-protocol_whitelist', 'file', '-f', format];
  if (format === 'mov') input.push('-enable_drefs', '0');
  const options = { timeout: 3000, windowsHide: true };
  const { stdout: metadata } = await run(process.env.L8NITE_FFPROBE || 'ffprobe', [
    '-v', 'error', '-max_alloc', '67108864', ...input, '-select_streams', 'v',
    '-show_entries', 'stream=index:stream_disposition=attached_pic:stream_tags=comment',
    '-of', 'json', path,
  ], { ...options, maxBuffer: 65536 });
  const pictures = JSON.parse(metadata).streams?.filter(
    (stream) => stream.disposition?.attached_pic === 1 && Number.isInteger(stream.index),
  );
  if (!pictures?.length) return null;
  const front = pictures.find((stream) => /^cover \(front\)$/i.test(stream.tags?.comment));
  const { stdout: image } = await run(process.env.L8NITE_FFMPEG || 'ffmpeg', [
    '-v', 'error', '-nostdin', '-max_alloc', '67108864', '-threads', '1', ...input, '-i', path,
    '-map', `0:${(front ?? pictures[0]).index}`, '-frames:v', '1', '-filter_threads', '1',
    '-vf', 'scale=480:480:force_original_aspect_ratio=decrease',
    '-map_metadata', '-1', '-c:v', 'mjpeg', '-q:v', '3', '-threads', '1', '-f', 'image2pipe', 'pipe:1',
  ], { ...options, encoding: 'buffer', maxBuffer: maxImageBytes });
  return validJpeg(image) ? image : null;
}

export function createArtwork(libraryPath, { cacheDirectory, playoutRoot } = {}) {
  const covers = new Map();
  let extracting = 0;
  let writing = Promise.resolve();
  let lastSaved;

  function persistCover(id, image) {
    if (!cacheDirectory) return Promise.resolve(false);
    const result = writing.then(async () => {
      const saved = await saveDiskCover(cacheDirectory, id, image, lastSaved === id);
      if (saved) lastSaved = id;
      return saved;
    }).catch(() => false);
    writing = result;
    return result;
  }

  async function forTrack(filename, { persist = false } = {}) {
    if (typeof filename !== 'string' || !isAbsolute(filename)) return null;
    const root = playoutRoot && inside(playoutRoot, filename) ? playoutRoot : libraryPath;
    if (!inside(root, filename)) return null;
    const format = formats.get(extname(filename).toLowerCase());
    if (!format) return null;

    try {
      const [library, path] = await Promise.all([realpath(root), realpath(filename)]);
      if (!inside(library, path)) return null;
      const info = await lstat(path, { bigint: true });
      if (!info.isFile()) return null;
      const id = fileKey(path, info);
      let entry = covers.get(id);

      if (entry && entry.retryAfter <= Date.now()) {
        covers.delete(id);
        entry = undefined;
      }
      if (!entry) {
        entry = { retryAfter: Infinity };
        entry.image = (async () => {
          const saved = await readDiskCover(cacheDirectory, id);
          if (saved) return saved;
          if (extracting >= 2) {
            entry.retryAfter = Date.now();
            return null;
          }
          extracting += 1;
          try {
            const image = await extractCover(path, format);
            return image && fileKey(path, await lstat(path, { bigint: true })) === id ? image : null;
          } catch {
            entry.retryAfter = Date.now() + 30_000;
            return null;
          } finally {
            extracting -= 1;
          }
        })();
      }
      covers.delete(id);
      covers.set(id, entry);
      if (covers.size > maxEntries) covers.delete(covers.keys().next().value);
      const image = await entry.image;
      if (!image || (persist && !await persistCover(id, image))) return null;
      return `/radio-artwork/${id}.jpg`;
    } catch {
      return null;
    }
  }

  async function imageFor(id) {
    if (typeof id !== 'string' || !coverId.test(id)) return null;
    return await covers.get(id)?.image ?? await readDiskCover(cacheDirectory, id);
  }

  return { forTrack, imageFor };
}
