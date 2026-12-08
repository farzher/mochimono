import { childFolders, collectFolder, focusFolderLocation, renderFolderCards, renderFolderTrail, sortFolderNames } from './folder-browser.js';
import { ignoreTargetForImport } from './source-ignore.js';

const bar = document.querySelector('#browseFolders');
const CLIENT = document.documentElement.classList.contains('client-library');
const library = () => window.mochimonoLibrary;
const scope = () => window.mochimonoSourceFolder;
const exactView = () => new URL(location.href).searchParams.has('inFolder');
const pathKey = path => String(path || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
const nameOf = path => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
const join = (path, name) => path ? `${path}/${name}` : name;

let sources = [];
let frame = 0;
let refreshTimer = 0;
let refreshPending = false;
let pending = null;
let failed = null;

function writeFolder(mode) {
  const folder = library().folderState();
  const url = new URL(location.href);
  url.searchParams.delete('folder');
  if (folder.sourceName) url.searchParams.set('source', folder.sourceName);
  else url.searchParams.delete('source');
  if (folder.path) url.searchParams.set('path', folder.path);
  else url.searchParams.delete('path');
  if (url.href !== location.href) history[mode === 'push' ? 'pushState' : 'replaceState'](history.state, '', url);
}

function rootCards(files) {
  const local = new Map(sources.map(source => [pathKey(source.root), { source, name:nameOf(source.root) }]));
  const rootsByPath = new Map();
  const imports = library().sources();
  const origins = new Map(imports.map(source => [Number(source.id), source.sourceName]));
  const folders = new Map();
  const recorded = new Map();
  const covered = new Set();

  function addLocal(path, file) {
    let root = rootsByPath.get(path);
    if (root === undefined) {
      root = local.get(pathKey(path)) || null;
      rootsByPath.set(path, root);
    }
    if (!root) return false;
    collectFolder(folders, root.source, root.name, file);
    return true;
  }

  for (const file of files) {
    if (local.size) {
      let found = addLocal(file.rootPath, file);
      for (const path of file.localRoots || []) {
        if (path !== file.rootPath && addLocal(path, file)) found = true;
      }
      if (found && origins.size) covered.add(file.hash);
    }
    for (const id of file.importIds) {
      const name = origins.get(id);
      if (name) collectFolder(recorded, name, name, file);
    }
  }
  const entries = [...folders].map(([source, folder]) => {
    const root = source.root;
    return { ...folder, key:`root:${root}`, title:root,
      ignore:CLIENT ? () => source : null,
      open:() => {
        scope().open(root, { browserId:source.browserId });
        refresh();
        focusFolderLocation();
      }
    };
  });
  for (const [name, folder] of recorded) {
    let allCovered = folder.hashes.size <= covered.size;
    if (allCovered) {
      for (const hash of folder.hashes) {
        if (covered.has(hash)) continue;
        allCovered = false;
        break;
      }
    }
    if (allCovered) continue;
    const matches = imports.filter(source => source.sourceName === name);
    const id = String(matches[0].id);
    entries.push({ ...folder, name:`${name} · Recorded`, key:`recorded:${name}`,
      ignore:CLIENT && matches.length === 1 ? () => ignoreTargetForImport(id, '') : null,
      open:() => void openFolder(id)
    });
  }
  return entries.sort(sortFolderNames);
}

function refresh() {
  cancelAnimationFrame(frame);
  clearTimeout(refreshTimer);
  frame = refreshTimer = 0;
  refreshPending = false;
  if (!CLIENT || !library() || exactView()) return;
  const local = scope()?.current() ? scope() : null;
  const { importId, sourceName, path } = library().folderState();
  const canIgnore = CLIENT && importId && library().sources().filter(item => item.sourceName === sourceName).length === 1;
  const ignoreRecorded = relative => canIgnore ? () => ignoreTargetForImport(importId, relative) : null;
  const parts = path ? path.split('/') : [];
  const crumbs = local?.trail() || (importId ? [sourceName, ...parts].map((name, depth) => {
    const relative = parts.slice(0, depth).join('/');
    return { name, ignore:ignoreRecorded(relative), open:depth < parts.length ? () => void openFolder(importId, relative) : null };
  }) : []);
  renderFolderTrail(crumbs);
  if (pending) return renderFolderCards([], 'Loading folder…');
  if (failed) return renderFolderCards([], 'Couldn’t load this folder.', () => void openFolder(failed.importId, failed.path, failed.mode));
  const files = library().browseFiles();
  if (local) {
    const entry = local.listing();
    if (!entry?.data) return entry?.error
      ? renderFolderCards([], 'Couldn’t load folders.', local.reloadListing)
      : renderFolderCards([], 'Loading folders…');
    if (entry.data.ignored) return renderFolderCards([], 'Folder ignored');
    const relative = entry.path.slice(entry.root.length + 1);
    return renderFolderCards(childFolders(files, entry.data.files, entry.path).map(folder => {
      const target = join(relative, folder.name);
      return { ...folder, key:`local:${target}`, ignore:local.ignore(target), open:() => local.navigate(target) };
    }));
  }
  renderFolderCards(importId ? childFolders(files, library().folderContents()?.files, path).map(folder => {
    const target = join(path, folder.name);
    return { ...folder, key:`recorded:${target}`, ignore:ignoreRecorded(target), open:() => void openFolder(importId, target) };
  }) : rootCards(files));
}

function scheduleRefresh() {
  if (!CLIENT) return;
  refreshPending = true;
  // Folder navigation moves focus on the next frame. Only the full-library
  // root summary needs to run outside that frame and wait for scrolling.
  if (pending || failed || scope()?.current() || library()?.folderState().importId) {
    clearTimeout(refreshTimer);
    refreshTimer = 0;
    if (!frame) frame = requestAnimationFrame(refresh);
    return;
  }
  cancelAnimationFrame(frame);
  frame = 0;
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = 0;
    if (!window.mochimonoGridInteraction?.active?.()) refresh();
  }, 0);
}

