import { defaultFileSort, defaultFileType } from './search-query.js';

const defaultSort = defaultFileSort(document.documentElement.classList.contains('client-library'));

const search = document.querySelector('#search');
const source = document.querySelector('#source');
const type = document.querySelector('#typeFilter');
const sort = document.querySelector('#sort');
const where = document.querySelector('#locationFilter');
const protection = document.querySelector('#protectionFilter');

let restoring = false;
let searchEditing = false;

function historySignature(url = new URL(location.href)) {
  const copy = new URL(url);
  copy.searchParams.delete('file');
  copy.hash = '';
  copy.searchParams.sort();
  return `${copy.pathname}?${copy.searchParams}`;
}

let lastHistorySignature = historySignature();

function targetUrl() {
  const url = new URL(location.href);
  const query = String(search?.value || '').trim();
  const origin = String(source?.value || '');
  const kind = String(type?.value || '');
  const order = String(sort?.value || defaultSort);
  const whereMode = String(where?.value || '');
  const protectionMode = String(protection?.value || '');

  if (query) url.searchParams.set('q', query); else url.searchParams.delete('q');
  if (origin) url.searchParams.set('origin', origin); else url.searchParams.delete('origin');
  const typeParam = kind || 'all';
  if (kind !== defaultFileType(url.searchParams.get('view')) || url.searchParams.get('type') === typeParam) {
    url.searchParams.set('type', typeParam);
  } else url.searchParams.delete('type');

  if (order && order !== defaultSort) url.searchParams.set('sort', order); else url.searchParams.delete('sort');
  if (whereMode) url.searchParams.set('where', whereMode); else url.searchParams.delete('where');
  if (protectionMode) url.searchParams.set('protection', protectionMode); else url.searchParams.delete('protection');
  return url;
}

function commitControlChange(event) {
  if (restoring) return;
  const url = targetUrl();
  if (url.href === location.href) {
    lastHistorySignature = historySignature(url);
    return;
  }
  if (event?.isTrusted) history.pushState(history.state, '', location.href);
  history.replaceState(history.state, '', url);
  lastHistorySignature = historySignature(url);
}

for (const control of [source, type, sort, where, protection]) control?.addEventListener('change', commitControlChange);

search?.addEventListener('input', event => {
  if (restoring) return;
  const url = targetUrl();
  if (url.href === location.href) {
    lastHistorySignature = historySignature(url);
    return;
  }
  if (event.isTrusted && !searchEditing) {
    history.pushState(history.state, '', location.href);
    searchEditing = true;
  }
  history.replaceState(history.state, '', url);
  lastHistorySignature = historySignature(url);
});
search?.addEventListener('blur', () => { searchEditing = false; });
search?.addEventListener('keydown', event => { if (event.key === 'Enter') searchEditing = false; });

function dispatchIfChanged(control, value, typeName = 'change') {
  if (!control || control.value === value) return;
  control.value = value;
  control.dispatchEvent(new Event(typeName, { bubbles:true }));
}

function restoreSource(url = new URL(location.href)) {
  if (!source) return;
  const wantedOrigin = url.searchParams.get('origin') || '';
  if (wantedOrigin && !source.querySelector(`option[value="${CSS.escape(wantedOrigin)}"]`)) return;
  const wasRestoring = restoring;
  restoring = true;
  try { dispatchIfChanged(source, wantedOrigin); }
  finally {
    restoring = wasRestoring;
    lastHistorySignature = historySignature(url);
  }
}

function restoreFilters(preserveInitialOwnedSort = false) {
  const url = new URL(location.href);

  // Similar and Visual can be restored from local UI state before this module
  // installs. Preserve that initial choice and make the URL canonical instead
  // of interpreting an absent sort= parameter as the default sort.
  const initialSort = String(sort?.value || '');
  if (preserveInitialOwnedSort && !url.searchParams.has('sort') && ['similar','visual'].includes(initialSort)) {
    url.searchParams.set('sort', initialSort);
    history.replaceState(history.state, '', url);
  }

  restoring = true;
  try {
    dispatchIfChanged(search, url.searchParams.get('q') || '', 'input');
    restoreSource(url);

    const defaultType = defaultFileType(url.searchParams.get('view'));
    const typeParam = url.searchParams.get('type');
    const wantedType = typeParam === 'all' ? '' : typeParam || defaultType;
    const safeType = type?.querySelector(`option[value="${CSS.escape(wantedType)}"]`) ? wantedType : defaultType;
    dispatchIfChanged(type, safeType);

    const wantedSort = url.searchParams.get('sort') || defaultSort;
    const safeSort = sort?.querySelector(`option[value="${CSS.escape(wantedSort)}"]`) ? wantedSort : defaultSort;
    dispatchIfChanged(sort, safeSort);

    const wantedWhere = url.searchParams.get('where') || '';
    const safeWhere = where?.querySelector(`option[value="${CSS.escape(wantedWhere)}"]`) ? wantedWhere : '';
    dispatchIfChanged(where, safeWhere);

    const wantedProtection = url.searchParams.get('protection') || '';
    const safeProtection = protection?.querySelector(`option[value="${CSS.escape(wantedProtection)}"]`) ? wantedProtection : '';
    dispatchIfChanged(protection, safeProtection);
  } finally {
    restoring = false;
    searchEditing = false;
    lastHistorySignature = historySignature(url);
  }
}

window.addEventListener('popstate', () => {
  const nextSignature = historySignature();
  // Opening/closing the viewer only changes ?file=. It must never restore
  // Library controls, especially Sort, because the Library view did not change.
  if (nextSignature === lastHistorySignature) return;
  lastHistorySignature = nextSignature;
  queueMicrotask(() => restoreFilters(false));
});
// Import/source option lists are rebuilt when catalog data changes. That DOM
// mutation only needs to restore the source selection; restoring every control
// here can silently replace a user-selected sort such as Similar or Visual.
if (source) new MutationObserver(() => restoreSource()).observe(source, { childList:true, subtree:true });
queueMicrotask(() => restoreFilters(true));