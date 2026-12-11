// A balance control attenuates one channel without folding it into the other.
export function createStereoBalance(context, value = 0) {
  const input = context.createGain();
  input.channelCount = 2;
  input.channelCountMode = 'explicit';
  const split = context.createChannelSplitter(2);
  const merge = context.createChannelMerger(2);
  const left = context.createGain();
  const right = context.createGain();
  left.gain.value = 1 - Math.max(0, value);
  right.gain.value = 1 + Math.min(0, value);
  input.connect(split);
  split.connect(left, 0);
  split.connect(right, 1);
  left.connect(merge, 0, 0);
  right.connect(merge, 0, 1);
  merge.connect(context.destination);
  return {
    input,
    set(value) {
      left.gain.setTargetAtTime(1 - Math.max(0, value), context.currentTime, 0.01);
      right.gain.setTargetAtTime(1 + Math.min(0, value), context.currentTime, 0.01);
    },
    disconnect() {
      for (const node of [input, split, left, right, merge]) node.disconnect();
    },
  };
}

export function mountPlayerBalance(control, AudioEngine) {
  const slider = control.querySelector('input');
  const feedback = control.querySelector('output');
  const key = 'l8nite-tx-balance';
  let unlocked = false;
  let value = 0;
  let graph, nativeContext, element, source;
  let activating = false;

  function describe() {
    const text = value === 0 ? 'Centre' : Math.abs(Math.round(value * 100)) + '% ' + (value < 0 ? 'left' : 'right');
    slider.value = Math.round(value * 100);
    slider.setAttribute('aria-valuetext', text);
    feedback.textContent = text;
  }

  async function applyNative() {
    if (!element || activating || (!source && value === 0)) return;
    const current = element;
    let context;
    try {
      nativeContext ??= new AudioEngine({ latencyHint: 'playback' });
      context = nativeContext;
      activating = true;
      if (context.state !== 'running') await context.resume();
      if (element !== current || context !== nativeContext || (!source && value === 0)) return;
      graph ??= createStereoBalance(context, value);
      if (!source) {
        source = context.createMediaElementSource(current);
        source.connect(graph.input);
      }
      graph.set(value);
    } catch {
      if (element === current) feedback.textContent = 'Balance unavailable';
    } finally {
      if (context === nativeContext) {
        activating = false;
        if (element && element !== current) void applyNative();
      }
    }
  }

  function apply() {
    describe();
    if (element) void applyNative();
    else graph?.set(value);
  }

  function refresh() {
    let allowed = false;
    try {
      allowed = Boolean(AudioEngine) && document.cookie.split(';').some(part => part.trim() === 'l8nite-balance=1');
    } catch { /* Playback remains available when cookies are blocked. */ }
    control.hidden = !allowed;
    if (unlocked === allowed) return;
    unlocked = allowed;
    value = 0;
    try {
      const saved = Number(localStorage.getItem(key));
      if (allowed && Number.isFinite(saved) && Math.abs(saved) <= 1) value = saved;
    } catch { /* Audio settings can stay in memory when storage is disabled. */ }
    apply();
  }

  slider.addEventListener('input', () => {
    if (!unlocked) return;
    value = slider.valueAsNumber / 100;
    try { localStorage.setItem(key, String(value)); } catch {}
    apply();
  });
  window.addEventListener('focus', refresh);
  window.addEventListener('pageshow', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  refresh();

  function detachNative() {
    element = undefined;
    source?.disconnect();
    source = undefined;
  }
  return {
    desktopOutput(context) {
      graph = createStereoBalance(context, value);
      return graph.input;
    },
    attachNative(audio) {
      element = audio;
      void applyNative();
    },
    detachNative,
    stop() {
      detachNative();
      graph?.disconnect();
      graph = undefined;
      if (nativeContext) void nativeContext.close().catch(() => {});
      nativeContext = undefined;
      activating = false;
    },
  };
}
