import { sourcesChanged } from './folder-review.js';

const style = document.createElement('style');
style.textContent = `
.source-ignore-dialog{width:min(480px,calc(100vw - 24px))}
.source-ignore-dialog .picker-path{overflow-wrap:anywhere}
.source-ignore-copy{margin:0 0 10px;color:var(--muted);font-size:12px;line-height:1.45}
.source-ignore-copy:empty,.source-ignore-status:empty{display:none}
.source-ignore-list{display:grid;gap:4px;max-height:260px;overflow:auto;padding-block:5px;border-block:1px solid var(--line);scrollbar-width:thin}
.source-ignore-empty{padding:8px;color:var(--muted);font-size:12px}
.source-ignore-item{display:flex;align-items:center;gap:8px;min-width:0;padding:2px 5px 2px 8px;border-radius:7px;background:var(--bg)}
.source-ignore-item code{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text);font-size:12px}
.source-ignore-item button{flex:none;width:30px;height:30px;padding:0;border-radius:7px;background:none;color:var(--muted);font-size:16px}
.source-ignore-item button:hover{background:var(--surface2);color:var(--text)}
.source-ignore-global{color:var(--muted);font-size:11px}
.source-ignore-add{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:6px;margin-top:10px}
.source-ignore-add input{flex:1 1 150px;width:auto;min-width:0}
.source-ignore-status{margin-top:8px;color:var(--muted);font-size:12px}.item-actions [data-source-ignore]{white-space:nowrap}
`;
document.head.append(style);

const dialog = document.createElement('dialog');
dialog.className = 'source-ignore-dialog';
dialog.setAttribute('aria-labelledby', 'sourceIgnoreTitle');
dialog.innerHTML = `
  <div class="dialog-head"><div><h3 id="sourceIgnoreTitle" data-ignore-title></h3><div class="picker-path" data-ignore-root></div></div><button type="button" class="icon" data-ignore-close aria-label="Close">×</button></div>
  <p class="source-ignore-copy" data-ignore-copy></p>
  <div class="source-ignore-list" data-ignore-list></div>
  <div class="source-ignore-add">
    <input data-ignore-input aria-label="Path to ignore">
    <button type="button" class="secondary" data-ignore-choose>Browse</button>
    <button type="button" class="primary" data-ignore-add>Ignore</button>
  </div>
  <div class="source-ignore-status" data-ignore-status role="status"></div>`;
document.body.append(dialog);

const rootNode = dialog.querySelector('[data-ignore-root]');
const listNode = dialog.querySelector('[data-ignore-list]');
const input = dialog.querySelector('[data-ignore-input]');
const status = dialog.querySelector('[data-ignore-status]');
let activeRoot = '';
let browserId = '';
let exclusions = [];
let globalFolders = [];

async function json(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers:{ 'content-type':'application/json', ...(options.headers || {}) },
    body:options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `${response.status} ${response.statusText}`);
  return data;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
}

function render() {
  dialog.querySelector('[data-ignore-title]').textContent = browserId ? 'Ignored paths' : activeRoot ? 'Ignored paths & patterns' : 'Ignored folders';
  dialog.querySelector('[data-ignore-copy]').textContent = browserId ? '' : activeRoot
    ? 'Use a path or pattern such as **/node_modules.'
    : 'Skipped across all local sources.';
  input.placeholder = browserId ? 'Relative path' : activeRoot ? 'Path or pattern' : 'Full folder path';
  dialog.querySelector('[data-ignore-choose]').hidden = Boolean(browserId);
  rootNode.hidden = !activeRoot;
  rootNode.textContent = activeRoot;
  rootNode.title = activeRoot;
  const entries = [
    ...exclusions.map(path => ({ path, global:false })),
    ...globalFolders.map(path => ({ path, global:true }))
  ];
  listNode.innerHTML = entries.length
    ? entries.map(({ path, global }) => `<div class="source-ignore-item"><code title="${escapeHtml(path)}">${escapeHtml(path || 'Entire folder')}</code>${global ? '<span class="source-ignore-global">Global</span>' : ''}<button type="button" data-include-path="${escapeHtml(path)}"${global ? ' data-include-global' : ''} title="Include again" aria-label="Include again">×</button></div>`).join('')
    : '<div class="source-ignore-empty">Nothing ignored yet.</div>';
}

async function load(root) {
  status.textContent = 'Loading…';
  const data = browserId ? await browserExclusions() : await json(root ? `/api/source-exclusions?path=${encodeURIComponent(root)}` : '/api/ignored-folders');
  exclusions = data.exclusions || [];
  globalFolders = data.ignoredFolders || [];
  render();
  status.textContent = '';
}

export async function openExclusions(root = '', browser = '') {
  activeRoot = root;
  browserId = browser;
  input.value = '';
  exclusions = [];
  globalFolders = [];
  render();
  dialog.showModal();
  try { await load(root); }
  catch (error) { status.textContent = error.message; }
}

dialog.querySelector('[data-ignore-close]').addEventListener('click', () => dialog.close());

async function browserExclusions(path,exclude) {
  const api = await window.mochimonoBrowserFolderShell.activate();
  return {exclusions:await api.updateIgnored(browserId,path,exclude)};
}

async function updateExclusions(change, global = !activeRoot) {
  if (browserId) return browserExclusions(change.exclude ?? change.include, change.exclude !== undefined);
  const data = await (global
    ? json('/api/ignored-folders', { method:'POST', body:change })
    : json('/api/source-exclusions', { method:'POST', body:{ path:activeRoot, ...change } }));
  sourcesChanged();
  return data;
}

dialog.querySelector('[data-ignore-choose]').addEventListener('click', async () => {
  try {
    const picked = await json('/api/pick-folder');
    if (picked.path) input.value = picked.path;
  } catch (error) { status.textContent = error.message; }
});

dialog.querySelector('[data-ignore-add]').addEventListener('click', async () => {
  const target = input.value.trim();
  if (!target || !confirm(`Ignore “${target}”?\n\nMatching backups go to Trash across the library, including identical files elsewhere. Originals stay on disk.`)) return;
  status.textContent = 'Updating…';
  try {
    const data = await updateExclusions({ exclude:target });
    exclusions = data.exclusions || [];
    input.value = '';
    render();
    status.textContent = 'Ignored.';
  } catch (error) { status.textContent = error.message; }
});
input.addEventListener('keydown', event => {
  if (event.key === 'Enter') dialog.querySelector('[data-ignore-add]').click();
});

listNode.addEventListener('click', async event => {
  const button = event.target.closest('[data-include-path]');
  if (!button) return;
  const path = button.dataset.includePath;
  const global = button.hasAttribute('data-include-global');
  if (global && !confirm('Remove this ignore rule for all sources?')) return;
  status.textContent = 'Updating…';
  try {
    const data = await updateExclusions({ include:path }, global || !activeRoot);
    if (global) globalFolders = globalFolders.filter(folder => data.exclusions.includes(folder));
    else exclusions = data.exclusions || [];
    render();
    status.textContent = 'Removed from the ignore list.';
  } catch (error) { status.textContent = error.message; }
});
