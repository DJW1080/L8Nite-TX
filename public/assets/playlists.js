import { confirmOperation, transmitRequest } from './transmit-api.js';
import { refreshStatus } from './transmit.js?v=skip-receipts';
import { createPager } from './pagination.js';
import { displayTrack, findTracks } from './track-search.js';

const newButton = document.querySelector('[data-new-playlist]');
const repeat = document.querySelector('[data-playlist-repeat]');
const libraryButton = document.querySelector('[data-library-rotation]');
const source = document.querySelector('[data-playlist-source]');
const list = document.querySelector('[data-playlist-list]');
const feedback = document.querySelector('[data-playlist-feedback]');
const switchStatus = document.querySelector('[data-playlist-switch-status]');
const editor = document.querySelector('[data-playlist-editor]');
const editorTitle = document.querySelector('[data-playlist-editor-title]');
const form = document.querySelector('[data-playlist-form]');
const search = document.querySelector('[data-playlist-search]');
const libraryList = document.querySelector('[data-playlist-library]');
const orderedList = document.querySelector('[data-playlist-order]');
const save = document.querySelector('[data-save-playlist]');
const cancel = document.querySelector('[data-cancel-playlist]');
const editorError = document.querySelector('[data-playlist-error]');
const conflict = document.querySelector('[data-playlist-conflict]');
const savedVersion = document.querySelector('[data-playlist-saved-version]');
const review = document.querySelector('[data-playlist-review]');
const playlistPager = createPager(document.querySelector('[data-playlist-pager]'), () => { renderPlaylists(); void loadPlaylists(); });
const pickerNav = document.querySelector('[data-picker-pager]');
const pickerPager = createPager(pickerNav, renderLibraryPicker, 5);
const orderPager = createPager(document.querySelector('[data-order-pager]'), renderOrder, 5);

const maxTracks = 100;
const icons = {
  add: 'M5 12h14M12 5v14',
  up: 'm6 14 6-6 6 6',
  down: 'm6 10 6 6 6-6',
  remove: 'm6 6 12 12M18 6 6 18',
};
let state;
let saving = false;
let busy = false;
let loadingLibrary = false;
let editingId;
let editingRevision;
let conflictingRevision;
let latestLoad = 0;
let refreshing = false;
let editorRequest;
let metadataTimer;
let library = [];
let draft = [];
const switchPath = 'playlists/activate';
const switchStorage = 'playlist-switch:' + location.pathname;
let requestedSwitch;
try { requestedSwitch = JSON.parse(sessionStorage.getItem(switchStorage)); } catch {}
let lastSwitch;
let switchReady = false;
let submittingSwitch = false;
let switchVersion = 0;
let switchTimer;

function button(text, action, label = text) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'button secondary';
  element.textContent = text;
  element.setAttribute('aria-label', label);
  element.addEventListener('click', action);
  return element;
}

function iconButton(key, label, action) {
  const element = button('', action, label);
  element.title = label;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', icons[key]);
  svg.append(path);
  element.append(svg);
  return element;
}

function emptyRow(text) {
  const row = document.createElement('li');
  row.className = 'playlist-empty';
  row.textContent = text;
  return row;
}

