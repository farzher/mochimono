import { bytes, copyAge, copyCard } from './file-info.js';
import { previewUrl } from './preview-url.js';

const viewer = document.querySelector('#viewer');
const viewerOpen = document.querySelector('#viewer-open');
const viewerClose = document.querySelector('#viewer-close');
const panel = document.querySelector('#viewerInfo');
const checkedSections = new WeakSet();

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[char]));
const currentHash = () => viewerOpen?.dataset.hash || '';

async function jsonRequest(path, options = {}) {
  const response = await fetch(path, { headers: { 'content-type':'application/json', ...(options.headers || {}) }, ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || response.statusText), { data, status:response.status });
  return data;
}

async function enrichManagedCopies(state, hash) {
  const copies = state.copies || [];
  const client = document.documentElement.classList.contains('client-library');
  const optional = path => jsonRequest(path, { signal:AbortSignal.timeout(3000) }).catch(() => null);
  const [detail, drives, free] = await Promise.all([
    window.mochimonoFileInfo?.copyDetails(hash),
    client && optional('/api/backups'),
    client && state.object?.state === 'active' && !state.excluded && optional(`/api/client/protection/free-local?hash=${hash}`)
  ]);
  const locations = new Map((detail?.local?.locations || []).map(location => [location.id,location]));
  const paths = new Map();
  const present = new Set();
  for (const [,id,path,onDisk] of detail?.local?.files || []) {
    const location = locations.get(id);
    if (!location) continue;
    const device = location.deviceName || 'This PC';
    const root = String(location.rootPath || '').replace(/[\\/]+$/,'');
    const full = `${root}${root.includes('\\') ? '\\' : '/'}${path}`;
    if (!paths.has(device)) paths.set(device,[]);
    paths.get(device).push(full);
    if (onDisk) present.add(device);
  }
  const connected = drives?.backups && new Map(drives.backups.map(backup => [backup.meta?.id, backup.path]));
  const displayCopies = copies.map(copy => {
    const drivePath = copy.kind === 'backup' ? connected?.get(copy.id) : '';
    return {
      ...copy,
      presentHere:copy.kind === 'source' && present.has(copy.deviceName),
      available:copy.kind === 'primary' ? true : copy.kind === 'backup' && connected ? connected.has(copy.id) : undefined,
      paths:copy.kind === 'source' ? paths.get(copy.deviceName) || [] : drivePath ? [drivePath] : []
    };
  });
  for (const [device,localPaths] of paths) {
    if (!displayCopies.some(copy => copy.kind === 'source' && copy.deviceName === device)) displayCopies.push({
      kind:'source', name:device, paths:localPaths, representation:'original', verified:false, presentHere:present.has(device)
    });
  }
  let localBackup = false;
  for (const backup of detail?.data?.backups || []) {
    const drivePath = connected?.get(backup.id);
    if (!drivePath || !backup.verifiedAt) continue;
    localBackup = true;
    if (!displayCopies.some(copy => copy.id === backup.id)) displayCopies.push({
      id:backup.id, kind:'backup', name:backup.name, representation:'original',
      verified:true, verifiedAt:backup.verifiedAt, paths:[drivePath]
    });
  }
  return { ...state, meets:!state.excluded && (state.meets || localBackup), displayCopies, freePath:free?.path };
}

function protectionCopyCard(copy) {
  const source = copy.kind === 'source';
  const primary = copy.kind === 'primary';
  const peer = copy.kind === 'peer';
  const role = source ? 'Source' : peer ? 'Encrypted backup' : primary ? 'Mochimono server' : 'Backup';
  const restriction = copy.encrypted && copy.recoveryReady !== true ? 'Recovery key not saved' : '';
  const status = copy.available === false ? 'Offline' : !copy.verified ? (copy.presentHere ? 'On this PC' : 'Unverified') : restriction ? 'Needs review' : 'Verified';
  const lastSeen = status === 'Offline' ? copy.lastSeen : source && status === 'Unverified' ? copy.verifiedAt : '';
  const recency = lastSeen ? `Seen ${copyAge(lastSeen)}` : '';
  const title = primary ? role : copy.name || copy.deviceName || role;
  return copyCard({ title, icon:source ? 'computer' : primary ? 'mochi' : peer ? 'cloud' : 'drive',
    meta:restriction || recency, status, tone:status === 'Verified' ? 'good' : 'warn', paths:copy.paths, filePaths:source, verifiedAt:copy.verifiedAt });
}

