import { confirmOperation, transmitRequest } from './transmit-api.js?v=show-pictures';
import { showDescription, showPictureSource } from './schedule.js?v=show-pictures';
import { createPager } from './pagination.js';

const form = document.querySelector('[data-schedule-form]');
const fields = document.querySelector('[data-schedule-fields]');
const timeZoneInput = document.querySelector('[data-schedule-timezone]');
const rows = document.querySelector('[data-schedule-rows]');
const template = document.querySelector('[data-schedule-template]');
const addButton = document.querySelector('[data-schedule-add]');
const saveButton = document.querySelector('[data-schedule-save]');
const reloadButton = document.querySelector('[data-schedule-reload]');
const scheduleFeedback = document.querySelector('[data-schedule-feedback]');
const choicesFeedback = document.querySelector('[data-schedule-choices-feedback]');
const automationFeedback = document.querySelector('[data-schedule-automation]');
const history = document.querySelector('[data-program-history]');
const historyFeedback = document.querySelector('[data-history-feedback]');

const maxEntries = 24;
const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const stationRoot = new URL('../', import.meta.url);
const artworkDirectory = new URL('radio-artwork/', stationRoot);
const stationCover = new URL('./station-cover.jpg', import.meta.url).href;
let revision;
let busy = false;
let dirty = false;
let conflicted = false;
let historySnapshot;
let historyTracks = [];
let draftRows = [];
const rowPictures = new WeakMap();
let playlistChoices;
let refreshingChoices;
let choicesVersion = 0;
let refreshingContext = false;
const schedulePager = createPager(document.querySelector('[data-schedule-pager]'), renderScheduleRows, 4);
const historyPager = createPager(document.querySelector('[data-history-pager]'), renderHistory);

function feedback(target, text, isError = false) {
  target.toggleAttribute('data-error', isError);
  if (target.textContent !== text) target.textContent = text;
}

function emptyRow(text) {
  const row = document.createElement('li');
  row.className = 'program-empty';
  row.textContent = text;
  return row;
}

function updateScheduleControls() {
  const preparingPicture = draftRows.some(row => rowPictures.get(row).pending);
  fields.disabled = busy || revision === undefined;
  addButton.disabled = draftRows.length >= maxEntries;
  saveButton.disabled = fields.disabled || !dirty || conflicted || preparingPicture;
  reloadButton.disabled = busy || preparingPicture;
}

function editSchedule() {
  dirty = true;
  if (!conflicted) feedback(scheduleFeedback, '');
  updateScheduleControls();
}

function renderScheduleRows() {
  const page = schedulePager.slice(draftRows);
  rows.replaceChildren(...(page.length ? page : [emptyRow('No shows scheduled.')]));
}

function fillPlaylistSelect(select, selected) {
  const options = [new Option('Keep current playback', '')];
  for (const { id, name } of playlistChoices || []) options.push(new Option(name, id));
  if (selected && !options.some((option) => option.value === selected)) {
    options.push(new Option(playlistChoices ? 'Playlist no longer available' : 'Assigned playlist', selected));
  }
  select.replaceChildren(...options);
  select.value = selected;
}

async function refreshChoices() {
  if (!refreshingChoices) {
    const version = choicesVersion;
    refreshingChoices = transmitRequest('playlists/choices').then(({ playlists }) => {
      if (choicesVersion === version) updateChoices(playlists);
    }).catch((error) => {
      if (choicesVersion === version) feedback(choicesFeedback, `Could not refresh saved playlists. ${error.message}`, true);
    }).finally(() => { refreshingChoices = undefined; });
  }
  return refreshingChoices;
}

function updateChoices(playlists) {
  if (!Array.isArray(playlists)) throw new Error('Saved playlists could not be loaded.');
  const choices = playlists.map(({ id, name }) => ({ id, name }));
  if (JSON.stringify(choices) !== JSON.stringify(playlistChoices)) {
    playlistChoices = choices;
    for (const row of draftRows) {
      const select = row.querySelector('[name="playlistId"]');
      fillPlaylistSelect(select, select.value);
    }
  }
  feedback(choicesFeedback, '');
}

