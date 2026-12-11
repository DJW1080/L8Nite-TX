import { win32 } from 'node:path';

// FLAC stores the absolute sample number (variable-block streams) or frame
// number (fixed-block streams) in its packet header, including after an
// Icecast burst join. Container PTS can restart at zero on that same join.
export function firstFlacSample(packet) {
  if (packet.length < 6 || packet[0] !== 0xff || (packet[1] & 0xfe) !== 0xf8) return null;
  let offset = 4;
  const lead = packet[offset++];
  let number = lead;
  if (lead & 0x80) {
    let bits = 0;
    while (bits < 8 && (lead & (0x80 >> bits))) bits++;
    if (bits < 2 || bits > 7) return null;
    number = lead & (0x7f >> bits);
    for (let i = 1; i < bits; i++) {
      if (offset >= packet.length) return null;
      const next = packet[offset++];
      if ((next & 0xc0) !== 0x80) return null;
      number = number * 64 + (next & 0x3f);
    }
  }
  if (packet[1] & 1) return number;
  const code = packet[2] >> 4;
  let size;
  if (code === 6 || code === 7) {
    const length = code - 5;
    if (packet.length < offset + length) return null;
    size = packet.readUIntBE(offset, length) + 1;
  } else if (code >= 8) size = 256 << (code - 8);
  else size = [0, 192, 576, 1152, 2304, 4608][code];
  return size ? number * size : null;
}

export function trackMetadata(title, artist, path) {
  title = typeof title === 'string' ? title.trim() : '';
  if (!title && typeof path === 'string' && !/^[a-z][a-z\d+.-]*:\/\//i.test(path)) {
    title = win32.basename(path, win32.extname(path)).trim();
  }
  artist = typeof artist === 'string' ? artist.trim() : '';
  const separator = title.indexOf(' - ');
  if (!artist && separator > 0 && separator + 3 < title.length) {
    artist = title.slice(0, separator);
    title = title.slice(separator + 3);
  }
  return { title: title || null, artist: artist || null };
}

// A snapshot is the source's retained cue journal, so two titles in the
// same block survive a single control-socket read. Names/paths stay private.
export function createBroadcastCues(readCues, artworkFor, sourceChanged, now = () => performance.now()) {
  let origin = null;
  let session;
  let tracks = new Map();
  let reading = false;

  async function enrichArtwork(track) {
    if (!artworkFor || !track.path || track.artworkUrl || now() < track.retryAt) return;
    track.retryAt = Infinity; // At most one outstanding lookup for this cue.
    try {
      track.artworkUrl = await artworkFor(track.path) || null;
    } catch { /* Retry on a later journal refresh. */ }
    if (!track.artworkUrl) {
      track.retryAt = now() + track.retryDelay;
      track.retryDelay = Math.min(60000, track.retryDelay * 2);
    }
  }
  return {
    anchor(sample) { origin = sample; },
    async refresh(first = 0) {
      if (!readCues || reading) return;
      reading = true;
      try {
        const raw = await readCues();
        if (!raw || !Number.isFinite(raw.session) || !Number.isSafeInteger(raw.zero) || !Array.isArray(raw.cues)) return;
        session ??= raw.session;
        if (session !== raw.session) {
          // This decoder still owns packets from the previous Icecast source.
          // Reopen even if Icecast is still draining a previous source.
          sourceChanged?.();
          return;
        }
        if (origin === null) return;
        const recent = raw.cues.filter(cue => Number.isSafeInteger(cue?.sample)).sort((a, b) => b.sample - a.sample);
        for (const cue of recent) {
          const startSample = cue.sample - raw.zero - origin;
          let track = tracks.get(startSample);
          if (!track || track.path !== cue.path) {
            track = { startSample, path: cue.path, artworkUrl: null, retryAt: 0, retryDelay: 2000 };
            tracks.set(startSample, track);
          }
          Object.assign(track, trackMetadata(cue.title, cue.artist, cue.path));
          track.duration = Number.isFinite(cue.duration) && cue.duration > 0 ? cue.duration : null;
          void enrichArtwork(track);
          if (startSample <= first * 44100) break;
        }
        if (tracks.size > 128) tracks = new Map([...tracks].sort((a, b) => a[0] - b[0]).slice(-128));
      } catch { /* Audio remains available if the control socket goes offline. */ }
      finally { reading = false; }
    },
    window(first, last) {
      const sorted = [...tracks.values()].sort((a, b) => a.startSample - b.startSample);
      let selected = [];
      for (const track of sorted) {
        if (track.startSample >= (last + 1) * 44100) break;
        if (track.startSample <= first * 44100) selected = [];
        const { startSample, title, artist, duration, artworkUrl } = track;
        selected.push({ startSample, title, artist, duration, artworkUrl });
      }
      return selected;
    },
  };
}
