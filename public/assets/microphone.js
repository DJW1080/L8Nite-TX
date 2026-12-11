import { transmitEndpoint, checkSession } from './transmit-api.js';

const panel = document.querySelector('.mic-panel');
const enable = panel.querySelector('[data-mic-enable]');
const talk = panel.querySelector('[data-mic-talk]');
const state = panel.querySelector('[data-mic-state]');
const feedback = panel.querySelector('[data-mic-feedback]');
const device = panel.querySelector('[data-mic-device]');
const level = panel.querySelector('[data-mic-level]');
const volume = panel.querySelector('[data-mic-volume]');
const percent = panel.querySelector('[data-mic-percent]');
const volumeKey = 'l8nite-mic-volume';
try {
  const saved = localStorage.getItem(volumeKey);
  if (saved !== null && /^(?:100|[1-9]?\d)$/.test(saved)) volume.value = saved;
} catch {}
function showVolume() {
  volume.setAttribute('aria-valuetext', volume.value + '%');
  percent.textContent = volume.value + '%';
}
showVolume();
volume.addEventListener('input', () => {
  showVolume();
  if (input) input.gain.gain.setTargetAtTime(Number(volume.value) / 100, input.context.currentTime, 0.008);
  try { localStorage.setItem(volumeKey, volume.value); } catch {}
});

const inputs = panel.querySelector('[data-mic-input]');
const monitor = document.querySelector('[data-monitor-audio]');
const devices = navigator.mediaDevices;
const supported = Boolean(devices?.getUserMedia && window.AudioWorkletNode && window.AudioContext);
const endpoint = transmitEndpoint('microphone');
let available = false;
let opening = false;
let generation = 0;
let input;
let hold;

function render() {
  enable.disabled = !available || !supported || opening || Boolean(hold);
  enable.textContent = input ? 'Disable microphone' : 'Enable microphone';
  talk.disabled = !input || opening || !available;
  talk.setAttribute('aria-pressed', String(Boolean(hold && !hold.ending)));
  panel.toggleAttribute('data-talking', Boolean(hold?.ready && !hold.ending));
  state.textContent = hold && !hold.ending ? (hold.ready ? 'Talking' : 'Connecting…') : opening ? 'Opening…' : input ? 'Ready' : 'Off';
  inputs.hidden = !input;
  device.disabled = Boolean(hold) || opening;
}

function release(message = '') {
  if (!hold) return;
  const previous = hold;
  hold = null;
  input.node.port.postMessage(null);
  input.track.enabled = false;
  monitor.muted = previous.monitorMuted;
  level.value = 0;
  clearTimeout(previous.timeout);
  previous.abort.abort();
  // keepalive also covers leaving the page while the button is held.
  void fetch(endpoint, { method: 'DELETE', headers: { 'X-Talk-Id': previous.id }, keepalive: true }).catch(() => {});
  if (typeof previous.trigger === 'number' && talk.hasPointerCapture(previous.trigger)) talk.releasePointerCapture(previous.trigger);
  feedback.textContent = message;
  render();
}

// Stop capture immediately, then deliver the final fraction of a word already captured.
function finish() {
  if (!hold || hold.ending) return;
  hold.ending = true;
  input.track.enabled = false;
  input.node.port.postMessage({ id: hold.id, finish: true });
  monitor.muted = hold.monitorMuted;
  level.value = 0;
  clearTimeout(hold.timeout);
  hold.timeout = setTimeout(() => release(), 650);
  render();
}

function watchConnection(active) {
  clearTimeout(active.timeout);
  active.timeout = setTimeout(() => {
    if (hold === active) release('Microphone connection timed out. Hold again to retry.');
  }, 2200);
}

function disable(message = '') {
  generation++;
  release();
  if (input) {
    input.stream.getTracks().forEach(track => track.stop());
    void input.context.close().catch(() => {});
  }
  input = null;
  opening = false;
  feedback.textContent = message;
  render();
}

export function showMicrophoneAvailability({ microphoneAvailable: configured, state, transmitter }) {
  const onAir = state === 'on-air' && transmitter === 'enabled';
  const offAir = state === 'off-air' || transmitter === 'disabled';
  // A dashboard timeout says nothing about a healthy, independently acknowledged talk stream.
  if (configured !== false && !offAir && !(configured === true && onAir)) return;
  available = configured === true && onAir;
  if (!available || !supported) {
    disable(configured === false ? 'Microphone input requires a connected local transmitter.' :
      !onAir ? 'Start the broadcast to use the microphone.' : 'Open the studio over HTTPS or localhost in a browser with microphone support.');
  } else {
    if (enable.disabled && !hold && !opening) feedback.textContent = '';
    render();
  }
}

async function loadDevices(selected) {
  if (!devices.enumerateDevices) return;
  const choices = await devices.enumerateDevices();
  if (!input || input !== selected) return;
  device.replaceChildren(new Option('System default', ''));
  for (const mic of choices.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default')) {
    device.add(new Option(mic.label || 'Microphone ' + device.options.length, mic.deviceId));
  }
  device.value = selected.deviceId || '';
}

