import { startBroadcastSync } from './broadcast-sync.js?v=delivery-2';
import { showMicrophoneAvailability } from './microphone.js?v=poll-recovery';
import { showMaster } from './studio-output.js';
import { mountListenerSpectrum } from './listener-spectrum.js?v=retained-peaks';
import { confirmOperation, transmitRequest } from './transmit-api.js';
import { createStationClock, formatTrackTime, formatUptime } from './radio-clock.js';

const refreshButton = document.querySelector('[data-refresh]');
const stateLabel = document.querySelector('[data-broadcast-state]');
const stateText = stateLabel.querySelector('[data-broadcast-state-label]');
const stateDetail = document.querySelector('[data-broadcast-detail]');
const trackLabel = document.querySelector('[data-track]');
const artistLabel = document.querySelector('[data-artist]');
const trackArtwork = document.querySelector('[data-track-artwork]');
const timingPanel = document.querySelector('[data-track-timing]');
const progress = document.querySelector('[data-track-progress]');
const elapsedLabel = document.querySelector('[data-track-elapsed]');
const durationLabel = document.querySelector('[data-track-duration]');
const listenersLabel = document.querySelector('[data-listeners]');
const formatLabel = document.querySelector('[data-live-format]');
const uptimeLabel = document.querySelector('[data-uptime]');
const broadcastButton = document.querySelector('[data-broadcast-toggle]');
const broadcastLabel = document.querySelector('[data-broadcast-label]');
const skipButton = document.querySelector('[data-skip]');
const controlFeedback = document.querySelector('[data-control-feedback]');
const monitorButton = document.querySelector('[data-monitor]');
const monitorLabel = document.querySelector('[data-monitor-label]');
const monitorFeedback = document.querySelector('[data-monitor-feedback]');
const audio = document.querySelector('[data-monitor-audio]');

const signalLabels = new Map([
  ['on-air', 'On air'],
  ['off-air', 'Off air'],
  ['unavailable', 'Unavailable'],
]);
let statusTimer;
let liveMonitor;
let refreshing;
let statusPaused = false;
let workingControl = false;
const skipKey = 'l8nite.pendingSkip';
let pendingSkip;
try { pendingSkip = sessionStorage.getItem(skipKey); } catch { /* Storage is optional. */ }
function rememberSkip(id) {
  pendingSkip = id;
  try {
    if (id) sessionStorage.setItem(skipKey, id);
    else sessionStorage.removeItem(skipKey);
  } catch { /* Keep the operation in memory. */ }
}
let monitorState = 'idle';
let timing;
let broadcastStartedAt = null;
let onAir = false;
let transmitter = 'unavailable';
let source;
let attempt = 0;
const stationClock = createStationClock();
const showSpectrum = mountListenerSpectrum(document.querySelector('.programme-spectrum'),
  new URL('../radio-sync', import.meta.url), () => liveMonitor?.position());

function updateMonitorSpectrum() {
  if (monitorState !== 'playing') return showSpectrum(monitorState);
  if (audio.paused || audio.muted || audio.volume === 0) return showSpectrum('idle');
  showSpectrum(audio.readyState >= audio.HAVE_FUTURE_DATA ? 'playing' : 'loading');
}

function updateControlButtons() {
  const enabled = transmitter === 'enabled';
  broadcastButton.disabled = workingControl || transmitter === 'unavailable';
  broadcastButton.toggleAttribute('data-enabled', enabled);
  broadcastLabel.textContent = enabled ? 'Stop broadcast' : 'Start broadcast';
  skipButton.disabled = workingControl || (!pendingSkip && (!enabled || !onAir || source !== 'rotation'));
  skipButton.querySelector('span').textContent = pendingSkip ? 'Check skip status' : 'Skip track';
}

function updateMonitorButton() {
  const active = monitorState !== 'idle';
  monitorButton.toggleAttribute('data-active', active);
  monitorButton.disabled = !onAir && !active;
  monitorLabel.textContent = monitorState === 'loading' ? 'Cancel' : active ? 'Stop monitor' : 'Start monitor';
  updateMonitorSpectrum();
}

function stopMonitor(message = '') {
  attempt += 1;
  liveMonitor?.stop();
  liveMonitor = undefined;
  monitorState = 'idle';
  audio.pause();
  audio.srcObject = null;
  monitorFeedback.textContent = message;
  updateMonitorButton();
}

