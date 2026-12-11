// Change listener views without reloading the live audio connection.
const views = new Map([
  ['home', document.querySelector('#listen')],
  ['schedule', document.querySelector('#schedule')],
  ['recent', document.querySelector('#recent')],
  ['about', document.querySelector('#about')]
]);
const navLinks = document.querySelectorAll('.station-nav a');

function renderView(moveFocus) {
  if (location.hash === '#shows') history.replaceState(history.state, '', '#recent');
  const hash = location.hash.slice(1);
  const view = views.has(hash) ? hash : 'home';
  document.body.dataset.view = view;
  for (const [name, section] of views) {
    section.hidden = name !== view && !(view === 'home' && name === 'schedule');
  }
  for (const link of navLinks) {
    if (link.hash === '#' + view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (moveFocus) {
    const target = views.get(view);
    target.focus({ preventScroll: true });
    if (hash === 'listen') target.scrollIntoView();
    else window.scrollTo(0, 0);
  }
}

renderView(Boolean(location.hash));
window.addEventListener('hashchange', () => renderView(true));
