import { closeViewerForNavigation } from './viewer-url.js';
import { openHostedFolder } from './hosted-folders.js';
import { openLocalFolder } from './open-local-folder.js';
import { timelineFields } from './local-date.js';
import { ignoreTargetForTree } from './source-ignore.js';
import { childFolders, focusFolderLocation, renderFolderCards, renderFolderTrail } from './folder-browser.js';

const CLIENT = document.documentElement.classList.contains('client-library');
const root = document.documentElement;
const viewer = document.querySelector('#viewer');
const files = document.querySelector('#files');
const failurePanel = document.createElement('div');
failurePanel.className = 'exact-folder-error';
failurePanel.hidden = true;
failurePanel.innerHTML = '<p role="status"></p><div><button type="button" class="secondary" data-folder-retry>Retry</button><button type="button" class="text-button" data-folder-help hidden></button></div>';
document.querySelector('#browseFolders').after(failurePanel);
const failureMessage = failurePanel.querySelector('p');
const retry = failurePanel.querySelector('[data-folder-retry]');
const help = failurePanel.querySelector('[data-folder-help]');
const folderParam = () => new URL(location.href).searchParams.get('inFolder') || '';
const library = () => window.mochimonoLibrary;
const parts = path => String(path || '').replaceAll('\\', '/').split('/').filter(part => part && part !== '.' && part !== '..');
const folderKey = folder => JSON.stringify([folder.kind, folder.device, folder.path, folder.label, folder.browserId || '']);
const cardFor = hash => hash && files.querySelector(`[data-hash="${CSS.escape(hash)}"]`);
let activeKey = '';
let activeLocalPath = '';
let loadId = 0;
let folderRequest;
let pendingPosition = null;
let activeListing = null;
let cardFrame = 0;
let picker;

