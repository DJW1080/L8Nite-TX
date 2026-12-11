import { createVisitors } from './visitors.mjs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, readFile } from 'node:fs/promises';
import { createStationServer } from './http-server.mjs';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MINIMUM_PASSWORD_BYTES, PREVIEW_MINIMUM_PASSWORD_BYTES, CredentialConflictError,
  createCredentials, credentialsKey, loadCredentials, saveCredentials, validPassword, verifyCredentials,
} from './auth.mjs';
import { createOperations, OperationError, readOperationJson } from './operations.mjs';
import { createListenerTelemetry } from './listener-telemetry.mjs';
import { createPlayHistory } from './play-history.mjs';
import { createBroadcastSync } from './broadcast-sync.mjs';
import { trackMetadata } from './broadcast-cues.mjs';
import { createProgramSchedule, maxScheduleBytes } from './program-schedule.mjs';
import { createPlaylistScheduler } from './playlist-scheduler.mjs';
import { createAudienceHistory } from './audience-history.mjs';

import { createMicrophone } from './microphone.mjs';

const base = '/transmit';
const adminSocket = '/run/l8nite-admin/proxy/http.sock';
const routes = new Map([[base, 'GET'], [`${base}/`, 'GET'], [`${base}/status`, 'GET'], [`${base}/telemetry`, 'GET'], [`${base}/visitors`, 'GET'],
  [`${base}/spectrum`, 'GET'], [`${base}/microphone`, 'POST, PUT, DELETE'], [`${base}/login`, 'POST'], [`${base}/logout`, 'POST'], [`${base}/library`, 'GET'],
  [`${base}/library/upload`, 'POST'], [`${base}/control`, 'POST'], [`${base}/account/password`, 'POST'],
  [`${base}/playlists`, 'GET, HEAD, POST'], [`${base}/playlists/activate`, 'GET, HEAD, POST'], [`${base}/playlists/repeat`, 'POST'],
  [`${base}/playlists/choices`, 'GET, HEAD'], [`${base}/schedule`, 'GET, HEAD, PUT'], [`${base}/history`, 'GET']]);
const trackPath = /^\/transmit\/library\/([a-f0-9]{64})$/;
const monitorPath = /^\/transmit\/monitor(?:\/[a-f0-9]{24}\/\d{1,10}\.flac)?$/;
const playlistPath = /^\/transmit\/playlists\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/;
const artworkPath = /^\/radio-artwork\/([a-f0-9]{64})\.jpg$/;
const showPicturePath = /^\/radio-artwork\/shows\/([a-f0-9]{64})\.jpg$/;
const localHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const loginTemplate = new URL('./login.html', import.meta.url);
const dashboardTemplate = new URL('./dashboard.html', import.meta.url);
const viewerAccount = {
  version: 1, username: 'l8nite',
  salt: '0af5950fecaab116ff243df607b1f2a32d4c68d397082eaaec9c6db84e952109',
  hash: '191ca866263d6629976cb346cd8290a3224361e77d918c422905f1a5becaa201',
};
const viewerReads = new Set(['status', 'telemetry', 'library', 'playlists', 'playlists/choices', 'schedule', 'history']
  .map(name => base + '/' + name));
const sessionSeconds = 8 * 60 * 60;
const attemptWindow = 5 * 60 * 1000;
const attemptLimit = 8;
const maxTrackedAddresses = 2048;
const maxSessions = 128;
const verificationSlots = 4;
const maxPendingLoginForms = 16;
const maxFormBytes = 4096;
const maxPasswordBodyBytes = 8192;
const unavailableStatus = {
  mode: 'live', state: 'unavailable', title: null, artist: null, listeners: null, bitrate: null, startedAt: null,
};
const emptyPublicTrack = { title: null, artist: null, artworkUrl: null, startedAt: null, broadcastStartedAt: null, trackTiming: null };

export function stationBasePath(value = process.env.L8NITE_BASE_PATH ?? '') {
  if (value === '' || value === '/') return '';
  if (typeof value !== 'string' || !/^(?:\/[a-z0-9][a-z0-9-]*)+$/.test(value)) {
    throw new Error('L8NITE_BASE_PATH must be a slash-prefixed path of lowercase URL segments without a trailing slash.');
  }
  return value;
}

function credentialsFile() {
  return process.env.L8NITE_ADMIN_CREDENTIALS || '/var/lib/l8nite-tx/admin/admin-login.json';
}

function cookieToken(cookieHeader, name) {
  const cookie = cookieHeader?.split(';').find((entry) => entry.trimStart().startsWith(`${name}=`));
  const value = cookie?.slice(cookie.indexOf('=') + 1);
  return /^[a-f0-9]{64}$/.test(value) ? value : null;
}

function sameOrigin(request, protocol) {
  if (!request.headers.host) return false;
  try {
    return request.headers.origin === new URL(`${protocol}://${request.headers.host}`).origin;
  } catch {
    return false;
  }
}

