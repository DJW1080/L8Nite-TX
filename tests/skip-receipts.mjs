import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCommitQueue } from '../admin/operation-queue.mjs';
import { createSkipReceipts } from '../admin/skip-receipts.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-skip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'skips.json');
}

test('a skip queued past its browser deadline expires before it reaches the transmitter', async t => {
  const file = await fixture(t);
  const commit = createCommitQueue();
  let at = Date.now(), unblock, count = 0;
  const blocking = commit(() => new Promise(resolve => { unblock = resolve; }));
  const skip = createSkipReceipts(file, commit, async () => { count++; return 'ok'; }, () => at);
  const id = at + '-' + randomUUID();
  const first = skip.start(id);
  await Promise.resolve();
  at += 10001;
  const retry = skip.start(id);
  assert.equal((await skip.status(id)).state, 'pending');
  unblock();
  await blocking;
  for (const result of await Promise.all([first, retry])) assert.equal(result.state, 'expired');
  assert.equal((await skip.start(id)).state, 'expired');
  assert.equal(count, 0);
});

test('a lost skip acknowledgement survives retries and an API restart with one dispatch', async t => {
  const file = await fixture(t);
  let at = Date.now(), count = 0, acknowledge, signal;
  const dispatched = new Promise(resolve => { signal = resolve; });
  const send = () => {
    count++; signal();
    return new Promise(resolve => { acknowledge = resolve; });
  };
  const make = () => createSkipReceipts(file, createCommitQueue(), send, () => at);
  const skip = make(), id = at + '-' + randomUUID();
  const first = skip.start(id);
  await dispatched;
  const retry = skip.start(id);
  // A newly started process has only the durable claim and no socket acknowledgement.
  assert.equal((await make().start(id)).state, 'unconfirmed');
  at += 10001;
  assert.equal((await skip.status(id)).state, 'pending');
  acknowledge('ok');
  for (const result of await Promise.all([first, retry])) assert.equal(result.state, 'confirmed');
  assert.equal((await make().start(id)).state, 'confirmed');
  assert.equal(count, 1);
});

test('disconnected transmitter returns an uncertain outcome and a retry cannot resend it', async t => {
  const file = await fixture(t), id = Date.now() + '-' + randomUUID();
  let count = 0;
  const skip = createSkipReceipts(file, createCommitQueue(), async () => { count++; throw Error('socket closed'); });
  assert.equal((await skip.start(id)).state, 'unconfirmed');
  assert.equal((await skip.status(id)).state, 'unconfirmed');
  assert.equal((await skip.start(id)).state, 'unconfirmed');
  assert.equal(count, 1);
});