export function sourceTreePath(rootPath, kind, name = '') {
  const normalized = rootPath.replaceAll('\\', '/');
  const root = parts(normalized);
  if (/^[a-z]:\//i.test(normalized)) return [root[0].toUpperCase(), ...root.slice(1)].join('/');
  if (normalized.startsWith('/')) return ['Root', ...root].join('/');
  return (kind === 'local' ? root : ['Browser', ...(root.length ? root : [name])]).join('/');
}

function describeFolder(source, kind, browserId = '') {
  const original = source.path || source.originalPath;
  if (!original) return null;
  const parent = parts(original).slice(0, -1);
  const rootPath = String(source.rootPath || '');
  const device = source.deviceName || source.sourceName || (kind === 'browser' ? 'Browser' : 'This PC');
  const treeRoot = sourceTreePath(rootPath, kind, source.sourceName || device);
  const separator = rootPath.includes('\\') ? '\\' : '/';
  const label = parent.length ? [rootPath.replace(/[\\/]+$/, ''), ...parent].filter(Boolean).join(separator) : rootPath;
  const windows = kind !== 'browser' && /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(rootPath);
  return { kind, device, browserId, windows, path:[treeRoot, ...parent].filter(Boolean).join('/'), label:label || parent.join('/') || source.sourceName || device,
    ...(!CLIENT && { sourceName:source.sourceName, relativePath:parent.join('/') }) };
}

export function sourceFolders(hash, data, local) {
  const candidates = [];
  if (CLIENT && !local) {
    const file = library()?.file(hash);
    if (file?.localManaged && file.rootPath) {
      candidates.push(describeFolder({ rootPath:file.rootPath, path:file.originalPath, deviceName:file.deviceName }, 'local'));
    }
  }
  const locations = new Map((local?.locations || []).filter(location => location.kind === 'local').map(location => [location.id, location]));
  for (const [, id, path] of local?.files || []) {
    const location = locations.get(id);
    if (location) candidates.push(describeFolder({ ...location, path }, 'local'));
  }
  for (const browser of window.mochimonoBrowserFolders?.sourcesForHash(hash) || []) {
    candidates.push(describeFolder(browser, 'browser', browser.id));
  }
  const browserPaths = new Set(candidates.filter(folder => folder?.kind === 'browser').map(folder => folder.path));
  for (const source of data?.sources || []) candidates.push(describeFolder(source, 'recorded'));
  const seen = new Set();
  return candidates.filter(folder => {
    if (!folder) return false;
    if (folder.kind === 'recorded' && folder.device === 'Browser' && browserPaths.has(folder.path)) return false;
    const key = folder.windows ? JSON.stringify(['windows', folder.device.toLowerCase(), folder.path.toLowerCase()])
      : JSON.stringify([folder.browserId || folder.device, folder.path]);
    if (seen.has(key)) return false;
    seen.add(key);
    folder.name = parts(folder.label).at(-1) || folder.label;
    return true;
  });
}

function parseFolder(key) {
  try {
    const [kind, device, path, label, browserId] = JSON.parse(key);
    if (!['local', 'recorded', 'browser'].includes(kind) || ![device, path, label, browserId].every(value => typeof value === 'string')) return null;
    return { kind, device, path, label, browserId };
  } catch { return null; }
}

async function requestFolderTree(query, local = false, signal) {
  const path = local ? '/api/client/folder-tree' : '/api/folder-tree';
  const response = await fetch(`${path}?${query}`, { cache:'no-store', signal }).catch(error => {
    throw Object.assign(new Error('Connection failed', { cause:error }), { code:'network', local });
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw Object.assign(new Error(data?.error || 'Folder unavailable'), { status:response.status, code:data?.code, local });
  }
  return response.json();
}

const recentFolders = new Map();
let folderCacheGeneration = 0;
const listingKey = folder => JSON.stringify([folder.kind, folder.kind === 'recorded' ? folder.device : '', folder.path, folder.browserId || '']);

function clearFolderCache() {
  folderCacheGeneration++;
  recentFolders.clear();
}

export function cachedFolderContents(folder) {
  const key = listingKey(folder);
  const entry = recentFolders.get(key);
  if (!entry) return null;
  recentFolders.delete(key);
  if (entry.expires <= performance.now()) return null;
  recentFolders.set(key, entry);
  return entry.data;
}

for (const event of ['mochimono:catalog-updated', 'mochimono:local-catalog-ready', 'mochimono:local-sources', 'mochimono:browser-folders-changed', 'mochimono:sources-changed']) {
  addEventListener(event, clearFolderCache);
}

export async function folderContents(folder, { recursive = true, signal } = {}) {
  const generation = folderCacheGeneration;
  const data = await fetchFolderContents(folder, recursive, signal);
  if (recursive && !signal?.aborted && generation === folderCacheGeneration && !data.ignored && !data.unavailable && data.configured !== false && data.files.length <= 50_000) {
    const key = listingKey(folder);
    recentFolders.delete(key);
    recentFolders.set(key, { data, expires:performance.now() + 30_000 });
    let rows = 0;
    for (const entry of recentFolders.values()) rows += entry.data.files.length;
    while (recentFolders.size > 6 || rows > 50_000) {
      const oldest = recentFolders.keys().next().value;
      rows -= recentFolders.get(oldest).data.files.length;
      recentFolders.delete(oldest);
    }
  }
  return data;
}

async function fetchFolderContents(folder, recursive, signal) {
  if (folder.kind === 'browser') {
    if (!CLIENT) throw new Error('Browser folders unavailable');
    if (!window.mochimonoBrowserFolders) await import('./browser-folder-sync.js');
    return window.mochimonoBrowserFolders.tree(folder.path, folder.browserId, recursive);
  }
  const query = new URLSearchParams({ path:folder.path });
  if (recursive) query.set('recursive', '1');
  if (folder.kind === 'recorded') query.set('device', folder.device);
  if (CLIENT) {
    const tree = await requestFolderTree(query, true, signal);
    if (folder.kind === 'local' || tree.configured !== false) {
      const files = tree.files.map(([hash, index, originalPath, size, mime, dateMs, dateSource, cloudConfirmedAt]) => {
        const [rootPath, treeRoot, backupIntent] = tree.roots[index];
        const dates = timelineFields(dateMs, dateSource);
        return { hash, size, mime, filename:originalPath.slice(originalPath.lastIndexOf('/') + 1),
          originalPath, virtualPath:`${treeRoot}/${originalPath}`, rootPath, local:true, backupIntent, cloudConfirmedAt,
          sourceName:tree.device, deviceName:tree.device, ...dates, createdAt:dates.fileDate };
      });
      return { path:tree.path, configured:tree.configured, ignored:tree.ignored, unavailable:tree.unavailable,
        folders:tree.folders, files, local:true };
    }
  }
  return requestFolderTree(query, false, signal);
}

function showFolderFailure(folder, error) {
  const serverFolder = folder.kind === 'recorded' && !error.local;
  const connectionProblem = serverFolder && (error.status === 401 || error.status === 503);
  failureMessage.textContent = error.code === 'server-not-connected' || error.status === 401
    ? 'Log in to browse this folder.'
    : connectionProblem ? 'The Mochimono server is unavailable.'
    : error.code === 'network' ? 'Couldn’t reach Mochimono. Try again.'
    : error.code === 'folder-not-configured' ? 'This folder isn’t configured on this device.'
    : error.status === 404 || error.name === 'NotFoundError' ? 'This folder couldn’t be found.'
    : error.status === 403 || ['NotAllowedError', 'SecurityError'].includes(error.name) ? 'Mochimono doesn’t have access to this folder.'
    : serverFolder ? 'The server couldn’t load this folder.' : 'Mochimono couldn’t read this folder’s index.';
  help.hidden = !CLIENT || window.parent === window || (serverFolder && !connectionProblem);
  help.textContent = connectionProblem ? 'Server connection' : 'Folder settings';
  help.onclick = () => window.parent.postMessage({
    type:'mochimono-folder-help', server:connectionProblem,
    path:folder.path, browserId:folder.browserId
  }, location.origin);
  failurePanel.hidden = false;
  if (viewer.hidden) retry.focus({ preventScroll:true });
}

function restorePosition() {
  const target = pendingPosition;
  if (!target || !viewer.hidden) return;
  const grid = window.mochimonoStableGrid;
  const isGrid = files.classList.contains('grid');
  const snapshot = window.mochimonoGridModel;
  if (isGrid && snapshot?.items.length && !grid?.hasModel(snapshot)) return;
  pendingPosition = null;
  const index = isGrid ? snapshot?.items.findIndex(item => item[0] === target.hash) : library()?.filteredHashes().indexOf(target.hash);
  if (target.center && index >= 0 && grid?.scrollToIndex(index, 'center')) {
    const card = cardFor(target.hash);
    if (card) {
      card.dataset.folderArrival = '';
      card.focus({ preventScroll:true });
      setTimeout(() => { delete card.dataset.folderArrival; }, 1400);
    }
    return;
  }
  if (index >= 0) library()?.ensureIndex(index);
  const card = cardFor(target.hash);
  const y = card && target.top != null ? scrollY + card.getBoundingClientRect().top - target.top : target.scroll || 0;
  scrollTo({ top:y, left:0, behavior:'instant' });
  if (card) {
    card.focus({ preventScroll:true });
    if (target.top != null) requestAnimationFrame(() => {
      if (!viewer.hidden || document.activeElement !== card) return;
      const shift = card.getBoundingClientRect().top - target.top;
      if (Math.abs(shift) > 1) scrollBy({ top:shift, behavior:'instant' });
    });
  } else if (activeKey) focusFolderLocation();
}

function openPath(folder, path) {
  const key = folderKey({ ...folder, path, label:path });
  const url = new URL(location.href);
  url.searchParams.delete('file');
  url.searchParams.set('inFolder', key);
  history.pushState({ ...history.state, mochimonoViewer:false, mochimonoFolderReturn:null, mochimonoFolderEntry:null }, '', url);
  void sync();
  focusFolderLocation();
}

const ignoreFolder = (folder, path) => CLIENT && folder.kind !== 'recorded' ? () => ignoreTargetForTree(folder, path) : null;

function renderSubfolders() {
  cardFrame = 0;
  if (!activeListing) return;
  const { folder, rows } = activeListing;
  const path = parts(folder.path).join('/');
  const files = library().browseFiles();
  renderFolderCards(childFolders(files, rows, path).map(child => {
    const target = [path, child.name].filter(Boolean).join('/');
    return { ...child, key:`location:${target}`, title:target, ignore:ignoreFolder(folder, target), open:() => openPath(folder, target) };
  }));
}

function localPath(folder) {
  if (!CLIENT || folder?.kind !== 'local') return '';
  const path = parts(folder.path).join('/');
  if (/^[a-z]:$/i.test(path)) return `${path}/`;
  if (/^[a-z]:\//i.test(path)) return path;
  if (path === 'Root' || path.startsWith('Root/')) return path.slice(4) || '/';
  return '';
}

function renderTrail(folder, { ignored = false, indexedOnly = false } = {}) {
  activeLocalPath = localPath(folder);
  if (!folder) return renderFolderTrail();
  const local = activeLocalPath;
  const names = parts(folder.path);
  if (!names.length) names.push(folder.label);
  renderFolderTrail(names.map((name, index) => {
    const earlier = index < names.length - 1;
    const path = earlier ? names.slice(0, index + 1).join('/') : folder.path;
    return { name, title:earlier ? path : local ? `Open in Explorer: ${local}` : `${folder.device} · ${folder.label}`,
      ignore:earlier || !ignored ? ignoreFolder(folder, path) : null,
      open:earlier ? () => openPath(folder, path) : local ? () => void openLocalFolder(local) : null };
  }), indexedOnly);
}

async function sync() {
  if (!CLIENT) return;
  const key = folderParam();
  if (key === activeKey || !library()) return;
  const id = ++loadId;
  folderRequest?.abort();
  folderRequest = null;
  let folder = parseFolder(key);
  activeKey = key;
  root.dataset.exactFolder = folder ? key : '';
  if (folder) root.dataset.exactFolderState = 'loading';
  else delete root.dataset.exactFolderState;
  pendingPosition = null;
  activeListing = null;
  failurePanel.hidden = true;
  renderTrail(folder);
  renderFolderCards([], folder ? 'Loading folder…' : '');
  dispatchEvent(new CustomEvent('mochimono:filters-changed'));
  if (!folder) {
    library().setExactFolder(null);
    window.mochimonoVisualWorkCoordinator?.resume('folder');
    window.mochimonoAIGlobalSort?.resume?.('folder');
  } else {
    window.mochimonoVisualWorkCoordinator?.pause('folder');
    window.mochimonoAIGlobalSort?.pause?.('folder');
    const cached = cachedFolderContents(folder);
    if (!cached) library().setExactFolder([]);
    window.mochimonoNavigation?.restoreView();
    if (viewer.hidden && scrollY) scrollTo({ top:0, left:0, behavior:'instant' });
    try {
      const data = cached || await folderContents(folder, { signal:(folderRequest = new AbortController()).signal });
      const { files:rows, ignored, configured, unavailable, local } = data;
      if (id !== loadId) return;
      if (local && folder.kind === 'recorded') folder = { ...folder, kind:'local' };
      if (ignored) {
        renderTrail(folder, { ignored:true });
        renderFolderCards([], 'Folder ignored');
        root.dataset.exactFolderState = 'ignored';
        library().setExactFolder([]);
        return;
      }
      if (configured === false) throw Object.assign(new Error('Folder not configured'), { code:'folder-not-configured' });
      delete root.dataset.exactFolderState;
      if (unavailable) root.dataset.exactFolderState = 'unavailable';
      else if (folder.kind === 'recorded' && !rows.length) root.dataset.exactFolderState = 'no-server-records';
      renderTrail(folder, { indexedOnly:unavailable && rows.length > 0 });
      library().setExactFolder(rows);
      activeListing = { folder, rows };
      renderSubfolders();
      pendingPosition = { hash:history.state?.mochimonoFolderEntry?.key === key ? history.state.mochimonoFolderEntry.hash : '', center:true };
    } catch (error) {
      if (id !== loadId) return;
      root.dataset.exactFolderState = 'error';
      renderFolderCards();
      library().setExactFolder([]);
      showFolderFailure(folder, error);
      return;
    }
  }
  const previous = history.state?.mochimonoFolderReturn;
  if (previous?.url === location.href && !previous.viewer) pendingPosition = previous;
  requestAnimationFrame(restorePosition);
}

export function browseFolder(folder, hash) {
  if (!library()) return;
  if (!CLIENT) {
    closeViewerForNavigation();
    openHostedFolder(folder.sourceName, folder.relativePath);
    return;
  }
  const key = folderKey(folder);
  if (viewer.hidden && activeLocalPath && localPath(folder) === activeLocalPath) {
    void openLocalFolder(activeLocalPath);
    return;
  }
  if (key === folderParam()) {
    if (!viewer.hidden) document.querySelector('#viewer-close').click();
    return;
  }
  const fromViewer = !viewer.hidden;
  const origin = new URL(location.href);
  if (fromViewer) origin.searchParams.set('file', hash);
  const card = !fromViewer && cardFor(hash);
  const state = { ...history.state, mochimonoViewer:fromViewer };
  history.replaceState({ ...state, mochimonoFolderReturn:{ url:origin.href, hash, viewer:fromViewer, scroll:scrollY, top:card ? card.getBoundingClientRect().top : null } }, '', origin);
  const next = new URL(origin);
  next.searchParams.delete('file');
  next.searchParams.set('inFolder', key);
  history.pushState({ ...state, mochimonoViewer:false, mochimonoFolderReturn:null, mochimonoFolderEntry:{ key, hash } }, '', next);
  closeViewerForNavigation();
  void sync();
}

export function chooseFolder(anchor, folders, hash, onBrowse) {
  if (folders.length === 1) {
    onBrowse?.();
    browseFolder(folders[0], hash);
    return;
  }
  if (!folders.length) return;
  picker?.remove();
  const popup = document.createElement('div');
  picker = popup;
  popup.className = 'source-folder-picker';
  popup.popover = 'auto';
  popup.setAttribute('role', 'group');
  popup.setAttribute('aria-label', 'Source folders');
  for (const folder of folders) {
    const option = document.createElement('button');
    option.type = 'button';
    const name = document.createElement('strong');
    name.textContent = folder.name;
    const detail = document.createElement('small');
    detail.textContent = `${folder.device} · ${folder.label}`;
    option.append(name, detail);
    option.onclick = () => { popup.hidePopover(); onBrowse?.(); browseFolder(folder, hash); };
    popup.append(option);
  }
  const rect = anchor.getBoundingClientRect();
  document.body.append(popup);
  popup.addEventListener('toggle', () => { if (!popup.matches(':popover-open')) popup.remove(); });
  popup.addEventListener('keydown', event => { if (['Escape', 'ArrowLeft', 'ArrowRight'].includes(event.key)) event.stopPropagation(); });
  popup.showPopover();
  popup.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - popup.offsetWidth - 8))}px`;
  const top = rect.bottom + 6 + popup.offsetHeight <= innerHeight - 8 ? rect.bottom + 6 : rect.top - popup.offsetHeight - 6;
  popup.style.top = `${Math.max(8, top)}px`;
  popup.querySelector('button').focus({ preventScroll:true });
}

retry.onclick = () => {
  activeKey = '';
  void sync();
  focusFolderLocation();
};
window.addEventListener('mochimono:browse-results', () => {
  if (activeListing && !cardFrame) cardFrame = requestAnimationFrame(renderSubfolders);
});
window.mochimonoExactFolder = { sync };
window.addEventListener('mochimono:sources-changed', () => {
  if (!folderParam()) return;
  activeKey = '';
  void sync();
});
window.addEventListener('popstate', () => {
  picker?.remove();
  queueMicrotask(sync);
});
window.addEventListener('mochimono:library-ready', sync);
window.addEventListener('mochimono:browser-folder-sync', event => {
  if (event.detail?.state !== 'done') return;
  clearFolderCache();
  const folder = parseFolder(activeKey);
  if (!folder?.browserId || folder.browserId !== event.detail.id) return;
  activeKey = '';
  void sync();
});
window.addEventListener('mochimono:stable-grid-installed', () => {
  if (pendingPosition) requestAnimationFrame(restorePosition);
});
window.addEventListener('mochimono:grid-model', () => { if (pendingPosition) requestAnimationFrame(restorePosition); });
queueMicrotask(sync);