function collectBody(request, maxBytes) {
  return new Promise((answer, reject) => {
    const chunks = [];
    let bytes = 0;
    const read = (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        request.removeListener('data', read);
        request.resume();
        answer(null);
      } else {
        chunks.push(chunk);
      }
    };
    request.on('data', read);
    request.once('error', reject);
    request.once('end', () => answer(Buffer.concat(chunks).toString('utf8')));
  });
}

function respond(response, status, type, body) {
  response.writeHead(status, { 'Content-Type': type });
  response.end(body);
}

function sendJson(response, status, payload) {
  respond(response, status, 'application/json; charset=utf-8', JSON.stringify(payload));
}

function sendFailure(response, status, message, isApi) {
  if (isApi) sendJson(response, status, { error: message });
  else respond(response, status, 'text/plain; charset=utf-8', message);
}

async function sendPlaylists(request, response, playlists, path, id, schedule) {
  if (path === `${base}/playlists/activate`) {
    const submit = request.method === 'POST';
    const operation = submit ? await playlists.switches.start(await readOperationJson(request)) :
      await playlists.switches.get(new URL(request.url, 'http://localhost').searchParams.get('id'));
    sendJson(response, submit && operation.state === 'pending' ? 202 : 200, { operation });
    return;
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    const params = new URL(request.url, 'http://localhost').searchParams;
    if (path === `${base}/playlists` && params.get('view') === 'memberships') {
      sendJson(response, 200, await playlists.memberships(params.get('cursor')));
      return;
    }
    const page = params.get('page');
    if (page !== null && !/^[0-9]$/.test(page)) throw new OperationError(400, 'Choose a valid playlist page.');
    sendJson(response, 200, path === `${base}/playlists/choices` ? { playlists: await playlists.choices() } :
      await playlists.list({ page: page === null ? undefined : Number(page), selected: params.get('selected'),
        progressive: page !== null && params.get('details') === 'progressive', cursor: params.get('cursor') }));
    return;
  }
  if (request.method === 'DELETE') {
    request.resume();
    sendJson(response, 200, await playlists.remove(id, schedule.get));
    return;
  }
  const input = await readOperationJson(request);
  if (path === `${base}/playlists/repeat`) {
    sendJson(response, 200, await playlists.repeat(input));
  } else {
    sendJson(response, id ? 200 : 201, await playlists.save(input, id));
  }
}

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function statusSource(payload, mount) {
  const source = payload.icestats.source;
  const candidates = Array.isArray(source) ? source : [source];
  return candidates.find((candidate) => {
    if (!candidate) return false;
    if (typeof candidate.mount === 'string') return candidate.mount === mount;
    try {
      return new URL(candidate.listenurl, 'http://localhost').pathname === mount;
    } catch {
      return false;
    }
  });
}

function statNumber(value) {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function trackMatchesStatus(status, current) {
  if (!status.title || !current?.title) return false;
  const { title, artist } = trackMetadata(current.title, current.artist);
  return title === status.title && artist === (status.artist || null);
}

function sampleTrackTiming(current) {
  const elapsed = current?.elapsed;
  if (!Number.isFinite(elapsed) || elapsed < 0) return null;
  const duration = Number.isFinite(current.duration) && current.duration > 0 ? current.duration : null;
  return { elapsed, duration, sampledAt: performance.now() };
}

function projectedTrackTiming(sample) {
  if (!sample) return null;
  const elapsed = sample.elapsed + (performance.now() - sample.sampledAt) / 1000;
  return { elapsed: sample.duration === null ? elapsed : Math.min(elapsed, sample.duration), duration: sample.duration };
}

function resolveBroadcastStart(status, sessionStart) {
  if (sessionStart !== undefined) return sessionStart;
  return status.state === 'on-air' ? status.startedAt ?? null : null;
}

export async function icecastStatus(url = 'http://127.0.0.1:8018/status-json.xsl', mount = '/studio.ogg') {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(3500), redirect: 'error',
  });
  if (!response.ok) return unavailableStatus;
  const payload = await response.json();
  if (!payload?.icestats) return unavailableStatus;

  const source = statusSource(payload, mount);
  if (!source) return { ...unavailableStatus, state: 'off-air', listeners: 0 };

  const title = [source.title, source.metadata?.x_icy_title, source['display-title']]
    .find((value) => typeof value === 'string' && value.trim());
  const startedAt = Date.parse(source.stream_start_iso8601 ?? source.stream_start);
  const audioInfo = source.audio_info ?? source['audio-info'] ?? '';
  const advertisedBitrate = /(?:^|;)\s*(?:ice-)?bitrate=(\d+(?:\.\d+)?)(?:;|$)/i.exec(audioInfo)?.[1];
  return {
    mode: 'live', state: 'on-air', ...trackMetadata(title, source.artist),
    listeners: statNumber(source.listeners), bitrate: statNumber(source.bitrate ?? advertisedBitrate),
    startedAt: Number.isFinite(startedAt) ? new Date(startedAt).toISOString() : null,
  };
}

