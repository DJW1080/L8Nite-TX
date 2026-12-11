import { formatUptime } from './radio-clock.js';
import { transmitRequest } from './transmit-api.js';
import { createPager } from './pagination.js';
import { renderAudience } from './audience.js?v=known-counts';

const rate = document.querySelector('[data-telemetry-rate]');
const total = document.querySelector('[data-telemetry-total]');
const sample = document.querySelector('[data-telemetry-sample]');
const sampleTime = document.querySelector('[data-telemetry-sampled-at]');
const feedback = document.querySelector('[data-telemetry-feedback]');
const scroll = document.querySelector('[data-telemetry-scroll]');
const list = document.querySelector('[data-telemetry-list]');
const pager = createPager(document.querySelector('[data-telemetry-pager]'), renderConnectionPage, 5);

const interval = 5000;
const unknown = '—';
const rateUnits = ['bps', 'kbps', 'Mbps', 'Gbps', 'Tbps', 'Pbps', 'Ebps'];
const byteUnits = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB'];
const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
let previousConnections;
let connections = [];

function measurement(value) {
  return Number.isFinite(value) && value >= 0;
}

function quantity(value, units) {
  if (!measurement(value)) return unknown;
  if (value > 0 && value < 1) return `<1 ${units[0]}`;

  let index = 0;
  while (value >= 1000 && index < units.length - 1) {
    value /= 1000;
    index += 1;
  }
  return `${decimal.format(value)} ${units[index]}`;
}

function setText(target, value) {
  if (target.textContent !== value) target.textContent = value;
}

function renderSample(sampledAt) {
  const date = typeof sampledAt === 'string' ? new Date(sampledAt) : null;
  sample.hidden = !date || !Number.isFinite(date.getTime());
  if (sample.hidden) return;

  sampleTime.dateTime = date.toISOString();
  sampleTime.title = date.toLocaleString();
  setText(sampleTime, timeFormat.format(date));
}

function connectionField(label, content, className) {
  const field = document.createElement('div');
  const term = document.createElement('dt');
  const value = document.createElement('dd');
  term.textContent = label;
  value.textContent = content;
  if (className) value.className = className;
  field.append(term, value);
  return field;
}

function connectionRow({ id, client, age, sent }) {
  const row = document.createElement('li');
  row.className = 'telemetry-connection';
  const details = document.createElement('dl');
  details.append(
    connectionField('Connection ID', id),
    connectionField('Client', client, 'telemetry-client'),
    connectionField('Connected for', age),
  );
  if (sent !== null) details.append(connectionField('Sent', sent));
  row.append(details);
  return row;
}

function renderConnections(listeners, emptyMessage) {
  connections = Array.isArray(listeners) ? listeners.flatMap((entry) => {
    if (typeof entry?.id !== 'string' || !entry.id) return [];
    return [{
      id: entry.id,
      client: typeof entry.userAgent === 'string' && entry.userAgent.trim() ? entry.userAgent.trim() : unknown,
      age: measurement(entry.connectedSeconds) ? formatUptime(entry.connectedSeconds) : unknown,
      sent: measurement(entry.bytesSent) ? quantity(entry.bytesSent, byteUnits) : null,
    }];
  }) : [];

  scroll.hidden = !connections.length;
  setText(feedback, emptyMessage);
  renderConnectionPage();
}

function renderConnectionPage() {
  const visible = pager.slice(connections);
  const snapshot = JSON.stringify(visible);
  if (snapshot === previousConnections) return;

  previousConnections = snapshot;
  list.toggleAttribute('data-bytes-sent', visible.some((entry) => entry.sent !== null));
  list.replaceChildren(...visible.map(connectionRow));
}

function renderTelemetry(data, failure) {
  renderAudience(data?.audience, data?.state === 'preview');
  const preview = data?.state === 'preview';
  const live = data?.state === 'live' || preview;
  const offAir = data?.state === 'off-air';
  const hasTotal = live && measurement(data.totalBytes);
  let rateText = unknown;
  if (live && measurement(data.bytesPerSecond)) rateText = quantity(data.bytesPerSecond * 8, rateUnits);
  else if (hasTotal) rateText = 'Sampling…';
  setText(rate, rateText);
  setText(total, hasTotal ? quantity(data.totalBytes, byteUnits) : unknown);
  renderSample(data?.sampledAt);

  const connections = (data?.syncListeners ?? []).map(row => ({ ...row, id: 'Live ' + row.id }));
  let message = '';
  if (failure) message = failure;
  else if (!live && !offAir) message = 'Station status unavailable.';
  else if (!connections.length && data?.syncComplete !== false) message = offAir ? 'The broadcast is off air.' : 'No active listeners.';
  if (data?.audience?.unattributed) message += ' Audio was delivered without a listener ID.';
  if (data?.audience?.trackingFull) message += ' Listener tracking reached capacity.';
  if (data?.audience?.healthCheck) message += ' A station feed check ran recently.';
  const monitors = (data?.studioMonitors ?? []).map(row => ({ ...row, id: 'Studio monitor ' + row.id }));
  renderConnections([...connections, ...monitors], message.trim());
}

async function refreshTelemetry() {
  try {
    renderTelemetry(await transmitRequest('telemetry'));
  } catch {
    renderTelemetry(null, 'Could not load stream traffic. Retrying…');
  } finally {
    setTimeout(refreshTelemetry, interval);
  }
}

refreshTelemetry();
