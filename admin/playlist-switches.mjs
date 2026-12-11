// Keep receipt I/O separate from the playlist preparation queue so polling stays responsive.
import { createCommitQueue } from './operation-queue.mjs';
import { OperationError } from './operation-error.mjs';

export function createPlaylistSwitches({ read, write, activate, observe, validId }) {
  const receipts = createCommitQueue();
  let running;

  async function reconcile(history, record) {
    if (!record || record !== history.at(-1) || running === record.id ||
        !['pending', 'unconfirmed'].includes(record.state)) return record;
    const confirmed = await observe(record);
    const state = confirmed ? 'confirmed' : 'unconfirmed';
    if (record.state !== state) {
      record.state = state;
      record.message = confirmed ? 'The transmitter confirmed the requested selection.' :
        'The switch could not be confirmed. Check the broadcast source before starting another switch.';
      await write(history);
    }
    return record;
  }

  async function run(record) {
    let outcome;
    try {
      const result = await activate({ playlistId: record.playlistId }, { revision: record.id });
      outcome = { state: result.confirmed ? 'confirmed' : 'unconfirmed', message: result.message };
    } catch (error) {
      outcome = { state: 'failed', message: error instanceof OperationError ? error.message : 'The playlist could not be prepared.' };
    }
    try {
      await receipts(async () => {
        const history = await read();
        const stored = history.find(entry => entry.id === record.id);
        Object.assign(stored, outcome);
        await write(history);
      });
    } finally {
      if (running === record.id) running = undefined;
    }
  }

  function get(id = null) {
    if (id !== null && !validId(id)) throw new OperationError(400, 'Invalid switch ID.');
    return receipts(async () => {
      const history = await read();
      const record = id === null ? history.at(-1) : history.find(entry => entry.id === id);
      if (id !== null && !record) throw new OperationError(404, 'No receipt for this switch.');
      return (await reconcile(history, record)) ?? null;
    });
  }

  function start(input) {
    const { operationId: id, playlistId, previousId } = input ?? {};
    if (!validId(id) || (previousId !== null && !validId(previousId))) {
      throw new OperationError(400, 'Reload Transmit before starting a playlist switch.');
    }
    if (playlistId !== null && !validId(playlistId)) throw new OperationError(400, 'Choose a saved playlist or library rotation.');
    return receipts(async () => {
      const history = await read();
      const existing = history.find(entry => entry.id === id);
      if (existing) {
        if (existing.playlistId !== playlistId || existing.previousId !== previousId) {
          throw new OperationError(409, 'This switch ID already belongs to another request.');
        }
        return reconcile(history, existing);
      }
      // A retry whose receipt aged out still has its old predecessor and cannot start again.
      if ((history.at(-1)?.id ?? null) !== previousId) throw new OperationError(409, 'Another switch was requested. Check its status first.');
      const latest = await reconcile(history, history.at(-1));
      if (latest?.state === 'pending') throw new OperationError(409, 'A playlist switch is already in progress.');
      const record = { id, playlistId, previousId, state: 'pending', message: 'Preparing the selection. Waiting for the transmitter…' };
      await write([...history.slice(-31), record]);
      running = id;
      void run(record).catch(error => console.error('Could not save playlist switch result:', error.message));
      return record;
    });
  }

  return { get, start };
}