async function openInput(deviceId = '') {
  disable();
  const ticket = generation;
  opening = true;
  render();
  let stream, context;
  try {
    context = new AudioContext({ sampleRate: 48000 });
    await context.resume();
    await context.audioWorklet.addModule(new URL('./microphone-capture.js', import.meta.url));
    if (ticket !== generation) return;
    stream = await devices.getUserMedia({ audio: {
      channelCount: 1, echoCancellation: true, autoGainControl: false,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    } });
    if (ticket !== generation) return;
    const track = stream.getAudioTracks()[0];
    track.enabled = false;
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, 'talk-capture', { channelCount: 1, channelCountMode: 'explicit' });
    const gain = context.createGain();
    gain.gain.value = Number(volume.value) / 100;
    source.connect(gain).connect(node).connect(context.destination);
    input = { track, stream, context, node, source, gain, deviceId };
    node.port.onmessage = ({ data }) => {
      if (!hold || data.id !== hold.id) return;
      if (!hold.ending) level.value = data.peak;
      if (data.final) hold.final = true;
      if (hold.queue.length >= 3) return release('Microphone connection fell behind. Hold again to retry.');
      if (data.pcm.byteLength) hold.queue.push(data.pcm);
      void sendFrames(hold);
    };
    track.addEventListener('ended', () => { if (input?.track === track) disable('Microphone disconnected.'); });
    node.onprocessorerror = () => { if (input?.node === node) disable('Microphone capture stopped. Enable it to retry.'); };
    void loadDevices(input).catch(() => {});
  } catch (error) {
    if (ticket === generation) feedback.textContent = error.name === 'NotAllowedError' ?
      'Allow microphone access in your browser to use push-to-talk.' : 'Could not open the microphone. Check your input device.';
  } finally {
    if (!input || input.stream !== stream) stream?.getTracks().forEach(track => track.stop());
    if (context && context !== input?.context) void context.close().catch(() => {});
    if (ticket === generation) { opening = false; render(); }
  }
}

async function send(active, method, body) {
  const headers = { 'X-Talk-Id': active.id };
  if (body) {
    headers['Content-Type'] = 'application/octet-stream';
    headers['X-Talk-Sequence'] = String(active.sequence++);
  }
  const response = await fetch(endpoint, { method, headers, body, signal: active.abort.signal });
  checkSession(response.status);
  if (!response.ok) throw new Error((await response.json()).error || 'The microphone connection was lost.');
}

async function sendFrames(active) {
  if (!active.ready || active.sending) return;
  active.sending = true;
  try {
    while (active === hold && active.queue.length) {
      const frames = active.queue.splice(0, 2);
      await send(active, 'PUT', new Blob(frames));
      if (hold === active && !active.ending) watchConnection(active);
    }
    if (hold === active && active.final) release();
  } catch (error) {
    if (hold === active) release(error.message);
  } finally { active.sending = false; }
}

async function press(trigger) {
  if (hold || talk.disabled) return;
  const active = { id: crypto.randomUUID(), abort: new AbortController(), trigger, sequence: 0,
    monitorMuted: monitor.muted, ready: false, sending: false, queue: [] };
  hold = active;
  watchConnection(active);
  monitor.muted = true;
  input.track.enabled = true;
  input.node.port.postMessage(active.id);
  if (typeof trigger === 'number') talk.setPointerCapture(trigger);
  feedback.textContent = '';
  render();
  try {
    await send(active, 'POST');
    if (active !== hold) return;
    active.ready = true;
    render();
    void sendFrames(active);
  } catch (error) {
    if (active === hold) release(error.message);
  }
}

enable.addEventListener('click', () => input ? disable() : void openInput());
device.addEventListener('change', () => void openInput(device.value));
devices?.addEventListener?.('devicechange', () => { if (input) void loadDevices(input).catch(() => {}); });
talk.addEventListener('pointerdown', event => {
  if (event.button !== 0 || !event.isPrimary) return;
  event.preventDefault();
  talk.focus({ preventScroll: true });
  void press(event.pointerId);
});
talk.addEventListener('pointerup', event => { if (hold?.trigger === event.pointerId) finish(); });
for (const name of ['pointercancel', 'lostpointercapture']) {
  talk.addEventListener(name, event => { if (hold?.trigger === event.pointerId && !hold.ending) release(); });
}
talk.addEventListener('contextmenu', event => event.preventDefault());
talk.addEventListener('keydown', event => {
  if (!['Space','Enter'].includes(event.code)) return;
  event.preventDefault();
  if (!event.repeat) void press(event.code);
});
talk.addEventListener('keyup', event => { if (hold?.trigger === event.code) { event.preventDefault(); finish(); } });
talk.addEventListener('blur', () => release());
window.addEventListener('blur', () => release());
window.addEventListener('pagehide', () => disable());
window.addEventListener('hashchange', () => { if (location.hash && location.hash !== '#transmit') disable(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) disable(); });