function showAutomation(result) {
  if (!result) return feedback(automationFeedback, '');
  const when = Number.isFinite(Date.parse(result.at)) ? new Intl.DateTimeFormat(undefined, {
    timeZone: result.timeZone || 'UTC', dateStyle: 'short', timeStyle: 'short',
  }).format(new Date(result.at)) : '';
  const details = [result.title, when && `${when} (${result.timeZone || 'UTC'})`].filter(Boolean).join(' · ');
  feedback(automationFeedback, [details, result.message].filter(Boolean).join(' — '), result.state !== 'started');
}

function attachPictureEditor(row, entry) {
  const input = row.querySelector('[name="picture"]');
  const title = row.querySelector('[name="title"]');
  const preview = row.querySelector('[data-picture-preview]');
  const canvas = row.querySelector('[data-picture-draft]');
  const remove = row.querySelector('[data-picture-remove]');
  const message = row.querySelector('[data-picture-feedback]');
  const state = { pictureId: entry.pictureId, pending: false };
  rowPictures.set(row, state);

  function render() {
    const source = showPictureSource({ pictureId: state.pictureId, title: title.value });
    if (source && preview.src !== source) preview.src = source;
    preview.hidden = !source || Boolean(state.pictureUpload);
    canvas.hidden = !state.pictureUpload;
    remove.hidden = !state.pictureId && !state.pictureUpload;
  }
  render();
  title.addEventListener('input', render);
  remove.addEventListener('click', () => {
    delete state.pictureId;
    delete state.pictureUpload;
    state.pending = false;
    input.value = '';
    render();
    feedback(message, 'Upload removed from draft.');
    editSchedule();
    input.focus();
  });
  input.addEventListener('change', async () => {
    const file = input.files[0];
    state.pending = Boolean(file);
    updateScheduleControls();
    if (!file) return;
    feedback(message, 'Preparing picture…');
    let bitmap;
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error('Choose a picture up to 10 MiB.');
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('Choose a JPEG, PNG or WebP picture.');
      bitmap = await createImageBitmap(file).catch(() => { throw new Error('This picture could not be opened.'); });
      if (input.files[0] !== file || !draftRows.includes(row)) return;
      const size = Math.min(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#101622';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, (bitmap.width - size) / 2, (bitmap.height - size) / 2, size, size, 0, 0, canvas.width, canvas.height);
      state.pictureUpload = canvas.toDataURL('image/jpeg', 0.82).split(',')[1];
      delete state.pictureId;
      render();
      feedback(message, 'Ready to publish.');
      editSchedule();
    } catch (error) {
      if (input.files[0] === file) {
        feedback(message, error.message, true);
        input.value = '';
      }
    } finally {
      bitmap?.close();
      if (!input.files[0] || input.files[0] === file) state.pending = false;
      updateScheduleControls();
    }
  });
}

function scheduleRow(entry = {}) {
  const row = template.content.firstElementChild.cloneNode(true);
  for (const name of ['title', 'start', 'end']) row.querySelector(`[name="${name}"]`).value = entry[name] || '';
  row.querySelector('[name="description"]').value = showDescription(entry);
  fillPlaylistSelect(row.querySelector('[name="playlistId"]'), entry.playlistId || '');
  attachPictureEditor(row, entry);
  if (document.documentElement.dataset.studioRole === 'viewer') {
    for (const input of row.querySelectorAll('input, select')) input.disabled = true;
  }
  row.querySelector('[data-schedule-remove]').addEventListener('click', () => {
    const index = draftRows.indexOf(row);
    draftRows.splice(index, 1);
    const next = Math.min(index, draftRows.length - 1);
    schedulePager.showIndex(next);
    renderScheduleRows();
    editSchedule();
    (draftRows[next]?.querySelector('[name="title"]') ?? addButton).focus();
  });
  return row;
}