async function acceptsMonitorKey(key, verifierPath) {
  if (!verifierPath || typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) return false;
  try {
    const expected = (await readFile(verifierPath, 'utf8')).trim();
    return /^[a-f0-9]{64}$/.test(expected) &&
      timingSafeEqual(createHash('sha256').update(key).digest(), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

export function createAdminHandler({
  credentialsPath = credentialsFile(), secure = true, proxySocketPath, getStatus = icecastStatus,
  monitorVerifierPath = secure ? '/etc/l8nite-tx/preview-monitor.sha256' : null,
  monitorNotice = 'Listen to the public feed.',
  programDirectory = dirname(credentialsPath),
  settingsPath = process.env.L8NITE_STATION_SETTINGS || '/var/www/l8nite-tx/station.json',
  operations = createOperations({ artworkDirectory: join(programDirectory, 'artwork'), levelsFile: join(programDirectory, 'library-levels.json') }),
  visitors = createVisitors(programDirectory), verifyPassword = verifyCredentials, listenerTelemetry, basePath, monitorHistory = false, runStudio = monitorHistory, syncInput, previewAudience, previewMonitor, microphoneEnabled = true,
} = {}) {
  const microphone = createMicrophone({
    credential: microphoneEnabled ? undefined : null,
    canTalk: async () => {
      const status = await operations.status();
      return status.transmitter === 'enabled' && Boolean(status.source);
    },
  });
  const stationBase = stationBasePath(basePath);
  const serveSync = createBroadcastSync(syncInput, {
    readCues: operations.broadcastCues,
    artworkFor: async path => {
      const url = await operations.artwork?.forTrack(path);
      return artworkPath.test(url) ? `${stationBase}${url}` : null;
    },
  });
  const syncAudience = previewAudience ?? serveSync.audience;
  const audienceHistory = createAudienceHistory({ directory: programDirectory,
    listenerTelemetry: listenerTelemetry ?? createListenerTelemetry(getStatus, syncAudience), syncAudience });
  const dashboardPath = `${stationBase}${base}`;
  const sessions = new Map();
  const attempts = new Map();
  const publicAttempts = new Map();
  const cookieName = secure ? '__Secure-l8nite-admin' : 'l8nite-admin';
  const minimumPasswordBytes = secure ? MINIMUM_PASSWORD_BYTES : PREVIEW_MINIMUM_PASSWORD_BYTES;
  const schedule = createProgramSchedule({ directory: programDirectory, settingsPath,
    listPlaylistChoices: operations.playlists?.choices, commit: operations.playlists?.commit });
  const scheduler = createPlaylistScheduler({ directory: programDirectory, schedule, playlists: operations.playlists });
  if (runStudio) {
    if (monitorHistory) void operations.reconcileRotation?.();
    if (operations.refreshLevels) {
      operations.refreshLevels();
      setInterval(operations.refreshLevels, 300_000).unref();
    }
    scheduler.start();
    audienceHistory.start();
  }
  const playHistory = createPlayHistory({ directory: programDirectory });
  let nextAttemptSweep = 0;
  let checkingPasswords = 0;
  let publicVerifications = 0;
  let pendingLoginForms = 0;
  let recentPublicTrack;
  let loadingPublicTrack;
  let lastSessionStart;
  let loadingSessionStart;

  function readSessionStart() {
    if (!loadingSessionStart) {
      const reading = Promise.resolve().then(() => operations.broadcastStartedAt?.()).catch(() => undefined)
        .then((start) => {
          if (loadingSessionStart === reading && start !== undefined) lastSessionStart = start;
          return start === undefined ? lastSessionStart : start;
        })
        .finally(() => { if (loadingSessionStart === reading) loadingSessionStart = undefined; });
      loadingSessionStart = reading;
    }
    return loadingSessionStart;
  }

  function refreshSessionStatus() {
    recentPublicTrack = undefined;
    loadingPublicTrack = undefined;
    loadingSessionStart = undefined;
  }

  // Ogg FLAC carries the audio. Liquidsoap identifies the track at the mix.
  async function readProgramme() {
    const status = await Promise.resolve().then(getStatus).catch(() => unavailableStatus);
    if (status.state !== 'on-air') return { status, current: null, trackTiming: null };
    const current = await Promise.resolve().then(() => operations.trackTiming?.()).catch(() => null);
    const track = current?.title && !status.title ? trackMetadata(current.title, current.artist) : {};
    const programme = { ...status, ...track };
    // Anchor the transmitter reading before concurrent station reads or cover extraction can delay the reply.
    const trackTiming = trackMatchesStatus(programme, current) ? sampleTrackTiming(current) : null;
    return { status: programme, current, trackTiming };
  }

  if (monitorHistory) {
    let observationFailed = false;
    let enriching = false;
    const retryCover = new Map();
    async function enrichCovers() {
      if (enriching) return;
      enriching = true;
      try {
        const missing = await playHistory.missingArtwork();
        const keys = new Set(missing.map(track => track.key));
        for (const key of retryCover.keys()) if (!keys.has(key)) retryCover.delete(key);
        for (const track of missing) {
          if (!track.path || retryCover.get(track.key) > Date.now()) continue;
          retryCover.set(track.key, Date.now() + 60000);
          const url = await operations.artwork?.forTrack(track.path, { persist: true });
          const artworkId = artworkPath.exec(url)?.[1];
          if (artworkId) await playHistory.rememberArtwork([{ ...track, artworkId }]);
        }
      } catch {
        // A later pass can retry covers independently of source transitions.
      } finally {
        enriching = false;
      }
    }
    async function observeBroadcast() {
      try {
        const journal = await Promise.resolve().then(() => operations.broadcastCues?.(true)).catch(() => null);
        if (!await playHistory.observeJournal(journal)) {
          const { status, current } = await readProgramme();
          await playHistory.observe(status, trackMatchesStatus(status, current) ? current : null);
        }
        void enrichCovers();
        observationFailed = false;
      } catch (error) {
        if (!observationFailed) console.error(`Could not record radio play history: ${error.message}`);
        observationFailed = true;
      } finally {
        setTimeout(observeBroadcast, 4000).unref();
      }
    }
    void observeBroadcast();

    if (operations.historyArtwork) {
      async function recoverHistoryCovers() {
        try {
          const missing = await playHistory.missingArtwork();
          const recovered = await operations.historyArtwork.recover(missing.filter(track => !track.key?.startsWith('cue:')));
          if (recovered.length) await playHistory.rememberArtwork(recovered);
        } catch {
          // History still works if the library is temporarily unavailable.
        } finally {
          setTimeout(recoverHistoryCovers, 60000).unref();
        }
      }
      void recoverHistoryCovers();
    }
  }

  async function recentTracks() {
    return (await playHistory.get()).map(({ artworkId, ...track }) => ({
      ...track, artworkUrl: artworkId ? `${stationBase}/radio-artwork/${artworkId}.jpg` : null,
    }));
  }

  function redirect(response) {
    response.writeHead(303, { Location: dashboardPath });
    response.end();
  }

  async function renderTemplate(template) {
    const html = await readFile(template, 'utf8');
    return stationBase ? html.replace(/\b(href|src|action)="\/(?!\/)/g, `$1="${stationBase}/`) : html;
  }

  async function sendLogin(response, status = 200, message = '') {
    const html = await renderTemplate(loginTemplate);
    const error = message ? `<p class="form-error" role="alert">${escapeHtml(message)}</p>` : '';
    respond(response, status, 'text/html; charset=utf-8', html.replace('<!-- AUTH_ERROR -->', error));
  }

  async function artworkFor(status, current) {
    if (!current?.path || !trackMatchesStatus(status, current)) return null;
    const artworkUrl = await operations.artwork?.forTrack(current.path);
    return artworkUrl ? `${stationBase}${artworkUrl}` : null;
  }

  async function readPublicTrack() {
    if (recentPublicTrack?.expires > performance.now()) return recentPublicTrack.track;
    if (!loadingPublicTrack) {
      const requestedAt = performance.now();
      const loading = (async () => {
        const [{ status, current, trackTiming }, sessionStart] = await Promise.all([
          readProgramme(), readSessionStart(),
        ]);
        const broadcastStartedAt = resolveBroadcastStart(status, sessionStart);
        if (status.state !== 'on-air') return { ...emptyPublicTrack, broadcastStartedAt };
        const artworkUrl = await artworkFor(status, current).catch(() => null);
        return {
          title: status.title ?? null, artist: status.artist ?? null, artworkUrl,
          startedAt: status.startedAt ?? null, broadcastStartedAt, trackTiming,
        };
      })()
        .catch(() => emptyPublicTrack)
        .then((track) => {
          if (loadingPublicTrack === loading) recentPublicTrack = { track, expires: requestedAt + 2000 };
          return track;
        })
        .finally(() => { if (loadingPublicTrack === loading) loadingPublicTrack = undefined; });
      loadingPublicTrack = loading;
    }
    return loadingPublicTrack;
  }

  function sessionCookie(token, maxAge) {
    return `${cookieName}=${token}; Path=${dashboardPath}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  function issueSession(response, recordKey, role, loginTheme) {
    const now = Date.now();
    const peers = [];
    for (const [token, session] of sessions) {
      if (session.expires <= now) sessions.delete(token);
      else if (session.role === role) peers.push(token);
    }
    if (peers.length >= maxSessions) sessions.delete(peers[0]);
    const token = randomBytes(32).toString('hex');
    sessions.set(token, { expires: now + sessionSeconds * 1000, recordKey, role });
    const cookies = [sessionCookie(token, sessionSeconds)];
    if (role === 'viewer') {
      cookies.push(`l8nite-balance=1; Path=${stationBase}/; SameSite=Strict; Max-Age=31536000${secure ? '; Secure' : ''}`);
      if (loginTheme === 'neon') {
        cookies.push(`l8nite-bonus-themes=1; Path=${stationBase}/; SameSite=Strict; Max-Age=31536000${secure ? '; Secure' : ''}`);
      }
    }
    response.setHeader('Set-Cookie', cookies);
  }

  function limitAttempt(address, now, budget = attempts) {
    if (now >= nextAttemptSweep) {
      for (const pool of [attempts, publicAttempts]) {
        for (const [key, attempt] of pool) {
          if (attempt.until <= now) pool.delete(key);
        }
      }
      nextAttemptSweep = now + 60 * 1000;
    }
    let attempt = budget.get(address);
    if (attempt && attempt.until <= now) {
      budget.delete(address);
      attempt = null;
    }
    if (!attempt) {
      if (budget.size >= maxTrackedAddresses) return 60;
      attempt = { count: 0, until: now + attemptWindow };
      budget.set(address, attempt);
    }
    if (attempt.count >= attemptLimit) return Math.ceil((attempt.until - now) / 1000);
    attempt.count += 1;
    return 0;
  }

  async function login(request, response, record, recordKey, previousToken, address) {
    const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/x-www-form-urlencoded') {
      request.resume();
      return sendLogin(response, 415, 'Submit the sign-in form to continue.');
    }
    if (Number(request.headers['content-length']) > maxFormBytes) {
      request.resume();
      return sendLogin(response, 413, 'The sign-in form is too large.');
    }
    if (pendingLoginForms >= maxPendingLoginForms) {
      request.resume();
      response.setHeader('Retry-After', '2');
      return sendLogin(response, 429, 'Sign-in is busy. Try again in a moment.');
    }

    let body;
    pendingLoginForms++;
    try {
      body = await collectBody(request, maxFormBytes);
    } finally {
      pendingLoginForms--;
    }
    if (body === null) return sendLogin(response, 413, 'The sign-in form is too large.');
    const form = new URLSearchParams(body);
    const username = form.get('username'), password = form.get('password');
    // An existing administrator may have the same username and a longer password.
    const viewer = username === viewerAccount.username &&
      (record.username !== username || !validPassword(password, minimumPasswordBytes));
    const role = viewer ? 'viewer' : 'admin';
    const operator = !viewer && username === record.username;
    if (checkingPasswords >= verificationSlots || (!operator && publicVerifications >= verificationSlots - 1)) {
      response.setHeader('Retry-After', '2');
      return sendLogin(response, 429, 'Sign-in is busy. Try again in a moment.');
    }
    const attemptKey = role + ':' + address;
    const retryAfter = limitAttempt(attemptKey, Date.now(), operator ? attempts : publicAttempts);
    if (retryAfter) {
      response.setHeader('Retry-After', String(retryAfter));
      return sendLogin(response, 429, 'Too many sign-in attempts. Try again in a few minutes.');
    }
    checkingPasswords++;
    if (!operator) publicVerifications++;
    let validated;
    try {
      validated = await verifyPassword(viewer ? viewerAccount : record, username, password, viewer ? 6 : minimumPasswordBytes);
    } finally {
      checkingPasswords--;
      if (!operator) publicVerifications--;
    }
    if (!validated) return sendLogin(response, 401, 'Username or password is incorrect.');
    if (operator) attempts.delete(attemptKey);
    if (previousToken) microphone.close(previousToken);
    sessions.delete(previousToken);
    issueSession(response, recordKey, role, form.get('theme'));
    redirect(response);
  }

  async function changePassword(request, response, record, token) {
    const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      request.resume();
      return sendJson(response, 415, { error: 'Submit the password change as JSON.' });
    }
    if (Number(request.headers['content-length']) > maxPasswordBodyBytes) {
      request.resume();
      return sendJson(response, 413, { error: 'The password change request is too large.' });
    }
    const raw = await collectBody(request, maxPasswordBodyBytes);
    if (raw === null) return sendJson(response, 413, { error: 'The password change request is too large.' });

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return sendJson(response, 400, { error: 'The password change request is invalid.' });
    }
    const current = body?.currentPassword;
    const replacement = body?.newPassword;
    const confirmation = body?.confirmPassword;
    if (typeof current !== 'string' || typeof replacement !== 'string' || typeof confirmation !== 'string') {
      return sendJson(response, 400, { error: 'Enter your current password, new password and confirmation.' });
    }
    if (!validPassword(replacement, minimumPasswordBytes)) {
      return sendJson(response, 400, { error: `Use a password that is ${minimumPasswordBytes}–256 UTF-8 bytes long.` });
    }
    if (replacement !== confirmation) return sendJson(response, 400, { error: 'The new passwords do not match.' });
    if (replacement === current) return sendJson(response, 400, { error: 'Choose a password different from the current one.' });

    const attemptKey = `password:${token}`;
    const retryAfter = checkingPasswords >= verificationSlots ? 2 : limitAttempt(attemptKey, Date.now());
    if (retryAfter) {
      response.setHeader('Retry-After', String(retryAfter));
      return sendJson(response, 429, { error: 'Too many password attempts. Try again later.' });
    }

    checkingPasswords += 1;
    let updated;
    try {
      if (!(await verifyPassword(record, record.username, current, minimumPasswordBytes))) {
        return sendJson(response, 403, { error: 'The current password is incorrect.' });
      }
      updated = await createCredentials(record.username, replacement, minimumPasswordBytes);
      const session = sessions.get(token);
      if (!session || session.expires <= Date.now()) {
        return sendJson(response, 401, { error: 'Admin sign-in required.' });
      }
      await saveCredentials(credentialsPath, updated, { expectedRecord: record });
    } catch (error) {
      if (error instanceof CredentialConflictError) return sendJson(response, 409, { error: error.message });
      throw error;
    } finally {
      checkingPasswords -= 1;
    }

    attempts.delete(attemptKey);
    microphone.close();
    sessions.clear();
    issueSession(response, credentialsKey(updated), 'admin');
    sendJson(response, 200, { message: 'Password updated.' });
  }

  return async function handleAdmin(request, response) {
    const receivedAt = performance.now();
    const clockSample = () => ({ unixMs: Date.now(), processingMs: performance.now() - receivedAt });
    let path;
    try {
      path = new URL(request.url, 'http://localhost').pathname;
    } catch {
      return false;
    }
    if (stationBase && !path.startsWith(`${stationBase}/`)) return false;
    path = path.slice(stationBase.length);
    const trustedProxy = Boolean(proxySocketPath && request.socket.server?.address() === proxySocketPath);
    const realIp = request.headers['x-real-ip'];
    const clientAddress = trustedProxy && typeof realIp === 'string' && isIP(realIp) ? realIp : request.socket.remoteAddress;
    if (path === '/radio-visit') {
      response.setHeader('Cache-Control', 'no-store');
      request.resume();
      const protocol = request.socket.encrypted || (trustedProxy && request.headers['x-forwarded-proto'] === 'https') ? 'https' : 'http';
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST' }).end();
      } else if (!sameOrigin(request, protocol)) {
        response.writeHead(403).end();
      } else {
        try {
          const retryAfter = await visitors.record(request.headers['x-l8nite-visitor'], request.headers['user-agent'], clientAddress);
          if (retryAfter) response.writeHead(429, { 'Retry-After': String(retryAfter) }).end();
          else response.writeHead(204).end();
        } catch (error) {
          response.writeHead(error instanceof OperationError ? error.status : 503).end();
        }
      }
      return true;
    }
    if (path === '/radio-sync' || path.startsWith('/radio-sync/')) {
      const ticket = request.headers['x-l8nite-feed-check'];
      let probe = false;
      if (trustedProxy && (clientAddress === '127.0.0.1' || clientAddress === '::1') &&
          typeof ticket === 'string' && /^[a-f0-9]{32}$/.test(ticket)) {
        const digest = createHash('sha256').update(ticket).digest('hex');
        const marker = join(dirname(proxySocketPath), '..', 'feed-check-' + digest);
        const file = await lstat(marker).catch(() => null);
        probe = Boolean(file?.isFile() && Date.now() - file.mtimeMs < 120_000);
      }
      return serveSync(request, response, path, { address: clientAddress, probe });
    }
    const artworkId = artworkPath.exec(path)?.[1];
    if (path === '/radio-program' || path === '/radio-now-playing' || path.startsWith('/radio-artwork/')) {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.setHeader('Allow', 'GET, HEAD');
        sendJson(response, 405, { error: 'Method not allowed.' });
      } else if (path === '/radio-now-playing') {
        const track = await readPublicTrack();
        sendJson(response, 200, { ...track, trackTiming: projectedTrackTiming(track.trackTiming), clock: clockSample() });
      } else if (path === '/radio-program') {
        const [published, history] = await Promise.allSettled([schedule.get(), recentTracks()]);
        const { timeZone, entries } = published.value ?? {};
        if (published.status === 'rejected' && history.status === 'rejected') {
          sendJson(response, 503, { error: 'The radio program is temporarily unavailable.' });
        } else {
          sendJson(response, 200, {
            schedule: published.status === 'fulfilled' ? { timeZone, entries: entries.map(({ playlistId, ...show }) => show) } : null,
            recentlyPlayed: history.value ?? null,
            clock: clockSample(),
          });
        }
      } else {
        const showId = showPicturePath.exec(path)?.[1];
        const image = showId ? await schedule.pictureFor(showId) : artworkId && await operations.artwork?.imageFor(artworkId);
        if (image) {
          response.setHeader('Cache-Control', 'public, max-age=86400, immutable');
          response.setHeader('Content-Length', image.length);
          respond(response, 200, 'image/jpeg', image);
        } else {
          response.writeHead(404).end();
        }
      }
      return true;
    }
    if (path !== base && !path.startsWith(`${base}/`)) return false;

    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; media-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");

    const trackId = trackPath.exec(path)?.[1];
    const playlistId = playlistPath.exec(path)?.[1];
    const isStatus = path === `${base}/status`;
    const isVisitors = path === `${base}/visitors`;
    const isTelemetry = path === `${base}/telemetry`;
    const isMicrophone = path === `${base}/microphone`;
    const isControl = path === `${base}/control`;
    const isLibrary = path === `${base}/library` || path.startsWith(`${base}/library/`);
    const isPlaylists = path === `${base}/playlists` || path.startsWith(`${base}/playlists/`);
    const isPassword = path === `${base}/account/password`;
    const isSchedule = path === `${base}/schedule`;
    const isHistory = path === `${base}/history`;
    const isSpectrum = path === `${base}/spectrum`;
    const isMonitor = monitorPath.test(path);
    const isApi = isMonitor || isVisitors || isMicrophone || isStatus || isTelemetry || isControl || isLibrary || isPlaylists || isPassword || isSchedule || isHistory || isSpectrum;
    try {
      const socketAddress = request.socket.remoteAddress;
      const https = request.socket.encrypted || (trustedProxy && request.headers['x-forwarded-proto'] === 'https');
      const expectedMethod = isMonitor ? 'GET' : trackId ? 'DELETE' : playlistId ? 'PUT, DELETE' : routes.get(path);
      const allowedMethods = expectedMethod === 'GET' ? 'GET, HEAD' : expectedMethod;
      if (secure && !https) {
        request.resume();
        sendFailure(response, 403, 'Use HTTPS to access the transmit dashboard.', isApi);
      } else if (!secure && !localHost.test(request.headers.host)) {
        request.resume();
        sendFailure(response, 403, 'Use the localhost preview URL to access the transmit dashboard.', isApi);
      } else if (!expectedMethod) {
        request.resume();
        sendFailure(response, 404, 'Page not found.', isApi);
      } else if (!allowedMethods.split(', ').includes(request.method)) {
        request.resume();
        response.setHeader('Allow', allowedMethods);
        sendFailure(response, 405, 'Method not allowed.', isApi);
      } else if (request.method !== 'GET' && request.method !== 'HEAD' && !sameOrigin(request, https ? 'https' : 'http')) {
        request.resume();
        sendFailure(response, 403, 'Open the transmit dashboard to make changes.', isApi);
      } else if (isMonitor && !previewMonitor && await acceptsMonitorKey(request.headers['x-l8nite-monitor-key'], monitorVerifierPath)) {
        serveSync(request, response, path.replace('/transmit/monitor', '/radio-sync'), { monitor: true });
      } else if (path === `${base}/`) {
        redirect(response);
      } else {
        const token = cookieToken(request.headers.cookie, cookieName);
        if (path === `${base}/logout`) {
          request.resume();
          microphone.close(token);
          sessions.delete(token);
          response.setHeader('Set-Cookie', sessionCookie('', 0));
          redirect(response);
          return true;
        }

        const record = await loadCredentials(credentialsPath);
        const recordKey = credentialsKey(record);
        const session = sessions.get(token);
        const signedIn = session && session.expires > Date.now() && session.recordKey === recordKey;
        if (session && !signedIn) sessions.delete(token);

        if (isApi) {
          if (!signedIn) {
            request.resume();
            sendJson(response, record ? 401 : 503, { error: 'Admin sign-in required.' });
          } else if (session.role !== 'admin' && (!['GET', 'HEAD'].includes(request.method) || !(viewerReads.has(path) || isMonitor))) {
            request.resume();
            sendJson(response, 403, { error: 'This studio account has read-only access.' });
          } else if (isMonitor) {
            const feedPath = path.replace('/transmit/monitor', '/radio-sync');
            if (previewMonitor) previewMonitor(request, response, feedPath);
            else serveSync(request, response, feedPath, { monitor: true });
          } else if (isSpectrum) {
            if (request.headers.accept === 'text/event-stream') {
              const authorised = () => sessions.get(token) === session && session.expires > Date.now();
              serveSync.spectrumEvents(response, authorised);
              if (!response.writableEnded) {
                // A long-lived meter must also notice credentials changed outside this process.
                const recheck = setInterval(async () => {
                  if (!authorised() || credentialsKey(await loadCredentials(credentialsPath)) !== recordKey) response.end();
                }, 30000);
                recheck.unref();
                response.once('close', () => clearInterval(recheck));
              }
              return true;
            }
            const block = serveSync.spectrumBlock();
            if (!block) response.writeHead(204).end();
            else if (request.headers['if-none-match'] === block.tag) response.writeHead(304, { ETag: block.tag }).end();
            else response.writeHead(200, { 'Content-Type': 'audio/flac', 'Content-Length': block.bytes.length, ETag: block.tag }).end(block.bytes);
          } else if (isMicrophone) {
            await microphone.handle(request, token);
            sendJson(response, 200, { ok: true });
          } else if (isPassword) {
            await changePassword(request, response, record, token);
          } else if (isStatus) {
            const [{ status: data, current, trackTiming }, transmitter, sessionStart, masterLevel] = await Promise.all([
              readProgramme(), operations.status(), readSessionStart(), operations.masterLevel?.(),
            ]);
            const artworkUrl = await artworkFor(data, current);
            sendJson(response, 200, {
              ...data, ...transmitter, microphoneAvailable: microphone.configured, masterLevel: masterLevel ?? null,
              trackTiming: projectedTrackTiming(trackTiming), artworkUrl, broadcastStartedAt: resolveBroadcastStart(data, sessionStart),
              clock: clockSample(),
            });
          } else if (isVisitors) {
            const page = new URL(request.url, 'http://localhost').searchParams.get('page') ?? '0';
            if (!/^\d{1,10}$/.test(page)) throw new OperationError(400, 'Invalid visitor page.');
            sendJson(response, 200, await visitors.list(Number(page)));
          } else if (isTelemetry) {
            const traffic = await audienceHistory.get();
            if (session.role === 'admin') sendJson(response, 200, traffic);
            else {
              const { state, bytesPerSecond, totalBytes, sampledAt, audience } = traffic;
              sendJson(response, 200, { state, bytesPerSecond, totalBytes, sampledAt, audience });
            }
          } else if (isControl) {
            const result = await operations.control(request);
            if (result.action === 'stop') microphone.close();
            refreshSessionStatus();
            sendJson(response, 200, result);
          } else if (isPlaylists) {
            await sendPlaylists(request, response, operations.playlists, path, playlistId, schedule);
          } else if (isSchedule) {
            const program = request.method === 'PUT' ? await schedule.save(await readOperationJson(request, maxScheduleBytes)) : await schedule.get();
            sendJson(response, 200, { ...program, automation: await scheduler.status() });
          } else if (isHistory) {
            sendJson(response, 200, { recentlyPlayed: await recentTracks() });
          } else if (trackId) {
            request.resume();
            sendJson(response, 200, await operations.remove(trackId));
          } else if (path === `${base}/library/upload`) {
            sendJson(response, 201, await operations.upload(request));
          } else {
            sendJson(response, 200, await operations.list());
          }
        } else if (!record) {
          request.resume();
          await sendLogin(response, 503, 'Admin sign-in is not configured. Set an admin password on the server.');
        } else if (path === `${base}/login`) {
          await login(request, response, record, recordKey, token, clientAddress ?? socketAddress);
        } else if (signedIn) {
          const html = await renderTemplate(dashboardTemplate);
          const viewer = session.role === 'viewer';
          respond(response, 200, 'text/html; charset=utf-8', html
            .replace('data-studio-role="admin"', viewer ? 'data-studio-role="viewer"' : 'data-studio-role="admin"')
            .replace('<!-- MONITOR_NOTICE -->', () => escapeHtml(monitorNotice))
            .replace('<!-- ACCESS_LABEL -->', viewer ? ' · Read-only' : '')
            .replace('<!-- ACCOUNT_USERNAME -->', () => viewer ? viewerAccount.username + ' (read-only)' : escapeHtml(record.username)));
        } else {
          await sendLogin(response);
        }
      }
    } catch (error) {
      request.resume();
      if (!response.headersSent && !response.destroyed) {
        if (isApi) {
          const known = error instanceof OperationError;
          sendJson(response, known ? error.status : 500, {
            error: known ? error.message : 'The radio server could not complete the request.',
          });
        } else {
          respond(response, 500, 'text/plain; charset=utf-8', 'Transmit dashboard is temporarily unavailable.');
        }
      }
    }
    return true;
  };
}

export function createAdminServer(handleAdmin) {
  return createStationServer(async (request, response) => {
    try {
      if (!(await handleAdmin(request, response))) {
        respond(response, 404, 'text/plain; charset=utf-8', 'Page not found.');
      }
    } catch (error) {
      console.error('Unexpected Transmit request error.', error);
      request.resume();
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) response.destroy();
      else respond(response, 500, 'text/plain; charset=utf-8', 'The radio server could not complete the request.');
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createAdminServer(createAdminHandler({ proxySocketPath: adminSocket, monitorHistory: true }));
  server.listen(adminSocket, async () => {
    await chmod(adminSocket, 0o660);
    console.log(`Transmit dashboard listening on ${adminSocket}`);
  });
}
