import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { validJpeg } from './artwork.mjs';
import { OperationError } from './operation-error.mjs';

const run = promisify(execFile);
const thumbnailLimit = 64 * 1024;
export const pictureIdPattern = /^[a-f0-9]{64}$/;

export async function prepareShowPicture(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(thumbnailLimit / 3)) {
    throw new OperationError(400, 'Choose a smaller show picture.');
  }
  const input = Buffer.from(encoded, 'base64');
  if (input.length > thumbnailLimit || !validJpeg(input)) {
    throw new OperationError(400, 'The show picture is not a valid thumbnail.');
  }
  // Decode the bounded thumbnail and publish a fresh JPEG without the source metadata.
  const processResult = run(process.env.L8NITE_FFMPEG || 'ffmpeg', [
    '-v', 'error', '-xerror', '-max_alloc', '16777216', '-protocol_whitelist', 'pipe',
    '-threads', '1', '-max_pixels', '230400', '-f', 'mjpeg', '-i', 'pipe:0',
    '-frames:v', '1', '-map_metadata', '-1', '-c:v', 'mjpeg', '-q:v', '4',
    '-threads', '1', '-f', 'image2pipe', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: thumbnailLimit, timeout: 4000 });
  processResult.child.stdin.on('error', () => {}); // A failed decoder may close stdin early.
  processResult.child.stdin.end(input);
  let image;
  try {
    ({ stdout: image } = await processResult);
  } catch (error) {
    if (error.code === 'ENOENT') throw new OperationError(503, 'Picture processing is unavailable.');
    throw new OperationError(400, 'The show picture could not be decoded. Choose another image.');
  }
  if (!validJpeg(image)) throw new OperationError(400, 'The show picture could not be prepared.');
  return { id: createHash('sha256').update(image).digest('hex'), encoded: image.toString('base64') };
}