function playlistRow(playlist) {
  const row = document.createElement('li');
  row.className = 'playlist-row';
  const current = playlist.id === state.activePlaylistId;
  const identity = document.createElement('div');
  identity.className = 'playlist-row-identity';
  const name = document.createElement('strong');
  name.textContent = playlist.name;
  const detail = document.createElement('small');
  if (!playlist.tracks) {
    const size = playlist.trackCount;
    detail.textContent = `${size} ${size === 1 ? 'track' : 'tracks'} · Checking availability…`;
    identity.append(name, detail);
    row.append(identity);
    return row;
  }
  const unavailable = playlist.tracks.filter((track) => !track.available).length;
  const size = playlist.tracks.length;
  detail.textContent = `${size} ${size === 1 ? 'track' : 'tracks'}${unavailable ? ` · ${unavailable} missing` : ''}`;
  identity.append(name, detail);

  if (document.documentElement.dataset.studioRole === 'viewer') {
    const disclosure = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Track list';
    const tracks = document.createElement('ol');
    for (const track of playlist.tracks) {
      const item = document.createElement('li');
      item.textContent = [track.artist, track.title || track.name].filter(Boolean).join(' — ');
      tracks.append(item);
    }
    disclosure.append(summary, tracks);
    row.append(identity, disclosure);
    return row;
  }

  const actions = document.createElement('div');
  actions.className = 'playlist-actions';
  const playLabel = current ? 'Restart' : 'Broadcast';
  const play = button(playLabel, () => activate(playlist.id), `${playLabel} ${playlist.name}`);
  play.dataset.playlistAction = `play-${playlist.id}`;
  play.disabled = busy || !switchReady || unavailable === size;
  const edit = button('Edit', () => openEditor(playlist), `Edit ${playlist.name}`);
  edit.dataset.playlistAction = `edit-${playlist.id}`;
  edit.disabled = busy;
  const remove = button('Remove', () => removePlaylist(playlist), `Remove playlist ${playlist.name}`);
  remove.dataset.playlistAction = `remove-${playlist.id}`;
  remove.disabled = busy || current || playlist.id === state.requestedPlaylistId;
  actions.append(play, edit, remove);
  row.append(identity, actions);
  return row;
}

function restorePlaylistFocus(key) {
  const buttons = Array.from(list.querySelectorAll('button:not(:disabled)'));
  (buttons.find((item) => item.dataset.playlistAction === key) ?? buttons[0] ?? newButton).focus();
}

function renderPlaylists(error = '') {
  const focusKey = document.activeElement?.dataset.playlistAction;
  newButton.disabled = !state || busy;
  repeat.disabled = state?.selectionStatus !== 'confirmed' || busy || !switchReady;
  repeat.indeterminate = state?.autoRepeat == null;
  repeat.checked = state?.autoRepeat === true;
  libraryButton.hidden = !state || (state.selectionStatus === 'confirmed' && !state.activePlaylistId);
  libraryButton.disabled = !state || busy || !switchReady;
  const nameFor = id => !id ? 'Library rotation' : state.playlists.find(playlist => playlist.id === id)?.name ?? 'Unavailable playlist';
  let description = 'Broadcast source unavailable';
  if (state) {
    description = 'Broadcast source · ' + (state.selectionStatus === 'unknown' ? 'Unknown' : nameFor(state.activePlaylistId));
    if (state.selectionStatus !== 'confirmed') description += ` · Requested: ${nameFor(state.requestedPlaylistId)} (unconfirmed)`;
  }
  source.textContent = description;
  const visible = playlistPager.slice(state?.playlists ?? []);
  const rows = visible.map(playlistRow);
  list.replaceChildren(...(rows.length ? rows : [emptyRow(error || 'No playlists yet. Create one from the music library.')]));
  if (focusKey && !busy) restorePlaylistFocus(focusKey);
}

async function loadPlaylists() {
  const version = ++latestLoad;
  try {
    const query = new URLSearchParams({ page: String(playlistPager.offset / 10), details: 'progressive' });
    if (editor.open && editingId) query.set('selected', editingId);
    while (version === latestLoad) {
      const result = await transmitRequest('playlists?' + query);
      if (version !== latestLoad) return;
      state = result;
      renderPlaylists();
      if (!result.detailsPending) return;
      if (result.cursor) query.set('cursor', result.cursor);
      await new Promise(resolve => setTimeout(resolve, 1500));
      if (!editor.open && (location.hash !== '#playlist' || document.hidden)) return;
    }
  } catch (error) {
    if (version !== latestLoad) return;
    state = undefined;
    renderPlaylists(error.message);
  }
}

