import { transmitEndpoint } from './transmit-api.js';
import { createSpectrumDisplay, spectrumFrameMs } from './spectrum-display.js?v=peak-response';

export function createProgrammeSpectrum(figure) {
  const status = figure.querySelector('[data-spectrum-status]');
  const display = createSpectrumDisplay(figure);
  const page = figure.closest('.studio-page');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let source, retry, animation, stale, state;
  let pending = [], nextFrame = 0;

  function message(value) {
    if (status.textContent !== value) status.textContent = value;
  }

  function clearDisplay() {
    pending = [];
    nextFrame = 0;
    cancelAnimationFrame(animation);
    animation = null;
    display.clear();
  }

  function stop() {
    source?.close();
    source = null;
    clearTimeout(retry);
    clearTimeout(stale);
    clearDisplay();
  }

  function render(now) {
    animation = null;
    if (!pending.length) return;
    if (now >= nextFrame - 2) {
      display.draw(pending.shift(), now);
      const interval = reducedMotion.matches ? 250 : spectrumFrameMs;
      nextFrame = (nextFrame < now - interval ? now : nextFrame) + interval;
      message('Live');
    }
    if (pending.length) animation = requestAnimationFrame(render);
  }

  function connect() {
    source = new EventSource(transmitEndpoint('spectrum'));
    source.onmessage = event => {
      pending.push(JSON.parse(event.data));
      // Smooth normal Ogg bursts. Fold older peaks into the first frame to
      // catch up after longer stalls, or show one peak summary in reduced motion.
      const limit = reducedMotion.matches ? 1 : 12;
      while (pending.length > limit) {
        const oldest = pending.shift();
        const next = pending[0];
        oldest.forEach((levels, ch) => levels.forEach((db, band) => {
          next[ch][band] = Math.max(next[ch][band], db);
        }));
      }
      if (animation == null) animation = requestAnimationFrame(render);
      clearTimeout(stale);
      stale = setTimeout(() => { clearDisplay(); message('Waiting for audio'); }, 1500);
    };
    source.onerror = () => {
      // A non-stream HTTP error (e.g. a restarting relay) closes EventSource.
      // A normal EOF already retries with the server's reconnect interval.
      if (source?.readyState !== EventSource.CLOSED) return;
      stop();
      message('Waiting for audio');
      retry = setTimeout(sync, 1500);
    };
  }

  function sync() {
    if (state !== 'on-air' || page.hidden || document.hidden) {
      stop();
      message(state === 'off-air' ? 'Off air' : state === 'unavailable' ? 'Unavailable' : 'Waiting for audio');
    } else if (!source) {
      clearTimeout(retry);
      connect();
    }
  }

  new MutationObserver(sync).observe(page, { attributes: true, attributeFilter: ['hidden'] });
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', sync);
  return value => { state = value; sync(); };
}