function sectionHtml(state, hash) {
  const lifecycle=String(state?.lifecycle||'current');
  const pending=state?.protectionState==='pending'||state?.protectionState==='preparing';
  const unlinked=lifecycle==='unlinked';
  const copyCards = (state.displayCopies || state.copies || []).map(protectionCopyCard).join('');
  const locations = copyCards ? `<div class="viewer-copy-grid">${copyCards}</div>` : '<p class="viewer-info-empty">No known copies.</p>';
  const freeAction = state.freePath ? `<div class="protection-review-actions"><button type="button" data-free-local="${esc(state.freePath)}">Free up space on this PC</button></div>` : '';
  const badge = state.meets ? 'Backed up' : pending ? 'Waiting for backup' : 'Not backed up';
  const badgeClass = state.meets ? 'good' : 'warn';

  if(state.excluded || state.object?.state==='deleted')return `<section class="viewer-info-section protection-detail" data-protection-section data-hash="${hash}">
    <div class="viewer-section-head"><h3>Copies</h3><span class="protection-state warn">Not backed up</span></div>
    <div class="protection-detail-summary"><strong>Excluded from automatic backup</strong><small>Source files are unchanged.</small></div>
    ${locations}
  </section>`;

  if(unlinked)return `<section class="viewer-info-section protection-detail" data-protection-section data-hash="${hash}">
    <div class="viewer-section-head"><h3>Copies</h3><span class="protection-state ${badgeClass}">${badge}</span></div>
    <div class="protection-detail-summary"><strong>No current source</strong><small>Stored copies remain.</small></div>
    ${locations}
    <div class="protection-review-actions"><button type="button" data-keep-remote>Keep stored</button></div>
    ${freeAction}
    <div class="protection-action-status" data-protection-status role="status"></div>
  </section>`;

  return `<section class="viewer-info-section protection-detail" data-protection-section data-hash="${hash}">
    <div class="viewer-section-head"><h3>Copies</h3><span class="protection-state ${badgeClass}">${badge}</span></div>
    ${locations}
    ${freeAction}
    <div class="protection-action-status" data-protection-status role="status"></div>
  </section>`;
}

function publishBackupStatus(hash, state) {
  window.mochimonoLibrary?.setBackupStatus(hash, {
    lifecycle:state.lifecycle, protectionState:state.protectionState,
    protected:state.meets, serverStored:state.copies.some(copy => copy.kind === 'primary')
  });
}

async function decorateDetails() {
  if (!panel || panel.hidden) return;
  const hash = currentHash();
  const copySection = panel.querySelector('[data-copy-section]');
  if (!hash || !copySection || checkedSections.has(copySection)) return;
  checkedSections.add(copySection);
  const isCurrent = section => section?.isConnected && !panel.hidden && hash === currentHash();
  let state;
  try {
    state = await jsonRequest(`/api/protection/objects/${hash}`, { signal:AbortSignal.timeout(6000) });
    if (!state || !Array.isArray(state.copies)) throw new Error('Invalid backup status');
    if (!isCurrent(copySection)) return;
    publishBackupStatus(hash, state);
    copySection.outerHTML = sectionHtml(state, hash);
  } catch {
    if (!isCurrent(copySection)) return;
    const note = copySection.querySelector('[data-copy-check]');
    if (note?.textContent === 'Checking…') note.textContent = 'Couldn’t check backup status';
    return;
  }
  const rendered = panel.querySelector('[data-protection-section]');
  try {
    const enriched = await enrichManagedCopies(state, hash);
    if (isCurrent(rendered) && !rendered.contains(document.activeElement) && !rendered.querySelector(':disabled')) {
      rendered.outerHTML = sectionHtml(enriched, hash);
    }
  } catch {}
}

function selectedHashes() {
  const exact = window.mochimonoSelection?.hashes?.();
  if (Array.isArray(exact)) return [...new Set(exact)];
  return [...new Set([...document.querySelectorAll('#files .selected[data-hash]')].map(item => item.dataset.hash))];
}

async function trash(hashes, ignore, source) {
  hashes = [...new Set((hashes || []).filter(hash => /^[a-f0-9]{64}$/.test(hash)))];
  if (!hashes.length) return;
  const noun = hashes.length === 1 ? 'file' : 'files';
  if (!confirm(`Move ${hashes.length.toLocaleString()} ${noun} to Mochimono Trash?\n\nYour source files are unchanged. Managed copies are kept until permanent deletion.`)) return;
  try {
    await jsonRequest('/api/protection/trash', { method:'POST', body:JSON.stringify({ hashes,ignore }) });
    window.mochimonoLibrary?.remove?.(hashes);
    window.mochimonoLocations?.refresh?.();
    if (source === 'viewer') viewerClose?.click();
    else window.mochimonoSelection?.clear?.();
  } catch (error) { alert(error.message); }
}

