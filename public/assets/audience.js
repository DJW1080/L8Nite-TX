const field = name => document.querySelector('[data-audience-' + name + ']');
const currentCounts = document.querySelectorAll('[data-audience-current]');
const range = document.querySelector('[data-chart-hours]');
const counts = new Intl.NumberFormat();
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const hour = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
let snapshot;
let chartSignature;

function number(value) {
  return Number.isFinite(value) ? counts.format(value) : '—';
}

function date(value, format) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? format.format(ms) : '';
}

function svgElement(name, attrs, label) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (label !== undefined) node.textContent = label;
  return node;
}

function plot(container, series, key, minutes) {
  const known = series.filter(point => Number.isFinite(point[key]));
  if (!known.length) {
    const empty = document.createElement('p');
    empty.className = 'chart-empty';
    empty.textContent = 'No measurements for this period.';
    container.replaceChildren(empty);
    return;
  }
  const peak = Math.max(...known.map(point => point[key]));
  const max = Math.max(1, peak);
  const boundedPeak = key === 'peak' && known.some(point => point.peakIsLowerBound);
  const chart = svgElement('svg', { viewBox: '0 0 420 155', role: 'img',
    'aria-label': container.parentElement.querySelector('figcaption').textContent + '. Highest observed ' + (boundedPeak ? 'at least ' : '') + peak +
      ' at ' + date(known.find(point => point[key] === peak).at, dateTime) });
  const left = 39, right = 410, top = 12, bottom = 124;
  const x = index => left + (right - left) * index / Math.max(1, series.length - 1);
  const y = value => bottom - value / max * (bottom - top);
  for (const tick of new Set([0, Math.round(max / 2), max])) {
    chart.append(svgElement('line', { x1: left, y1: y(tick), x2: right, y2: y(tick), class: 'chart-gridline' }),
      svgElement('text', { x: left - 6, y: y(tick) + 4, 'text-anchor': 'end' }, number(tick)));
  }
  let path = '', previous = false;
  const dots = [];
  for (const [index, point] of series.entries()) {
    const value = point[key];
    if (!Number.isFinite(value)) { previous = false; continue; }
    const coord = x(index);
    path += (previous ? ' L ' : ' M ') + coord + ' ' + y(value);
    previous = true;
    const dot = svgElement('circle', { cx: coord, cy: y(value), r: series.length > 90 ? 1.8 : 3 });
    const lowerBound = key === 'peak' && point.peakIsLowerBound;
    if (lowerBound) dot.setAttribute('r', 3.5);
    dot.append(svgElement('title', {}, date(point.at, dateTime) + ' · ' + (lowerBound ? 'at least ' : '') + number(value) + ' in ' + minutes + ' min'));
    dots.push(dot);
  }
  chart.append(svgElement('path', { d: path, class: 'chart-line' }), ...dots);
  for (const [index, anchor] of [[0, 'start'], [Math.floor(series.length / 2), 'middle'], [series.length - 1, 'end']]) {
    chart.append(svgElement('text', { x: x(index), y: 148, 'text-anchor': anchor }, date(series[index].at, hour)));
  }
  container.replaceChildren(chart);
}

function charts() {
  const minutes = snapshot?.bucketMinutes || 5;
  const series = (snapshot?.series || []).slice(-Math.ceil(Number(range.value) * 60 / minutes));
  const sig = JSON.stringify([range.value, minutes, series]);
  if (chartSignature === sig) return;
  chartSignature = sig;
  for (const chart of document.querySelectorAll('[data-audience-chart]')) plot(chart, series, chart.dataset.audienceChart, minutes);
  field('chart-note').textContent = minutes + '-minute intervals · Local time · Gaps indicate missing measurements.' +
    (series.some(p => p.peakIsLowerBound) ? ' Larger dots show minimum observed peaks.' : '');
}

export function renderAudience(data, preview = false) {
  snapshot = data;
  for (const element of currentCounts) {
    const partial = data?.current == null && Number.isFinite(data?.knownCurrent) &&
      (data.knownCurrent > 0 || data.unattributed || data.trackingFull);
    element.textContent = partial ? '≥ ' + number(data.knownCurrent) : number(data?.current);
    element.title = partial ? 'Minimum confirmed listeners' : data?.current == null ? 'Current listener count unavailable' :
      (preview ? 'Live listeners on this preview' : 'Live listeners');
  }
  field('total').textContent = number(data?.totalSessions);
  field('since').textContent = data?.since ? 'Since ' + date(data.since, dateTime) : 'Awaiting first sample';
  field('peak').textContent = (data?.peakIsLowerBound && data?.peak != null ? '≥ ' : '') + number(data?.peak);
  field('when').textContent = date(data?.peakAt, dateTime);
  field('detail').textContent = (preview ? 'Local preview listeners. ' : '') + 'Totals count observed listening sessions. Repeat visits can count again.' +
    (data?.current == null ? ' A complete current count is unavailable.' : '') +
    (data?.unattributed ? ' Some audio delivery has no listener ID.' : '') +
    (data?.trackingFull ? ' Listener tracking reached its capacity.' : '') +
    (data?.peakIsLowerBound ? ' Peak is a lower bound because some measurements were incomplete.' : '') +
    (data?.healthCheck ? ' A station feed check ran recently.' : '') +
    (data?.storageAvailable === false ? ' History storage is unavailable.' : '');
  charts();
}
range.addEventListener('change', charts);
