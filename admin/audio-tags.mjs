import { execFile } from 'node:child_process';
import { extname } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const formats = new Map([
  ['.mp3', 'mp3'], ['.m4a', 'mov'], ['.flac', 'flac'],
  ['.ogg', 'ogg'], ['.oga', 'ogg'], ['.opus', 'ogg'], ['.wav', 'wav'], ['.aac', 'aac'],
]);

export function audioDemuxer(path) {
  return formats.get(extname(path).toLowerCase());
}

export function audioFileFingerprint(info) {
  return info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') : null;
}

export async function readAudioTags(path, format) {
  const input = ['-protocol_whitelist', 'file', '-f', format];
  if (format === 'mov') input.push('-enable_drefs', '0');
  const { stdout } = await run(process.env.L8NITE_FFPROBE || 'ffprobe', [
    '-v', 'error', '-max_alloc', '67108864', ...input, '-select_streams', 'a',
    '-show_entries', 'format_tags:stream_tags', '-of', 'json', path,
  ], { timeout: 3000, maxBuffer: 65536, windowsHide: true });
  const metadata = JSON.parse(stdout);
  return [metadata.format, ...(metadata.streams ?? [])];
}