const trashDialog = document.createElement('dialog');
trashDialog.className = 'library-ignored-dialog trash-dialog';
trashDialog.setAttribute('aria-labelledby', 'trash-title');
trashDialog.innerHTML = `
  <header class="dialog-head"><div><h3 id="trash-title">Trash</h3><small data-total></small></div>
    <form method="dialog"><button class="icon" aria-label="Close">×</button></form>
  </header>
  <div class="trash-tools">
    <label><input type="checkbox"> <span>Select all</span></label>
    <button data-prev aria-label="Previous page">‹</button><small data-page></small><button data-next aria-label="Next page">›</button>
  </div>
  <div class="trash-list"></div>
  <p role="status"></p>
  <div class="dialog-actions">
    <button data-empty class="danger-text">Empty Trash</button>
    <button data-restore>Restore</button>
    <button data-delete class="danger-text">Delete forever</button>
  </div>`;
document.body.append(trashDialog);
const list = trashDialog.querySelector('.trash-list');
const status = trashDialog.querySelector('[role="status"]');
const selectAll = trashDialog.querySelector('.trash-tools input');
const previous = trashDialog.querySelector('[data-prev]');
const next = trashDialog.querySelector('[data-next]');
const empty = trashDialog.querySelector('[data-empty]');
const restore = trashDialog.querySelector('[data-restore]');
const remove = trashDialog.querySelector('[data-delete]');
const pageSize = 100;
let files = [];
let page = 0;
let busy = false;

function updateSelection() {
  const count = list.querySelectorAll(':checked').length;
  selectAll.checked = count > 0 && count === list.childElementCount;
  selectAll.indeterminate = count > 0 && !selectAll.checked;
  selectAll.nextElementSibling.textContent = count ? `${count} selected` : files.length > pageSize ? 'Select page' : 'Select all';
  restore.disabled = remove.disabled = !count;
  empty.disabled = !!count;
}

function renderTrash() {
  const pages = Math.ceil(files.length / pageSize);
  page = Math.max(0, Math.min(page, pages - 1));
  const size = files.reduce((sum, file) => sum + file.size, 0);
  trashDialog.querySelector('[data-total]').textContent = files.length ? `${files.length.toLocaleString()} ${files.length === 1 ? 'file' : 'files'} · ${bytes(size)}` : '';
  trashDialog.querySelector('.trash-tools').hidden = trashDialog.querySelector('.dialog-actions').hidden = !files.length;
  previous.hidden = next.hidden = pages <= 1;
  previous.disabled = !page;
  next.disabled = page + 1 >= pages;
  trashDialog.querySelector('[data-page]').textContent = pages > 1 ? `${page + 1} / ${pages}` : '';
  const rows = files.slice(page * pageSize, (page + 1) * pageSize);
  list.innerHTML = rows.map(file => {
    const preview = file.previewRevision ? `<img loading="lazy" alt="" src="${esc(previewUrl(file.hash, file.previewRevision))}">` : '';
    const type = file.mime?.split('/')[0] || 'file';
    return `<label><input type="checkbox" value="${file.hash}">
      <span class="trash-preview">${esc(type)}${preview}</span>
      <span class="trash-name"><strong title="${esc(file.filename)}">${esc(file.filename)}</strong>
        <small>${bytes(file.size)} · ${new Date(file.trashedAt).toLocaleDateString()}${file.ignored ? ' · Ignored' : ''}</small>
      </span></label>`;
  }).join('');
  list.scrollTop = 0;
  status.textContent = files.length ? '' : 'Trash is empty.';
  updateSelection();
}

list.addEventListener('error', event => { if (event.target.matches('img')) event.target.remove(); }, true);
list.onchange = updateSelection;
selectAll.onchange = () => {
  for (const box of list.querySelectorAll('input')) box.checked = selectAll.checked;
  updateSelection();
};
previous.onclick = () => { page--; renderTrash(); };
next.onclick = () => { page++; renderTrash(); };

async function loadTrash() {
  files = [];
  renderTrash();
  status.textContent = 'Loading…';
  const result = await jsonRequest('/api/protection/trash', { cache:'no-store' });
  files = result.files;
  renderTrash();
}

document.querySelector('#openTrash').onclick = async event => {
  const menu = event.currentTarget.closest('details');
  menu.open = false;
  menu.querySelector('summary').focus();
  trashDialog.showModal();
  if (busy) return;
  page = 0;
  busy = true;
  try { await loadTrash(); }
  catch (error) { status.textContent = error.message; }
  finally { busy = false; }
};

