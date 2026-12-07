import { backupRequest, reviewFolders } from './folder-review.js';
import { reviewIntake } from './folder-intake.js';
import { readDropItems } from '/files/folder-drop-items.js';

const section = document.querySelector('.storage-folders-section');
let picking = false;

async function pickFolders() {
  if (picking) return;
  picking = true;
  try {
    const { paths } = await backupRequest('/api/pick-folder?multiple=1');
    if (paths.length) await reviewFolders(paths);
  } catch (error) {
    toast(error.message);
  } finally {
    picking = false;
  }
}

const dropOverlay = document.createElement('div');
dropOverlay.className = 'folder-drop-overlay';
dropOverlay.innerHTML = '<div><strong>Drop folders to add them</strong><p>Files stay where they are.</p></div>';
document.body.append(dropOverlay);
let dragDepth = 0;
const clean = value => String(value || '').trim();
const key = value => clean(value).replace(/[\\/]+$/, '').toLowerCase();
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
  if (paths.length) return reviewFolders(paths);
  toast('Couldn’t open the dropped folder. Use Add folders on the Backup page.');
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
    if (items.folders.length || items.inaccessible || paths.length) await openDroppedFolders(items,paths);
    else toast('Drop a folder, not individual files.');
  } catch (error) { toast(error.message || 'Could not open the dropped folder.'); }
});
document.getElementById('showFolderAdd').onclick = pickFolders;
window.mochimonoFolderDrop = { paths:droppedPaths, open:openDroppedFolders };