window.addEventListener('mochimono:grid-interaction-end', () => {
  if (refreshPending) scheduleRefresh();
});

async function openFolder(importId, path = '', mode = 'push') {
  const request = pending = { importId, path, mode };
  failed = null;
  const moveFocus = mode === 'push' && bar.contains(document.activeElement);
  refresh();
  try {
    const loading = library().openFolder(importId, path);
    if (mode !== 'restore' && !path) {
      writeFolder(mode);
      window.scrollTo({ top:0, left:0, behavior:'auto' });
    }
    await loading;
    if (request !== pending) return;
    if (mode !== 'restore' && path) {
      writeFolder(mode);
      window.scrollTo({ top:0, left:0, behavior:'auto' });
    }
  } catch {
    if (request === pending) failed = request;
  } finally {
    if (request === pending) {
      pending = null;
      refresh();
      if (moveFocus && (document.activeElement === document.body || bar.contains(document.activeElement))) {
        if (failed) bar.querySelector('.browse-folder-status button').focus({ preventScroll:true });
        else focusFolderLocation();
      }
    }
  }
}

function restoreFolder() {
  if (!CLIENT || !library() || exactView()) return;
  const query = new URL(location.href).searchParams;
  const name = query.get('source');
  const source = name && library().sources().find(item => item.sourceName === name);
  if (name && !source) return;
  const id = String(source?.id || '');
  const path = id ? query.get('path') || '' : '';
  const current = library().folderState();
  if (!pending && current.importId === id && current.path === path) {
    if (failed && (failed.importId !== id || failed.path !== path)) { failed = null; scheduleRefresh(); }
    return;
  }
  if (pending?.importId === id && pending.path === path || failed?.mode === 'restore' && failed.importId === id && failed.path === path) return;
  void openFolder(id, path, 'restore');
}

window.addEventListener('mochimono:home', () => {
  pending = failed = null;
  refresh();
});
for (const event of ['mochimono:catalog-cache-restored', 'mochimono:catalog-updated', 'mochimono:library-ready', 'popstate']) {
  window.addEventListener(event, () => queueMicrotask(() => { restoreFolder(); scheduleRefresh(); }));
}
for (const event of ['mochimono:browse-results', 'mochimono:folder-changed', 'mochimono:view-changed', 'mochimono:source-folder-listing', 'mochimono:filters-changed']) {
  window.addEventListener(event, scheduleRefresh);
}
window.addEventListener('mochimono:browse-sources', event => { sources = event.detail; scheduleRefresh(); });

restoreFolder();
refresh();
