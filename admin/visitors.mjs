import { browserName } from './client-info.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { OperationError } from './operation-error.mjs';

const run = promisify(execFile);
const helper = fileURLToPath(new URL('./visitors.py', import.meta.url));

export function createVisitors(directory, now = Date.now, { capacity = 100_000, perAddress = 30, globalLimit = 300 } = {}) {
  const db = join(directory, 'visitors.sqlite3');
  let pending = [];
  let scheduled = false;

  async function query(operation, argument) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return (await run('python3', ['-I', helper, db, operation, argument, String(capacity), String(perAddress), String(globalLimit)], { timeout: 6000 })).stdout;
  }
  async function flush() {
    const batch = pending;
    pending = [];
    try {
      const waits = JSON.parse(await query('record', JSON.stringify(batch.map(entry => entry.row))));
      for (const [i, entry] of batch.entries()) entry.resolve(waits[i]);
    } catch {
      for (const entry of batch) entry.reject(new OperationError(503, 'Visitor recording is temporarily unavailable.'));
    } finally {
      if (pending.length) setTimeout(flush, 40);
      else scheduled = false;
    }
  }
  return {
    record(id, agent, address) {
      if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new OperationError(400, 'Invalid visitor ID.');
      if (pending.length >= 256) throw new OperationError(503, 'Visitor recording is busy.');
      const at = now();
      const source = createHash('sha256').update(address ?? 'local').digest('hex');
      const row = [createHash('sha256').update(id).digest('hex'), browserName(agent), at, source];
      return new Promise((resolve, reject) => {
        pending.push({ row, resolve, reject });
        if (!scheduled) { scheduled = true; setTimeout(flush, 40); }
      });
    },
    async list(page) {
      if (!Number.isSafeInteger(page) || page < 0) throw new OperationError(400, 'Invalid visitor page.');
      return JSON.parse(await query('list', String(page)));
    },
  };
}