function notifyPlaylistChange() {
  window.dispatchEvent(new CustomEvent('studio-playlists-changed', { detail: { playlists: state?.playlists ?? null } }));
}

function jsonBody(method, data) {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) };
}

async function mutate(path, options) {
  if (busy) return;
  const focusKey = document.activeElement?.dataset.playlistAction;
  busy = true;
  feedback.textContent = '';
  renderPlaylists();
  try {
    const result = await transmitRequest(path, options);
    feedback.textContent = result.message;
    await loadPlaylists();
    refreshStatus();
    return true;
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    busy = false;
    renderPlaylists();
    if (focusKey && document.activeElement === document.body) restorePlaylistFocus(focusKey);
  }
}

function rememberSwitch(request) {
  requestedSwitch = request;
  try {
    if (request) sessionStorage.setItem(switchStorage, JSON.stringify(request));
    else sessionStorage.removeItem(switchStorage);
  } catch {}
}

function showSwitch(message, ready) {
  switchStatus.textContent = message;
  switchStatus.hidden = !message;
  switchReady = ready;
  renderPlaylists();
}

async function checkSwitch(submit = false) {
  if (document.documentElement.dataset.studioRole === 'viewer') return;
  if (!submit && (document.hidden || location.hash !== '#playlist')) return;
  const version = ++switchVersion;
  clearTimeout(switchTimer);
  const request = requestedSwitch;
  try {
    const { operation } = submit
      ? await transmitRequest(switchPath, jsonBody('POST', request))
      : await transmitRequest(request ? switchPath + '?id=' + encodeURIComponent(request.operationId) : switchPath);
    if (version !== switchVersion) return;
    const finished = operation && operation.state !== 'pending';
    if (finished && request) rememberSwitch(null);
    const changed = lastSwitch?.id !== operation?.id || lastSwitch?.state !== operation?.state;
    lastSwitch = operation;
    showSwitch(operation?.message ?? '', operation?.state !== 'pending');
    if (operation?.state === 'pending' || operation?.state === 'unconfirmed') {
      switchTimer = setTimeout(checkSwitch, operation.state === 'pending' ? 1200 : 6000);
    }
    if (finished && changed) {
      void loadPlaylists();
      refreshStatus();
    }
  } catch (error) {
    if (version !== switchVersion) return;
    if (request && !submit && error.status === 404) {
      // A lost POST can still arrive. An explicit retry uses the same ID and predecessor.
      lastSwitch = request.previousId ? { id: request.previousId } : null;
      showSwitch('No receipt yet. Choose the selection again to retry this switch.', true);
      switchTimer = setTimeout(checkSwitch, 6000);
    } else if (submit && [400, 409].includes(error.status)) {
      rememberSwitch(null);
      feedback.textContent = error.message;
      void checkSwitch();
    } else {
      showSwitch('Checking the switch with the station…', false);
      switchTimer = setTimeout(checkSwitch, 2000);
    }
  }
}

async function activate(playlistId) {
  if (busy || submittingSwitch || !switchReady) return;
  if (!requestedSwitch || requestedSwitch.playlistId !== playlistId) {
    rememberSwitch({ operationId: crypto.randomUUID(), playlistId, previousId: lastSwitch?.id ?? null });
  }
  feedback.textContent = '';
  showSwitch('Requesting the playlist switch…', false);
  submittingSwitch = true;
  try { await checkSwitch(true); } finally { submittingSwitch = false; }
}

async function removePlaylist(playlist) {
  if (!await confirmOperation('Remove playlist?', `“${playlist.name}” will be removed. Its audio files stay in the music library.`, 'Remove playlist')) return;
  const removed = await mutate(`playlists/${encodeURIComponent(playlist.id)}`, { method: 'DELETE' });
  if (removed) notifyPlaylistChange();
}

function showEditorError(message = '') {
  editorError.textContent = message;
  editorError.hidden = !message;
}