function showSchedule(schedule) {
  if (typeof schedule.revision !== 'string' || typeof schedule.timeZone !== 'string' || !Array.isArray(schedule.entries)) {
    throw new Error('The schedule response is incomplete.');
  }
  timeZoneInput.value = schedule.timeZone;
  timeZoneInput.readOnly = document.documentElement.dataset.studioRole === 'viewer';
  draftRows = schedule.entries.map((entry) => scheduleRow(entry));
  renderScheduleRows();
  showAutomation(schedule.automation);
  revision = schedule.revision;
  dirty = false;
  conflicted = false;
}

async function loadSchedule() {
  if (busy) return;
  busy = true;
  updateScheduleControls();
  feedback(scheduleFeedback, revision === undefined ? '' : 'Loading schedule…');
  void refreshChoices();
  try {
    showSchedule(await transmitRequest('schedule'));
    feedback(scheduleFeedback, '');
  } catch (error) {
    if (revision === undefined) rows.replaceChildren(emptyRow('Schedule unavailable.'));
    feedback(scheduleFeedback, error.message, true);
  } finally {
    busy = false;
    updateScheduleControls();
  }
}

function collectSchedule() {
  const timeZone = timeZoneInput.value.trim();
  try {
    if (!/^[A-Za-z]/.test(timeZone)) throw new Error('A named time zone is required.');
    new Intl.DateTimeFormat(undefined, { timeZone });
  } catch {
    feedback(scheduleFeedback, 'Enter a named time zone such as Australia/Sydney.', true);
    timeZoneInput.focus();
    return null;
  }

  const entries = [];
  for (const [index, row] of draftRows.entries()) {
    const titleInput = row.querySelector('[name="title"]');
    const endInput = row.querySelector('[name="end"]');
    const title = titleInput.value.trim();
    const start = row.querySelector('[name="start"]').value;
    const end = endInput.value;
    const invalid = row.querySelector('input:invalid') || (!title && titleInput) || (start === end && endInput);
    if (invalid) {
      schedulePager.showIndex(index);
      renderScheduleRows();
      feedback(scheduleFeedback, !title ? 'Enter a title for each show.' : !start || !end ? 'Choose a start and end time for each show.' : 'Choose different times for the start and end.', true);
      invalid.focus();
      invalid.reportValidity();
      return null;
    }
    const description = row.querySelector('[name="description"]').value.trim();
    const playlistId = row.querySelector('[name="playlistId"]').value;
    const { pictureId, pictureUpload } = rowPictures.get(row);
    entries.push({ title, start, end, description, ...(playlistId && { playlistId }), pictureId, pictureUpload });
  }
  return { timeZone, entries, revision };
}

async function refreshContext() {
  if (location.hash !== '#schedule' || document.hidden || refreshingContext) return;
  void refreshChoices();
  if (busy) return;
  if (revision === undefined) return loadSchedule();
  refreshingContext = true;
  const loaded = revision;
  try {
    const schedule = await transmitRequest('schedule');
    if (busy || revision !== loaded || draftRows.some(row => rowPictures.get(row).pending)) return;
    if (schedule.revision !== revision && !dirty) showSchedule(schedule);
    else showAutomation(schedule.automation);
    if (dirty && schedule.revision !== revision) {
      conflicted = true;
      feedback(scheduleFeedback, 'The saved schedule changed. Reload it before publishing again.', true);
    }
    updateScheduleControls();
  } catch (error) {
    feedback(automationFeedback, `Could not refresh playlist automation. ${error.message}`, true);
  } finally {
    refreshingContext = false;
  }
}

async function publishSchedule(event) {
  event.preventDefault();
  if (saveButton.disabled) return;
  const schedule = collectSchedule();
  if (!schedule) return;

  busy = true;
  updateScheduleControls();
  feedback(scheduleFeedback, 'Publishing schedule…');
  try {
    showSchedule(await transmitRequest('schedule', {
      method: 'PUT',
      timeoutMs: 60000,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(schedule),
    }));
    feedback(scheduleFeedback, 'Schedule published.');
  } catch (error) {
    conflicted = error.status === 409;
    feedback(scheduleFeedback, conflicted ? 'The saved schedule changed. Reload it before publishing again.' : error.message, true);
  } finally {
    busy = false;
    updateScheduleControls();
  }
}

