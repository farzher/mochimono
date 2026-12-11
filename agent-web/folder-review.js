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
  if (!response.ok) throw Object.assign(new Error(data.error || response.statusText), {status:response.status});
  return data;
}
export function sourcesChanged() {
  window.dispatchEvent(new CustomEvent('mochimono:sources-changed'));
}
export async function setFolderGoal(path, scope, goal, backupSchedule) {
  const state = await backupRequest('/api/state?local=1');
  const source = state.settings?.folders?.find(folder => String(folder.path).replace(/[\\/]+$/,'').toLowerCase() === path.replace(/[\\/]+$/,'').toLowerCase());
  if (goal === 'browse') {
    if (source?.protected !== false && source) await backupRequest('/api/folders/browse',{method:'POST',body:{path,scope}});
    else await backupRequest('/api/browse-folders',{method:'POST',body:{path,scope}});
  } else if (source?.protected === false) {
    await backupRequest('/api/browse-folders',{method:'POST',body:{path,scope}});
    await backupRequest('/api/browse-folders/protect',{method:'POST',body:{path,level:goal,backupSchedule}});
  } else await backupRequest('/api/folders',{method:'POST',body:{path,scope,level:goal,backupSchedule}});
  sourcesChanged();
}

const dialog = document.createElement('dialog');
dialog.className = 'folder-review-dialog';
dialog.setAttribute('aria-labelledby', 'folderReviewTitle');
dialog.innerHTML = `<div class="dialog-head"><div><h3 id="folderReviewTitle"></h3><p class="picker-subtitle">Originals stay in their folders.</p></div></div>
  <div data-review-list></div>
  <div class="folder-review-footer"><p class="backup-note" data-review-total></p><div class="backup-error" role="status" data-review-error></div>
  <div class="dialog-actions"><button class="secondary" data-review-close>Cancel</button><div class="spacer"></div><button class="primary" data-review-start disabled></button></div></div>`;
document.body.append(dialog);
let items = [], generation = 0, saving = false, cloudConnected = false;
const list = dialog.querySelector('[data-review-list]');
const start = dialog.querySelector('[data-review-start]');
const close = dialog.querySelector('[data-review-close]');
const error = dialog.querySelector('[data-review-error]');

function notify(text, duration = 3500) {
  const toast = document.querySelector('#toast');
  toast.textContent = text;
  toast.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => toast.classList.remove('show'), duration);
}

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
  close.textContent = saving ? 'Continue in background' : 'Cancel';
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
export async function reviewFolders(paths, { goal, scope, backupSchedule } = {}) {
  if (!paths.length) return;
  if (saving) {
    notify('Folder changes are still being applied.');
    return;
  }
  const mine = ++generation;
  items = [];
  dialog.querySelector('h3').textContent = goal !== undefined ? 'Review backup' : paths.length === 1 ? 'Review folder' : `Review ${paths.length} folders`;
  error.textContent = '';
  list.innerHTML='<p class="backup-note">Checking folder settings…</p>';
  totals();
  if(!dialog.open)dialog.showModal();
  let state, rules=[];
  const key=value=>String(value).replace(/[\\/]+$/,'').toLowerCase();
  const selectedPaths=new Set(paths.map(key));
  try {
    state=await backupRequest('/api/state?local=1');
    if(goal===undefined&&(state.settings?.folders || []).some(folder=>selectedPaths.has(key(folder.path))&&folder.protected!==false&&folder.importId&&!folder.protectionLevel)) rules=(await backupRequest('/api/protection/rules')).rules || [];
  }catch(failure){if(mine===generation)error.textContent=failure.message;return;}
  if(mine!==generation||!dialog.open)return;
  cloudConnected = Boolean(state.settings?.hasToken);
  items = [...new Set(paths)].map(path => {
    const existing=state.settings?.folders?.find(folder=>key(folder.path)===key(path));
    const inherited=existing?.protected!==false&&existing ? existing.protectionLevel || rules.find(rule=>Number(rule.scopeId)===Number(existing.importId))?.level || 'normal' : 'browse';
    return {path,goal:goal ?? inherited,scope:scope ?? existing?.scope ?? 'all',
      backupSchedule:backupSchedule ?? existing?.backupSchedule ?? 'on-change',wasProtected:Boolean(existing&&existing.protected!==false)};
  });
  list.innerHTML = items.map((item,index) => `<section class="folder-review-row" data-review-index="${index}"><strong>${esc(item.path.split(/[\\/]/).filter(Boolean).at(-1) || item.path)}</strong><div class="folder-review-path" title="${esc(item.path)}">${esc(item.path)}</div>
    <p data-review-detail>Scanning locally…</p>
    <div class="backup-fields"><label>Backup plan<select data-review-goal><option value="browse">Don’t back up</option><option value="normal">Back up</option><option value="${item.goal === 'critical' ? 'critical' : 'important'}">Back up off-site</option>${item.goal==='disposable'?'<option value="disposable">Keep current storage setting</option>':''}</select></label>
    <label>Include<select data-review-scope><option value="all">All files</option><option value="media">Media</option></select></label>
    <label data-review-schedule-field ${item.goal === 'browse' ? 'hidden' : ''}>Automatic backup<select data-review-schedule><option value="on-change">Media on change</option><option value="daily">Daily</option></select></label></div></section>`).join('');
  for (const [index,item] of items.entries()) {
    const row = list.children[index];
    row.querySelector('[data-review-goal]').value = item.goal;
    row.querySelector('[data-review-scope]').value = item.scope;
    row.querySelector('[data-review-schedule]').value = item.backupSchedule;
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
  item.backupSchedule = row.querySelector('[data-review-schedule]').value;
  row.querySelector('[data-review-schedule-field]').hidden = item.goal === 'browse';
  totals();
});
close.onclick = () => dialog.close();
dialog.addEventListener('close', () => {
  generation++;
  if (saving) notify('Applying folder changes in the background.');
});
start.onclick = async () => {
  if (saving || start.disabled) return;
  const stopped=items.filter(item=>item.wasProtected&&item.goal==='browse'&&!item.applied);
  if(stopped.length&&!confirm(`Stop backing up ${stopped.length} ${stopped.length===1?'folder':'folders'}? Existing managed copies are kept for review. Your original files are unchanged.`))return;
  const incomplete = items.some(item => item.goal !== 'browse' && (item.estimate?.unreadable || item.estimate?.truncated));
  if (incomplete && !confirm('The scan is incomplete. Upload/storage may exceed the measured amount, and backup may remain incomplete until selected files can be read. Start backup?')) return;
  saving = true;
  error.textContent = '';
  dialog.querySelectorAll('select').forEach(select => select.disabled = true);
  totals();
  close.focus();
  try {
    for (const item of items) {
      if (item.applied) continue;
      await setFolderGoal(item.path,item.scope,item.goal,item.backupSchedule);
      item.applied = true;
    }
    document.querySelector('#filesFrame')?.contentWindow?.mochimonoClientBridge?.followLocalIndex?.(items.map(item => item.path));
    if (dialog.open) dialog.close();
    notify(items.some(item => item.goal !== 'browse') ? 'Backup scheduled' : items.length === 1 ? 'Folder added to library' : 'Folders added to library');
  } catch (failure) {
    if (dialog.open) error.textContent = failure.message;
    else notify(`Couldn’t finish applying folder changes: ${failure.message}`, 8000);
  } finally {
    saving = false;
    dialog.querySelectorAll('select').forEach(select => select.disabled = false);
    totals();
    sourcesChanged();
  }
};
