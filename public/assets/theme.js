// Apply the saved palette before the player or studio is painted.
(() => {
  const key = 'l8nite-tx-theme';
  const themes = new Map([
    ['dark', 'Cyan'],
    ['ultraviolet', 'Ultraviolet'],
    ['amber', 'Amber Terminal'],
    ['phosphor', 'Phosphor'],
    ['neon', 'Neon After Dark'],
    ['light', 'Daylight'],
    ['classic', 'Classic']
  ]);
  const bonusThemes = new Map([
    ['l8nite', 'L8Nite'],
    ['tech', 'Tech'],
    ['sea-glass', 'Sea Glass']
  ]);
  const root = document.documentElement;
  const chromeColor = document.querySelector('meta[name="theme-color"]');
  let picker;
  let options;
  let loginTheme;
  let unlocked;
  let available;

  function refreshChoices() {
    let hasUnlock = false;
    try { hasUnlock = document.cookie.split(';').some(cookie => cookie.trim() === 'l8nite-bonus-themes=1'); } catch {}
    if (hasUnlock === unlocked) return;
    unlocked = hasUnlock;
    available = unlocked ? new Map([...themes, ...bonusThemes]) : themes;
    if (options) renderChoices();
  }

  function apply(value) {
    const theme = available.has(value) ? value : (root.dataset.defaultTheme || 'dark');
    root.dataset.theme = theme;
    if (loginTheme) loginTheme.value = theme;
    chromeColor.content = getComputedStyle(root).getPropertyValue('--page').trim();
    if (!picker) return;
    picker.querySelector(`input[value="${theme}"]`).checked = true;
    const summary = picker.querySelector('summary');
    summary.title = 'Colour theme · ' + available.get(theme);
    summary.setAttribute('aria-label', summary.title);
  }

  function renderChoices() {
    const legend = document.createElement('legend');
    legend.textContent = 'Colour theme';
    options.replaceChildren(legend);

    for (const [value, name] of available) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'station-theme';
      input.value = value;
      const swatches = document.createElement('span');
      swatches.className = 'theme-swatches';
      swatches.dataset.theme = value;
      swatches.setAttribute('aria-hidden', 'true');
      label.append(swatches, name, input);
      options.append(label);
    }
  }

  function restore() {
    refreshChoices();
    let value = root.dataset.theme;
    try { value = localStorage.getItem(key); } catch {}
    apply(value);
  }

  restore();
  document.addEventListener('DOMContentLoaded', () => {
    loginTheme = document.querySelector('.sign-in-form input[name="theme"]');
    picker = document.querySelector('.theme-picker');
    if (!picker) return;
    options = document.createElement('fieldset');
    renderChoices();
    picker.append(options);
    apply(root.dataset.theme);
    picker.hidden = false;
    options.addEventListener('change', event => {
      apply(event.target.value);
      try { localStorage.setItem(key, root.dataset.theme); } catch {}
    });
    document.addEventListener('click', event => {
      if (!picker.contains(event.target)) picker.open = false;
    });
    picker.addEventListener('focusout', event => {
      if (event.relatedTarget && !picker.contains(event.relatedTarget)) picker.open = false;
    });
    picker.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !picker.open) return;
      event.preventDefault();
      picker.open = false;
      picker.querySelector('summary').focus();
    });
  });

  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) restore();
  });
  window.addEventListener('pageshow', restore);
  window.addEventListener('focus', restore);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) restore(); });
})();
