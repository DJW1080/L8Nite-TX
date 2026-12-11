const floorDb = -72;
// Per-band display thresholds in dBFS. Red shows musical accents below clipping.
const thresholds = [-71, -64, -57, -50, -43, -36, -30, -24,
  -20, -17, -14, -12, -8, -4];
const rowHeight = 5;
const plotHeight = thresholds.length * rowHeight;
const heights = Array.from({ length: 1 - floorDb }, (_, i) =>
  rowHeight * thresholds.filter(db => db <= floorDb + i).length);
export const spectrumFrameMs = 1000 / 30;

function draw(path, levels) {
  const bars = levels.map((db, i) => {
    const height = heights[Math.round(Math.min(0, db)) - floorDb];
    return height ? 'M' + (i * 10 + 1) + ' ' + plotHeight + 'v-' + height + 'h8v' + height + 'z' : '';
  });
  path.setAttribute('d', bars.join(''));
}

export function createSpectrumDisplay(figure) {
  const paths = [...figure.querySelectorAll('[data-spectrum-bars]')];
  let describedAt = -Infinity;
  return {
    clear() {
      for (const path of paths) {
        path.removeAttribute('d');
        path.closest('svg').querySelector('desc').textContent = '';
      }
      describedAt = -Infinity;
    },
    draw(frame, now) {
      frame.forEach((levels, channel) => {
        const path = paths[channel];
        draw(path, levels);
        if (now - describedAt >= 1000) {
          const peak = Math.max(...levels);
          const hz = Math.round(32 * 2 ** ((levels.indexOf(peak) + 0.5) / 4));
          path.closest('svg').querySelector('desc').textContent = peak <= floorDb ? 'Below −72 dBFS.'
            : 'Strongest band around ' + hz + ' Hz at ' + peak + ' dBFS.';
        }
      });
      if (now - describedAt >= 1000) describedAt = now;
    },
  };
}
