// Estimate station time from the lowest-latency recent exchange. Local wall
// clock settings and time zones do not participate in playout.
export function createPlaybackClock() {
  let samples = [];
  let offset;
  return {
    sample(serverMs, sent, received) {
      const rtt = received - sent;
      if (!Number.isFinite(serverMs) || !Number.isFinite(rtt) || rtt < 0 || rtt > 4000) return false;
      samples = samples.filter(sample => received - sample.received < 20000);
      samples.push({ rtt, received, offset: serverMs - (sent + received) / 2 });
      offset = samples.reduce((best, sample) => sample.rtt <= best.rtt ? sample : best).offset;
      return true;
    },
    at(tick) { return tick + offset; },
  };
}

function speakerTime(context) {
  const stamp = context.getOutputTimestamp?.();
  const tick = performance.now();
  const valid = stamp?.performanceTime > 0 && tick - stamp.performanceTime >= 0 && tick - stamp.performanceTime < 500;
  return valid ? stamp.contextTime + (tick - stamp.performanceTime) / 1000
    : context.currentTime - (context.baseLatency || 0) - (context.outputLatency || 0);
}

export function planBlock(context, dueMs, nowMs, previousEnd, duration) {
  const ideal = speakerTime(context) + (dueMs - nowMs) / 1000;
  const earliest = context.currentTime + 0.025;
  // Join an already playing block at the correct sample, including after a stall.
  const offset = Math.max(0, earliest - ideal);
  if (offset >= duration) return null;
  // Keep adjacent blocks gapless. Slowly steer out small clock differences.
  const contiguous = previousEnd >= earliest && Math.abs(previousEnd - ideal) < 0.12;
  const start = contiguous ? previousEnd : Math.max(earliest, ideal, previousEnd);
  const skip = contiguous ? 0 : Math.max(offset, start - ideal);
  if (skip >= duration) return null;
  const rate = contiguous ? Math.max(0.995, Math.min(1.005, duration / (ideal + duration - start))) : 1;
  return { start, offset: skip, rate, end: start + (duration - skip) / rate };
}

const programmeRate = 44100;

// The studio marks transitions in sample frames, including transitions inside a block.
export function trackAtSample(tracks, sample) {
  if (!Array.isArray(tracks) || !Number.isFinite(sample)) return null;
  for (let i = tracks.length - 1; i >= 0; i--) {
    const track = tracks[i];
    if (Number.isSafeInteger(track?.startSample) && sample >= track.startSample) {
      return { track, elapsed: (sample - track.startSample) / programmeRate,
        nextArtwork: tracks[i + 1]?.artworkUrl };
    }
  }
  return null;
}

