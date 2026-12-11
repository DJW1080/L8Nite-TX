import { createPager } from './pagination.js';
import { transmitRequest } from './transmit-api.js';

const list = document.querySelector('[data-visitor-list]');
const table = document.querySelector('[data-visitor-table]');
const total = document.querySelector('[data-visitor-total]');
const storage = document.querySelector('[data-visitor-storage]');
const feedback = document.querySelector('[data-visitor-feedback]');
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const size = 10;
const pager = createPager(document.querySelector('[data-visitor-pager]'), refresh, size);
let generation = 0;
let timer;

async function refresh() {
  clearTimeout(timer);
  const current = ++generation;
  if (document.documentElement.dataset.studioRole === 'viewer' || document.hidden || location.hash !== '#stats') return;
  try {
    const data = await transmitRequest('visitors?page=' + Math.floor(pager.offset / size));
    if (generation !== current) return;
    pager.showIndex(data.page * size);
    pager.setTotal(data.total);
    const opens = Number.isSafeInteger(data.totalOpens) ? ' · ' + data.totalOpens.toLocaleString() + ' total page opens' : '';
    total.textContent = data.total.toLocaleString() + (data.total === 1 ? ' browser' : ' browsers') + opens;
    if (storage) {
      storage.hidden = !(Number.isSafeInteger(data.databaseBytes) && data.budgetBytes > 0);
      if (!storage.hidden) {
        const mib = 1024 * 1024;
        storage.textContent = 'Visitor database uses ' + (data.databaseBytes / mib).toFixed(2) +
          ' MiB. Storage budget ' + (data.budgetBytes / mib).toFixed(0) + ' MiB.';
      }
    }
    const rows = data.rows.map(visitor => {
      const row = document.createElement('tr');
      for (const text of ['#' + visitor.id, visitor.browser, dates.format(visitor.firstSeen),
        dates.format(visitor.lastSeen), visitor.opens.toLocaleString()]) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      return row;
    });
    list.replaceChildren(...rows);
    table.hidden = !rows.length;
    feedback.textContent = rows.length ? '' : 'No station page visits recorded yet.';
  } catch {
    if (generation === current) {
      table.hidden = true;
      feedback.textContent = 'Could not load visitor records. Retrying…';
    }
  } finally {
    if (generation === current) timer = setTimeout(refresh, 15000);
  }
}

window.addEventListener('hashchange', refresh);
document.addEventListener('visibilitychange', refresh);
void refresh();
