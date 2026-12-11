import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { OperationError } from './operation-error.mjs';

const rate = 48000;
const maxBytes = 30720; // Two 160 ms frames of mono, 16-bit PCM.
const unavailable = () => new OperationError(503, 'Microphone input is unavailable on this transmitter.');

function waveHeader() {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(0xffffffff, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(0xffffffff, 40);
  return header;
}

function handshake(socket, password) {
  return new Promise((resolve, reject) => {
    let headers = '';
    const closed = () => reject(unavailable());
    socket.once('close', closed);
    socket.on('data', function receive(chunk) {
      headers += chunk.toString('latin1');
      if (headers.length > 4096) return socket.destroy();
      if (!headers.includes('\r\n\r\n')) return;
      socket.off('data', receive);
      if (!/^HTTP\/1\.[01] 200\b/.test(headers)) return socket.destroy();
      socket.off('close', closed);
      socket.write(waveHeader());
      resolve();
    });
    const auth = Buffer.from('microphone:' + password).toString('base64');
    socket.write('SOURCE /talk HTTP/1.0\r\nAuthorization: Basic ' + auth + '\r\nContent-Type: audio/x-l8nite-talk\r\n\r\n');
  });
}

export function createMicrophone({
  credential = process.env.CREDENTIALS_DIRECTORY && join(process.env.CREDENTIALS_DIRECTORY, 'microphone'),
  port = 8005, canTalk,
} = {}) {
  let active;

  function release(hold) {
    if (!hold || hold !== active) return;
    active = null;
    clearTimeout(hold.timer);
    hold.socket?.destroy();
  }

  function renew(hold) {
    clearTimeout(hold.timer);
    hold.timer = setTimeout(() => release(hold), 1600).unref();
  }

  async function handle(request, owner) {
    const id = request.headers['x-talk-id'];
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new OperationError(400, 'Invalid talk session.');
    let hold = active;
    const owns = hold && hold.id === id && hold.owner === owner;
    if (request.method === 'DELETE') {
      if (owns) release(hold);
      return;
    }
    if (!credential) throw unavailable();
    if (request.method === 'POST') {
      if (hold) throw new OperationError(409, 'Another microphone is using the talk input.');
      hold = { id, owner, sequence: 0, bytes: 0, ready: false };
      active = hold;
      renew(hold);
      try {
        if (!await canTalk()) throw new OperationError(409, 'Start the broadcast before using the microphone.');
        const password = (await readFile(credential, 'utf8')).trim();
        if (!password || active !== hold) throw unavailable();
        const socket = createConnection({ host: '127.0.0.1', port });
        hold.socket = socket;
        socket.on('error', () => release(hold));
        socket.once('close', () => release(hold));
        await handshake(socket, password);
        if (active !== hold) throw unavailable();
        hold.ready = true;
        hold.started = performance.now();
        renew(hold);
      } catch (error) {
        release(hold);
        throw error instanceof OperationError ? error : unavailable();
      }
      return;
    }

    if (!owns || !hold.ready) throw new OperationError(409, 'The talk session has ended.');
    const sequence = request.headers['x-talk-sequence'];
    const size = Number(request.headers['content-length']);
    if (request.headers['content-type'] !== 'application/octet-stream' || !Number.isInteger(size) ||
        size <= 0 || size > maxBytes || size % 2) throw new OperationError(400, 'Invalid microphone audio frame.');
    const chunks = [];
    let received = 0;
    for await (const chunk of request) {
      received += chunk.length;
      if (received > size) throw new OperationError(413, 'Microphone audio frame is too large.');
      chunks.push(chunk);
    }
    if (hold !== active || sequence !== String(hold.sequence) || received !== size) {
      throw new OperationError(409, 'Microphone audio arrived out of sequence.');
    }
    // Bound queued audio if a client falls behind or sends faster than real time.
    if (hold.bytes + size > (performance.now() - hold.started + 650) * rate * 2 / 1000 || hold.socket.writableLength > maxBytes) {
      release(hold);
      throw new OperationError(409, 'Microphone connection fell behind. Release and try again.');
    }
    hold.socket.write(Buffer.concat(chunks, size));
    hold.bytes += size;
    hold.sequence++;
    renew(hold);
  }
  return { configured: Boolean(credential), handle, close(owner) {
    if (owner === undefined || active?.owner === owner) release(active);
  } };
}
