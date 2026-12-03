import { closeViewerForNavigation } from './viewer-url.js';

const CLIENT = document.documentElement.classList.contains('client-library');
const root = document.documentElement;
const viewer = document.querySelector('#viewer');
const files = document.querySelector('#files');
const nav = document.createElement('nav');
nav.className = 'exact-folder-bar';
nav.setAttribute('aria-label', 'Current folder');
nav.hidden = true;
nav.innerHTML = '<button type="button" data-folder-back></button><div class="exact-folder-path"></div><small role="status"></small>';
document.querySelector('#homeButton').after(nav);
const back = nav.querySelector('button');
const breadcrumbs = nav.querySelector('.exact-folder-path');
const status = nav.querySelector('small');
const subfolders = document.createElement('nav');
subfolders.className = 'exact-subfolders';
subfolders.setAttribute('aria-label', 'Subfolders');
subfolders.hidden = true;
document.querySelector('#folderbar').after(subfolders);
const folderParam = () => new URL(location.href).searchParams.get('inFolder') || '';
const library = () => window.mochimonoLibrary;
const parts = path => String(path || '').replaceAll('\\', '/').split('/').filter(part => part && part !== '.' && part !== '..');
const folderKey = folder => JSON.stringify([folder.kind, folder.device, folder.path, folder.label, folder.browserId || '']);
const cardFor = hash => hash && files.querySelector(`[data-hash="${CSS.escape(hash)}"]`);
let activeKey = '';
let loadId = 0;
let pendingPosition = null;
let picker;

function describeFolder(source, kind, browserId = '') {
  const original = source.path || source.originalPath;
  if (!original) return null;
  const parent = parts(original).slice(0, -1);
  const rootPath = String(source.rootPath || '');
  const cleanRoot = rootPath.replaceAll('\\', '/');
  const device = source.deviceName || source.sourceName || (kind === 'browser' ? 'Browser' : 'This PC');
  const rootParts = parts(cleanRoot);
  let treeRoot;
  if (/^[a-z]:\//i.test(cleanRoot)) treeRoot = [rootParts[0].toUpperCase(), ...rootParts.slice(1)];
  else if (cleanRoot.startsWith('/')) treeRoot = ['Root', ...rootParts];
  else treeRoot = kind === 'local' ? rootParts : ['Browser', ...(rootParts.length ? rootParts : [source.sourceName || device])];
  const separator = rootPath.includes('\\') ? '\\' : '/';
  const label = parent.length ? [rootPath.replace(/[\\/]+$/, ''), ...parent].filter(Boolean).join(separator) : rootPath;
  return { kind, device, browserId, offline:source.available === false, path:[...treeRoot, ...parent].join('/'), label:label || parent.join('/') || source.sourceName || device };
}

export function sourceFolders(hash, data, local) {
  const candidates = [];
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
    const key = JSON.stringify([folder.browserId || folder.device, folder.path]);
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

async function folderContents(folder) {
  if (folder.kind === 'browser') {
    if (!CLIENT) throw new Error('Browser folders unavailable');
    if (!window.mochimonoBrowserFolders) await import('./browser-folder-sync.js');
    return window.mochimonoBrowserFolders.tree(folder.path, folder.browserId);
  }
  const query = new URLSearchParams({ path:folder.path });
  if (folder.kind === 'recorded') query.set('device', folder.device);
  const path = CLIENT && folder.kind === 'local' ? '/api/client/folder-tree' : '/api/folder-tree';
  const response = await fetch(`${path}?${query}`, { cache:'no-store' });
  if (!response.ok) throw new Error('Folder unavailable');
  return response.json();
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
  } else if (activeKey) breadcrumbs.lastElementChild?.focus({ preventScroll:true });
}

function folderButton(folder, path, name) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = name;
  button.title = path;
  button.onclick = () => {
    const key = folderKey({ ...folder, path, label:path });
    const url = new URL(location.href);
    url.searchParams.delete('file');
    url.searchParams.set('inFolder', key);
    const entry = history.state?.mochimonoFolderEntry;
    history.pushState({ ...history.state, mochimonoViewer:false, mochimonoFolderReturn:null,
      mochimonoFolderEntry:entry?.key === activeKey ? { key, viewer:entry.viewer, steps:(entry.steps || 1) + 1 } : null
    }, '', url);
    void sync();
    breadcrumbs.lastElementChild?.focus({ preventScroll:true });
  };
  return button;
}

