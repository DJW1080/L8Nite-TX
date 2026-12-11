function browserId() {
  const key = 'l8nite-visitor-id';
  let id = localStorage.getItem(key);
  if (!/^[a-f0-9]{32}$/.test(id ?? '')) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(key, id);
  }
  return id;
}

export async function recordPageOpen() {
  try {
    const id = navigator.locks ? await navigator.locks.request('l8nite-visitor-id', browserId) : browserId();
    await fetch(new URL('../radio-visit', import.meta.url), {
      method: 'POST', headers: { 'X-L8Nite-Visitor': id }, credentials: 'omit', keepalive: true,
    });
  } catch { /* Playback also works when persistent browser storage is unavailable. */ }
}
