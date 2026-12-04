const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const bytes = number => {
  let value = Number(number) || 0, unit = 0;
  const units = ['B','KB','MB','GB','TB'];
  while (value >= 1000 && unit < units.length-1) { value /= 1000; unit++; }
  return `${unit ? value.toFixed(1) : value} ${units[unit]}`;
};
export async function backupRequest(path, options = {}) {
  const response = await fetch(path, { cache:'no-store', ...options, headers:{'content-type':'application/json',...options.headers}, body:options.body ? JSON.stringify(options.body) : undefined });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
}
export function sourcesChanged() {
  window.dispatchEvent(new CustomEvent('mochimono:sources-changed'));
}
export async function setFolderGoal(path, scope, goal) {
  const state = await backupRequest('/api/state');
  const source = state.settings?.folders?.find(folder => String(folder.path).replace(/[\\/]+$/,'').toLowerCase() === path.replace(/[\\/]+$/,'').toLowerCase());
  if (goal === 'browse') {
    if (source?.protected !== false && source) await backupRequest('/api/folders/browse',{method:'POST',body:{path,scope}});
    else await backupRequest('/api/browse-folders',{method:'POST',body:{path,scope}});
  } else if (source?.protected === false) {
    await backupRequest('/api/browse-folders',{method:'POST',body:{path,scope}});
    await backupRequest('/api/browse-folders/protect',{method:'POST',body:{path,level:goal}});
  } else await backupRequest('/api/folders',{method:'POST',body:{path,scope,level:goal}});
  sourcesChanged();
}

const dialog = document.createElement('dialog');
dialog.className = 'folder-review-dialog';
dialog.setAttribute('aria-labelledby', 'folderReviewTitle');
dialog.innerHTML = `<div class="dialog-head"><div><h3 id="folderReviewTitle"></h3><p class="picker-subtitle">Originals stay in their folders.</p></div><button class="icon" data-review-close aria-label="Close">×</button></div>
  <div data-review-list></div>
  <div class="folder-review-footer"><p class="backup-note" data-review-total></p><div class="backup-error" role="status" data-review-error></div>
  <div class="dialog-actions"><button class="secondary" data-review-close data-review-back>Cancel</button><div class="spacer"></div><button class="primary" data-review-start disabled></button></div></div>`;
document.body.append(dialog);
let items = [], generation = 0, saving = false, cloudConnected = false, onApplied;
const list = dialog.querySelector('[data-review-list]');
const start = dialog.querySelector('[data-review-start]');
const error = dialog.querySelector('[data-review-error]');

