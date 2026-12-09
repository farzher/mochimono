import { defaultFileSort, defaultFileType } from './search-query.js';

const homeButton = document.querySelector('#homeButton');
const headerBrand = document.querySelector('.topbar .app-brand');
const search = document.querySelector('#search');
const source = document.querySelector('#source');
const collection = document.querySelector('#collectionFilter');
const locationFilter = document.querySelector('#locationFilter');
const protectionFilter = document.querySelector('#protectionFilter');
const type = document.querySelector('#typeFilter');
const sort = document.querySelector('#sort');
const views = document.querySelector('#views');

function dispatch(control, typeName = 'change') {
  control?.dispatchEvent(new Event(typeName, { bubbles:true }));
}

function cleanHomeUrl() {
  const url = new URL(location.href);
  for (const key of ['collection', 'source', 'path', 'folder', 'inFolder', 'view', 'file', 'q', 'origin', 'type', 'sort', 'where', 'protection']) {
    url.searchParams.delete(key);
  }
  if (views.querySelector('[data-view="list"].active')) url.searchParams.set('view', 'list');
  return url;
}

function showLibraryHome(historyMode = 'push') {
  const cleanUrl = cleanHomeUrl();

  if (historyMode === 'push' && cleanUrl.href !== location.href) {
    history.pushState(history.state, '', location.href);
  }
  if (cleanUrl.href !== location.href) history.replaceState(history.state, '', cleanUrl);

  window.mochimonoLibrary.resetHome(() => {
    window.mochimonoExactFolder?.sync();
    window.mochimonoSourceFolder?.clear();
    window.mochimonoTags?.setFilter('');

    // Keep the controls' normal side effects, but publish the grid only once.
    search.value = collection.value = locationFilter.value = protectionFilter.value = source.value = '';
    sort.value = defaultFileSort(document.documentElement.classList.contains('client-library'));
    dispatch(search, 'input');
    for (const control of [collection, locationFilter, protectionFilter, source, sort]) dispatch(control);
    type.value = defaultFileType(cleanUrl.searchParams.get('view'));
    dispatch(type);
  });

  // Event handlers above also maintain URL state. Make the home URL canonical
  // after they finish their synchronous reset work.
  const finalUrl = cleanHomeUrl();
  if (finalUrl.href !== location.href) history.replaceState(history.state, '', finalUrl);

  window.dispatchEvent(new CustomEvent('mochimono:home'));
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
}

window.mochimonoHome = showLibraryHome;
homeButton?.addEventListener('click', () => showLibraryHome('push'));

if (headerBrand) {
  headerBrand.tabIndex = 0;
  headerBrand.setAttribute('role', 'button');
  headerBrand.title = 'Library';
  headerBrand.addEventListener('click', () => showLibraryHome('push'));
  headerBrand.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.code !== 'Space') return;
    event.preventDefault();
    showLibraryHome('push');
  });
}
