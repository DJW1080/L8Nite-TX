function twoDigits(number) {
  return String(number).padStart(2, '0');
}

export function createStationClock() {
  let offset;
  let lastRequest = -Infinity;

  return {
    now() {
      return offset === undefined ? Date.now() : performance.now() + offset;
    },
    sync(sample, requestedAt) {
      if (!Number.isFinite(sample?.unixMs) || !Number.isFinite(sample.processingMs) ||
          sample.processingMs < 0 || !Number.isFinite(requestedAt)) return 0;
      const receivedAt = performance.now();
      if (receivedAt - requestedAt > 10000) return 0; // Discard requests suspended in a background tab.
      // Remove server work from the round trip, then estimate the return leg.
      const transitMs = Math.max(0, receivedAt - requestedAt - sample.processingMs) / 2;
      if (requestedAt >= lastRequest) {
        offset = sample.unixMs + transitMs - receivedAt;
        lastRequest = requestedAt;
      }
      return transitMs;
    },
  };
}

export function formatUptime(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60].map(twoDigits).join(':');
}

export function formatTrackTime(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${twoDigits(whole % 60)}`;
}
