import { recordPageOpen } from './assets/visit.js';
import { mountPlayerBalance } from './assets/player-balance.js';
import { createStationClock, formatTrackTime, formatUptime } from "./assets/radio-clock.js";
import { followNativeClock, startBroadcastSync } from "./assets/broadcast-sync.js?v=mobile-clock-4";
import { mountListenerSpectrum } from "./assets/listener-spectrum.js?v=retained-peaks";
import { mountSchedule } from "./assets/schedule.js?v=visible-zone";

const STATION_FALLBACK = "Late-night radio";
const STATION_COVER = "./assets/station-cover.jpg";
const ARTWORK_FILENAME = /^[a-f0-9]{64}\.jpg$/;
const HISTORY_LIMIT = 10;
const VOLUME_KEY = "l8nite-tx-volume";
const DEFAULT_VOLUME = 0.7;
const CONFIRMATION_VOLUME_LIMIT = 0.3;
const STATUS_INTERVAL = 10000;
const RETRY_DELAYS = [1000, 2000, 4000, 8000];
const NATIVE_START_TIMEOUT = 30000;
const NATIVE_STALL_TIMEOUT = 8000;

function selectMount(payload, mount) {
  const source = payload.icestats?.source;
  const sources = Array.isArray(source) ? source : [source];
  return sources.find((entry) => {
    if (typeof entry?.mount === "string") return entry.mount === mount;
    if (typeof entry?.listenurl !== "string") return false;
    try {
      return new URL(entry.listenurl, "http://localhost").pathname === mount;
    } catch {
      return false;
    }
  }) ?? null;
}

function readIcecastTrack(source) {
  const title = [source.title, source.metadata?.x_icy_title, source["display-title"]]
    .find((value) => typeof value === "string" && value.trim())?.trim() ?? "";
  const artist = typeof source.artist === "string" ? source.artist.trim() : "";
  if (!title) return null;
  const separator = title.indexOf(" - ");
  if (!artist && separator > 0 && separator + 3 < title.length) {
    return { artist: title.slice(0, separator), title: title.slice(separator + 3) };
  }
  return { title, artist };
}

