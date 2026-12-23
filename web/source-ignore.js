import { quickMenu } from './quick-menu.js';

const client = document.documentElement.classList.contains('client-library');
const parts = path => String(path || '').replaceAll('\\','/').split('/').filter(Boolean);

async function request(url, body) {
  const response = await fetch(url, body ? {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)} : {cache:'no-store'});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Could not update ignored items');
  return data;
}

function fullPath(root, relative) {
  const separator = root.includes('\\') ? '\\' : '/';
  return relative ? `${root.replace(/[\\/]+$/,'')}${separator}${parts(relative).join(separator)}` : root;
}

function sourcesChanged() {
  if (client && window.parent !== window) window.parent.dispatchEvent(new CustomEvent('mochimono:sources-changed'));
  window.dispatchEvent(new CustomEvent('mochimono:sources-changed'));
}

export async function ignoreSource({root, path = '', browserId}, folder) {
  const name = parts(path || root).at(-1) || root;
  if (!confirm(`Ignore ${folder ? 'folder' : 'file'} “${name}”?\n\nMochimono will skip this ${folder ? 'folder' : 'file'}. Matching backups go to Trash across the library, including identical files elsewhere. Originals stay on disk.`)) return false;
  if (browserId) await window.mochimonoBrowserFolders.updateIgnored(browserId,path,true);
  else if (!path) await request('/api/ignored-folders',{exclude:root});
  else {
    if (/[*?]/.test(path)) throw new Error('This path contains wildcard characters. It can’t be ignored as a single path.');
    await request('/api/source-exclusions',{path:root,exclude:path});
  }
  sourcesChanged();
  void window.mochimonoLibrary?.refresh?.().catch(console.warn);
  return true;
}

export async function ignoreFromFile(hash, folder, point, onIgnored) {
  const targets = new Map();
  function add(root, file, browserId) {
    if (!root || !file) return;
    const path = folder ? parts(file).slice(0,-1).join('/') : file;
    targets.set(JSON.stringify([browserId,root,path]),{root,path,browserId});
  }
  if (client) {
    const local = await request(`/api/client/locations?hash=${encodeURIComponent(hash)}`);
    const roots = new Map((local.locations || []).filter(item => item.kind === 'local').map(item => [item.id,item.rootPath]));
    for (const [,id,path] of local.files || []) add(roots.get(id),path);
    for (const entry of window.mochimonoBrowserFolders?.sourcesForHash(hash) || []) add(entry.rootPath,entry.path,entry.id);
  }
  const file = window.mochimonoLibrary?.file(hash);
  if (!targets.size || (!folder && (file?.cloudBacked || file?.serverStored))) {
    if (folder) throw new Error('No source folder on this device');
    if (!confirm('Ignore this file? The stored copy goes to Mochimono Trash and won’t be imported again.')) return;
    const result = await request('/api/protection/trash',{hashes:[hash]});
    if (!result.count) throw new Error('No stored copy to ignore');
    window.mochimonoLibrary.ignore([hash]);
    window.mochimonoLocations?.refresh?.();
    onIgnored?.();
    return;
  }
  const apply = async target => { if (await ignoreSource(target,folder)) onIgnored?.(); };
  if (targets.size === 1) return apply(targets.values().next().value);
  quickMenu(folder ? 'Choose folder to ignore' : 'Choose file to ignore', point, [...targets.values()].map(target => ({
    label:parts(target.path || target.root).at(-1) || target.root,
    detail:fullPath(target.root,target.path),
    run:() => apply(target).catch(error => alert(error.message))
  })));
}

async function sourceRoots() {
  const {sources} = await request('/api/client/local-catalog/version');
  return (sources || []).map(source => ({root:source.path,importId:source.importId}));
}

export async function ignoreTargetForImport(importId,path) {
  const sources = await sourceRoots();
  const browser = await window.mochimonoBrowserFolders?.names() || [];
  const matches = [...sources, ...browser.map(source => ({root:source.rootPath || source.name,browserId:source.id,importId:source.importId}))]
    .filter(source => Number(source.importId) && String(source.importId) === String(importId));
  if (matches.length !== 1) throw new Error('Can’t identify this source folder. Open one of its files to ignore the containing folder.');
  return {...matches[0],path};
}