function render(folder) {
  nav.hidden = !folder;
  subfolders.hidden = true;
  subfolders.replaceChildren();
  if (!folder) return;
  breadcrumbs.replaceChildren();
  const path = parts(folder.path);
  for (let index = 0; index < path.length - 1; index++) {
    const separator = document.createElement('span');
    separator.textContent = '›';
    separator.setAttribute('aria-hidden', 'true');
    breadcrumbs.append(folderButton(folder, path.slice(0, index + 1).join('/'), path[index]), separator);
  }
  const current = document.createElement('strong');
  current.setAttribute('aria-current', 'location');
  current.tabIndex = -1;
  current.textContent = path.at(-1) || folder.label;
  current.title = `${folder.device} · ${folder.label}`;
  breadcrumbs.append(current);
  breadcrumbs.scrollLeft = breadcrumbs.scrollWidth;
  const entry = history.state?.mochimonoFolderEntry;
  back.textContent = entry?.key === activeKey ? (entry.viewer ? '← Back to image' : '← Back to results') : '← All files';
  status.textContent = 'Loading…';
}

async function sync() {
  const key = folderParam();
  if (key === activeKey || !library()) return;
  const id = ++loadId;
  const folder = parseFolder(key);
  activeKey = key;
  root.dataset.exactFolder = folder ? key : '';
  pendingPosition = null;
  render(folder);
  if (!folder) {
    library().setExactFolder(null);
    window.mochimonoVisualWorkCoordinator?.resume('folder');
    window.mochimonoAIGlobalSort?.resume?.('folder');
  } else {
    window.mochimonoVisualWorkCoordinator?.pause('folder');
    window.mochimonoAIGlobalSort?.pause?.('folder');
    library().setExactFolder([]);
    window.mochimonoNavigation?.restoreView();
    if (viewer.hidden) scrollTo({ top:0, left:0, behavior:'instant' });
    try {
      const { files:rows, folders } = await folderContents(folder);
      if (id !== loadId) return;
      status.textContent = '';
      subfolders.replaceChildren(...folders.map(child => folderButton(folder, child.path, child.name)));
      subfolders.hidden = !folders.length;
      library().setExactFolder(rows);
      pendingPosition = { hash:history.state?.mochimonoFolderEntry?.key === key ? history.state.mochimonoFolderEntry.hash : '', center:true };
    } catch {
      if (id !== loadId) return;
      status.textContent = 'Could not load this folder';
      if (viewer.hidden) back.focus({ preventScroll:true });
      return;
    }
  }
  const previous = history.state?.mochimonoFolderReturn;
  if (previous?.url === location.href && !previous.viewer) pendingPosition = previous;
  requestAnimationFrame(restorePosition);
}

export function browseFolder(folder, hash) {
  if (!library()) return;
  const key = folderKey(folder);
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
  history.pushState({ ...state, mochimonoViewer:false, mochimonoFolderReturn:null, mochimonoFolderEntry:{ key, hash, viewer:fromViewer, steps:1 } }, '', next);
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
    detail.textContent = `${folder.device} · ${folder.label}${folder.offline ? ' · Offline' : folder.kind === 'recorded' ? ' · Recorded origin' : ''}`;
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

back.onclick = () => {
  const entry = history.state?.mochimonoFolderEntry;
  if (entry?.key === activeKey) history.go(-(entry.steps || 1));
  else window.mochimonoHome?.('replace');
};
window.mochimonoExactFolder = { sync };
window.addEventListener('popstate', () => {
  picker?.remove();
  queueMicrotask(sync);
});
window.addEventListener('mochimono:library-ready', sync);
window.addEventListener('mochimono:stable-grid-installed', () => {
  if (pendingPosition) requestAnimationFrame(restorePosition);
});
window.addEventListener('mochimono:grid-model', () => { if (pendingPosition) requestAnimationFrame(restorePosition); });
queueMicrotask(sync);