export function startBroadcastSync(context, url, volume, trimMs, report, fail, output = context.destination) {
  const clock = createPlaybackClock();
  const session = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const gain = context.createGain();
  gain.gain.value = volume;
  gain.connect(output);
  let stopped = false;
  let run = 0;
  let generation;
  let next = 0;
  let end = 0;
  let firstSound = Infinity;
  let lastGood = performance.now();
  let timer;
  let request;
  let blockTimer;
  let manifest;
  let confirmDelivery;
  let reportedPlaying = false;
  const blocks = new Map();
  const sources = new Set();
  let tracks;
  const scheduled = [];

  function clearAudio() {
    clearTimeout(blockTimer);
    for (const block of blocks.values()) block.request?.abort();
    blocks.clear();
    manifest = undefined;
    confirmDelivery = true;
    for (const source of sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    sources.clear();
    scheduled.length = 0;
    tracks = undefined;
    end = 0;
    firstSound = Infinity;
  }

  function schedule(buffer, due, seq) {
    const plan = planBlock(context, due + trimMs, clock.at(performance.now()), end, buffer.duration);
    if (!plan) return;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = plan.rate;
    source.connect(gain);
    source.onended = () => { sources.delete(source); source.disconnect(); };
    source.start(plan.start, plan.offset);
    sources.add(source);
    scheduled.push({ plan, seq });
    if (scheduled.length > 16) scheduled.shift();
    if (sources.size === 1 || end <= context.currentTime) firstSound = plan.start;
    end = plan.end;
  }

  function earliestStationTime() {
    return clock.at(performance.now()) + (context.currentTime + 0.025 - speakerTime(context)) * 1000;
  }

  function drainReady() {
    const current = Math.floor((earliestStationTime() - manifest.epoch - trimMs) / 1000);
    next = Math.max(next, manifest.first, current);
    for (const [seq, block] of blocks) {
      if (seq >= next) continue;
      blocks.delete(seq);
      block.request?.abort();
    }
    while (blocks.get(next)?.buffer) {
      schedule(blocks.get(next).buffer, manifest.epoch + next * 1000, next);
      blocks.delete(next);
      next++;
    }
    if (end > context.currentTime) lastGood = performance.now();
    return current;
  }

  async function download(seq, confirm) {
    const request = new AbortController();
    const block = { request, confirm };
    blocks.set(seq, block);
    const timeout = setTimeout(() => request.abort(), 1800);
    try {
      const path = url.href + '/' + generation + '/' + seq + '.flac' + (confirm ? '?join=' + session : '');
      const chunk = await fetch(path, { signal: request.signal, cache: confirm ? 'reload' : 'default',
        headers: { 'X-L8Nite-Session': session } });
      if (!chunk.ok) throw new Error('Audio block unavailable');
      const bytes = await chunk.arrayBuffer();
      clearTimeout(timeout);
      const decoded = await context.decodeAudioData(bytes);
      if (blocks.get(seq) !== block || request.signal.aborted) return;
      if (confirm) confirmDelivery = false;
      block.buffer = decoded;
      drainReady();
    } catch {
      // Keep the later successes. The next pump retries just this block.
    } finally {
      clearTimeout(timeout);
      block.request = null;
    }
  }

  function pump() {
    clearTimeout(blockTimer);
    const current = drainReady();
    const last = Math.min(manifest.last, current + 6);
    let confirm = confirmDelivery && ![...blocks.values()].some(block => block.confirm && block.request);
    for (let seq = next; seq <= last; seq++) {
      const block = blocks.get(seq);
      if (block?.buffer || block?.request) continue;
      void download(seq, confirm);
      confirm = false;
    }
    const playing = context.currentTime >= firstSound && context.currentTime < end;
    if (playing !== reportedPlaying) {
      reportedPlaying = playing;
      report(playing);
    }
    const untilNextBlock = manifest.epoch + trimMs + (next + 1) * 1000 - earliestStationTime();
    blockTimer = setTimeout(pump, Math.min(200, Math.max(10, untilNextBlock)));
  }

  async function cycle(id) {
    if (stopped || id !== run || context.state !== 'running') return;
    const requestForCycle = new AbortController();
    request = requestForCycle;
    const { signal } = requestForCycle;
    const deadline = setTimeout(() => requestForCycle.abort(), 5500);
    try {
      const sent = performance.now();
      // Cached audio blocks can be shared between listeners. Report active
      // playback on the uncached clock request even when no block hits origin.
      const playing = context.currentTime >= firstSound && context.currentTime < end;
      const response = await fetch(url, { cache: 'no-store', signal,
        headers: playing ? { 'X-L8Nite-Session': session } : undefined });
      if (!response.ok) throw new Error('Manifest unavailable');
      const info = await response.json();
      if (id !== run || stopped) return;
      const received = performance.now();
      if (!clock.sample(info.serverMs, sent, received)) throw new Error('Slow clock response');
      if (!/^[a-f0-9]{24}$/.test(info.generation) || !Number.isFinite(info.epoch) ||
          !Number.isSafeInteger(info.first) || !Number.isSafeInteger(info.last) || info.last < info.first) {
        throw new Error('Waiting for broadcast');
      }
      if (generation !== info.generation) {
        clearAudio();
        generation = info.generation;
        next = info.first;
      }
      if (response.headers.get('X-L8Nite-Confirm-Delivery') === 'required') confirmDelivery = true;
      tracks = info.tracks;
      manifest = info;
      pump();
    } catch {
      requestForCycle.abort();
    } finally {
      clearTimeout(deadline);
    }
    if (id !== run || stopped) return;
    if (performance.now() - lastGood > 22000 && end <= context.currentTime) {
      clearTimeout(blockTimer);
      fail('Live audio is unavailable. Tap play to reconnect.');
      return;
    }
    timer = setTimeout(() => cycle(id), end > context.currentTime ? 900 : 450);
  }

  function refresh() {
    run++;
    clearTimeout(timer);
    request?.abort();
    clearAudio();
    generation = undefined;
    lastGood = performance.now();
    if (stopped) return;
    reportedPlaying = false;
    report(false);
    if (context.state === 'running') void cycle(run);
    else timer = setTimeout(() => fail('Audio was suspended. Tap play to rejoin.'), 15000);
  }

  context.onstatechange = refresh;
  // resume must be called during the listener's tap, especially on mobile.
  const activation = context.resume();
  refresh();
  activation.catch(() => { if (!stopped) fail('Playback blocked. Tap play again.'); });

  function position() {
    if (context.state !== 'running') return null;
    const now = speakerTime(context);
    const block = scheduled.find(({ plan }) => now >= plan.start && now < plan.end);
    if (!block) return null;
    const { seq, plan } = block;
    return { generation, seconds: seq + plan.offset + (now - plan.start) * plan.rate };
  }

  return {
    position,
    nowPlaying() { return trackAtSample(tracks, position()?.seconds * programmeRate); },
    setVolume(value) { gain.gain.setTargetAtTime(value, context.currentTime, 0.01); },
    setTrim(value) { trimMs = value; refresh(); },
    buffered() { return Math.max(0, end - context.currentTime); },
    stop() {
      stopped = true;
      context.onstatechange = null;
      refresh();
      void fetch(url, { method: 'HEAD', keepalive: true, cache: 'no-store',
        headers: { 'X-L8Nite-End-Session': session } }).catch(() => {});
      gain.disconnect();
      void context.close().catch(() => {});
    },
  };
}

export function followNativeClock(audio, readTiming, rejoin) {
  let mediaGeneration;
  let clock;
  let epoch;
  let mediaStart;
  let timer;
  let locked = false;
  let timeline;
  let lastSeek = -Infinity;
  function align() {
    if (document.hidden || !clock || audio.paused || audio.readyState < 2 || epoch === undefined || mediaStart === undefined) return;
    if (audio.seeking) return;
    const now = performance.now();
    const target = mediaStart + (clock.at(now) - epoch) / 1000;
    const error = target - audio.currentTime;
    // Allow the decoder to settle after a seek. Seeking into a hole or right
    // up to the buffer edge can make native FLAC playback stall again.
    if (now - lastSeek < 750) return;
    if (Math.abs(error) > 0.5 && now - lastSeek >= 4000 && target >= mediaStart &&
        inRange(audio.seekable, target) && inRange(audio.buffered, target, 0.25)) {
      lastSeek = now;
      audio.currentTime = target;
      if (audio.playbackRate !== 1) audio.playbackRate = 1;
      locked = false;
      return;
    }
    // Hold one small correction until we're close. Rewriting the rate on each
    // timeupdate makes the native music time-stretcher continually readjust.
    if (Math.abs(error) <= 0.02) locked = true;
    if (Math.abs(error) >= 0.045) locked = false;
    const canTrim = !locked && audio.readyState >= 3 &&
      (error < 0 || inRange(audio.buffered, audio.currentTime, 0.35));
    const rate = canTrim ? 1 + Math.sign(error) * 0.02 : 1;
    if (audio.playbackRate !== rate) audio.playbackRate = rate;
  }
  function inRange(ranges, time, headroom = 0) {
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= time && time + headroom < ranges.end(i)) return true;
    }
    return false;
  }
  async function sampleClock(activeClock) {
    if (clock !== activeClock || document.hidden) return;
    const sent = performance.now();
    try {
      const info = await readTiming();
      if (clock !== activeClock || document.hidden) return;
      // The media element can keep decoding old buffered audio after its HTTP connection closes.
      if (rejoin && mediaGeneration && mediaGeneration !== info.generation) {
        stop();
        rejoin();
        return;
      }
      if (Number.isFinite(info.mediaEpoch) && clock.sample(info.serverMs, sent, performance.now())) {
        mediaGeneration = info.generation;
        epoch = info.mediaEpoch;
        timeline = info;
        align();
      }
    } catch { /* Continue from the last valid clock sample while reconnecting. */ }
    if (clock === activeClock && !document.hidden) {
      timer = setTimeout(() => sampleClock(activeClock), locked ? 4000 : 400);
    }
  }
  function visibilityChanged() {
    // Discard the old mapping and any response still in flight across sleep.
    clearTimeout(timer);
    epoch = undefined;
    timeline = undefined;
    locked = false;
    lastSeek = -Infinity;
    if (audio.playbackRate !== 1) audio.playbackRate = 1;
    clock = document.hidden ? undefined : createPlaybackClock();
    if (clock) void sampleClock(clock);
  }
  function captureStart() {
    if (mediaStart !== undefined) return;
    // Native FLAC decoders may expose original frame timestamps or start at zero.
    mediaStart = audio.buffered.length ? audio.buffered.start(0) : audio.currentTime;
    align();
  }
  audio.onloadeddata = captureStart;
  audio.addEventListener("playing", captureStart);
  audio.ontimeupdate = align;
  document.addEventListener("visibilitychange", visibilityChanged);
  visibilityChanged();
  function stop() {
    clock = undefined;
    timeline = undefined;
    clearTimeout(timer);
    audio.onloadeddata = audio.ontimeupdate = null;
    audio.removeEventListener("playing", captureStart);
    document.removeEventListener("visibilitychange", visibilityChanged);
  }
  stop.position = () => {
    if (!timeline || audio.paused || audio.readyState < 2 || mediaStart === undefined ||
        !Number.isFinite(timeline.epoch)) return null;
    const elapsed = (timeline.mediaEpoch - timeline.epoch) / 1000 + audio.currentTime - mediaStart;
    return { generation: timeline.generation, seconds: elapsed };
  };
  stop.nowPlaying = () => trackAtSample(timeline?.tracks, stop.position()?.seconds * programmeRate);
  return stop;
}
