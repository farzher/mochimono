import { cachedFolderContents, folderContents, sourceTreePath } from './exact-folder.js';
import { openLocalFolder } from './open-local-folder.js';
import { focusFolderLocation } from './folder-browser.js';

const pathKey = path => path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
const parts = path => path.split('/').filter(part => part && part !== '.' && part !== '..');
let activePath = '';
let relativePath = '';
let browserId = '';
let sources = [];
let listing = null;

const currentSource = () => sources.find(source => pathKey(source.root) === pathKey(activePath));

function ignore(relative) {
  const source = currentSource();
  return source ? () => ({ ...source, path:relative }) : null;
}

function trail() {
  const segments = parts(relativePath);
  const names = [activePath.split(/[\\/]/).filter(Boolean).at(-1) || activePath, ...segments];
  const local = !browserId && currentSource();
  return names.map((name, depth) => {
    const relative = segments.slice(0, depth).join('/');
    const target = relative ? `${activePath.replace(/[\\/]+$/, '')}${activePath.includes('\\') ? '\\' : '/'}${relative}` : activePath;
    const earlier = depth < segments.length;
    return { name, title:!earlier && local ? `Open in Explorer: ${target}` : target,
      ignore:ignore(relative), open:earlier ? () => navigate(relative) : local ? () => void openLocalFolder(target) : null };
  });
}

function commit(path = activePath, mode = 'push') {
  const url = new URL(location.href);
  url.searchParams.set('folder', path);
  url.searchParams.delete('source');
  if (relativePath) url.searchParams.set('path', relativePath);
  else url.searchParams.delete('path');
  if (url.href !== location.href) history[mode === 'push' ? 'pushState' : 'replaceState'](history.state, '', url);
  dispatchEvent(new CustomEvent('mochimono:filters-changed'));
}

function loadListing() {
  if (!activePath || listing) return listing;
  const kind = browserId ? 'browser' : 'local';
  const root = sourceTreePath(activePath, kind);
  const path = [root, relativePath].filter(Boolean).join('/');
  listing = { kind, root, path, browserId };
  listing.data = cachedFolderContents(listing);
  if (!listing.data) fetchListing(listing);
  return listing;
}

function fetchListing(entry) {
  entry.controller?.abort();
  const controller = entry.controller = new AbortController();
  const isCurrent = () => entry === listing && entry.controller === controller;
  if (entry.error && !entry.data && relativePath) window.mochimonoLibrary.setSourcePath(activePath, { folderStatus:'loading' });
  entry.error = false;
  void folderContents(entry, { signal:controller.signal }).then(data => {
    if (!isCurrent()) return;
    if (data.configured === false) throw new Error('Folder unavailable');
    entry.data = data;
    if (relativePath) window.mochimonoLibrary.setSourcePath(activePath, { folderHashes:new Set(data.files.map(file => file.hash)) });
  }).catch(() => {
    if (!isCurrent()) return;
    entry.error = true;
    if (relativePath && !entry.data) window.mochimonoLibrary.setSourcePath(activePath, { folderStatus:'error' });
  }).finally(() => {
    if (!isCurrent()) return;
    entry.controller = null;
    dispatchEvent(new CustomEvent('mochimono:source-folder-listing'));
  });
}

function invalidateListing() {
  listing?.controller?.abort();
  listing = null;
}

function apply(path, { reset = false, scope, browserId:id, relative = '' } = {}) {
  if (reset) window.mochimonoHome?.('replace');
  path = String(path || '').trim();
  relative = path ? parts(relative).join('/') : '';
  id ||= sources.find(source => pathKey(source.root) === pathKey(path))?.browserId || '';
  if (activePath === path && relativePath === relative && browserId === id && !scope) return { path:activePath };
  invalidateListing();
  activePath = path;
  relativePath = relative;
  browserId = id;
  const data = relative ? loadListing()?.data : null;
  window.mochimonoLibrary.setSourcePath(path, { scope, browserId,
    folderHashes:data ? new Set(data.files.map(file => file.hash)) : null,
    folderStatus:relative && !data ? 'loading' : ''
  });
  dispatchEvent(new CustomEvent('mochimono:filters-changed'));
  return { path:activePath };
}

function open(path, options) {
  apply(path, options);
  commit();
  scrollTo({ top:0, left:0, behavior:'auto' });
}

function navigate(relative) {
  open(activePath, { relative, browserId });
  requestAnimationFrame(focusFolderLocation);
}

function clear() {
  invalidateListing();
  activePath = relativePath = browserId = '';
  window.mochimonoLibrary?.setSourcePath('');
}

function restore() {
  if (!window.mochimonoLibrary) return;
  const query = new URL(location.href).searchParams;
  const path = query.get('folder') || '';
  apply(path, { relative:path ? query.get('path') || '' : '', browserId:path === activePath ? browserId : '' });
}

window.addEventListener('mochimono:browse-sources', event => {
  sources = event.detail;
  const source = currentSource();
  const id = source?.browserId || '';
  if (source && id !== browserId) apply(activePath, { browserId:id, relative:relativePath });
});
function reloadListing() {
  if (!listing) return;
  fetchListing(listing);
  if (!listing.data) dispatchEvent(new CustomEvent('mochimono:source-folder-listing'));
}
window.addEventListener('mochimono:local-catalog-ready', () => { if (!browserId) reloadListing(); });
window.addEventListener('mochimono:browser-folders-changed', () => { if (browserId) reloadListing(); });
window.addEventListener('mochimono:sources-changed', reloadListing);
window.addEventListener('popstate', () => queueMicrotask(restore));
window.addEventListener('mochimono:library-ready', restore, { once:true });
window.mochimonoSourceFolder = { apply, commit, open, clear, navigate, listing:loadListing, reloadListing, current:() => activePath, trail, ignore };
restore();
