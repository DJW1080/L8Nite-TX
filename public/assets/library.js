import { displayTrack, findTracks } from './track-search.js';
import { confirmOperation, transmitRequest } from './transmit-api.js';
import { uploadTrack } from './upload.js';
import { createPager } from './pagination.js';

const input = document.querySelector('[data-track-files]');
const uploadButton = document.querySelector('[data-upload]');
const uploadLabel = document.querySelector('[data-upload-label]');
const progress = document.querySelector('[data-upload-progress]');
const feedback = document.querySelector('[data-library-feedback]');
const libraryList = document.querySelector('[data-library-list]');
const search = document.querySelector('[data-library-search]');
const sort = document.querySelector('[data-library-sort]');
const count = document.querySelector('[data-library-count]');
const metadata = document.querySelector('[data-library-metadata]');
const rotation = document.querySelector('[data-rotation-refresh]');
const levelFilter = document.querySelector('[data-level-filter]');
const limitsText = document.querySelector('[data-level-limits]');
const pager = createPager(document.querySelector('[data-library-pager]'), renderLibrary);

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const audioTypes = new Map([['.mp3', 'audio/mpeg'], ['.m4a', 'audio/mp4'], ['.flac', 'audio/flac']]);

let tracks = [];
let maxBytes = 0;
let busy = false;
let libraryRequest;
let metadataTimer;
let limits;
let memberships;
let membershipStatus = 'Loading…';
let membershipVersion = 0;