function renderTrackTime() {
  if (!timing) return;
  const elapsed = timing.elapsed + (performance.now() - timing.receivedAt) / 1000;
  const position = timing.duration === null ? elapsed : Math.min(elapsed, timing.duration);
  const label = formatTrackTime(position);
  if (elapsedLabel.textContent !== label) elapsedLabel.textContent = label;
  if (timing.duration !== null) progress.value = position;
}

function syncTrackTime(trackTiming, transitMs) {
  const elapsed = trackTiming?.elapsed;
  const duration = trackTiming?.duration;
  if (!onAir || !Number.isFinite(elapsed) || elapsed < 0) {
    timing = undefined;
    timingPanel.hidden = true;
    return;
  }

  const knownDuration = Number.isFinite(duration) && duration > 0;
  timing = { elapsed: elapsed + transitMs / 1000, duration: knownDuration ? duration : null, receivedAt: performance.now() };
  progress.hidden = !knownDuration;
  durationLabel.hidden = !knownDuration;
  if (knownDuration) {
    progress.max = duration;
    durationLabel.textContent = formatTrackTime(duration);
  }
  renderTrackTime();
  timingPanel.hidden = false;
}

function renderUptime() {
  const value = broadcastStartedAt === null
    ? '—'
    : formatUptime(Math.max(0, (stationClock.now() - broadcastStartedAt) / 1000));
  if (uptimeLabel.textContent !== value) uptimeLabel.textContent = value;
}

function syncUptime(status) {
  let startedAt = status.broadcastStartedAt;
  if (startedAt === undefined) {
    if (status.state === 'unavailable') return;
    startedAt = onAir ? status.startedAt : null;
  }
  const parsed = typeof startedAt === 'string' ? Date.parse(startedAt) : NaN;
  const next = Number.isFinite(parsed) ? parsed : null;
  if (next === broadcastStartedAt) return;

  broadcastStartedAt = next;
  uptimeLabel.title = next === null ? '' : `Started ${new Date(next).toLocaleString()}`;
  renderUptime();
}

function sameOriginArtwork(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value, window.location.href);
    if (url.origin === window.location.origin && url.protocol === window.location.protocol &&
        !url.username && !url.password) return url.href;
  } catch {
    return null;
  }
  return null;
}

function syncTrackArtwork(artworkUrl, album) {
  const path = onAir ? sameOriginArtwork(artworkUrl) : null;
  const albumName = typeof album === 'string' ? album.trim() : '';
  trackArtwork.alt = path ? (albumName ? `Cover art for ${albumName}` : 'Album cover') : '';
  if (path === trackArtwork.getAttribute('src')) return;

  trackArtwork.hidden = true;
  if (path) trackArtwork.src = path;
  else trackArtwork.removeAttribute('src');
}

function renderStatus(status, transitMs = 0) {
  const state = signalLabels.has(status.state) ? status.state : 'unavailable';
  onAir = state === 'on-air';
  transmitter = status.transmitter ?? 'unavailable';
  source = status.source;
  showMaster(status.masterLevel);
  showMicrophoneAvailability(status);

  if (stateLabel.dataset.broadcastState !== state) {
    stateLabel.dataset.broadcastState = state;
    stateText.textContent = signalLabels.get(state);
  }

  let detail = '';
  if (transmitter === 'unavailable') detail = 'Automation unavailable on this host.';
  else if (state === 'unavailable') detail = 'Cannot reach Icecast.';
  else if (onAir && source === 'studio') detail = 'Live encoder';
  else if (!onAir && transmitter === 'enabled') detail = 'Waiting for music or a live encoder.';
  stateDetail.textContent = detail;

  trackLabel.textContent = status.title || '—';
  artistLabel.textContent = status.artist || '';
  syncTrackArtwork(status.artworkUrl, status.album);
  listenersLabel.textContent = Number.isFinite(status.listeners) ? status.listeners.toLocaleString() : '—';
  formatLabel.textContent = onAir ? 'FLAC' : '—';
  syncUptime(status);
  syncTrackTime(status.trackTiming, transitMs);
  updateControlButtons();
  updateMonitorButton();
}

export async function withStatusPaused(action) {
  statusPaused = true;
  clearTimeout(statusTimer);
  try {
    await refreshing;
    return await action();
  } finally {
    statusPaused = false;
    statusTimer = setTimeout(refreshStatus, 8000);
  }
}

