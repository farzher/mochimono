import { focusFolderLocation, renderFolderCards, renderFolderTrail } from './folder-browser.js';
import { localHostedFolders } from './hosted-mirror.js';

const app = document.querySelector('#app');
let pending;
let currentKey;

export function openHostedFolder(source = '', path = '') {
  const url = new URL(location.href);
  url.searchParams.delete('file');
  if (source) url.searchParams.set('source', source); else url.searchParams.delete('source');
  if (path) url.searchParams.set('path', path); else url.searchParams.delete('path');
  if (url.href === location.href) return;
  const moveFocus = document.querySelector('#browseFolders').contains(document.activeElement);
  history.pushState({ ...history.state, mochimonoViewer:false }, '', url);
  void refresh();
  if (moveFocus) focusFolderLocation();
  void window.mochimonoLibrary.refresh({ force:false });
}

async function refresh(force = false) {
  if (app.hidden) return;
  const url = new URLSearchParams(location.search);
  const source = url.get('source') || '';
  const path = source ? url.get('path') || '' : '';
  const key = JSON.stringify([source, path]);
  if (!force && currentKey === key) return;
  const changed = currentKey !== key;
  currentKey = key;
  pending?.abort();
  const { signal } = pending = new AbortController();
  const crumbs = [source, ...path.split('/').filter(Boolean)];
  renderFolderTrail(source ? crumbs.map((name, index) => ({
    name, open:index === crumbs.length - 1 ? null : () => openHostedFolder(source, crumbs.slice(1, index + 1).join('/'))
  })) : []);
  if (changed) renderFolderCards([], 'Loading folders…');
  try {
    let entries;
    if (source) {
      let names = await localHostedFolders(source, path, signal);
      if (!names) {
        const params = new URLSearchParams({ folder:source, path });
        const response = await fetch(`/api/browse/folders?${params}`, { signal });
        if (!response.ok) throw new Error('Folder listing unavailable');
        names = (await response.json()).folders.map(({ name }) => name);
      }
      entries = names.map(name => ({ key:name, name, open:() => openHostedFolder(source, path ? `${path}/${name}` : name) }));
    } else {
      const sources = await window.mochimonoLibrary.readHostedSources();
      entries = sources.map(({ sourceName: name }) => ({ key:name, name, open:() => openHostedFolder(name) }));
    }
    if (!signal.aborted) renderFolderCards(entries);
  } catch {
    if (!signal.aborted) renderFolderCards([], 'Couldn’t load folders.', () => void refresh(true));
  }
}

if (!document.documentElement.classList.contains('client-library')) {
  addEventListener('mochimono:hosted-open', () => refresh());
  addEventListener('popstate', () => refresh());
  addEventListener('mochimono:home', () => refresh());
  addEventListener('mochimono:hosted-mirror', () => refresh(true));
  void refresh();
}
