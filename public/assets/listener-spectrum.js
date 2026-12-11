import { createSpectrumDisplay } from './spectrum-display.js?v=peak-response';

// The same generation and sample clock drive the sound, artwork and meters.
// Only band levels are fetched. Native mobile playback keeps its own audio path.
export function mountListenerSpectrum(figure, syncUrl, position) {
  const display = createSpectrumDisplay(figure);
  const status = figure.querySelector('[data-spectrum-status]');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const cache = new Map();
  let generation, phase, timer, animation, controller, lastFrame, visible = true;

  function label(value) {
    if (status.textContent !== value) status.textContent = value;
  }

  function reset() {
    clearTimeout(timer);
    cancelAnimationFrame(animation);
    controller?.abort();
    controller = null;
    cache.clear();
    generation = lastFrame = undefined;
    display.clear();
  }

  async function fetchBlock(seq, signal) {
    const entry = { retry: Infinity };
    cache.set(seq, entry);
    const request = new AbortController();
    const abort = () => request.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, 4000);
    try {
      const path = syncUrl.href + '/' + generation + '/' + seq + '.spectrum';
      const response = await fetch(path, { signal: request.signal });
      if (!response.ok) throw Error();
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== 30 * 72) throw Error();
      entry.bytes = bytes;
    } catch {
      entry.retry = performance.now() + 1000;
    } finally {
      signal.removeEventListener('abort', abort);
      clearTimeout(timeout);
    }
  }

  function render() {
    const point = position();
    const now = performance.now();
    if (point && /^[a-f0-9]{24}$/.test(point.generation) && point.seconds >= 0) {
      if (generation !== point.generation) {
        reset();
        generation = point.generation;
        controller = new AbortController();
      }
      const seq = Math.floor(point.seconds);
      for (const key of cache.keys()) if (key < seq - 1 || key > seq + 1) cache.delete(key);
      for (const key of [seq, seq + 1]) {
        const entry = cache.get(key);
        if (!entry || now >= entry.retry) void fetchBlock(key, controller.signal);
      }
      const bytes = cache.get(seq)?.bytes;
      const frame = Math.floor(point.seconds * 30);
      if (lastFrame === undefined || frame < lastFrame) lastFrame = frame - 1;
      if (bytes) {
        if (frame !== lastFrame) {
          const levels = [Array(36).fill(-72), Array(36).fill(-72)];
          for (let sample = Math.max(lastFrame + 1, (seq - 1) * 30); sample <= frame; sample++) {
            const block = cache.get(Math.floor(sample / 30))?.bytes;
            if (!block) continue;
            const start = sample % 30 * 72;
            for (let channel = 0; channel < 2; channel++) {
              for (let band = 0; band < 36; band++) {
                levels[channel][band] = Math.max(levels[channel][band], -block[start + channel * 36 + band]);
              }
            }
          }
          display.draw(levels, now);
          lastFrame = frame;
        }
        label('Live');
      } else {
        display.clear();
        label('Waiting for levels');
      }
    } else {
      if (lastFrame !== undefined) display.clear();
      lastFrame = undefined;
      label('Waiting for audio');
    }
    if (reducedMotion.matches) timer = setTimeout(render, 250);
    else animation = requestAnimationFrame(render);
  }

  function sync() {
    reset();
    if (phase === 'playing' && visible && !document.hidden) render();
    else label(phase === 'loading' ? 'Buffering' : 'Standby');
  }

  const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); });
  observer.observe(figure);
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('pagehide', reset);
  window.addEventListener('pageshow', sync);
  return value => {
    if (phase !== value) { phase = value; sync(); }
  };
}
