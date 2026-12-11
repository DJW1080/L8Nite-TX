import { checkSession, transmitEndpoint } from './transmit-api.js';

export function uploadTrack(file, mediaType, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    let idle, lastBytes = 0, abortReason;
    function watch(ms, message) {
      clearTimeout(idle);
      idle = setTimeout(() => { abortReason = message; request.abort(); }, ms);
    }
    const watchUpload = () => watch(60_000, 'Upload stalled for one minute.');
    request.open('POST', transmitEndpoint('library/upload'));
    request.timeout = 32 * 60_000;
    request.responseType = 'json';
    request.setRequestHeader('Content-Type', mediaType);
    request.setRequestHeader('X-Track-Name', encodeURIComponent(file.name));
    request.upload.addEventListener('progress', ({ loaded }) => {
      if (loaded > lastBytes) { lastBytes = loaded; watchUpload(); }
      onProgress(loaded);
    });
    request.upload.addEventListener('load', () => watch(120_000,
      'The file was sent. Check the library before retrying.'));
    request.addEventListener('load', () => {
      try {
        checkSession(request.status);
        if (request.status >= 200 && request.status < 300) resolve(request.response);
        else reject(new Error(request.response?.error || 'The station rejected the upload.'));
      } catch (error) { reject(error); }
    });
    request.addEventListener('error', () => reject(new Error('Connection lost. Check the library before retrying.')));
    request.addEventListener('timeout', () => reject(new Error('Upload deadline reached. Check the library before retrying.')));
    request.addEventListener('abort', () => reject(new Error(abortReason || 'Upload cancelled.')));
    request.addEventListener('loadend', () => clearTimeout(idle));
    request.send(file);
    watchUpload();
  });
}