async function loadMemberships() {
  const version = ++membershipVersion;
  if (location.hash !== '#library' || document.hidden) return;
  const query = new URLSearchParams({ view: 'memberships' });
  try {
    while (version === membershipVersion && location.hash === '#library' && !document.hidden) {
      const result = await transmitRequest('playlists?' + query);
      if (version !== membershipVersion) return;
      if (result.memberships) {
        memberships = result.memberships;
        if (maxBytes) renderLibrary();
        return;
      }
      if (!result.cursor) throw new Error('Missing playlist memberships');
      query.set('cursor', result.cursor);
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  } catch {
    if (version !== membershipVersion) return;
    memberships = undefined;
    membershipStatus = 'Unavailable';
    if (maxBytes) renderLibrary();
  }
}

function mediaType(name) {
  return audioTypes.get(name.slice(name.lastIndexOf('.')).toLowerCase());
}

function fileSize(bytes) {
  if (bytes >= 1048576) return `${number.format(bytes / 1048576)} MB`;
  if (bytes >= 1024) return `${number.format(bytes / 1024)} KB`;
  return `${number.format(bytes)} B`;
}

function byTitle(a, b) {
  return collator.compare(a.title, b.title) || collator.compare(a.name, b.name);
}

function compareTags(a, b) {
  if (!a || !b) return Number(Boolean(b)) - Number(Boolean(a));
  return collator.compare(a, b);
}

function byAlbum(a, b) {
  return compareTags(a.artist, b.artist) || compareTags(a.album, b.album) ||
    (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
    (a.trackNumber ?? Infinity) - (b.trackNumber ?? Infinity) || byTitle(a, b);
}

function byAdded(a, b) {
  return b.addedTime - a.addedTime || byTitle(a, b);
}

function cell(text) {
  const item = document.createElement('td');
  item.textContent = text;
  return item;
}

function renderEmpty(message) {
  const row = document.createElement('tr');
  const item = cell(message);
  item.className = 'library-empty';
  item.colSpan = 6;
  row.append(item);
  libraryList.replaceChildren(row);
}

function reading(label, value, unit, min, max, limit) {
  const line = document.createElement('span');
  line.className = 'track-meter';
  const text = value === null ? (unit === 'LUFS' ? 'Below gate' : '−∞ dBTP') : value.toFixed(1) + ' ' + unit;
  if (value !== null) {
    const meter = document.createElement('meter');
    meter.min = min;
    meter.max = Math.max(max, value);
    meter.high = limit;
    meter.optimum = min;
    meter.value = value;
    meter.setAttribute('aria-label', label);
    meter.setAttribute('aria-valuetext', text);
    line.append(meter);
  }
  line.append(text);
  return line;
}

function levelsCell(levels) {
  const el = cell('');
  el.className = 'library-levels';
  if (levels?.state !== 'ready') {
    el.textContent = ({ failed: 'Scan failed', scanning: 'Scanning…' })[levels?.state] || 'Queued';
    return el;
  }
  el.append(reading('Integrated loudness', levels.loudness, 'LUFS', -70, 0, limits.loudness),
    reading('True peak', levels.truePeak, 'dBTP', -60, 3, limits.truePeak));
  if (levels.loud || levels.highPeak) {
    const flag = document.createElement('span');
    flag.className = 'level-flag';
    flag.textContent = [levels.loud && 'Loud master', levels.highPeak && 'High peak'].filter(Boolean).join(' · ');
    el.append(flag);
  }
  return el;
}

function trackRow(track) {
  const row = document.createElement('tr');
  const trackCell = document.createElement('td');
  const title = document.createElement('strong');
  title.className = 'library-track-title';
  title.textContent = track.title;
  title.title = track.name;
  trackCell.append(title);
  const detail = [track.artist, track.album, track.trackNumber && `Track ${track.trackNumber}`].filter(Boolean).join(' · ');
  if (detail) {
    const subtitle = document.createElement('span');
    subtitle.className = 'library-track-details';
    subtitle.textContent = detail;
    trackCell.append(subtitle);
  }
  const names = memberships?.[track.id];
  const playlistCell = cell('');
  playlistCell.className = 'library-memberships';
  if (names?.length) {
    const list = document.createElement('ul');
    for (const name of names) {
      const item = document.createElement('li');
      item.textContent = name;
      list.append(item);
    }
    playlistCell.append(list);
  } else {
    playlistCell.textContent = memberships ? 'None' : membershipStatus;
  }
  const mobilePlaylists = document.createElement('div');
  mobilePlaylists.className = 'library-memberships-mobile';
  const label = document.createElement('strong');
  label.textContent = 'Playlists';
  mobilePlaylists.append(label, playlistCell.firstChild.cloneNode(true));
  trackCell.append(mobilePlaylists);

  const actions = document.createElement('td');
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = 'Delete';
  remove.dataset.removeTrack = track.id;
  remove.disabled = busy;
  remove.setAttribute('aria-label', `Delete ${track.name} from the library`);
  remove.addEventListener('click', () => removeTrack(track));
  actions.append(remove);

  const added = Number.isFinite(track.addedTime) ? date.format(track.addedTime) : '—';
  row.append(trackCell, levelsCell(track.levels), cell(fileSize(track.bytes)), cell(added), playlistCell, actions);
  return row;
}

function updateButtons() {
  uploadButton.disabled = busy || !maxBytes;
  for (const button of libraryList.querySelectorAll('button')) button.disabled = busy;
}

function renderLibrary() {
  const query = search.value.trim();
  const focusedId = libraryList.contains(document.activeElement) ? document.activeElement.dataset.removeTrack : undefined;
  const rows = document.createDocumentFragment();
  const flaggedOnly = levelFilter.value === 'flagged';
  const found = findTracks(tracks, query);
  const matches = flaggedOnly ? found.filter(track => track.levels?.loud || track.levels?.highPeak) : found;
  let replacement;
  for (const track of pager.slice(matches)) {
    const row = trackRow(track);
    if (track.id === focusedId) replacement = row.querySelector('button');
    rows.append(row);
  }

  const summary = query || flaggedOnly
    ? `${number.format(matches.length)} of ${number.format(tracks.length)} tracks`
    : `${number.format(tracks.length)} ${tracks.length === 1 ? 'track' : 'tracks'}`;
  if (count.textContent !== summary) count.textContent = summary;

  if (matches.length) libraryList.replaceChildren(rows);
  else if (tracks.length) renderEmpty(flaggedOnly ? 'No flagged tracks match this view.' : 'No tracks match your search.');
  else renderEmpty('No tracks yet. Upload an MP3, M4A, or FLAC file to start your rotation.');
  if (focusedId) (replacement ?? search).focus({ preventScroll: true });
}

function sortLibrary() {
  const sortTracks = { added: byAdded, album: byAlbum, title: byTitle };
  tracks.sort(sortTracks[sort.value]);
  renderLibrary();
}

function scheduleMetadataRefresh(pending) {
  if (!pending) return;
  metadataTimer = setTimeout(() => {
    if (busy) scheduleMetadataRefresh(true);
    else loadLibrary({ background: true });
  }, 2000);
}

async function loadLibrary({ background = false } = {}) {
  if (libraryRequest) await libraryRequest.catch(() => {});
  clearTimeout(metadataTimer);
  libraryRequest = transmitRequest('library');
  try {
    const library = await libraryRequest;
    if (background && busy) {
      scheduleMetadataRefresh(true);
      return;
    }
    maxBytes = library.maxBytes;
    rotation.hidden = !library.rotationPending;
    limits = library.levelLimits;
    tracks = library.tracks.map(displayTrack);
    const pending = tracks.filter(t => ['queued', 'scanning'].includes(t.levels?.state)).length;
    const complete = tracks.filter(t => t.levels?.state === 'ready').length;
    const flagged = tracks.filter(t => t.levels?.loud || t.levels?.highPeak).length;
    const failed = tracks.filter(t => t.levels?.state === 'failed').length;
    limitsText.textContent = limits ? `Tracks are flagged above ${limits.loudness} LUFS integrated or ${limits.truePeak} dBTP true peak.` : '';
    metadata.hidden = !tracks.length;
    metadata.textContent = [`${complete}/${tracks.length} scanned`, `${flagged} flagged`, failed && `${failed} failed`].filter(Boolean).join(' · ');
    levelFilter.disabled = false;
    search.disabled = false;
    sort.disabled = false;
    sortLibrary();
    scheduleMetadataRefresh(library.rotationPending || library.metadataPending || pending > 0);
  } catch (error) {
    if (background) {
      scheduleMetadataRefresh(true);
    } else {
      maxBytes = 0;
      search.disabled = true;
      sort.disabled = true;
      levelFilter.disabled = true;
      metadata.hidden = true;
      count.textContent = '';
      pager.slice([]);
      renderEmpty(error.message);
      scheduleMetadataRefresh(false);
    }
  } finally {
    libraryRequest = undefined;
    updateButtons();
  }
}

async function uploadFiles(files) {
  if (busy || !maxBytes || !files.length) return;
  busy = true;
  updateButtons();
  uploadLabel.textContent = 'Uploading…';
  progress.value = 0;

  const accepted = [];
  const errors = [];
  for (const file of files) {
    if (!mediaType(file.name) || !file.size) errors.push(`${file.name}: choose a valid MP3, M4A, or FLAC file.`);
    else if (file.size > maxBytes) errors.push(`${file.name}: exceeds the ${fileSize(maxBytes)} limit.`);
    else accepted.push(file);
  }

  const totalBytes = accepted.reduce((total, file) => total + file.size, 0);
  let finishedBytes = 0;
  let uploaded = 0;
  progress.hidden = !accepted.length;
  try {
    for (const [index, file] of accepted.entries()) {
      feedback.textContent = `Uploading ${index + 1} of ${accepted.length} · ${file.name}`;
      try {
        await uploadTrack(file, mediaType(file.name), (bytes) => {
          progress.value = ((finishedBytes + Math.min(bytes, file.size)) / totalBytes) * 100;
        });
        uploaded += 1;
      } catch (error) {
        errors.push(`${file.name}: ${error.message}`);
      }
      finishedBytes += file.size;
    }

    const result = uploaded ? [`Uploaded ${uploaded} ${uploaded === 1 ? 'track' : 'tracks'}.`] : [];
    feedback.textContent = [...result, ...errors].join('\n');
    if (uploaded) {
      await loadLibrary();
      window.dispatchEvent(new Event('studio-library-changed'));
    }
  } finally {
    busy = false;
    progress.hidden = true;
    uploadLabel.textContent = 'Upload audio';
    updateButtons();
  }
}

async function removeTrack(track) {
  if (busy || !await confirmOperation('Permanently delete track?', `“${track.name}” will be deleted from the music library. This cannot be undone.`, 'Delete track')) return;
  busy = true;
  updateButtons();
  let removed = false;
  try {
    const result = await transmitRequest(`library/${encodeURIComponent(track.id)}`, { method: 'DELETE' });
    feedback.textContent = result.message;
    removed = true;
    await loadLibrary();
    window.dispatchEvent(new Event('studio-library-changed'));
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    busy = false;
    updateButtons();
    if (removed) (libraryList.querySelector('button') ?? (search.disabled ? uploadButton : search)).focus();
  }
}

uploadButton.addEventListener('click', () => input.click());
levelFilter.addEventListener('change', () => {
  pager.reset();
  renderLibrary();
});
search.addEventListener('input', () => {
  pager.reset();
  renderLibrary();
});
sort.addEventListener('change', () => {
  pager.reset();
  sortLibrary();
});
input.addEventListener('change', () => {
  const files = Array.from(input.files);
  input.value = '';
  uploadFiles(files);
});
loadLibrary();
window.addEventListener('hashchange', loadMemberships);
window.addEventListener('studio-library-changed', loadMemberships);
window.addEventListener('studio-playlists-changed', loadMemberships);
document.addEventListener('visibilitychange', loadMemberships);
loadMemberships();