function historyCoverSource(value) {
  if (typeof value !== 'string' || !value) return stationCover;
  try {
    const source = new URL(value, stationRoot);
    if (source.origin === artworkDirectory.origin && !source.username && !source.password &&
        !source.search && !source.hash && source.pathname.startsWith(artworkDirectory.pathname) &&
        /^[a-f0-9]{64}\.jpg$/.test(source.pathname.slice(artworkDirectory.pathname.length))) {
      return source.href;
    }
  } catch {
    // An invalid cover URL uses the station image.
  }
  return stationCover;
}

function historyRow({ title, artist, endedAt, artworkUrl }) {
  const row = document.createElement('li');
  row.className = 'program-history-row';
  const cover = document.createElement('img');
  cover.className = 'program-history-cover';
  cover.alt = '';
  cover.width = 40;
  cover.height = 40;
  cover.loading = 'lazy';
  cover.decoding = 'async';
  const source = historyCoverSource(artworkUrl);
  if (source !== stationCover) {
    cover.addEventListener('error', () => { cover.src = stationCover; }, { once: true });
  }
  cover.src = source;
  const names = document.createElement('div');
  const song = document.createElement('strong');
  song.textContent = title;
  names.append(song);
  if (artist) {
    const performer = document.createElement('span');
    performer.textContent = artist;
    names.append(performer);
  }
  const time = document.createElement('time');
  time.dateTime = endedAt;
  time.textContent = timeFormat.format(new Date(endedAt));
  row.append(cover, names, time);
  return row;
}

function renderHistory() {
  const page = historyPager.slice(historyTracks);
  history.replaceChildren(...(page.length ? page.map(historyRow) : [emptyRow('No completed tracks yet.')]));
}

async function refreshHistory() {
  try {
    const { recentlyPlayed } = await transmitRequest('history');
    if (!Array.isArray(recentlyPlayed)) throw new Error('The history response is incomplete.');
    const tracks = recentlyPlayed
      .filter((entry) => typeof entry?.title === 'string' && entry.title.trim() &&
        typeof entry.endedAt === 'string' && Number.isFinite(Date.parse(entry.endedAt)))
      .sort((first, second) => Date.parse(second.endedAt) - Date.parse(first.endedAt));
    const snapshot = JSON.stringify(tracks);
    if (snapshot !== historySnapshot) {
      historyTracks = tracks;
      renderHistory();
      historySnapshot = snapshot;
    }
    feedback(historyFeedback, '');
  } catch (error) {
    if (historySnapshot === undefined) history.replaceChildren(emptyRow('History unavailable.'));
    feedback(historyFeedback, error.message, true);
  } finally {
    setTimeout(refreshHistory, 15000);
  }
}

form.addEventListener('input', event => {
  if (event.target.name !== 'picture') editSchedule();
});
form.addEventListener('submit', publishSchedule);
addButton.addEventListener('click', () => {
  const row = scheduleRow();
  draftRows.push(row);
  schedulePager.showIndex(draftRows.length - 1);
  renderScheduleRows();
  editSchedule();
  row.querySelector('[name="title"]').focus();
});
reloadButton.addEventListener('click', async () => {
  if (dirty && !await confirmOperation('Reload the saved schedule?', 'Unsaved edits will be discarded.', 'Reload schedule')) return;
  await loadSchedule();
});
window.addEventListener('hashchange', refreshContext);
window.addEventListener('studio-playlists-changed', (event) => {
  choicesVersion++;
  if (Array.isArray(event.detail?.playlists)) updateChoices(event.detail.playlists);
  else void Promise.resolve(refreshingChoices).then(refreshChoices);
});
window.addEventListener('focus', refreshContext);
document.addEventListener('visibilitychange', refreshContext);
setInterval(refreshContext, 30000);
loadSchedule();
refreshHistory();
