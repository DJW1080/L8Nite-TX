// A short PCM tap on the programme decoder feeds all open studio meters.
// Longer Hann windows in the treble separate adjacent quarter-octave bands.
const rate = 44100;
const frameSamples = rate / 30;
const frameBytes = frameSamples * 4;
export const createSpectrumBands = () => Array.from({ length: 36 }, (_, index) => {
  const hz = 32 * 2 ** ((index + 0.5) / 4);
  const cycles = hz >= 4096 ? 8 : hz >= 2048 ? 7 : 6;
  const length = Math.ceil(cycles * rate / hz);
  const real = new Float32Array(length);
  const imaginary = new Float32Array(length);
  let weight = 0;
  for (let n = 0; n < length; n++) {
    const window = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / (length - 1));
    const phase = 2 * Math.PI * hz * n / rate;
    real[n] = window * Math.cos(phase);
    imaginary[n] = window * Math.sin(phase);
    weight += window;
  }
  // Sample short treble windows throughout the 33 ms frame to catch attacks.
  const windows = Math.min(4, Math.ceil(frameSamples / length));
  const offsets = Array.from({ length: windows }, (_, i) => Math.round(i * frameSamples / windows));
  return { hz, real, imaginary, scale: 2 / weight, offsets };
});

export function measureSpectrum(samples, bands) {
  return bands.map(({ real, imaginary, scale, offsets }) => {
    let maxPower = 0;
    for (const offset of offsets) {
      const start = samples.length - real.length - offset;
      if (start < 0) break;
      let x = 0, y = 0;
      for (let n = 0; n < real.length; n++) {
        x += samples[start + n] * real[n];
        y += samples[start + n] * imaginary[n];
      }
      maxPower = Math.max(maxPower, x * x + y * y);
    }
    return Math.max(-72, Math.min(0, 10 * Math.log10(scale * scale * maxPower)));
  });
}

export function createSpectrumMeter(retainSeconds = 0) {
  const subscribers = new Set();
  const bands = createSpectrumBands();
  const channels = Array.from({ length: 2 }, () => new Float32Array(bands[0].real.length));
  const frame = Buffer.alloc(frameBytes);
  let used = 0;
  let frameNumber = 0;
  let second;
  const blocks = new Map();

  function publish() {
    for (let ch = 0; ch < channels.length; ch++) {
      const samples = channels[ch];
      samples.copyWithin(0, frameSamples);
      for (let n = 0; n < frameSamples; n++) {
        samples[samples.length - frameSamples + n] = frame.readInt16LE(4 * n + 2 * ch) / 32768;
      }
    }
    const levels = channels.map(samples => measureSpectrum(samples, bands).map(Math.round));
    if (retainSeconds) {
      // Each FLAC block contains the same 44,100 resampled stereo frames.
      // Store 30 pairs of 36 band magnitudes, in dB below full scale.
      const offset = frameNumber % 30;
      if (!offset) second = Buffer.allocUnsafe(30 * 72);
      for (let ch = 0; ch < 2; ch++) {
        for (let i = 0; i < 36; i++) second[offset * 72 + ch * 36 + i] = -levels[ch][i];
      }
      if (offset === 29) {
        const seq = Math.floor(frameNumber / 30);
        blocks.set(seq, second);
        blocks.delete(seq - retainSeconds);
      }
      frameNumber++;
    }
    if (!subscribers.size) return;
    const event = 'data: ' + JSON.stringify(levels) + '\n\n';
    for (const subscriber of subscribers) {
      if (subscriber.response.writableEnded || subscriber.response.destroyed) continue;
      if (!subscriber.authorised()) subscriber.response.end();
      else if (!subscriber.response.writableNeedDrain) subscriber.response.write(event);
    }
  }

  return {
    get active() { return subscribers.size > 0; },
    write(bytes) {
      // Keep stereo samples aligned even when a pipe read splits a sample.
      for (let offset = 0; offset < bytes.length;) {
        const count = Math.min(frameBytes - used, bytes.length - offset);
        bytes.copy(frame, used, offset, offset + count);
        used += count;
        offset += count;
        if (used === frameBytes) {
          used = 0;
          if (retainSeconds || subscribers.size) publish();
        }
      }
    },
    block(seq) { return blocks.get(seq); },
    subscribe(response, authorised) {
      if (!retainSeconds && !subscribers.size) channels.forEach(samples => samples.fill(0));
      const subscriber = { response, authorised };
      subscribers.add(subscriber);
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
      response.write('retry: 500\n\n');
      response.once('close', () => subscribers.delete(subscriber));
    },
    reset() {
      used = 0;
      frameNumber = 0;
      blocks.clear();
      channels.forEach(samples => samples.fill(0));
      for (const { response } of subscribers) response.end();
    },
  };
}
