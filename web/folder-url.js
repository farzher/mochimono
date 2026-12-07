import { ignoreFolderMenu, ignoreTargetForImport } from './source-ignore.js';

const views = document.querySelector('#views');
const gridFolderToggle = document.querySelector('#gridFolderToggle');
const gridFolderStrip = document.querySelector('#gridFolderStrip');
const folderbar = document.querySelector('#folderbar');
const GRID_FOLDERS_KEY = 'mochimono-grid-folders';

let restoring = false;
let restoreComplete = false;
let pendingHistoryMode = '';
const CLIENT = document.documentElement.classList.contains('client-library');
let gridSources = [];
let stripHtml = '';
let gridFoldersEnabled = (localStorage.getItem(GRID_FOLDERS_KEY) ?? (CLIENT ? '0' : '1')) !== '0';

const library = () => window.mochimonoLibrary;
const currentView = () => views.querySelector('[data-view].active')?.dataset.view || 'grid';
const treeView = () => currentView() === 'folders';
const exactView = () => new URL(location.href).searchParams.has('inFolder');
const state = () => library()?.folderState?.() || { importId: '', path: '', sourceName: '' };

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]);
}

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = Number(bytes || 0);
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${value < 10 && unit ? value.toFixed(2) : value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

function syncUrl(mode = 'replace') {
  // source/path belong to Grid's source-folder browser. The merged Folders view
  // exclusively owns view=folders + tree= and must never be rewritten here.
  if (treeView() || exactView() || restoring) return;
  const folder = state();
  const url = new URL(location.href);
  url.searchParams.delete('tree');
  if (folder.sourceName) {
    url.searchParams.set('source', folder.sourceName);
    if (folder.path) url.searchParams.set('path', folder.path);
    else url.searchParams.delete('path');
  } else {
    url.searchParams.delete('source');
    url.searchParams.delete('path');
  }
  if (url.href === location.href) return;
  history[mode === 'push' ? 'pushState' : 'replaceState'](history.state, '', url);
}

function sourceCards(items) {
  return items.map(item => `
    <button class="grid-folder-card source-card" data-grid-folder-source="${escapeHtml(item.id)}">
      <span class="grid-folder-icon" aria-hidden="true"></span>
      <span class="grid-folder-copy"><strong>${escapeHtml(item.sourceName)}</strong><small>${Number(item.files || 0).toLocaleString()} files · ${formatBytes(item.referencedBytes)}</small></span>
      <span class="grid-folder-arrow" aria-hidden="true">›</span>
    </button>`).join('');
}

function localSourceCards() {
  return gridSources.map(({root}) => {
    const name = root.split(/[\\/]/).filter(Boolean).at(-1) || root;
    return `<button type="button" class="grid-folder-card source-card" data-grid-folder-path="${escapeHtml(root)}" title="${escapeHtml(root)}">
      <span class="grid-folder-icon" aria-hidden="true"></span><span class="grid-folder-copy"><strong>${escapeHtml(name)}</strong></span><span class="grid-folder-arrow" aria-hidden="true">›</span>
    </button>`;
  }).join('');
}

function folderCards(items) {
  return items.map(folder => `
    <button class="grid-folder-card" data-grid-folder-name="${escapeHtml(folder.name)}">
      <span class="grid-folder-icon" aria-hidden="true"></span>
      <span class="grid-folder-copy"><strong>${escapeHtml(folder.name)}</strong><small>${Number(folder.files || 0).toLocaleString()} files</small></span>
      <span class="grid-folder-arrow" aria-hidden="true">›</span>
    </button>`).join('');
}

function renderStrip(label, cards) {
  if (!label) {
    gridFolderStrip.hidden = true;
    gridFolderStrip.replaceChildren();
    stripHtml = '';
    return;
  }
  gridFolderStrip.hidden = false;
  const html = cards ? `<div class="grid-folder-head"><span>${label}</span></div><div class="grid-folder-grid">${cards}</div>` : '<p class="grid-folder-head">No folders to show</p>';
  if (stripHtml !== html) gridFolderStrip.innerHTML = stripHtml = html;
}

function refresh() {
  const grid = currentView() === 'grid';
  gridFolderToggle.hidden = !grid;
  gridFolderToggle.classList.toggle('active', gridFoldersEnabled);
  gridFolderToggle.setAttribute('aria-pressed', String(gridFoldersEnabled));
  if (!grid || !gridFoldersEnabled || restoring || exactView()) return renderStrip('', '');

  const folder = state();
  if (!folder.importId) return renderStrip('Sources', gridSources.length ? localSourceCards() : sourceCards(library()?.sources?.() || []));
  return renderStrip('Folders', folderCards(library()?.folderContents?.()?.folders || []));
}

async function openFolder(importId, path = '') {
  pendingHistoryMode = 'push';
  try {
    await library()?.openFolder?.(importId, path);
    if (pendingHistoryMode) syncUrl(pendingHistoryMode);
  } finally {
    pendingHistoryMode = '';
    refresh();
  }
}

async function restoreFolder(force = false) {
  if (exactView()) return;
  if (treeView()) {
    restoreComplete = true;
    return;
  }
  if (restoreComplete && !force) return;
  const url = new URL(location.href);
  const wantedSource = url.searchParams.get('source');
  const wantedPath = url.searchParams.get('path') || '';

  if (!wantedSource) {
    restoreComplete = true;
    if (!force || !state().importId) return;
    restoring = true;
    try { await library()?.openFolder?.('', ''); }
    catch (error) { console.warn(error); }
    finally {
      restoring = false;
      refresh();
    }
    return;
  }

  const source = library()?.sources?.().find(item => item.sourceName === wantedSource);
  if (!source) return;
  const current = state();
  if (String(current.importId) === String(source.id) && current.path === wantedPath) {
    restoreComplete = true;
    return;
  }

  restoring = true;
  try {
    await library().openFolder(source.id, wantedPath);
    restoreComplete = true;
  } catch (error) {
    console.warn(error);
  } finally {
    restoring = false;
    refresh();
  }
}

async function catalogChanged() {
  if (!treeView()) await restoreFolder();
  refresh();
}

gridFolderToggle.addEventListener('click', () => {
  gridFoldersEnabled = !gridFoldersEnabled;
  localStorage.setItem(GRID_FOLDERS_KEY, gridFoldersEnabled ? '1' : '0');
  refresh();
  const menu = gridFolderToggle.closest('details');
  menu.open = false;
  menu.querySelector('summary').focus({preventScroll:true});
  if (!gridFolderStrip.hidden && gridFolderStrip.getBoundingClientRect().top < menu.getBoundingClientRect().bottom) window.scrollTo(0,0);
});

gridFolderStrip.addEventListener('contextmenu', event => {
  if (!CLIENT) return;
  const card = event.target.closest('.grid-folder-card');
  if (!card) return;
  const local = gridSources.find(source => source.root === card.dataset.gridFolderPath);
  if (local) return ignoreFolderMenu(event, () => local);
  const {importId,path} = state();
  const child = card.dataset.gridFolderName;
  ignoreFolderMenu(event, () => child
    ? ignoreTargetForImport(importId,[path,child].filter(Boolean).join('/'))
    : ignoreTargetForImport(card.dataset.gridFolderSource,''));
});

gridFolderStrip.addEventListener('click', event => {
  const local = event.target.closest('[data-grid-folder-path]');
  if (local) return void window.mochimonoSourceFolder?.open(local.dataset.gridFolderPath).catch(console.warn);
  const sourceCard = event.target.closest('[data-grid-folder-source]');
  if (sourceCard) return void openFolder(sourceCard.dataset.gridFolderSource).catch(console.warn);
  const folderCard = event.target.closest('[data-grid-folder-name]');
  if (!folderCard) return;
  const folder = state();
  const path = folder.path ? `${folder.path}/${folderCard.dataset.gridFolderName}` : folderCard.dataset.gridFolderName;
  openFolder(folder.importId, path).catch(console.warn);
});

// library-app owns breadcrumb clicks outside the merged Folders view. Mark those
// as user navigation before its bubble listener changes the folder state.
folderbar?.addEventListener('click', event => {
  if (treeView()) return;
  if (event.target.closest('[data-folder-home],[data-folder-depth]')) pendingHistoryMode = 'push';
}, true);

window.addEventListener('mochimono:folder-changed', () => {
  if (treeView()) return;
  const mode = pendingHistoryMode || 'replace';
  pendingHistoryMode = '';
  syncUrl(mode);
  refresh();
});
window.addEventListener('mochimono:catalog-cache-restored', catalogChanged);
window.addEventListener('mochimono:catalog-updated', catalogChanged);
window.addEventListener('popstate', () => {
  restoreComplete = false;
  queueMicrotask(() => {
    if (!treeView()) restoreFolder(true).catch(console.warn);
  });
});
window.addEventListener('mochimono:grid-sources', event => { gridSources = event.detail; refresh(); });
window.addEventListener('mochimono:view-changed', refresh);

refresh();
restoreFolder().catch(console.warn);
