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
const destinationsById = new Map([['primary',{name:'Cloud'}]]);
window.addEventListener('mochimono:destination-options', ({detail}) => {
  destinationsById.clear();
  destinationsById.set('primary',{name:'Cloud'});
  for (const location of detail) {
    const id = location.protectionId || location.backup?.meta?.id || location.targetId;
    if (!id || !['backup','friend'].includes(location.type)) continue;
    destinationsById.set(id,{
      name:location.name, offline:!location.online, free:location.freeBytes,
      locked:location.type === 'friend' && !location.target?.keySaved
    });
  }
});
export const destinationName = id => destinationsById.get(id)?.name || 'Disconnected drive · ' + id.slice(0,8);
export function destinationChoices(selected, status = {}, parents = new Map()) {
  return [...new Set([...destinationsById.keys(),...selected,...parents.keys()])].map(id => {
    const option = destinationsById.get(id);
    const note = [option?.locked ? 'Save recovery key first' : option?.offline || !option ? 'Offline'
      : option.free != null ? bytes(option.free) + ' free' : '', selected.includes(id) ? status[id] : '',
      parents.has(id) ? 'Selected by ' + parents.get(id) : ''].filter(Boolean).join(' · ');
    return `<label><input type="checkbox" data-destination value="${esc(id)}" ${selected.includes(id) ? 'checked' : option?.locked || !option ? 'disabled' : ''}>
      <span>${esc(destinationName(id))}${note ? `<small>${esc(note)}</small>` : ''}</span></label>`;
  }).join('');
}
export const chosenDestinations = row => [...row.querySelectorAll('[data-destination]:checked')].map(input => input.value);
export const changedDestinations = (before,after) => before.length !== after.length || before.some(id => !after.includes(id));
export async function confirmDestinations(path,scope,before,after) {
  if (!changedDestinations(before,after)) return true;
  const changes = [];
  const destinations = after.filter(id => !before.includes(id));
  let result;
  if (destinations.length) {
    try {
      result = await backupRequest('/api/folders/destination-estimate',{method:'POST',body:{path,scope,destinations}});
    } catch {}
  }
  for (const id of destinations) {
    const data = result?.estimates[id];
    let estimate = 'Size unknown';
    if (data) {
      estimate = `${data.files.toLocaleString()} originals · ${bytes(data.bytes)}`;
      if (result.unknown || result.incomplete) estimate += ' + unchecked files';
      const free = destinationsById.get(id)?.free;
      if (free != null && data.bytes > free) estimate += ' · Not enough space';
    }
    changes.push('Add ' + destinationName(id) + ' — ' + estimate);
  }
  for (const id of before.filter(id => !after.includes(id))) changes.push('Stop backing up to ' + destinationName(id));
  return confirm(['Change backup destinations for ' + path + '?','',...changes,'','Estimates use indexed files. Existing copies will be kept.'].join('\n'));
}

