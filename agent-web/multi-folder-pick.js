import { backupRequest, reviewFolders } from './folder-review.js';
import { chooseLibraryFolder, reviewIntake } from './folder-intake.js';
import { readDropItems } from '/files/folder-drop-items.js';

const section = document.querySelector('.storage-folders-section');
const browser = document.createElement('dialog');
browser.className = 'multi-folder-browser';
browser.setAttribute('aria-labelledby', 'folderPickerTitle');
browser.innerHTML = `
  <div class="dialog-head"><div><h3 id="folderPickerTitle">Add folders</h3><p class="picker-subtitle">On the computer running Mochimono</p></div><button type="button" class="icon" data-browser-close aria-label="Close">×</button></div>
  <form class="folder-browser-path"><button type="button" class="secondary" data-browser-up aria-label="Parent folder" title="Parent folder" disabled>↑</button><input data-browser-path aria-label="Folder path" placeholder="Folder or drive path" spellcheck="false"><button class="secondary">Go</button></form>
  <label class="folder-browser-current"><input type="checkbox" data-browser-current disabled> Select this folder</label>
  <div class="folder-browser-list" data-browser-list aria-label="Subfolders"></div>
  <div class="folder-browser-selection" data-browser-selection hidden></div>
  <div class="folder-browser-footer"><button type="button" class="action-link" data-browser-device hidden>Pick from this device…</button><span class="spacer"></span><button type="button" class="secondary" data-browser-close>Cancel</button><button type="button" class="primary" data-browser-confirm disabled>Continue</button></div>`;
document.body.append(browser);
const find = selector => browser.querySelector(selector);
const pathInput = find('[data-browser-path]');
const list = find('[data-browser-list]');
const current = find('[data-browser-current]');
const up = find('[data-browser-up]');
const selection = find('[data-browser-selection]');
const next = find('[data-browser-confirm]');
const pickDevice = find('[data-browser-device]');
pickDevice.hidden = !window.showDirectoryPicker;
let listing, lastPath = '', generation = 0;
const selected = new Map();
const clean = value => String(value || '').trim();
const key = value => clean(value).replace(/[\\/]+$/, '').toLowerCase();
const folderIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>';

function renderSelection() {
  current.checked = Boolean(listing && selected.has(key(listing.path)));
  for (const box of list.querySelectorAll('[data-select-path]')) box.checked = selected.has(key(box.dataset.selectPath));
  selection.replaceChildren(...[...selected.values()].map(path => {
    const chip = document.createElement('button');
    const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || path;
    chip.type = 'button';
    chip.textContent = `${name} ×`;
    chip.title = path;
    chip.setAttribute('aria-label', `Deselect ${path}`);
    chip.onclick = () => {
      selected.delete(key(path));
      renderSelection();
      (selection.querySelector('button') || (current.disabled ? pathInput : current)).focus();
    };
    return chip;
  }));
  selection.hidden = !selected.size;
  next.disabled = !selected.size;
  next.textContent = selected.size ? `Review ${selected.size} ${selected.size === 1 ? 'folder' : 'folders'}` : 'Continue';
}

function select(path, checked) {
  if (checked) selected.set(key(path), path);
  else selected.delete(key(path));
  renderSelection();
}

function message(text, error = false) {
  const node = document.createElement('p');
  node.className = `folder-browser-empty${error ? ' backup-error' : ''}`;
  node.textContent = text;
  list.replaceChildren(node);
}

async function load(path = '') {
  const mine = ++generation;
  listing = null;
  current.checked = false;
  current.disabled = up.disabled = true;
  message('Loading folders…');
  try {
    const result = await backupRequest(`/api/client/folder-browser${path ? `?path=${encodeURIComponent(path)}` : ''}`);
    if (mine !== generation || !browser.open) return;
    listing = result;
    pathInput.value = lastPath = result.path;
    current.disabled = false;
    up.disabled = !result.parent;
    if (!result.directories.length) message('No subfolders');
    else list.replaceChildren(...result.directories.map(directory => {
      const row = document.createElement('div');
      row.className = 'folder-browser-row';
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.dataset.selectPath = directory.path;
      box.setAttribute('aria-label', `Select ${directory.name}`);
      label.append(box);
      const open = document.createElement('button');
      open.type = 'button';
      open.dataset.openPath = directory.path;
      open.innerHTML = `${folderIcon}<span></span><span aria-hidden="true">›</span>`;
      open.querySelector('span').textContent = directory.name;
      open.title = directory.path;
      row.append(label, open);
      return row;
    }));
    list.scrollTop = 0;
    renderSelection();
  } catch (error) {
    if (mine === generation && browser.open) message(error.message, true);
  }
}

