import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVisitors } from '../admin/visitors.mjs';

test('page opens deduplicate across processes and restarts and every browser can be paged', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-visitor-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let tick = 1000;
  const first = createVisitors(directory, () => tick);
  const other = createVisitors(directory, () => tick);
  const key = n => n.toString(16).padStart(32, '0');
  await first.record(key(0), 'Firefox/99');
  tick = 5000;
  await Promise.all([other.record(key(0), 'Firefox/100'), first.record(key(0), 'Firefox/100'),
    ...Array.from({ length: 10 }, (_, n) => other.record(key(n + 1), 'Chrome/1 Safari/1'))]);
  const restarted = createVisitors(directory);
  const page = await restarted.list(0);
  assert.equal(page.total, 11);
  assert.equal(page.totalOpens, 13);
  assert.equal(page.rows.length, 10);
  assert.deepEqual(page.rows[0], { id: 1, browser: 'Firefox', firstSeen: 1000, lastSeen: 5000, opens: 3 });
  const last = await restarted.list(999);
  assert.equal(last.page, 1);
  assert.equal(last.rows[0].id, 11);
  assert.equal(last.rows[0].browser, 'Chrome');
  assert.throws(() => first.record('invalid'), { status: 400 });
  await assert.rejects(first.list(-1), { status: 400 });
});

test('capacity bounds stored identities and keeps the aggregate opens across a restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-visitor-limit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let tick = 1000;
  const key = n => n.toString(16).padStart(32, '0');
  const dir = createVisitors(directory, () => tick, { capacity: 2 });
  await Promise.all([dir.record(key(1),'Chrome'), dir.record(key(2),'Chrome')]);
  tick++;
  await Promise.all([dir.record(key(3),'Chrome'), dir.record(key(2),'Chrome')]);
  const full = await dir.list(0);
  assert.deepEqual([full.total, full.totalOpens], [2, 4]);
  assert.deepEqual(full.rows.map(r => r.opens), [2, 1]);
  const restarted = createVisitors(directory, () => tick, { capacity: 2 });
  tick += 365 * 86_400_000;
  assert.deepEqual((await restarted.list(0)).rows.map(r => r.id), [2, 3]);
  await restarted.record(key(1),'Chrome');
  const next = await restarted.list(0);
  assert.deepEqual(next.rows.map(r => r.id), [3, 4]);
  assert.equal(next.totalOpens, 5);
});

test('legacy visit totals survive the first eviction and are imported only once', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-legacy-visitors-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sql = [
    'import sqlite3, sys',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '    db.execute("CREATE TABLE visitors (id INTEGER PRIMARY KEY, browser_key TEXT UNIQUE NOT NULL, browser TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, opens INTEGER NOT NULL)")',
    '    db.executemany("INSERT INTO visitors VALUES (?,?,?,?,?,?)", [(1,"a","Firefox",1,2,9), (2,"b","Chrome",1,5,24), (3,"c","Safari",1,9,6)])',
  ].join('\n');
  execFileSync('python3', ['-I', '-c', sql, join(directory, 'visitors.sqlite3')]);
  const store = () => createVisitors(directory, () => 99, { capacity: 2 });
  const migrated = await store().list(0);
  assert.deepEqual(migrated.rows.map(row => row.id), [2, 3]);
  assert.equal(migrated.totalOpens, 39);
  assert.equal(migrated.budgetBytes, 64 * 1024 * 1024);
  assert.ok(migrated.databaseBytes > 0 && migrated.databaseBytes < migrated.budgetBytes);
  await store().record('e'.repeat(32), 'Firefox');
  const resumed = await store().list(0);
  assert.deepEqual(resumed.rows.map(row => row.id), [3, 4]);
  assert.equal(resumed.totalOpens, 40);
});

test('new-profile budgets survive restart and protect existing visitor histories and totals', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'l8nite-visitor-admission-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let tick = 1000;
  const store = () => createVisitors(directory, () => tick, { capacity: 3, perAddress: 2, globalLimit: 3 });
  const a = store(), b = store();
  const record = (client, id, address) => client.record(id.toString(16).padStart(32, '0'), 'Chrome', address);
  assert.deepEqual(await Promise.all([record(a, 1, 'shared'), record(b, 2, 'shared')]), [0, 0]);
  assert.ok(await record(a, 3, 'shared') > 0);
  assert.equal(await record(a, 4, 'another'), 0);
  tick++;
  assert.ok(await record(store(), 5, 'third') > 0);
  assert.equal(await record(b, 1, 'shared'), 0);
  const page = await a.list(0);
  assert.equal(page.total, 3);
  assert.equal(page.totalOpens, 4);
  assert.ok(page.rows.some(row => row.firstSeen === 1000 && row.opens === 2));
  tick += 300000;
  assert.equal(await record(store(), 5, 'third'), 0);
  assert.equal((await b.list(0)).totalOpens, 5);
});
