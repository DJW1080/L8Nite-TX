// Skip is irreversible. Save uncertainty before writing to the transmitter socket.
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { OperationError } from './operation-error.mjs';

const lifetime = 8000;
const messages = {
  pending: 'Skip requested. Check its status before starting another skip.',
  confirmed: 'Skipped the current track.',
  rejected: 'Skip is available while the rotation is on air.',
  expired: 'The skip deadline passed. Check the current track before starting another skip.',
  unconfirmed: 'The transmitter did not confirm the skip. Check the current track before starting another skip.',
};
const receipt = (id, state) => ({ operationId: id, state, message: messages[state] });

export function createSkipReceipts(file, commit, send, now = Date.now) {
  const pending = new Map();

  function deadline(id) {
    if (typeof id !== 'string' || !/^\d{13}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) {
      throw new OperationError(400, 'Reload the studio before skipping a track.');
    }
    const issued = Number(id.slice(0, 13));
    if (issued > now() + 1000) throw new OperationError(400, 'Refresh the studio clock before skipping.');
    return issued + lifetime;
  }

  async function read() {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }

  // The commit queue provides a single writer. Flush the claim and directory
  // before dispatch so an API restart cannot turn an uncertain skip into a second one.
  async function save(rows) {
    const temp = file + '.tmp';
    const handle = await open(temp, 'w', 0o600);
    try {
      await handle.writeFile(JSON.stringify(rows));
      await handle.sync();
    } finally { await handle.close(); }
    try {
      await rename(temp, file);
      const directory = await open(dirname(file), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }

  async function status(id) {
    const expiry = deadline(id);
    if (pending.has(id)) return receipt(id, 'pending');
    const stored = (await read()).find(row => row.id === id);
    return receipt(id, stored?.state ?? (now() >= expiry ? 'expired' : 'pending'));
  }

  function start(id) {
    const expiry = deadline(id);
    if (pending.has(id)) return pending.get(id);
    const job = commit(async () => {
      const history = await read();
      const stored = history.find(row => row.id === id);
      if (stored) return receipt(id, stored.state);
      if (now() >= expiry) return receipt(id, 'expired');
      // Keep recent outcomes, and never evict an ID that is still eligible to run.
      const at = now();
      const rows = history.filter((row, i) => Number(row.id.slice(0, 13)) + lifetime > at ||
        (i >= history.length - 63 && Number(row.id.slice(0, 13)) > at - 86400000));
      const entry = { id, state: 'unconfirmed' };
      rows.push(entry);
      await save(rows);
      try {
        const result = now() >= expiry ? 'expired' : await send(expiry);
        if (result === 'ok') entry.state = 'confirmed';
        else if (result === 'unavailable') entry.state = 'rejected';
        else if (result === 'expired') entry.state = 'expired';
      } catch { return receipt(id, 'unconfirmed'); }
      await save(rows);
      return receipt(id, entry.state);
    }).finally(() => pending.delete(id));
    pending.set(id, job);
    return job;
  }

  return { start, status };
}