export function refreshStatus(manual = false) {
  if (statusPaused) return;
  if (refreshing) return refreshing;
  clearTimeout(statusTimer);
  refreshButton.disabled = true;
  if (manual) refreshButton.setAttribute('aria-busy', 'true');

  const requestedAt = performance.now();
  refreshing = transmitRequest('status')
    .then(status => {
      const transitMs = stationClock.sync(status.clock, requestedAt);
      renderStatus(status, transitMs);
    })
    .catch(() => renderStatus({ state: 'unavailable' }))
    .finally(() => {
      refreshing = undefined;
      refreshButton.disabled = false;
      refreshButton.removeAttribute('aria-busy');
      if (!statusPaused) statusTimer = setTimeout(refreshStatus, 8000);
    });
  return refreshing;
}

async function runControl(action) {
  if (workingControl) return;
  if (action === 'stop' && !await confirmOperation('Stop broadcasting?', 'This disconnects listeners until you start the broadcast again.', 'Stop broadcast')) return;
  workingControl = true;
  updateControlButtons();
  try {
    controlFeedback.textContent = 'Working…';
    const body = { action };
    if (action === 'skip') {
      if (pendingSkip) body.action = 'skip-status';
      else rememberSkip(Math.floor(stationClock.now()) + '-' + crypto.randomUUID());
      body.operationId = pendingSkip;
    }
    const result = await transmitRequest('control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (action === 'skip' && result.operationId === pendingSkip) {
      if (result.state === 'unconfirmed' && body.action === 'skip-status') {
        if (await confirmOperation('Skip outcome unknown', result.message, 'Clear this request')) rememberSkip(null);
      } else if (['confirmed', 'rejected', 'expired'].includes(result.state)) rememberSkip(null);
    }
    if (action === 'stop') {
      showMicrophoneAvailability({ transmitter: 'disabled' });
      if (monitorState !== 'idle') stopMonitor();
    }
    controlFeedback.textContent = result.message;
    await refreshing;
    await refreshStatus();
  } catch (error) {
    controlFeedback.textContent = action === 'skip' && pendingSkip
      ? 'Skip outcome pending. Use Check skip status to see the result.' : error.message;
  } finally {
    workingControl = false;
    updateControlButtons();
  }
}

monitorButton.addEventListener('click', () => {
  if (monitorState !== 'idle') {
    stopMonitor();
    return;
  }
  if (!onAir) return;

  const currentAttempt = ++attempt;
  monitorState = 'loading';
  monitorFeedback.textContent = 'Connecting…';
  updateMonitorButton();
  try {
    const AudioEngine = window.AudioContext || window.webkitAudioContext;
    const context = new AudioEngine({ latencyHint: 'interactive' });
    const output = context.createMediaStreamDestination();
    audio.srcObject = output.stream;
    liveMonitor = startBroadcastSync(context, new URL('../transmit/monitor', import.meta.url), 1, 0, playing => {
      if (attempt !== currentAttempt) return;
      monitorState = playing ? 'playing' : 'loading';
      monitorFeedback.textContent = playing ? '' : 'Connecting…';
      updateMonitorButton();
    }, message => { if (attempt === currentAttempt) stopMonitor(message); }, output);
    audio.play().catch(() => {
      if (attempt === currentAttempt) stopMonitor('Could not start the monitor. Try again.');
    });
  } catch {
    stopMonitor('This browser could not start the live monitor.');
  }
});

for (const event of ['playing', 'waiting', 'pause', 'emptied', 'volumechange']) {
  audio.addEventListener(event, updateMonitorSpectrum);
}
audio.addEventListener('ended', () => stopMonitor('The stream ended.'));
audio.addEventListener('error', () => {
  if (monitorState !== 'idle') stopMonitor('The audio connection was lost. Try again.');
});
trackArtwork.addEventListener('load', () => {
  if (trackArtwork.complete && trackArtwork.naturalWidth > 0) trackArtwork.hidden = false;
});
trackArtwork.addEventListener('error', () => { trackArtwork.hidden = true; });
refreshButton.addEventListener('click', () => refreshStatus(true));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshStatus();
});
broadcastButton.addEventListener('click', () => runControl(transmitter === 'enabled' ? 'stop' : 'start'));
skipButton.addEventListener('click', () => runControl('skip'));
setInterval(() => {
  renderTrackTime();
  renderUptime();
}, 500);
refreshStatus();