function draftRow(track, actions, position) {
  const row = document.createElement('li');
  row.className = 'playlist-pick-row';
  const title = document.createElement('span');
  title.title = track.name;
  title.textContent = track.available === false ? `${track.name} (missing)` : track.title || track.name;
  if (position) title.prepend(`${position}. `);
  const detail = [track.artist, track.album].filter(Boolean).join(' · ');
  if (detail) {
    const tags = document.createElement('small');
    tags.className = 'library-track-details';
    tags.textContent = detail;
    title.append(tags);
  }
  actions.forEach((button, index) => { button.dataset.trackAction = track.id + '-' + (position ? 'order' : 'pick') + '-' + index; });
  const tools = document.createElement('div');
  tools.className = 'playlist-pick-actions';
  tools.append(...actions);
  row.append(title, tools);
  return row;
}

function renderLibraryPicker() {
  const query = search.value.trim();
  const selected = new Set(draft.map((track) => track.id));
  const matches = findTracks(library, query);
  const rows = pickerPager.slice(matches).map((track, index) => {
    const add = iconButton('add', `Add ${track.title} (${track.name})`, () => {
      draft.push(track);
      orderPager.showIndex(draft.length - 1);
      renderEditor();
      const later = [...libraryList.querySelectorAll('button')].slice(index + 1);
      const nextPage = pickerNav.querySelector('button:last-child:not(:disabled)');
      (later.find((candidate) => !candidate.disabled) || nextPage || search).focus();
    });
    add.disabled = saving || selected.has(track.id) || draft.length >= maxTracks;
    return draftRow(track, [add]);
  });
  const message = loadingLibrary ? 'Loading tracks…' : query ? 'No matching tracks.' : 'Upload tracks in the music library first.';
  libraryList.replaceChildren(...(rows.length ? rows : [emptyRow(message)]));
}

function moveTrack(index, destination, focusIndex) {
  [draft[index], draft[destination]] = [draft[destination], draft[index]];
  orderPager.showIndex(destination);
  renderOrder();
  const controls = orderedList.children[destination - orderPager.offset].querySelectorAll('button');
  (controls[focusIndex].disabled ? controls[1 - focusIndex] : controls[focusIndex]).focus();
}

function renderOrder() {
  const rows = orderPager.slice(draft).map((track, pageIndex) => {
    const index = orderPager.offset + pageIndex;
    const up = iconButton('up', `Move ${track.title || track.name} up`, () => moveTrack(index, index - 1, 0));
    const down = iconButton('down', `Move ${track.title || track.name} down`, () => moveTrack(index, index + 1, 1));
    const remove = iconButton('remove', `Remove ${track.title || track.name} from playlist`, () => {
      draft.splice(index, 1);
      renderEditor();
      const nextIndex = Math.min(index, draft.length - 1) - orderPager.offset;
      const next = orderedList.children[nextIndex]?.querySelector('button:last-child');
      (next || search).focus();
    });
    up.disabled = saving || index === 0;
    down.disabled = saving || index === draft.length - 1;
    remove.disabled = saving;
    return draftRow(track, [up, down, remove], index + 1);
  });
  orderedList.start = orderPager.offset + 1;
  orderedList.replaceChildren(...(rows.length ? rows : [emptyRow('Add tracks to set the broadcast order.')]));
}

function renderEditor() {
  renderLibraryPicker();
  renderOrder();
  save.disabled = saving || !draft.length || Boolean(conflictingRevision);
  cancel.disabled = saving;
  save.textContent = saving ? 'Saving…' : 'Save playlist';
}