export async function ignoreTargetForTree(folder,path) {
  if (folder.kind === 'local') {
    if (/^[a-z]:$/i.test(path)) return {root:`${path}/`};
    if (/^[a-z]:\//i.test(path)) return {root:path};
    if (path === 'Root' || path.startsWith('Root/')) return {root:path.slice(4) || '/'};
  }
  const roots = folder.kind === 'browser'
    ? (await window.mochimonoBrowserFolders?.names() || []).filter(source => source.id === folder.browserId).map(source => ({root:source.rootPath || source.name,browserId:source.id}))
    : await sourceRoots();
  const matches = roots.map(source => {
    const root = source.root.replaceAll('\\','/');
    const prefix = (root.startsWith('/') ? ['Root', ...parts(root)] : /^[a-z]:\//i.test(root) ? [root.slice(0,2).toUpperCase(),...parts(root).slice(1)] : source.browserId ? ['Browser', ...parts(root)] : parts(root)).join('/');
    return {...source,prefix};
  }).filter(source => path === source.prefix || path.startsWith(`${source.prefix}/`))
    .sort((a,b) => b.prefix.length - a.prefix.length);
  if (!matches.length) throw new Error('This folder has no local source.');
  return {...matches[0],path:path.slice(matches[0].prefix.length).replace(/^\//,'')};
}

async function localIgnoreEntries() {
  const {folders, sources} = await request('/api/source-exclusions?all=1');
  return [
    ...folders.map(root => ({ name:root, include:() => request('/api/ignored-folders',{include:root}) })),
    ...sources.flatMap(({root, exclusions}) => exclusions.map(path => ({
      name:fullPath(root,path), include:() => request('/api/source-exclusions',{path:root,include:path})
    })))
  ];
}

async function browserIgnoreEntries() {
  const browser = window.mochimonoBrowserFolders;
  if (!browser) return [];
  return (await Promise.all((await browser.names()).map(async source => {
    const root = source.rootPath || source.name;
    return (await browser.updateIgnored(source.id)).map(path => ({
      name:fullPath(root,path), detail:'Browser folder', include:() => browser.updateIgnored(source.id,path,false)
    }));
  }))).flat();
}

async function trashIgnoreEntries() {
  const {files} = await request('/api/protection/trash');
  return files.map(file => ({ name:file.filename, detail:'Trash', include:async () => {
    await request('/api/protection/restore',{hashes:[file.hash]});
    void window.mochimonoLibrary?.refresh?.().catch(console.warn);
  } }));
}

const ignoredDialog = document.createElement('dialog');
ignoredDialog.className = 'library-ignored-dialog';
ignoredDialog.setAttribute('aria-labelledby', 'library-ignored-title');
ignoredDialog.innerHTML = `<header><h3 id="library-ignored-title">Ignored items</h3><form method="dialog"><button type="submit" aria-label="Close">×</button></form></header>
  <div class="library-ignored-list"></div><p role="status"></p>`;
document.body.append(ignoredDialog);
const ignoredList = ignoredDialog.querySelector('.library-ignored-list');
const ignoredStatus = ignoredDialog.querySelector('[role="status"]');

async function loadIgnored() {
  ignoredList.replaceChildren();
  ignoredStatus.textContent = 'Loading…';
  const results = await Promise.allSettled(client
    ? [localIgnoreEntries(), browserIgnoreEntries(), trashIgnoreEntries()]
    : [trashIgnoreEntries()]);
  if (!ignoredDialog.open) return;
  const entries = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  for (const entry of entries) {
    const row = document.createElement('div');
    const text = document.createElement('span');
    text.textContent = entry.name;
    text.title = entry.name;
    if (entry.detail) {
      const detail = document.createElement('small');
      detail.textContent = entry.detail;
      text.append(detail);
    }
    const include = document.createElement('button');
    include.type = 'button';
    include.textContent = 'Unignore';
    include.setAttribute('aria-label', `Unignore ${entry.name}`);
    include.onclick = async () => {
      include.disabled = true;
      try {
        await entry.include();
        sourcesChanged();
        const next = row.nextElementSibling || row.previousElementSibling;
        if (document.activeElement === include || document.activeElement === document.body) {
          (next?.querySelector('button') || ignoredDialog.querySelector('header button')).focus();
        }
        row.remove();
        if (!ignoredList.childElementCount && !ignoredStatus.textContent) ignoredStatus.textContent = 'Nothing ignored.';
      } catch (error) {
        include.disabled = false;
        ignoredStatus.textContent = error.message;
      }
    };
    row.append(text,include);
    ignoredList.append(row);
  }
  ignoredStatus.textContent = results.some(result => result.status === 'rejected') ? 'Some ignored items could not be loaded.'
    : entries.length ? '' : 'Nothing ignored.';
}

const filterMenu = document.querySelector('.library-filter-menu');
const ignoredButton = document.createElement('button');
ignoredButton.type = 'button';
ignoredButton.className = 'library-ignored-filter';
ignoredButton.textContent = 'Ignored items…';
export function openIgnoredItems() {
  ignoredDialog.showModal();
  void loadIgnored();
}

ignoredButton.onclick = () => {
  filterMenu.open = false;
  filterMenu.querySelector('summary').focus();
  openIgnoredItems();
};
filterMenu.querySelector('.library-filter-popover').append(ignoredButton);

export function ignoreFolderMenu(event, target, onIgnored) {
  event.preventDefault();
  quickMenu('Folder actions',{x:event.clientX,y:event.clientY},[{
    label:'Ignore folder…',
    run:async () => {
      try { if (await ignoreSource(await target(),true)) onIgnored?.(); }
      catch (error) { alert(error.message); }
    }
  }]);
}
