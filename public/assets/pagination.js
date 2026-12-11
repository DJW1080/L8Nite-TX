export function createPager(container, onChange, pageSize = 10) {
  let page = 0;
  let itemCount = 0;
  const previous = document.createElement('button');
  const next = document.createElement('button');
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  previous.type = next.type = 'button';
  previous.className = next.className = 'button secondary';
  previous.textContent = 'Previous';
  next.textContent = 'Next';
  container.append(previous, status, next);

  function turnPage(step, clicked, other) {
    page += step;
    setTotal(itemCount);
    onChange();
    if (clicked.disabled && !other.disabled) other.focus({ preventScroll: true });
  }
  previous.addEventListener('click', () => turnPage(-1, previous, next));
  next.addEventListener('click', () => turnPage(1, next, previous));

  function setTotal(total) {
    itemCount = total;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    page = Math.min(page, pages - 1);
    container.hidden = pages === 1;
    previous.disabled = page === 0;
    next.disabled = page === pages - 1;
    const label = `Page ${page + 1} of ${pages}`;
    if (status.textContent !== label) status.textContent = label;
  }

  return {
    get offset() { return page * pageSize; },
    reset() { page = 0; },
    showIndex(index) { page = Math.max(0, Math.floor(index / pageSize)); },
    setTotal,
    slice(items) {
      setTotal(items.length);
      return items.slice(page * pageSize, (page + 1) * pageSize);
    },
  };
}