function totals() {
  let upload = 0, omitted = 0, backups = 0, unknown = false;
  for (const item of items) {
    if (item.goal === 'browse') continue;
    backups++;
    const estimate = item.estimate;
    if (!estimate || estimate.truncated || estimate.unreadable) unknown = true;
    if (!estimate) continue;
    const media = (estimate.kinds.image.bytes || 0) + (estimate.kinds.video.bytes || 0);
    upload += item.scope === 'media' ? media : estimate.bytes;
    if (item.scope === 'media') omitted += estimate.files - estimate.kinds.image.files - estimate.kinds.video.files;
  }
  const scanning = items.some(item => item.goal !== 'browse' && !item.estimate && !item.error);
  dialog.querySelector('[data-review-total]').textContent = !backups ? 'No automatic backup' : scanning ? 'Estimating upload…' :
    `${unknown ? 'Incomplete estimate · measured' : 'Upload: up to'} ${bytes(upload)} before deduplication.${omitted ? ` ${omitted.toLocaleString()} other files won’t be backed up.` : ''}${cloudConnected ? '' : ' Uploads wait until Cloud is connected.'}`;
  start.textContent = saving ? 'Saving…' : backups ? 'Start backup' : 'Add to library';
  start.disabled = saving || !items.length || scanning || items.some(item => item.error && item.goal !== 'browse');
}
function renderItem(item) {
  const row = list.querySelector(`[data-review-index="${items.indexOf(item)}"]`);
  const detail = row.querySelector('[data-review-detail]');
  const estimate = item.estimate;
  detail.textContent = item.error || (!estimate ? 'Scanning locally…' : `${estimate.truncated ? 'At least ' : ''}${estimate.files.toLocaleString()} ${estimate.files === 1 ? 'file' : 'files'} · ${bytes(estimate.bytes)}${estimate.unreadable ? ` · ${estimate.unreadable} unreadable areas` : ''}${estimate.excluded ? ` · ${estimate.excluded} excluded paths` : ''}`);
  row.querySelector('[data-review-detail]').classList.toggle('backup-error', Boolean(item.error || estimate?.unreadable || estimate?.truncated));
  totals();
}
export async function reviewFolders(paths, { goal, scope, onApplied:complete, back = false } = {}) {
  if (saving || !paths.length) return;
  const mine = ++generation;
  onApplied = complete;
  items = [];
  dialog.querySelector('h3').textContent = back ? (paths.length === 1 ? 'Review folder' : `Review ${paths.length} folders`) : 'Review backup';
  dialog.querySelector('[data-review-back]').textContent = back ? 'Back' : 'Cancel';
  error.textContent = '';
  list.innerHTML='<p class="backup-note">Checking folder settings…</p>';
  totals();
  if(!dialog.open)dialog.showModal();
  let state, rules=[];
  const key=value=>String(value).replace(/[\\/]+$/,'').toLowerCase();
  const selectedPaths=new Set(paths.map(key));
  try {
    state=await backupRequest('/api/state');
    if(goal===undefined&&(state.settings?.folders || []).some(folder=>selectedPaths.has(key(folder.path))&&folder.protected!==false&&folder.importId&&!folder.protectionLevel)) rules=(await backupRequest('/api/protection/rules')).rules || [];
  }catch(failure){if(mine===generation)error.textContent=failure.message;return;}
  if(mine!==generation||!dialog.open)return;
  cloudConnected = Boolean(state.settings?.hasToken);
  items = [...new Set(paths)].map(path => {
    const existing=state.settings?.folders?.find(folder=>key(folder.path)===key(path));
    let inherited=existing?.protected!==false&&existing ? existing.protectionLevel || rules.find(rule=>Number(rule.scopeId)===Number(existing.importId))?.level || 'normal' : 'browse';
    if(inherited==='critical')inherited='important';
    return {path,goal:goal ?? inherited,scope:scope ?? existing?.scope ?? 'all',wasProtected:Boolean(existing&&existing.protected!==false)};
  });
  list.innerHTML = items.map((item,index) => `<section class="folder-review-row" data-review-index="${index}"><strong>${esc(item.path.split(/[\\/]/).filter(Boolean).at(-1) || item.path)}</strong><div class="folder-review-path" title="${esc(item.path)}">${esc(item.path)}</div>
    <p data-review-detail>Scanning locally…</p>
    <div class="backup-fields"><label>Backup plan<select data-review-goal><option value="browse">Library only · no backup</option><option value="normal">Back up · 2 original copies</option><option value="important">Important · 3 copies, one off-site</option>${item.goal==='disposable'?'<option value="disposable">One copy · no redundancy</option>':''}</select></label>
    <label>Include<select data-review-scope><option value="all">All files</option><option value="media">Photos & videos only</option></select></label></div></section>`).join('');
  for (const [index,item] of items.entries()) {
    const row = list.children[index];
    row.querySelector('[data-review-goal]').value = item.goal;
    row.querySelector('[data-review-scope]').value = item.scope;
  }
  totals();
  for (const item of items) {
    if (mine !== generation || !dialog.open) return;
    try { item.estimate = await backupRequest('/api/client/protection/estimate-folder',{method:'POST',body:{path:item.path}}); }
    catch (failure) { item.error = failure.message; }
    if (mine !== generation || !dialog.open) return;
    renderItem(item);
  }
}
list.addEventListener('change', event => {
  const row = event.target.closest('[data-review-index]');
  if (!row) return;
  const item = items[Number(row.dataset.reviewIndex)];
  item.goal = row.querySelector('[data-review-goal]').value;
  item.scope = row.querySelector('[data-review-scope]').value;
  totals();
});
dialog.querySelectorAll('[data-review-close]').forEach(button => button.onclick = () => { if (!saving) dialog.close(); });
dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
dialog.addEventListener('close', () => { generation++; });
start.onclick = async () => {
  if (saving || start.disabled) return;
  const stopped=items.filter(item=>item.wasProtected&&item.goal==='browse'&&!item.applied);
  if(stopped.length&&!confirm(`Stop backing up ${stopped.length} ${stopped.length===1?'folder':'folders'}? Existing managed copies are kept for review. Your original files are unchanged.`))return;
  const incomplete = items.some(item => item.goal !== 'browse' && (item.estimate?.unreadable || item.estimate?.truncated));
  if (incomplete && !confirm('The scan is incomplete. Upload/storage may exceed the measured amount, and backup may remain incomplete until selected files can be read. Start backup?')) return;
  saving = true;
  dialog.querySelectorAll('select').forEach(select => select.disabled = true);
  totals();
  try {
    for (const item of items) { if (!item.applied) { await setFolderGoal(item.path,item.scope,item.goal); item.applied = true; } }
    document.querySelector('#filesFrame')?.contentWindow?.mochimonoClientBridge?.followLocalIndex?.(items.map(item => item.path));
    dialog.close();
    onApplied?.();
    if (onApplied) {
      const toast = document.querySelector('#toast');
      toast.textContent = items.some(item => item.goal !== 'browse') ? 'Backup scheduled' : items.length === 1 ? 'Folder added to library' : 'Folders added to library';
      toast.classList.add('show');
      clearTimeout(toast.timer);
      toast.timer = setTimeout(() => toast.classList.remove('show'), 3500);
    }
  } catch (failure) { error.textContent = failure.message; }
  finally { saving = false; dialog.querySelectorAll('select').forEach(select => select.disabled = false); totals(); sourcesChanged(); }
};
