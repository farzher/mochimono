import { defaultFileType } from './search-query.js';

const CLIENT = document.documentElement.classList.contains('client-library');
const search = document.querySelector('#search');
const filterMenu = document.querySelector('.library-filter-menu');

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
  for (const control of controls) {
    if (control.hidden || (control.id === 'source' && (CLIENT || document.documentElement.dataset.exactFolder))) continue;
    if (control.id === 'sort') {
      if (control.value && control.value !== 'date-desc') count++;
    } else if (control.id === 'typeFilter') {
      const view = document.querySelector('#views [data-view].active')?.dataset.view;
      if (control.value !== defaultFileType(view)) count++;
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
}

for (const control of controls) control.addEventListener('change', sync);
search?.addEventListener('input', sync);
window.addEventListener('mochimono:filters-changed', sync);
window.addEventListener('mochimono:view-changed', sync);
window.addEventListener('popstate', sync);

function closePopovers() {
  for (const item of document.querySelectorAll('.library-filter-menu[open],.library-view-menu[open],.viewer-related[open]')) item.open = false;
}

document.addEventListener('pointerdown', event => {
  if (filterMenu.open && !filterMenu.contains(event.target)) filterMenu.open = false;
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
  if (!filterMenu.open) return;
  filterMenu.open = false;
  filterMenu.querySelector('summary').focus();
}, true);

window.addEventListener('blur', closePopovers);
window.addEventListener('message', event => {
  if (event.data?.type === 'mochimono-close-popovers') closePopovers();
});

sync();