export async function setFolderGoal(path, scope, goal, backupSchedule, destinations) {
  const state = await backupRequest('/api/state?local=1');
  const source = state.settings?.folders?.find(folder => String(folder.path).replace(/[\\/]+$/,'').toLowerCase() === path.replace(/[\\/]+$/,'').toLowerCase());
  if (goal === 'browse') {
    if (source?.protected !== false && source) await backupRequest('/api/folders/browse',{method:'POST',body:{path,scope}});
    else await backupRequest('/api/browse-folders',{method:'POST',body:{path,scope}});
  } else if (source?.protected === false) {
    if (scope !== source.scope) await backupRequest('/api/browse-folders',{method:'POST',body:{path,scope}});
    await backupRequest('/api/browse-folders/protect',{method:'POST',body:{path,backupSchedule,destinations}});
  } else await backupRequest('/api/folders',{method:'POST',body:{path,scope,backupSchedule,destinations}});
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

export function notify(text, duration = 3500) {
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
    upload += (item.scope === 'media' ? media : estimate.bytes) * item.destinations.length;
    if (item.scope === 'media') omitted += estimate.files - estimate.kinds.image.files - estimate.kinds.video.files;
  }
  const scanning = items.some(item => item.measuring);
  dialog.querySelector('[data-review-total]').textContent = !backups ? 'No automatic backup' : scanning ? 'Measuring…' : items.some(item => item.goal !== 'browse' && !item.estimate) ? 'Size calculated during backup' :
    `${unknown ? 'Incomplete estimate · measured' : 'Total to copy: up to'} ${bytes(upload)} before deduplication.${omitted ? ` ${omitted.toLocaleString()} other files won’t be backed up.` : ''}${cloudConnected ? '' : ' Uploads wait until Cloud is connected.'}`;
  close.textContent = saving ? 'Continue in background' : 'Cancel';
  start.textContent = saving ? 'Saving…' : backups ? 'Start backup' : 'Add to library';
  start.disabled = saving || !items.length || scanning || items.some(item => !item.destinations.length && item.goal !== 'browse');
}
function renderItem(item) {
  const row = list.querySelector(`[data-review-index="${items.indexOf(item)}"]`);
  const detail = row.querySelector('[data-review-detail]');
  const estimate = item.estimate;
  detail.textContent = item.error || (!estimate ? 'Measuring…' : `${estimate.truncated ? 'At least ' : ''}${estimate.files.toLocaleString()} ${estimate.files === 1 ? 'file' : 'files'} · ${bytes(estimate.bytes)}${estimate.unreadable ? ` · ${estimate.unreadable} unreadable areas` : ''}${estimate.excluded ? ` · ${estimate.excluded} excluded paths` : ''}`);
  row.querySelector('[data-review-detail]').classList.toggle('backup-error', Boolean(item.error || estimate?.unreadable || estimate?.truncated));
  totals();
}
export async function reviewFolders(paths, { goal, scope, backupSchedule, destinations } = {}) {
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
  let state;
  const key=value=>String(value).replace(/[\\/]+$/,'').toLowerCase();
  try {
    state=await backupRequest('/api/state?local=1');
  }catch(failure){if(mine===generation)error.textContent=failure.message;return;}
  if(mine!==generation||!dialog.open)return;
  cloudConnected = Boolean(state.settings?.hasToken);
  items = [...new Set(paths)].map(path => {
    const existing=state.settings?.folders?.find(folder=>key(folder.path)===key(path));
    const inherited = existing && existing.protected !== false ? 'normal' : 'browse';
    const parents = new Map();
    for (const parent of existing?.parents || []) for (const id of parent.destinations) {
      parents.set(id,parent.path + (parent.scope === 'media' ? ' (media)' : ''));
    }
    return {path,parents,previous:existing?.destinations, destinations:destinations ?? existing?.destinations ?? ['primary'],goal:goal ?? inherited,scope:scope ?? existing?.scope ?? 'all',
      backupSchedule:backupSchedule ?? existing?.backupSchedule ?? 'on-change',wasProtected:Boolean(existing&&existing.protected!==false)};
  });
  list.innerHTML = items.map((item,index) => `<section class="folder-review-row" data-review-index="${index}"><strong>${esc(item.path.split(/[\\/]/).filter(Boolean).at(-1) || item.path)}</strong><div class="folder-review-path" title="${esc(item.path)}">${esc(item.path)}</div>
    <p data-review-detail><button type="button" class="action-link" data-measure>Estimate size</button></p>
    <div class="backup-fields"><label>Backup<select data-review-goal><option value="browse">Don’t back up</option><option value="normal">Back up</option></select></label>
    <label>Include<select data-review-scope><option value="all">All files</option><option value="media">Media</option></select></label>
    <label data-review-schedule-field ${item.goal === 'browse' ? 'hidden' : ''}>Automatic backup<select data-review-schedule><option value="on-change">Media on change</option><option value="daily">Daily</option></select></label></div>
    <fieldset class="destination-choices" data-review-destinations ${item.goal === 'browse' ? 'hidden' : ''}><legend>Back up to</legend>${destinationChoices(item.destinations,{},item.parents)}</fieldset></section>`).join('');
  for (const [index,item] of items.entries()) {
    const row = list.children[index];
    row.querySelector('[data-review-goal]').value = item.goal;
    row.querySelector('[data-review-scope]').value = item.scope;
    row.querySelector('[data-review-schedule]').value = item.backupSchedule;
  }
  totals();
  for (const [index,item] of items.entries()) {
    list.children[index].querySelector('[data-measure]').onclick = async () => {
      if (saving) return;
      item.measuring = true;
      renderItem(item);
      try { item.estimate = await backupRequest('/api/client/protection/estimate-folder',{method:'POST',body:{path:item.path}}); }
      catch (failure) { item.error = failure.message; }
      if (mine !== generation || !dialog.open) return;
      item.measuring = false;
      renderItem(item);
    };
  }
}
window.addEventListener('mochimono:destination-options', () => {
  if (!dialog.open || saving) return;
  for (const [index,item] of items.entries()) {
    const choices = list.children[index]?.querySelector('[data-review-destinations]');
    if (choices && !choices.contains(document.activeElement)) choices.innerHTML =
      '<legend>Back up to</legend>' + destinationChoices(item.destinations,{},item.parents);
  }
});
list.addEventListener('change', event => {
  const row = event.target.closest('[data-review-index]');
  if (!row) return;
  const item = items[Number(row.dataset.reviewIndex)];
  item.goal = row.querySelector('[data-review-goal]').value;
  item.scope = row.querySelector('[data-review-scope]').value;
  item.backupSchedule = row.querySelector('[data-review-schedule]').value;
  item.destinations = chosenDestinations(row);
  row.querySelector('[data-review-destinations]').hidden = item.goal === 'browse';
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
  dialog.querySelectorAll('select,fieldset').forEach(select => select.disabled = true);
  totals();
  close.focus();
  try {
    for (const item of items) {
      if (item.applied) continue;
      if (item.previous && item.goal !== 'browse' && !await confirmDestinations(item.path,item.scope,item.previous,item.destinations)) return;
    }
    for (const item of items) {
      if (item.applied) continue;
      await setFolderGoal(item.path,item.scope,item.goal,item.backupSchedule,item.destinations);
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
    dialog.querySelectorAll('select,fieldset').forEach(select => select.disabled = false);
    totals();
    sourcesChanged();
  }
};
