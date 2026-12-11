const menu = document.querySelector('.studio-nav');

if (menu) {
  const clock = document.querySelector('[data-console-clock]');
  if (clock) {
    const updateClock = () => {
      const now = new Date().toISOString();
      clock.dateTime = now;
      clock.textContent = now.slice(11, 19);
    };
    updateClock();
    clock.parentElement.hidden = false;
    setInterval(updateClock, 1000);
  }
  const links = Array.from(menu.querySelectorAll('a'));
  const defaultPage = menu.querySelector('[aria-current="page"]');

  function showPage(moveFocus) {
    const current = links.find(link => link.hash === location.hash) ?? defaultPage;
    for (const link of links) {
      const page = document.getElementById(link.getAttribute('aria-controls'));
      page.hidden = link !== current;
      if (page.hidden) {
        link.removeAttribute('aria-current');
      } else {
        link.setAttribute('aria-current', 'page');
        document.title = link.textContent + ' · L8Nite RX';
        if (moveFocus) page.querySelector('h1').focus({ preventScroll: true });
      }
    }
  }

  showPage(false);
  window.addEventListener('hashchange', () => showPage(true));
} else {
  // Carry a bookmarked studio page through the sign-in redirect.
  const signIn = document.querySelector('.sign-in-form');
  if (signIn && location.hash) signIn.action += location.hash;
}
