function searchable(value) {
  return value.toLocaleLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}

export function displayTrack(track) {
  const { name, artist, album } = track;
  const title = track.title || name.replace(/\.[^.]+$/u, '') || name;
  return {
    ...track,
    title,
    searchable: searchable([title, artist, album, name].filter(Boolean).join(' ')),
    addedTime: Date.parse(track.addedAt ?? track.modifiedAt),
  };
}

export function findTracks(tracks, query) {
  const text = searchable(query).trim();
  if (!text) return tracks;
  const terms = text.split(/\s+/u);
  return tracks.filter(track => terms.every(term => track.searchable.includes(term)));
}
