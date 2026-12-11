import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createSpectrumBands, createSpectrumMeter, measureSpectrum } from '../admin/programme-spectrum.mjs';

const rate = 44100;
const bands = createSpectrumBands();
const measure = samples => measureSpectrum(samples, bands);

test('left and right tones resolve independently and the band level follows programme gain', () => {
  for (const [band, amplitude] of [[5, 0.5], [30, 0.125]]) {
    const samples = Float32Array.from({ length: rate }, (_, n) => amplitude * Math.sin(2 * Math.PI * bands[band].hz * n / rate));
    const levels = measure(samples);
    assert.equal(levels.indexOf(Math.max(...levels)), band);
    assert.ok(Math.abs(levels[band] - 20 * Math.log10(amplitude)) < 0.1);
    const attenuated = measure(samples.map(value => value / 2));
    assert.ok(Math.abs(levels[band] - attenuated[band] - 6.02) < 0.1);
  }
  assert.ok(measure(new Float32Array(rate)).every(db => db === -72));
});

test('treble bands separate neighbouring tones and still cover the frequencies between them', () => {
  function tone(hz) {
    return measure(Float32Array.from({ length: bands[0].real.length }, (_, n) =>
      0.5 * Math.sin(2 * Math.PI * hz * n / rate)));
  }
  for (const i of [28, 32, 34]) {
    const levels = tone(bands[i].hz);
    assert.ok(Math.abs(levels[i] + 6.02) < 0.1);
    assert.ok(levels[i] - Math.max(levels[i - 1], levels[i + 1]) > 9);
    const midpoint = Math.sqrt(bands[i].hz * bands[i + 1].hz);
    assert.ok(Math.max(...tone(midpoint)) > -9);
  }
});

test('meter frames stay aligned across split PCM reads and stop when the session closes', () => {
  const meter = createSpectrumMeter();
  const frames = [];
  let authorised = true;
  const response = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(event) { if (event.startsWith('data: ')) frames.push(JSON.parse(event.slice(6))); },
    end() { this.writableEnded = true; this.emit('close'); },
  });
  const pcm = Buffer.alloc(4 * rate);
  for (let n = 0; n < rate; n++) {
    pcm.writeInt16LE(Math.round(16384 * Math.sin(2 * Math.PI * bands[9].hz * n / rate)), 4 * n);
    pcm.writeInt16LE(Math.round(4096 * Math.sin(2 * Math.PI * bands[25].hz * n / rate)), 4 * n + 2);
  }
  meter.write(pcm.subarray(0, 3));
  meter.subscribe(response, () => authorised);
  for (let pos = 3; pos < pcm.length; pos += 3571) meter.write(pcm.subarray(pos, pos + 3571));
  assert.equal(frames.length, 30);
  const [left, right] = frames.at(-1);
  assert.equal(left.indexOf(Math.max(...left)), 9);
  assert.equal(right.indexOf(Math.max(...right)), 25);
  assert.equal(left[9], -6);
  assert.equal(right[25], -18);
  response.writableNeedDrain = true;
  meter.write(pcm);
  assert.equal(frames.length, 30);
  authorised = false;
  meter.write(pcm);
  assert.equal(meter.active, false);
  assert.equal(frames.length, 30);
});

test('public spectrum blocks follow broadcast seconds and expire with the relay', () => {
  const meter = createSpectrumMeter(2);
  const pcm = Buffer.alloc(4 * rate);
  for (let n = 0; n < rate; n++) {
    pcm.writeInt16LE(Math.round(16384 * Math.sin(2 * Math.PI * bands[16].hz * n / rate)), 4 * n);
  }
  meter.write(pcm.subarray(0, pcm.length - 1));
  assert.equal(meter.block(0), undefined);
  meter.write(pcm.subarray(-1));
  const first = meter.block(0);
  assert.equal(first.length, 30 * 72);
  assert.equal(first[29 * 72 + 16], 6);
  assert.ok(first.subarray(29 * 72 + 36).every(db => db === 72));
  meter.write(Buffer.alloc(2 * pcm.length));
  assert.equal(meter.block(0), undefined);
  assert.ok(meter.block(2).every(db => db === 72));
  meter.reset();
  assert.equal(meter.block(2), undefined);
  meter.write(pcm);
  assert.deepEqual(meter.block(0), first);
});

test('12 ms accents register at different points between 30 Hz meter updates', () => {
  const pulse = Math.round(rate * .012);
  const frame = rate / 30;
  const pcm = Buffer.alloc(4 * rate);
  for (const [channel, band] of [[0, 16], [1, 34]]) {
    for (let step = 0; step < 10; step++) {
      // Three frames per pulse, with enough silence to isolate each measurement.
      const start = step * 3 * frame + Math.floor(step * frame / 10);
      for (let n = 0; n < pulse; n++) {
        const sample = Math.round(16384 * Math.sin(2 * Math.PI * bands[band].hz * n / rate));
        pcm.writeInt16LE(sample, 4 * (start + n) + 2 * channel);
      }
    }
  }
  const meter = createSpectrumMeter(1);
  meter.write(pcm);
  const block = meter.block(0);
  for (const [channel, band] of [[0, 16], [1, 34]]) {
    for (let step = 0; step < 10; step++) {
      const first = step * 3 * 72 + channel * 36 + band;
      assert.ok(Math.min(block[first], block[first + 72]) <= 12);
      assert.equal(block[first + 144], 72);
    }
  }
});