async function changeTrash(action, all = false) {
  if (busy) return;
  const hashes = all ? files.map(file => file.hash) : [...list.querySelectorAll(':checked')].map(box => box.value);
  if (!hashes.length) return;
  const count = `${hashes.length.toLocaleString()} ${hashes.length === 1 ? 'file' : 'files'}`;
  if (action === 'purge' && !confirm(`Permanently delete ${all ? 'all ' : ''}${count} from Trash?\n\nManaged copies, including backups, will be deleted. Source files will stay in place and won’t be imported again. This can’t be undone.`)) return;
  busy = true;
  trashDialog.querySelector('.trash-tools').inert = list.inert = trashDialog.querySelector('.dialog-actions').inert = true;
  try {
    for (let i = 0; i < hashes.length; i += 500) {
      status.textContent = `${action === 'purge' ? 'Deleting' : 'Restoring'} ${count}…`;
      await jsonRequest(`/api/protection/${action}`, { method:'POST', body:JSON.stringify({ hashes:hashes.slice(i, i + 500), confirm:action === 'purge' ? 'DELETE' : undefined }) });
    }
    await loadTrash();
  } catch (error) {
    await loadTrash().catch(() => {});
    status.textContent = error.message;
  } finally {
    busy = false;
    trashDialog.querySelector('.trash-tools').inert = list.inert = trashDialog.querySelector('.dialog-actions').inert = false;
    window.mochimonoLibrary?.refresh?.().catch(console.warn);
    window.mochimonoLocations?.refresh?.();
  }
}
restore.onclick = () => changeTrash('restore');
remove.onclick = () => changeTrash('purge');
empty.onclick = () => changeTrash('purge', true);

function interceptDelete(event) {
  const target = event.target.closest?.('#delete,#delete-ignore,#selectionDelete,#selectionIgnore');
  if (!target) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const viewerDelete = target.id === 'delete' || target.id === 'delete-ignore';
  const hashes = viewerDelete ? [currentHash()] : selectedHashes();
  trash(hashes, target.id === 'delete-ignore' || target.id === 'selectionIgnore', viewerDelete ? 'viewer' : 'selection');
}

async function keepRemote(button) {
  const section=button.closest('[data-protection-section]');
  const hash=section?.dataset.hash;
  if(!hash)return;
  button.disabled=true;
  const status=section.querySelector('[data-protection-status]');
  try{
    await jsonRequest('/api/protection/lifecycle',{method:'POST',body:JSON.stringify({hashes:[hash],mode:'remote-only'})});
    const state=await enrichManagedCopies(await jsonRequest(`/api/protection/objects/${hash}`),hash);
    section.outerHTML=sectionHtml(state,hash);
    await window.mochimonoLibrary?.refresh?.();
    window.dispatchEvent(new CustomEvent('mochimono:protection-changed',{detail:{hash,state}}));
  }catch(error){
    button.disabled=false;
    if(status)status.textContent=error.message;
  }
}

async function freeLocal(button) {
  const section = button.closest('[data-protection-section]');
  const hash = section.dataset.hash, path = button.dataset.freeLocal;
  if (!confirm(`Move this original to the OS Trash?\n\n${path}\n\nManaged copies won’t be deleted.`)) return;
  const status = section.querySelector('[data-protection-status]');
  button.disabled = true;
  status.textContent = 'Checking original and remaining backups…';
  try {
    await jsonRequest('/api/client/protection/free-local',{method:'POST',body:JSON.stringify({hash,path})});
  } catch (error) {
    button.disabled = false;
    status.textContent = error.message;
    return;
  }
  button.closest('.protection-review-actions').remove();
  for (const entry of section.querySelectorAll('.viewer-info-path')) if (entry.title === path) entry.remove();
  status.textContent = 'Moved to OS Trash. Managed copies were kept.';
  window.mochimonoLocations?.refresh?.();
  void window.mochimonoLibrary?.refresh?.();
  window.dispatchEvent(new CustomEvent('mochimono:protection-changed',{detail:{hash}}));
}

panel?.addEventListener('click',event=>{
  const button=event.target.closest('[data-keep-remote]');
  if(button)keepRemote(button);
  const free = event.target.closest('[data-free-local]');
  if (free) freeLocal(free);
});

document.addEventListener('click', interceptDelete, true);
if (panel) new MutationObserver(() => queueMicrotask(decorateDetails)).observe(panel, { childList:true,subtree:true });
window.addEventListener('mochimono:viewer-opened', () => queueMicrotask(decorateDetails));
viewerOpen?.addEventListener('click', () => setTimeout(decorateDetails));