async function getJson(url, timeoutMs = 6000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { cache: "no-store", signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

function broadcastStart(value) {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : null;
}

function formatHistoryAge(endedAt, now) {
  const minutes = Math.max(0, Math.floor((now - endedAt) / 60000));
  if (minutes === 0) return "Just now";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} hr`;
}

function makeHistoryRow(track, now) {
  const row = document.createElement("li");
  row.className = "history-track";

  const cover = document.createElement("img");
  cover.className = "history-cover";
  cover.alt = "";
  cover.width = 32;
  cover.height = 32;
  cover.loading = "lazy";
  cover.addEventListener("error", () => {
    if (cover.getAttribute("src") !== STATION_COVER) cover.src = STATION_COVER;
  });
  cover.src = track.artworkUrl || STATION_COVER;

  const name = document.createElement("span");
  name.className = "history-name";
  const title = document.createElement("strong");
  title.textContent = track.title;
  const artist = document.createElement("span");
  artist.textContent = track.artist;
  name.append(title, artist);

  const time = document.createElement("time");
  const endedAt = new Date(track.endedAt);
  time.className = "history-time";
  time.dateTime = endedAt.toISOString();
  time.title = endedAt.toLocaleString();
  time.textContent = formatHistoryAge(track.endedAt, now);

  row.append(cover, name, time);
  return row;
}

function createPlayer() {
  const collect = (name) => [...document.querySelectorAll(`[data-${name}]`)];
  const playButtons = collect("play");
  const retryButtons = collect("retry");
  const stopDialog = document.querySelector(".stop-dialog");
  const muteButtons = collect("mute");
  const volumeSliders = collect("volume");
  const volumeReading = document.querySelector("[data-volume-value]");
  const titles = collect("now-title");
  const artists = collect("now-artist");
  const streamQuality = document.querySelector("[data-stream-quality]");
  const streamBuffer = document.querySelector("[data-stream-buffer]");
  const bufferLabel = document.querySelector("[data-buffer-label]");
  const historyLists = collect("history");
  const scheduleList = document.querySelector("[data-schedule]");
  const signalBadge = document.querySelector("[data-signal]");
  const signalLabel = signalBadge.querySelector("[data-signal-label]");
  const uptime = document.querySelector("[data-broadcast-uptime]");
  const uptimeValue = uptime.querySelector("[data-uptime-value]");
  const playbackFeedback = document.querySelector("[data-message]");
  const playbackCaption = document.querySelector("[data-playback-caption]");
  const artwork = document.querySelector("[data-now-artwork]");
  const scheduleZone = document.querySelector("[data-schedule-zone]");
  const aboutZone = document.querySelector("[data-about-zone]");
  const scheduledShow = document.querySelector("[data-scheduled-show]");
  const timingPanel = document.querySelector("[data-track-timing]");
  const trackProgress = timingPanel.querySelector("[data-track-progress]");
  const trackElapsed = timingPanel.querySelector("[data-track-elapsed]");
  const trackTotal = timingPanel.querySelector("[data-track-total]");
  const trackDuration = trackTotal.querySelector("[data-track-duration]");
  const configUrl = new URL("./station.json", document.baseURI);
  const nowPlayingUrl = new URL("./radio-now-playing", configUrl);
  const programUrl = new URL("./radio-program", configUrl);
  const artworkDirectory = new URL("./radio-artwork/", configUrl);

  const syncUrl = new URL("./radio-sync", configUrl);
  const AudioEngine = window.AudioContext || window.webkitAudioContext;
  const balanceControl = document.querySelector('[data-player-balance]');
  const balance = balanceControl && mountPlayerBalance(balanceControl, AudioEngine);
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const mediaProbe = mobile ? new Audio() : null;
  const nativeFlac = Boolean(mediaProbe?.canPlayType("audio/flac"));
  let hardwareVolume = false;
  if (nativeFlac) {
    mediaProbe.volume = 0.5;
    hardwareVolume = mediaProbe.volume !== 0.5;
  }
  let nativeAudio;
  let nativeListenerId;
  let stopNativeClock;
  let nativeFailures = 0;
  let nativeRetryTimer;
  let nativeProgressTimer;
  let needsPlaybackRetry = false;
  let syncPlayer;
  let config;
  let settingsPending = false;
  let settingsFailures = 0;
  let settingsTimer;
  let phase = "idle";
  let signal = "checking";
  let message = "";
  let shouldPlay = false;
  let volume = DEFAULT_VOLUME;
  let audibleVolume = DEFAULT_VOLUME;
  let muted = false;
  let observedTrack;
  let displayedTrack;
  let displayedArtwork;
  let streamStartedAt = null;
  let broadcastStartedAt = null;
  let hasBroadcastClock = false;
  let trackTiming;
  let statusPoll = 0;
  let statusPending = false;
  let pollTimer;
  const stationClock = createStationClock();
  const updateSpectrum = mountListenerSpectrum(document.querySelector('.programme-spectrum'), syncUrl,
    () => syncPlayer?.position() ?? stopNativeClock?.position());
  let refreshSchedule;
  let scheduleSignature;
  let historySignature;
  const liveHistory = [];

  function setText(elements, value) {
    for (const element of elements) {
      if (element.textContent !== value) element.textContent = value;
    }
  }

  function updateControls() {
    const label = shouldPlay ? "Stop" : "Play";
    for (const button of playButtons) {
      button.disabled = !config || (!shouldPlay && signal === "offline");
      button.dataset.state = phase;
      button.setAttribute("aria-label", label);
      button.querySelector("[data-play-label]").textContent = label;
    }
    for (const button of retryButtons) {
      button.hidden = !needsPlaybackRetry && (Boolean(config) || !settingsFailures);
      button.disabled = settingsPending;
      button.setAttribute("aria-label", config ? "Retry live audio" : "Retry station settings");
    }
    if (nativeFlac) {
      const usePhoneVolume = hardwareVolume;
      document.querySelector("[data-phone-volume]").hidden = !usePhoneVolume;
      for (const slider of volumeSliders) slider.hidden = usePhoneVolume;
      volumeReading.hidden = usePhoneVolume;
    }
    playbackCaption.hidden = phase !== "idle" || signal !== "live" || Boolean(displayedTrack?.artist);
  }

  function updateSignal() {
    const state = signal === "unavailable" && phase === "playing" ? "live" : signal;
    const label = {
      live: "On air",
      offline: "Off air",
      checking: "Checking signal",
      unavailable: "Signal unavailable",
    }[state];
    signalBadge.dataset.state = state === "live" || state === "offline" ? state : "unknown";
    if (signalLabel.textContent !== label) signalLabel.textContent = label;
  }

  function updateMessage() {
    if (playbackFeedback.textContent !== message) playbackFeedback.textContent = message;
  }

  function renderUptime() {
    uptime.hidden = broadcastStartedAt === null;
    if (uptime.hidden) return;
    const label = formatUptime(Math.max(0, (stationClock.now() - broadcastStartedAt) / 1000));
    if (uptimeValue.textContent !== label) uptimeValue.textContent = label;
  }

  function renderStreamBuffer() {
    let ahead = syncPlayer?.buffered() ?? 0;
    if (nativeAudio) {
      const ranges = nativeAudio.buffered;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= nativeAudio.currentTime && nativeAudio.currentTime <= ranges.end(i)) {
          ahead = ranges.end(i) - nativeAudio.currentTime;
          break;
        }
      }
    }
    const seconds = ahead.toFixed(1);
    const label = !shouldPlay ? "Idle" : !ahead && phase === "loading" ? "Buffering" : `${seconds} s`;
    streamBuffer.value = Math.min(ahead, streamBuffer.max);
    if (bufferLabel.textContent === label) return;
    bufferLabel.textContent = label;
    streamBuffer.setAttribute("aria-valuetext", shouldPlay ? `${seconds} seconds buffered` : "Idle");
  }

  const upcomingCover = document.createElement("img");
  let nextCover;
  function renderTrackTime() {
    const audible = shouldPlay ? (syncPlayer?.nowPlaying?.() ?? stopNativeClock?.nowPlaying?.()) : null;
    const track = shouldPlay ? audible?.track : (signal === "live" ? observedTrack : null);
    showTrack(track);
    if (audible?.nextArtwork !== nextCover) {
      nextCover = audible?.nextArtwork;
      const url = stationArtworkPath(nextCover);
      if (url) upcomingCover.src = url;
      else upcomingCover.removeAttribute("src");
    }
    const sample = shouldPlay ? audible : trackTiming;
    if (!track || !sample || !Number.isFinite(sample.elapsed)) {
      if (!timingPanel.hidden) timingPanel.hidden = true;
      return;
    }
    const length = shouldPlay ? track.duration : sample.duration;
    const duration = Number.isFinite(length) && length > 0 ? length : null;
    const elapsed = shouldPlay ? sample.elapsed : sample.elapsed + (performance.now() - sample.receivedAt) / 1000;
    const position = Math.max(0, duration === null ? elapsed : Math.min(elapsed, duration));
    if (timingPanel.hidden) timingPanel.hidden = false;
    if (trackProgress.hidden !== (duration === null)) trackProgress.hidden = duration === null;
    if (trackTotal.hidden !== (duration === null)) trackTotal.hidden = duration === null;
    if (duration !== null) {
      if (trackProgress.max !== duration) trackProgress.max = duration;
      if (trackProgress.value !== position) trackProgress.value = position;
      const total = formatTrackTime(duration);
      if (trackDuration.textContent !== total) trackDuration.textContent = total;
    }
    const label = formatTrackTime(position);
    if (trackElapsed.textContent !== label) trackElapsed.textContent = label;
  }

  function syncTrackTiming(sample, transitMs = 0) {
    trackTiming = Number.isFinite(sample?.elapsed) && sample.elapsed >= 0
      ? { elapsed: sample.elapsed + transitMs / 1000, duration: sample.duration, receivedAt: performance.now() }
      : null;
    renderTrackTime();
  }

  function updateQuality() {
    streamQuality.textContent = signal === "live" || phase === "playing" ? "FLAC · 16-bit · stereo" : "—";
  }

  function setPhase(next, description = "") {
    phase = next;
    updateSpectrum(phase);
    updateQuality();
    message = description;
    updateControls();
    updateSignal();
    updateMessage();
    renderStreamBuffer();
  }

  function showArtwork(url = null) {
    if (artwork.getAttribute("src") === url) return;
    artwork.hidden = true;
    if (url) artwork.src = url;
    else artwork.removeAttribute("src");
  }

  function stationArtworkPath(candidate) {
    if (typeof candidate !== "string") return null;
    try {
      const url = new URL(candidate, configUrl);
      if (url.origin !== artworkDirectory.origin || url.username || url.password || url.search || url.hash) return null;
      const root = url.pathname.startsWith(artworkDirectory.pathname) ? artworkDirectory.pathname : "/radio-artwork/";
      if (!url.pathname.startsWith(root)) return null;
      const filename = url.pathname.slice(root.length);
      return ARTWORK_FILENAME.test(filename) ? artworkDirectory.pathname + filename : null;
    } catch {
      return null;
    }
  }

  artwork.addEventListener("load", () => {
    const url = artwork.getAttribute("src");
    artwork.hidden = !url || artwork.currentSrc !== new URL(url, configUrl).href || !artwork.naturalWidth;
  });
  artwork.addEventListener("error", () => { artwork.hidden = true; });

  function showTrack(track = null) {
    displayedTrack = track;
    setText(titles, track?.title || STATION_FALLBACK);
    setText(artists, track?.artist || "");
    if (displayedArtwork !== track?.artworkUrl) {
      displayedArtwork = track?.artworkUrl;
      showArtwork(stationArtworkPath(displayedArtwork));
    }
    const hideCaption = phase !== "idle" || signal !== "live" || Boolean(track?.artist);
    if (playbackCaption.hidden !== hideCaption) playbackCaption.hidden = hideCaption;
  }

  async function refreshNowPlaying(track, rawStartedAt, poll) {
    const requestedAt = performance.now();
    let metadata;
    try {
      metadata = await getJson(nowPlayingUrl);
    } catch {
      // Icecast metadata and the station cover still work without this endpoint.
    }
    if (poll !== statusPoll) return;
    const transitMs = stationClock.sync(metadata?.clock, requestedAt);
    if (metadata && Object.hasOwn(metadata, "broadcastStartedAt")) {
      hasBroadcastClock = true;
      broadcastStartedAt = broadcastStart(metadata.broadcastStartedAt);
    } else if (!hasBroadcastClock || metadata) {
      hasBroadcastClock = false;
      broadcastStartedAt = signal === "live"
        ? rawStartedAt ?? broadcastStart(metadata?.startedAt) ?? broadcastStartedAt
        : null;
    }
    renderUptime();
    if (signal !== "live") return;
    const hasMetadata = typeof metadata?.title === "string" && metadata.title.trim();
    const current = hasMetadata ? { title: metadata.title, artist: metadata.artist || "" } : track;
    if (current?.title !== observedTrack?.title || current?.artist !== observedTrack?.artist) {
      rememberLastTrack(current);
    }
    if (observedTrack) observedTrack.artworkUrl = hasMetadata ? stationArtworkPath(metadata.artworkUrl) : null;
    syncTrackTiming(hasMetadata ? metadata.trackTiming : null, transitMs);
  }

  function showHistory(tracks) {
    const now = stationClock.now();
    for (const list of historyLists) {
      if (tracks.length) {
        list.replaceChildren(...tracks.map(track => makeHistoryRow(track, now)));
      } else {
        const empty = document.createElement("li");
        empty.className = "history-empty";
        empty.textContent = "Recently played tracks will appear here as they air.";
        list.replaceChildren(empty);
      }
    }
  }

  function updateHistoryTimes() {
    const now = stationClock.now();
    for (const list of historyLists) {
      for (const time of list.querySelectorAll(".history-time")) {
        const label = formatHistoryAge(Date.parse(time.dateTime), now);
        if (time.textContent !== label) time.textContent = label;
      }
    }
  }

  function showSchedule(entries, timeZone) {
    const signature = JSON.stringify([entries, timeZone]);
    if (signature === scheduleSignature) return;
    refreshSchedule = mountSchedule(scheduleList, entries, timeZone, scheduleZone, scheduledShow, aboutZone);
    refreshSchedule(stationClock.now());
    scheduleSignature = signature;
  }

  async function refreshProgram(poll) {
    const requestedAt = performance.now();
    try {
      const program = await getJson(programUrl);
      if (poll !== statusPoll) return;
      stationClock.sync(program?.clock, requestedAt);
      const { schedule, recentlyPlayed } = program ?? {};
      if (Array.isArray(schedule?.entries) && typeof schedule.timeZone === "string") {
        showSchedule(schedule.entries, schedule.timeZone);
      }
      if (Array.isArray(recentlyPlayed)) {
        const tracks = recentlyPlayed.slice(0, HISTORY_LIMIT).flatMap((track) => {
          const endedAt = broadcastStart(track?.endedAt);
          if (typeof track?.title !== "string" || endedAt === null) return [];
          const artist = typeof track.artist === "string" ? track.artist : "";
          return [{ title: track.title, artist, endedAt, artworkUrl: stationArtworkPath(track.artworkUrl) }];
        });
        const signature = JSON.stringify(tracks);
        if (signature !== historySignature) showHistory(tracks);
        historySignature = signature;
      }
    } catch {
      // Keep the last published program while the server reconnects.
    }
  }

  function updateVolume() {
    const preferredVolume = muted ? 0 : volume;
    const outputVolume = stopDialog?.open ? Math.min(preferredVolume, CONFIRMATION_VOLUME_LIMIT) : preferredVolume;
    const silent = outputVolume === 0;
    syncPlayer?.setVolume(outputVolume);
    if (nativeAudio) {
      nativeAudio.volume = outputVolume;
      // Some iPhones reserve volume for the hardware buttons. Mute during
      // confirmation if the browser cannot apply the requested cap.
      nativeAudio.muted = silent || Boolean(stopDialog?.open && nativeAudio.volume > CONFIRMATION_VOLUME_LIMIT);
    }
    const percent = Math.round(outputVolume * 100);
    volumeReading.textContent = percent + "%";
    for (const slider of volumeSliders) {
      slider.value = String(percent);
      slider.style.setProperty("--volume-position", slider.value + "%");
    }
    for (const button of muteButtons) {
      button.setAttribute("aria-pressed", String(silent));
    }
  }

  function saveVolume() {
    updateVolume();
    try {
      localStorage.setItem(VOLUME_KEY, JSON.stringify({ volume, muted, audibleVolume }));
    } catch {
      // Audio controls still work when storage is disabled.
    }
  }

  function restoreVolume() {
    try {
      const saved = JSON.parse(localStorage.getItem(VOLUME_KEY));
      if (saved && Number.isFinite(saved.volume) && saved.volume >= 0 && saved.volume <= 1) {
        volume = saved.volume;
        muted = saved.muted === true;
        audibleVolume = Number.isFinite(saved.audibleVolume) &&
          saved.audibleVolume > 0 && saved.audibleVolume <= 1
          ? saved.audibleVolume
          : DEFAULT_VOLUME;
      }
    } catch {
      // The station can run without a saved volume.
    }
    updateVolume();
  }

  function setAudioSessionType(type) {
    try {
      if (navigator.audioSession) navigator.audioSession.type = type;
    } catch {
      // Browsers without a configurable audio session can still play the feed.
    }
  }

  function releaseNativeAudio() {
    clearTimeout(nativeRetryTimer);
    nativeRetryTimer = undefined;
    clearTimeout(nativeProgressTimer);
    if (nativeAudio) {
      const audio = nativeAudio;
      nativeAudio = undefined;
      balance?.detachNative();
      stopNativeClock?.();
      stopNativeClock = undefined;
      audio.onplaying = audio.onwaiting = audio.onerror = audio.onended = audio.onpause = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    }
  }

  function stopPlayback(next = "idle", description = "") {
    shouldPlay = false;
    nativeListenerId = undefined;
    needsPlaybackRetry = false;
    nativeFailures = 0;
    releaseNativeAudio();
    syncPlayer?.stop();
    syncPlayer = undefined;
    balance?.stop();
    setAudioSessionType("auto");
    if (stopDialog?.open) {
      stopDialog.close();
      updateVolume();
    }
    setPhase(next, description);
  }

  function rememberLastTrack(track) {
    if (observedTrack) {
      liveHistory.unshift({ ...observedTrack, endedAt: stationClock.now() });
      liveHistory.length = Math.min(liveHistory.length, HISTORY_LIMIT);
      if (historySignature === undefined) showHistory(liveHistory);
    }
    observedTrack = track;
  }

  async function pollLiveStatus() {
    if (statusPending) return;
    statusPending = true;
    clearTimeout(pollTimer);
    try {
      await readLiveStatus();
    } finally {
      statusPending = false;
      pollTimer = setTimeout(pollLiveStatus, STATUS_INTERVAL);
    }
  }

  async function readLiveStatus() {
    const poll = ++statusPoll;
    const program = refreshProgram(poll);
    let reportedTrack;
    try {
      const payload = await getJson(config.statusUrl);
      if (poll !== statusPoll) return;
      if (!payload?.icestats || typeof payload.icestats !== "object") {
        throw new Error("Invalid station status");
      }
      const source = selectMount(payload, config.mount);
      const track = source ? readIcecastTrack(source) : null;
      reportedTrack = track;
      const previousSignal = signal;
      signal = source ? "live" : "offline";
      const rawStartedAt = broadcastStart(source?.stream_start_iso8601) ?? broadcastStart(source?.stream_start);
      if (rawStartedAt !== null && streamStartedAt !== rawStartedAt) syncTrackTiming(null);
      streamStartedAt = rawStartedAt;
      if (!source) {
        if (observedTrack) rememberLastTrack(null);
        syncTrackTiming(null);
      }
      if (previousSignal !== signal && !shouldPlay) message = "";
    } catch {
      if (poll !== statusPoll) return;
      signal = "unavailable";
      streamStartedAt = null;
      syncTrackTiming(null);
    }
    updateControls();
    updateSignal();
    updateMessage();
    updateQuality();
    updateHistoryTimes();
    await Promise.all([program, refreshNowPlaying(signal === "live" ? reportedTrack : null, streamStartedAt, poll)]);
  }

  function reconnectNative(audio, error) {
    if (!shouldPlay || audio !== nativeAudio) return;
    releaseNativeAudio();
    const delay = RETRY_DELAYS[nativeFailures];
    if (error?.name === "NotAllowedError" || delay === undefined) {
      needsPlaybackRetry = true;
      setPhase("loading", error?.name === "NotAllowedError"
        ? "Tap Retry to resume live audio." : "Live audio is unavailable. Tap Retry to reconnect.");
      return;
    }
    nativeFailures++;
    setPhase("loading", "Live audio interrupted. Reconnecting…");
    const timer = setTimeout(() => {
      if (timer === nativeRetryTimer && shouldPlay) startNativePlayback();
    }, delay);
    nativeRetryTimer = timer;
  }

  function newSessionId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, "0")).join("");
  }

  function startNativePlayback() {
    if (!shouldPlay || nativeAudio) return;
    clearTimeout(nativeRetryTimer);
    nativeRetryTimer = undefined;
    needsPlaybackRetry = false;
    setPhase("loading", "Joining live broadcast…");
    let audio;
    try {
      audio = new Audio();
      nativeAudio = audio;
      nativeListenerId ??= newSessionId();
      const stream = syncUrl.href + "/mobile-" + nativeListenerId;
      const attempt = "?connection=" + newSessionId();
      audio.src = stream + ".flac" + attempt;
      const timingUrl = stream + ".json" + attempt;
      stopNativeClock = followNativeClock(audio, () => getJson(timingUrl, 3500), () => reconnectNative(audio));
      let firstPosition;
      // Some native decoders freeze at the end of their buffer after a socket
      // failure without firing "error" or "ended". Allow longer for a cold join.
      function watchProgress(timeout) {
        clearTimeout(nativeProgressTimer);
        const position = audio.currentTime;
        nativeProgressTimer = setTimeout(() => {
          if (nativeAudio !== audio) return;
          if (audio.currentTime === position) {
            reconnectNative(audio);
            return;
          }
          if (audio.currentTime - firstPosition >= NATIVE_STALL_TIMEOUT / 1000) nativeFailures = 0;
          watchProgress(NATIVE_STALL_TIMEOUT);
        }, timeout);
      }
      audio.onplaying = () => {
        if (nativeAudio !== audio) return;
        if (firstPosition === undefined) {
          firstPosition = audio.currentTime;
          watchProgress(NATIVE_STALL_TIMEOUT);
        }
        setPhase("playing");
        if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
      };
      audio.onwaiting = () => {
        if (nativeAudio === audio) setPhase("loading", "Buffering live audio…");
      };
      audio.onerror = audio.onended = () => reconnectNative(audio);
      audio.onpause = () => {
        if (nativeAudio === audio && audio.paused && !audio.error && !audio.ended) stopPlayback();
      };
      watchProgress(NATIVE_START_TIMEOUT);
      updateVolume();
      audio.play().catch(error => reconnectNative(audio, error));
      balance?.attachNative(audio);
    } catch (error) {
      reconnectNative(audio, error);
    }
  }

  function retryNativePlayback() {
    if (!shouldPlay || nativeAudio) return;
    nativeFailures = 0;
    startNativePlayback();
  }

  if (nativeFlac) {
    if ("mediaSession" in navigator) {
      const media = navigator.mediaSession;
      if ("MediaMetadata" in window) media.metadata = new MediaMetadata({ title: "L8Nite TX", artist: "Live radio" });
      for (const [action, handler] of Object.entries({
        play: () => { if (shouldPlay) retryNativePlayback(); else togglePlayback(); },
        pause: () => stopPlayback(),
        stop: () => stopPlayback(),
      })) {
        try { media.setActionHandler(action, handler); } catch {}
      }
    }
  }

  function togglePlayback() {
    if (!config || (!shouldPlay && signal === "offline")) return;
    if (shouldPlay) {
      if (stopDialog) {
        stopDialog.showModal();
        updateVolume();
      } else {
        stopPlayback();
      }
      return;
    }
    shouldPlay = true;
    if (!nativeFlac && !AudioEngine) {
      stopPlayback("error", "Live playback requires a browser with Web Audio support.");
      return;
    }
    setPhase("loading", "Joining live broadcast…");
    try {
      setAudioSessionType("playback");
      if (nativeFlac) {
        startNativePlayback();
        return;
      }
      const context = new AudioEngine({ latencyHint: "interactive" });
      syncPlayer = startBroadcastSync(context, syncUrl, muted ? 0 : volume, 0,
        playing => setPhase(playing ? "playing" : "loading", playing ? "" : "Joining live broadcast…"),
        reason => stopPlayback("error", reason), balance?.desktopOutput(context));
    } catch {
      stopPlayback("error", "Could not start live audio. Tap play to retry.");
    }
  }

  stopDialog?.addEventListener("submit", event => {
    if (event.submitter?.value === "stop") {
      event.preventDefault();
      stopPlayback();
    }
  });
  stopDialog?.addEventListener("close", updateVolume);
  for (const button of playButtons) button.addEventListener("click", togglePlayback);
  for (const button of retryButtons) {
    button.addEventListener("click", () => {
      if (needsPlaybackRetry) retryNativePlayback();
      else if (!config && !settingsPending) {
        settingsFailures = 0;
        void loadStation();
      }
    });
  }
  for (const button of muteButtons) {
    button.addEventListener("click", () => {
      if (volume === 0) {
        volume = audibleVolume;
        muted = false;
      } else {
        muted = !muted;
      }
      saveVolume();
    });
  }
  for (const slider of volumeSliders) {
    slider.addEventListener("input", () => {
      volume = Number(slider.value) / Number(slider.max);
      if (volume > 0) audibleVolume = volume;
      muted = false;
      saveVolume();
    });
  }

  async function loadStation() {
    if (config || settingsPending) return;
    clearTimeout(settingsTimer);
    settingsTimer = undefined;
    settingsPending = true;
    updateControls();
    try {
      const settings = await getJson(configUrl);
      const { statusUrl, mount } = settings;
      if (settings.mode !== "live" || ![statusUrl, mount].every(value => typeof value === "string" && value) || !mount.startsWith("/")) {
        throw new Error("Invalid station settings");
      }
      const status = new URL(statusUrl, configUrl);
      if (status.origin !== configUrl.origin) {
        throw new Error("Invalid station URLs");
      }
      showSchedule(settings.schedule, settings.scheduleTimeZone);
      config = { statusUrl: status, mount };
      settingsFailures = 0;
      signal = "checking";
      setPhase("idle");
      void pollLiveStatus();
    } catch {
      signal = "unavailable";
      showTrack();
      const delay = RETRY_DELAYS[settingsFailures++];
      if (delay !== undefined) settingsTimer = setTimeout(loadStation, delay);
      setPhase("error", delay === undefined ? "Station settings unavailable. Tap Retry to try again."
        : "Station settings unavailable. Retrying…");
    } finally {
      settingsPending = false;
      updateControls();
    }
  }

  const refreshVisibleStation = () => {
    if (document.hidden) return;
    if (config) void pollLiveStatus();
    else if (settingsTimer === undefined) void loadStation();
  };
  document.addEventListener("visibilitychange", refreshVisibleStation);
  window.addEventListener("pageshow", event => {
    if (event.persisted) refreshVisibleStation();
  });

  restoreVolume();
  showHistory([]);
  void loadStation();
  setInterval(() => {
    refreshSchedule?.(stationClock.now());
    renderUptime();
    if (!shouldPlay) renderTrackTime();
    if (shouldPlay) renderStreamBuffer();
  }, 500);
  setInterval(() => { if (shouldPlay && !document.hidden) renderTrackTime(); }, 100);
}

void recordPageOpen();
createPlayer();
