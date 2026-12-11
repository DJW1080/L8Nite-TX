import { createOperations } from './operations.mjs';

if (!['--check', '--apply'].includes(process.argv[2]) || process.argv.length !== 3) {
  throw new Error('Expected --check or --apply');
}
process.umask(0o027);
const checkOnly = process.argv[2] === '--check';
const operations = createOperations();
if (!checkOnly) await operations.recoverDeletions();
const result = await operations.playlists.migrate({ checkOnly });
console.log('Playlist identity migration:', JSON.stringify(result));
