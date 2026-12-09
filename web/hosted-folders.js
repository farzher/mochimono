import { renderFolderTrail } from './folder-browser.js';
import { localHostedFolders } from './hosted-mirror.js';

const panel = document.querySelector('#hostedFolders');
const list = panel.querySelector('div');
let pending;
let currentKey;

export function openHostedFolder(source = '', path = '') {
  const url = new URL(location.href);
  url.searchParams.delete('file');
  if (source) url.searchParams.set('source', source); else url.searchParams.delete('source');
  if (path) url.searchParams.set('path', path); else url.searchParams.delete('path');
  if (url.href === location.href) return;
  history.pushState({ ...history.state, mochimonoViewer:false }, '', url);
  refresh();
  void window.mochimonoLibrary.refresh({ force:false });
}

async function refresh(force = false) {
  const url = new URLSearchParams(location.search);
  const source = url.get('source') || '';
  const path = source ? url.get('path') || '' : '';
  const key = JSON.stringify([source, path, panel.open]);
  if (!force && currentKey === key) return;
  currentKey = key;
  pending?.abort();
  const request = pending = new AbortController();
  const crumbs = [source, ...path.split('/').filter(Boolean)];
  renderFolderTrail(source ? crumbs.map((name, index) => ({
    name, open:index === crumbs.length - 1 ? null : () => openHostedFolder(source, crumbs.slice(1, index + 1).join('/'))
  })) : []);
  if (!panel.open) return;
  const button = (label, click) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.onclick = click;
    return element;
  };
  list.textContent = 'Loading…';
  try {
    let entries;
    if (source) {
      let names = await localHostedFolders(source, path, request.signal);
      if (!names) {
        const params = new URLSearchParams({ folder:source, path });
        const response = await fetch(`/api/browse/folders?${params}`, { signal:request.signal });
        if (!response.ok) throw new Error('Folder listing unavailable');
        names = (await response.json()).folders.map(({ name }) => name);
      }
      entries = names.map(name => button(name, () => openHostedFolder(source, path ? `${path}/${name}` : name)));
    } else {
      const sources = await window.mochimonoLibrary.readHostedSources();
      entries = sources.map(({ sourceName }) => button(sourceName, () => openHostedFolder(sourceName)));
    }
    if (request.signal.aborted) return;
    list.replaceChildren(...(entries.length ? entries : ['No folders.']));
  } catch {
    if (!request.signal.aborted) list.replaceChildren('Couldn’t load folders. ', button('Retry', () => refresh(true)));
  }
}

if (!document.documentElement.classList.contains('client-library')) {
  panel.hidden = false;
  panel.addEventListener('toggle', () => refresh());
  addEventListener('popstate', () => refresh());
  addEventListener('mochimono:home', () => refresh());
  addEventListener('mochimono:hosted-mirror', () => { if (panel.open) refresh(true); });
  refresh();
}
