// The relay's private Icecast connection is upstream of every public listener.
// Measure the FLAC payload served at the station's HTTP origin.
export function createListenerTelemetry(getStatus, readAudience) {
  let baseline;
  return {
    async get() {
      const status = await Promise.resolve().then(getStatus).catch(() => ({ state: 'unavailable' }));
      const { totalBytes } = readAudience();
      const now = performance.now();
      const elapsed = baseline ? now - baseline.at : 0;
      const bytesPerSecond = elapsed > 0 ? Math.round(1000 * (totalBytes - baseline.bytes) / elapsed) : null;
      baseline = { at: now, bytes: totalBytes };
      return { state: status.state === 'on-air' ? 'live' : status.state,
        sampledAt: new Date().toISOString(), totalBytes, bytesPerSecond, listeners: [] };
    },
  };
}