function openBrowser(paths = []) {
  if (!browser.open) {
    selected.clear();
    browser.showModal();
    void load(lastPath);
  }
  for (const path of paths) selected.set(key(path), path);
  renderSelection();
}
find('form').addEventListener('submit', event => { event.preventDefault(); void load(pathInput.value.trim()); });
list.addEventListener('click', event => {
  const open = event.target.closest('[data-open-path]');
  if (open) void load(open.dataset.openPath).then(() => { if (browser.open && !current.disabled && document.activeElement === browser) current.focus(); });
});
list.addEventListener('change', event => { if (event.target.dataset.selectPath) select(event.target.dataset.selectPath,event.target.checked); });
current.onchange = () => { if (listing) select(listing.path,current.checked); };
up.onclick = () => { if (listing?.parent) void load(listing.parent); };
browser.querySelectorAll('[data-browser-close]').forEach(button => button.onclick = () => browser.close());
next.onclick = () => reviewFolders([...selected.values()], { onApplied:() => browser.close(), back:true });
pickDevice.onclick = () => chooseLibraryFolder(error => { if (error) message(error.message, true); }, folders => { browser.close(); reviewIntake(folders); });

const dropOverlay = document.createElement('div');
dropOverlay.className = 'folder-drop-overlay';
dropOverlay.innerHTML = '<div><strong>Drop folders to add them</strong><p>Files stay where they are.</p></div>';
document.body.append(dropOverlay);
let dragDepth = 0;
const absolutePath = value => /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(clean(value));
function uriPath(uri) {
  try {
    const url = new URL(uri);
    if (url.protocol !== 'file:') return '';
    let path = decodeURIComponent(url.pathname);
    if (/^\/[a-z]:\//i.test(path)) path = path.slice(1);
    if (url.hostname) path = `//${url.hostname}${path}`;
    return path.replaceAll('/', navigator.userAgent.includes('Windows') ? '\\' : '/');
  } catch { return ''; }
}
function droppedPaths(transfer) {
  const values = [];
  for (const file of transfer?.files || []) if (absolutePath(file.path)) values.push(file.path);
  for (const line of (transfer?.getData('text/uri-list') || '').split(/\r?\n/)) { const path = uriPath(line); if (path) values.push(path); }
  for (const line of (transfer?.getData('text/plain') || '').split(/\r?\n/)) if (absolutePath(line)) values.push(clean(line));
  return [...new Map(values.map(value => [key(value),value])).values()];
}
function toast(text) {
  const node = document.querySelector('#toast');
  node.textContent = text;
  node.classList.add('show');
  clearTimeout(node.timer);
  node.timer = setTimeout(() => node.classList.remove('show'), 2800);
}
function openDroppedFolders({ folders, inaccessible, files }, paths) {
  if (folders.length) return reviewIntake(folders, { inaccessible, looseFiles:files.length });
  if (!paths.length) toast('Couldn’t open the dropped folder. Select it instead.');
  openBrowser(paths);
}
const hasFolders = event => [...(event.dataTransfer?.types || [])].some(type => ['Files','text/uri-list','text/plain'].includes(type));
section.addEventListener('dragenter',event => { if (hasFolders(event)) { event.preventDefault(); dragDepth++; dropOverlay.classList.add('show'); } });
section.addEventListener('dragover',event => { if (hasFolders(event)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } });
section.addEventListener('dragleave',() => { dragDepth = Math.max(0,dragDepth-1); if (!dragDepth) dropOverlay.classList.remove('show'); });
section.addEventListener('drop',async event => {
  if (!hasFolders(event)) return;
  event.preventDefault(); dragDepth = 0; dropOverlay.classList.remove('show');
  const paths = droppedPaths(event.dataTransfer);
  try {
    const items = await readDropItems(event.dataTransfer);
    if (items.folders.length || items.inaccessible || paths.length) openDroppedFolders(items,paths);
    else toast('Drop a folder, not individual files.');
  } catch (error) { toast(error.message || 'Could not open the dropped folder.'); }
});
for (const id of ['clientAddFolders','showFolderAdd']) document.getElementById(id).onclick = () => openBrowser();
window.mochimonoAddFolders = () => openBrowser();
window.mochimonoFolderDrop = { paths:droppedPaths, open:openDroppedFolders };
