const CLIENT = document.documentElement.classList.contains('client-library');
const search = document.querySelector('#search');
const fileCount = document.querySelector('#fileCount');
const mediaSizes = document.querySelector('#mediaSizeControl');
const views = document.querySelector('#views');
const filterMenu = document.querySelector('.library-filter-menu');
const sizeMenu = document.querySelector('.library-size-menu');

const controls = [
  document.querySelector('#source'),
  document.querySelector('#collectionFilter'),
  document.querySelector('#locationFilter'),
  document.querySelector('#protectionFilter'),
  document.querySelector('#typeFilter'),
  document.querySelector('#tagFilter'),
  document.querySelector('#sort')
].filter(Boolean);

function activeCount() {
  let count = 0;
  const gridView = (views?.querySelector('[data-view].active')?.dataset.view || 'grid') === 'grid';
  for (const control of controls) {
    if (control.hidden || (CLIENT && control.id === 'source')) continue;
    if (control.id === 'sort') {
      if (control.value && control.value !== 'date-desc') count++;
    } else if (control.id === 'typeFilter') {
      if (control.value && (CLIENT || !(gridView && control.value === 'media'))) count++;
    } else if (control.value) count++;
  }
  return count;
}

function sync() {
  if (!filterMenu || !search) return;
  for (const control of controls) control.closest('label').hidden = control.hidden;
  const count = activeCount();
  const badge = filterMenu.querySelector('.library-filter-count');
  badge.hidden = count === 0;
  badge.textContent = count ? String(count) : '';
  filterMenu.querySelector('summary').title = count ? `Filters · ${count} active` : 'Filters';
  const searching = Boolean(search.value.trim());
  if (fileCount) fileCount.hidden = !searching && !count && !new URL(location.href).searchParams.has('folder') && !document.querySelector('.agent-origin')?.value;
}

for (const control of controls) control.addEventListener('change', sync);
search?.addEventListener('input', sync);
window.addEventListener('mochimono:filters-changed', sync);
window.addEventListener('popstate', sync);

mediaSizes?.addEventListener('click', event => {
  if (event.target.closest('[data-media-size]') && sizeMenu) sizeMenu.open = false;
});
views?.addEventListener('click', event => {
  if (!event.target.closest('[data-view]') || !sizeMenu.open) return;
  sizeMenu.open = false;
  sizeMenu.querySelector('summary').focus();
});
window.addEventListener('mochimono:view-changed', sync);

const menus = [filterMenu, sizeMenu].filter(Boolean);
for (const menu of menus) {
  menu.addEventListener('toggle', () => {
    if (!menu.open) return;
    for (const other of menus) if (other !== menu) other.open = false;
  });
}

function closePopovers() {
  for (const item of document.querySelectorAll('.library-filter-menu[open],.library-size-menu[open],.library-view-menu[open],.viewer-related[open]')) item.open = false;
}

document.addEventListener('pointerdown', event => {
  for (const menu of menus) if (menu.open && !menu.contains(event.target)) menu.open = false;
}, true);

document.addEventListener('keydown', event => {
  if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey &&
      !event.target.closest('input,textarea,select,[contenteditable="true"]') &&
      !document.querySelector('dialog[open],.viewer:not([hidden])')) {
    event.preventDefault();
    search?.focus();
    return;
  }
  if (event.key !== 'Escape') return;
  if (event.target === search) {
    event.preventDefault();
    event.stopImmediatePropagation();
    closePopovers();
    search.blur();
    return;
  }
  const open = menus.find(menu => menu.open);
  if (!open) return;
  open.open = false;
  open.querySelector('summary')?.focus();
}, true);

window.addEventListener('blur', closePopovers);
window.addEventListener('message', event => {
  if (event.data?.type === 'mochimono-close-popovers') closePopovers();
});

sync();