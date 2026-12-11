import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const keyLength = 32;
const parameters = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const hexKey = /^[0-9a-f]{64}$/;
export const MINIMUM_PASSWORD_BYTES = 12;
export const PREVIEW_MINIMUM_PASSWORD_BYTES = 8;

export function validUsername(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(value);
}

export function validPassword(value, minimumBytes = MINIMUM_PASSWORD_BYTES) {
  if (typeof value !== 'string') return false;
  const bytes = Buffer.byteLength(value);
  return bytes >= minimumBytes && bytes <= 256;
}

export function validCredentials(record) {
  return record?.version === 1 && validUsername(record.username) &&
    typeof record.salt === 'string' && hexKey.test(record.salt) &&
    typeof record.hash === 'string' && hexKey.test(record.hash);
}

export function credentialsKey(record) {
  return record ? `${record.username}:${record.salt}:${record.hash}` : null;
}

export async function loadCredentials(path) {
  try {
    const record = JSON.parse(await readFile(path, 'utf8'));
    return validCredentials(record) ? record : null;
  } catch {
    return null;
  }
}

export async function createCredentials(username, password, minimumBytes = MINIMUM_PASSWORD_BYTES) {
  if (!validUsername(username) || !validPassword(password, minimumBytes)) throw new Error('Invalid username or password.');
  const salt = randomBytes(keyLength);
  const key = await derive(password, salt, keyLength, parameters);
  return { version: 1, username, salt: salt.toString('hex'), hash: key.toString('hex') };
}

export async function verifyCredentials(record, username, password, minimumBytes = MINIMUM_PASSWORD_BYTES) {
  if (!validUsername(username) || !validPassword(password, minimumBytes)) return false;
  const key = await derive(password, Buffer.from(record.salt, 'hex'), keyLength, parameters);
  return timingSafeEqual(key, Buffer.from(record.hash, 'hex')) && username === record.username;
}

export class CredentialConflictError extends Error {}

function processHasExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

async function removeLock(directory, marker) {
  if (marker) await unlink(join(directory, marker)).catch(() => {});
  await rmdir(directory).catch(() => {});
}

async function reclaimLock(directory) {
  let markers;
  try {
    if (!(await lstat(directory)).isDirectory()) return false;
    markers = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }

  if (markers.length === 0) {
    await removeLock(directory);
    return true;
  }
  const owner = /^([1-9]\d*)-[a-f0-9]{16}\.owner$/.exec(markers[0]);
  if (markers.length !== 1 || !owner || !processHasExited(Number(owner[1]))) return false;

  // A new lease contains a different marker, so a stale reader can only remove an empty lock.
  await removeLock(directory, markers[0]);
  return true;
}

async function acquireLock(directory) {
  const id = `${process.pid}-${randomBytes(8).toString('hex')}`;
  const marker = `${id}.owner`;
  const staging = `${directory}.${id}`;
  await mkdir(staging, { mode: 0o700 });
  try {
    await writeFile(join(staging, marker), '', { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await rename(staging, directory);
        return marker;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
        if (attempt > 0 || !(await reclaimLock(directory))) {
          throw new CredentialConflictError('The admin credentials are being updated. Try again.');
        }
      }
    }
  } catch (error) {
    await removeLock(staging, marker);
    throw error;
  }
}

export async function saveCredentials(path, record, { expectedRecord } = {}) {
  if (!validCredentials(record)) throw new Error('Invalid admin credentials.');

  const destination = resolve(path);
  const lock = `${destination}.lock`;
  const marker = await acquireLock(lock);
  try {
    if (expectedRecord !== undefined &&
        credentialsKey(await loadCredentials(destination)) !== credentialsKey(expectedRecord)) {
      throw new CredentialConflictError('The admin credentials changed. Sign in again and retry.');
    }

    const temporary = `${destination}.${randomBytes(8).toString('hex')}.tmp`;
    const file = await open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(`${JSON.stringify(record, null, 2)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, destination);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  } finally {
    await removeLock(lock, marker);
  }
}
