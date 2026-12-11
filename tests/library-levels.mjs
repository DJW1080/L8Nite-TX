import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { audioFileFingerprint } from '../admin/audio-tags.mjs';
import { createLibraryLevels } from '../admin/library-levels.mjs';

test('full-track scan distinguishes loudness, true peak, silence and unreadable files and reuses saved readings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'l8nite-levels-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function info(path) { return lstat(path, { bigint: true }); }
  const tracks = [];
  for (const [name, expression] of [['hot', '0.99*sin(2*PI*1000*t)'], ['quiet', '0.03*sin(2*PI*1000*t)'],
    ['peak', 'if(eq(n\\,3)\\,0.99\\,0.001*sin(2*PI*1000*t))'], ['silence', '0'], ['broken', null]]) {
    const path = join(dir, name + '.wav');
    if (expression) execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=' + expression + ':d=2', '-c:a', 'pcm_s24le', path]);
    else await writeFile(path, 'not audio');
    tracks.push({ id: name, name: name + '.wav', source: audioFileFingerprint(await info(path)) });
  }
  const cache = join(dir, 'levels.json');
  const scanner = createLibraryLevels(dir, cache, info);
  await scanner.ready();
  async function finished() {
    for (let i = 0; i < 100; i++) {
      const rows = scanner.describe(tracks);
      if ([...rows.values()].every(v => ['ready', 'failed'].includes(v.state))) return rows;
      await wait(80);
    }
    assert.fail('Background scan did not finish');
  }
  const rows = await finished();
  assert.equal(rows.get('hot').loud, true);
  assert.equal(rows.get('quiet').loud, false);
  assert.equal(rows.get('peak').highPeak, true);
  assert.equal(rows.get('peak').loud, false);
  assert.equal(rows.get('silence').truePeak, null);
  assert.equal(rows.get('broken').state, 'failed');
  await wait(1300);
  assert.equal(Object.keys(JSON.parse(await readFile(cache)).tracks).length, tracks.length);
  const restarted = createLibraryLevels(dir, cache, info);
  await restarted.ready();
  assert.deepEqual(restarted.describe(tracks), rows);
  await writeFile(join(dir, 'hot.wav'), await readFile(join(dir, 'quiet.wav')));
  tracks[0].source = audioFileFingerprint(await info(join(dir, 'hot.wav')));
  assert.equal((await finished()).get('hot').loud, false);
  await wait(1100);
});