function openEditor(playlist) {
  if (busy) return;
  const opening = Symbol();
  editorRequest = opening;
  editingId = playlist?.id ?? null;
  editingRevision = playlist?.revision;
  conflictingRevision = undefined;
  conflict.hidden = true;
  draft = [...(playlist?.tracks ?? [])];
  library = [];
  loadingLibrary = true;
  editorTitle.textContent = playlist ? 'Edit playlist' : 'New playlist';
  form.elements.name.value = playlist?.name ?? '';
  search.value = '';
  pickerPager.reset();
  orderPager.reset();
  showEditorError();
  renderEditor();
  editor.showModal();
  void loadEditorTracks(opening);
}

async function loadEditorTracks(opening) {
  try {
    const result = await transmitRequest('library');
    if (editorRequest !== opening || !editor.open) return;
    library = result.tracks.map(displayTrack);
    const byId = new Map(library.map(track => [track.id, track]));
    draft = draft.map(track => byId.get(track.id) ?? track);
    loadingLibrary = false;
    const focusKey = document.activeElement?.dataset.trackAction;
    renderEditor();
    if (focusKey) {
      const replacement = [...editor.querySelectorAll('[data-track-action]')].find(b => b.dataset.trackAction === focusKey);
      (replacement ?? search).focus({ preventScroll: true });
    }
    if (result.metadataPending) metadataTimer = setTimeout(() => loadEditorTracks(opening), 2000);
  } catch (error) {
    if (editorRequest !== opening || !editor.open) return;
    loadingLibrary = false;
    showEditorError(error.message);
    renderLibraryPicker();
  }
}

editor.addEventListener('close', () => {
  editorRequest = undefined;
  clearTimeout(metadataTimer);
});
editor.addEventListener('cancel', (event) => {
  if (saving) event.preventDefault();
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (saving || !draft.length) return;
  const name = form.elements.name.value.trim();
  if (!name) {
    showEditorError('Enter a playlist name.');
    return;
  }

  saving = true;
  showEditorError();
  renderEditor();
  try {
    const path = editingId ? `playlists/${encodeURIComponent(editingId)}` : 'playlists';
    const result = await transmitRequest(path, jsonBody(editingId ? 'PUT' : 'POST',
      { name, revision: editingRevision, trackIds: draft.map(track => track.id) }));
    editor.close();
    feedback.textContent = result.message;
    await loadPlaylists();
    notifyPlaylistChange();
  } catch (error) {
    showEditorError(error.message);
    if (editingId && error.status === 409) {
      await loadPlaylists();
      const latest = state?.playlists.find(playlist => playlist.id === editingId);
      if (latest?.tracks && latest.revision !== editingRevision) {
        conflictingRevision = latest.revision;
        savedVersion.textContent = `Saved version · ${latest.name} · ${latest.tracks.map(track => track.name).join(' → ') || 'No tracks'}. Your draft is still in the editor.`;
        conflict.hidden = false;
      }
    }
  } finally {
    saving = false;
    if (editor.open) renderEditor();
  }
});

newButton.addEventListener('click', () => openEditor());
review.addEventListener('click', () => {
  editingRevision = conflictingRevision;
  conflictingRevision = undefined;
  conflict.hidden = true;
  showEditorError();
  renderEditor();
  form.elements.name.focus();
});
cancel.addEventListener('click', () => editor.close());
search.addEventListener('input', () => {
  pickerPager.reset();
  renderLibraryPicker();
});
libraryButton.addEventListener('click', () => activate(null));
repeat.addEventListener('change', () => mutate('playlists/repeat', jsonBody('POST', { enabled: repeat.checked })));
window.addEventListener('studio-library-changed', () => { if (!busy) loadPlaylists(); });
async function refreshVisible() {
  if (location.hash !== '#playlist' || document.hidden || busy || saving || refreshing) return;
  if (!submittingSwitch) void checkSwitch();
  refreshing = true;
  try { await loadPlaylists(); } finally { refreshing = false; }
}
window.addEventListener('hashchange', refreshVisible);
window.addEventListener('focus', refreshVisible);
document.addEventListener('visibilitychange', refreshVisible);
setInterval(refreshVisible, 30000);
void refreshVisible();
