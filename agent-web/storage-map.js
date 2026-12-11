import { backupRequest } from './folder-review.js';
import { ageLabel, exactDate } from './folder-status.js';

const pane = document.querySelector('#storagePane');
export const storageMap = document.createElement('section');
storageMap.id = 'storageMap';
storageMap.className = 'backup-more storage-map';
storageMap.hidden = true;
storageMap.setAttribute('aria-label', 'Storage map');
storageMap.innerHTML = `<div class="map-layout">
    <div class="map-controls" data-loss-controls hidden>
      <h3 id="storageMapDriveLabel" class="map-heading">Simulate drive loss</h3>
      <div class="map-drives" data-loss-drives role="group" aria-labelledby="storageMapDriveLabel"></div>
      <p class="map-note" data-loss-note role="status" hidden></p>
    </div>
    <div class="map-content">
      <h3 class="map-heading">Folders</h3>
      <div data-map-message></div>
      <div class="map-folders" data-map-folders></div>
      <div class="map-space" data-map-space></div>
    </div>
  </div>`;
const find = selector => storageMap.querySelector(selector);
const list = find('[data-map-folders]');
const drives = find('[data-loss-drives]');
const message = find('[data-map-message]');
const disabledDrives = new Set();
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const n = value => Number(value).toLocaleString();
const bytes = value => {
  const units = ['B','KB','MB','GB','TB'];
  let unit = 0;
  for (; value >= 1000 && unit < units.length - 1; unit++) value /= 1000;
  return `${n(Math.round(value * 10) / 10)} ${units[unit]}`;
};
const goalName = {disposable:'Storage only',normal:'Back up',important:'Back up off-site',critical:'Back up off-site'};
const fileLink = (hash, path) => `<button type="button" class="action-link" data-copies="${esc(hash)}">${esc(path || hash)}</button>`;
const folderKey = (device, path) => JSON.stringify([device,path]);
const requestMap = (params, signal) => backupRequest(`/api/client/protection/storage-map?${params}`, {signal});
let state, inventory = {}, locations = [], overviewRequest, activeDetail, sourceKey;
let folders = new Map();
const cache = new Map();

function cachedMap(key) {
  const entry = cache.get(key);
  return entry && Date.now() - entry.at < 30_000 ? entry.result : null;
}

function rememberMap(key, result) {
  cache.delete(key);
  if (cache.size >= 32) cache.delete([...cache.keys()].find(key => key !== ''));
  cache.set(key, {result, at:Date.now()});
}

function reportFailure(source, error) {
  window.dispatchEvent(new CustomEvent('mochimono:cloud-detail-status', {detail:{source,status:error?.status}}));
}

function badge(label, tone = '') {
  return `<span class="map-badge ${tone}">${esc(label)}</span>`;
}

function renderOverview() {
  const map = inventory.map;
  const device = state.localState.settings.device;
  folders = new Map((map?.folders || []).map(folder => [folderKey(folder.deviceName,folder.path),folder]));
  for (const stat of state.stats.filter(stat => stat.protected)) {
    const key = folderKey(device,stat.path);
    folders.set(key,{deviceName:device,path:stat.path,...folders.get(key),local:stat});
  }
  for (const {dataset:d} of pane.querySelectorAll('[data-browser-folder][data-source-cloud="1"]')) {
    const recorded = [...folders].find(([,folder]) => folder.deviceName.startsWith('Browser:') && folder.importId && folder.importId === Number(d.folderImportId));
    const key = recorded?.[0] || `browser:${d.browserFolder}`;
    folders.set(key,{path:d.browserPath,...recorded?.[1],browser:d});
  }
  if (map?.remoteOnly) folders.set('remote',{path:'Remote only',remote:true});
  list.innerHTML = [...folders].map(([key,folder]) => {
    const name = folder.remote ? folder.path : folder.path.split(/[\\/]/).filter(Boolean).at(-1) || folder.path;
    const count = folder.local?.files ?? (folder.browser?.sourceFiles ? Number(folder.browser.sourceFiles) : folder.indexed);
    const confirmedAt = folder.local?.lastSynced || folder.browser?.sourceConfirmed;
    const age = count !== 0 && ageLabel(confirmedAt);
    const sync = age ? `Backed up <time datetime="${esc(confirmedAt)}" data-relative-time="${esc(confirmedAt)}" title="${esc(exactDate(confirmedAt))}">${esc(age)}</time>` : '';
    const meta = [esc(!folder.local && !folder.browser ? folder.deviceName : ''), count != null && `${n(count)} ${count === 1 ? 'path' : 'paths'}`, sync].filter(Boolean).join(' · ');
    return `<details class="map-folder" data-map-folder="${esc(key)}"><summary class="map-folder-head">
      <span class="map-chevron" aria-hidden="true"></span><span class="map-folder-name"><strong>${esc(name)}</strong>${meta ? `<small>${meta}</small>` : ''}</span>
      </summary><div class="map-folder-detail" data-folder-detail></div></details>`;
  }).join('') || '<p class="map-note map-empty">No folders selected for backup</p>';
  const space = inventory.space || [];
  find('[data-map-space]').innerHTML = space.length ? `<details hidden><summary>Space needed · last plan</summary><ul>${space.map(item => `<li>${esc(item.folder)} · ${bytes(item.bytes)} more on one drive</li>`).join('')}</ul></details>` : '';
  renderDrives();
}

function renderDrives() {
  const available = inventory?.map?.drives || [];
  drives.innerHTML = available.map(drive => `<button type="button" data-drive="${esc(drive.id)}" aria-pressed="${!disabledDrives.has(drive.id)}"><i aria-hidden="true"></i><span>${esc(drive.name)}</span>${drive.unknown ? '<abbr title="Unknown disk" aria-label="Unknown disk">?</abbr>' : ''}</button>`).join('');
  find('[data-loss-controls]').hidden = !available.length;
  const note = find('[data-loss-note]');
  note.textContent = !disabledDrives.size ? '' : available.some(drive => drive.unknown && disabledDrives.has(drive.id))
    ? 'Unknown disk off · no copy can be confirmed independent' : 'Simulation active · copies on unknown disks excluded';
  note.hidden = !note.textContent;
  const space = find('[data-map-space] details');
  if (space) space.hidden = Boolean(disabledDrives.size);
}

function renderDetail(entry, detail) {
  const {folder, box, after} = entry;
  if (!detail) { box.textContent = 'No protection records'; return; }
  const online = new Map(locations.map(item => [item.protectionId || item.backup?.meta?.id || item.targetId || (item.type === 'cloud' ? 'primary' : ''), item.online]));
  const copies = detail.locations.map(location => {
    const reachable = location.id === `source:${state.localState.settings.device}` ? folder.local?.available : online.get(location.id);
    const notes = [reachable === false ? 'Offline' : reachable == null ? 'Reachability unknown' : '',
      location.smaller && `${n(location.smaller)} smaller`, location.unknown && `${n(location.unknown)} unverified`].filter(Boolean);
    return `<div class="map-copy"><span class="map-copy-name">${esc(location.name)}${notes.length ? `<small>${notes.join(' · ')}</small>` : ''}</span><span>${n(location.verified)}</span></div>`;
  }).join('');
  const localRevision = folder.local && state.stats.find(stat => stat.path === folder.local.path)?.sourceRevision;
  const fresh = folder.remote || (!folder.publishing && (folder.local ? entry.sourceRevision != null && entry.sourceRevision === localRevision
    : folder.browser ? folder.browser.sourceChecked === '1' && folder.publishedAt >= folder.browser.sourceSynced : false));
  const recorded = !fresh && !detail.simulated;
  const badges = [!detail.simulated && !folder.remote && detail.cloudVerified > 0 && badge(`${n(detail.cloudVerified)} verified in Cloud`, 'good'),
    detail.noOriginal > 0 && (detail.simulated || folder.remote) && badge(`${n(detail.noOriginal)} without a known verified original`, 'lost'),
    !recorded && detail.needsOffsite > 0 && badge(`${n(detail.needsOffsite)} need an off-site copy`, 'warn'),
    !recorded && detail.needsIndependentDrive > 0 && badge(`${n(detail.needsIndependentDrive)} need another drive`, 'warn'),
    detail.unchecked > 0 && badge(`${n(detail.unchecked)} paths not yet indexed by hash`, 'warn')].filter(Boolean).join(' ');
  const links = files => files.map(file => `<li>${fileLink(file.hash,file.path)}</li>`).join('');
  const selection = folder.local?.scope || folder.browser?.sourceScope;
  const scope = folder.remote ? '' : [folder.path, goalName[folder.goal], selection && (selection === 'all' ? 'All files' : 'Media only')].filter(Boolean).map(esc).join(' · ') + ' · ';
  box.innerHTML = `<p class="map-note">${scope}${after != null || detail.next != null ? 'This page · ' : ''}${n(detail.files)} paths · ${bytes(detail.bytes)}${fresh ? '' : ' · Recorded coverage'}</p>
    ${badges}${copies ? `<div class="map-coverage" role="group" aria-label="Verified originals by location"><div class="map-coverage-head"><span>Locations</span><span>Verified originals</span></div>${copies}</div>` : ''}
    ${detail.cloudUnconfirmed.length ? `<details><summary>Cloud original not confirmed · ${n(detail.cloudUnconfirmed.length)}</summary><ul>${links(detail.cloudUnconfirmed)}</ul></details>` : ''}
    ${detail.attention.length ? `<details><summary>${recorded ? 'Protection goal not confirmed' : 'Protection goal not met'} · ${n(detail.attention.length)}</summary><ul>${links(detail.attention)}</ul></details>` : ''}
    ${detail.exceptions.length ? `<details><summary>Stronger protection</summary><ul>${detail.exceptions.map(file => `<li>${fileLink(file.hash,file.path)} · ${goalName[file.level]}</li>`).join('')}</ul></details>` : ''}
    ${folder.remote ? '<button type="button" class="action-link" data-open-remote>View remote-only files</button>' : ''}
    ${after != null ? '<button type="button" class="action-link" data-map-first>First page</button>' : ''}
    ${detail.next != null ? '<button type="button" class="action-link" data-map-next>Next page</button>' : ''}`;
  entry.next = detail.next;
}

function cancelDetail() {
  activeDetail?.controller.abort();
  activeDetail = null;
}

async function loadDetail(node, after = null) {
  cancelDetail();
  const folder = folders.get(node.dataset.mapFolder);
  const box = node.querySelector('[data-folder-detail]');
  if (!folder || (!folder.remote && folder.indexed == null)) {
    box.textContent = overviewRequest ? 'Loading copy records…' : 'Protection not checked';
    return;
  }
  const controller = new AbortController();
  const entry = activeDetail = {node,folder,box,controller,after};
  const query = new URLSearchParams([...disabledDrives].sort().map(id => ['exclude', id]));
  if (folder.remote) query.set('remote','1');
  else { query.set('device',folder.deviceName); query.set('path',folder.path); }
  if (after != null) query.set('after',after);
  const key = query.toString();
  const cached = cachedMap(key);
  if (!cached) box.textContent = 'Loading copies…';
  try {
    const result = cached || await requestMap(query,controller.signal);
    if (activeDetail !== entry) return;
    if (!cached) rememberMap(key, result);
    reportFailure('map-folder');
    entry.sourceRevision = result.sourceRevision;
    renderDetail(entry,result.map);
  } catch (error) {
    if (activeDetail !== entry) return;
    reportFailure('map-folder',error);
    box.innerHTML = `<details><summary>Copy details unavailable</summary><p>${esc(error.message)}</p></details><button type="button" class="action-link" data-map-retry>Retry</button>`;
  }
}

function openFolder(source, key) {
  const selected = [...list.querySelectorAll('[data-map-folder]')].find(node => {
    if (!source) return node.dataset.mapFolder === key;
    const folder = folders.get(node.dataset.mapFolder);
    return source.browserFolder ? folder?.browser?.browserFolder === source.browserFolder : folder?.local?.path === source.folderPath;
  });
  if (selected) {
    selected.open = true;
    if (source) selected.scrollIntoView({block:'nearest'});
  }
}

async function refresh(source) {
  overviewRequest?.abort();
  overviewRequest = null;
  const openKey = list.querySelector('[data-map-folder][open]')?.dataset.mapFolder;
  cancelDetail();
  const cached = cachedMap('');
  inventory = cached || {};
  message.textContent = cached ? '' : 'Loading copy records…';
  renderOverview();
  openFolder(source, openKey);
  if (cached) return;
  const controller = overviewRequest = new AbortController();
  try {
    const result = await requestMap('',controller.signal);
    if (overviewRequest !== controller) return;
    overviewRequest = null;
    const currentKey = list.querySelector('[data-map-folder][open]')?.dataset.mapFolder;
    rememberMap('', result);
    inventory = result;
    reportFailure('map');
    message.textContent = '';
    const ids = new Set(inventory.map?.drives.map(drive => drive.id));
    for (const id of disabledDrives) if (!ids.has(id)) disabledDrives.delete(id);
    renderOverview();
    openFolder(currentKey ? null : source, currentKey);
  } catch (error) {
    if (overviewRequest !== controller) return;
    overviewRequest = null;
    reportFailure('map',error);
    renderOverview();
    openFolder(source, openKey);
    message.innerHTML = `<details><summary>Map details unavailable</summary><p>${esc(error.message)}</p></details><button type="button" class="action-link" data-reload-map>Retry</button>`;
  }
}

export function setStorageMapOpen(open, source) {
  if (storageMap.hidden === !open && !source) return;
  storageMap.hidden = !open;
  if (open) void refresh(source);
  else {
    overviewRequest?.abort();
    overviewRequest = null;
    cancelDetail();
    reportFailure('map');
    reportFailure('map-folder');
  }
}

export function invalidateStorageMap() {
  cache.clear();
  if (!storageMap.hidden) void refresh();
}

export function updateStorageMap(detail) {
  state = detail;
  const {server, device, connectionRevision} = state.localState.settings;
  const key = JSON.stringify([server, device, connectionRevision, state.stats.filter(stat => stat.protected)
    .map(stat => [stat.path, stat.available, stat.lastSynced, stat.scope])]);
  if (sourceKey !== key) {
    sourceKey = key;
    invalidateStorageMap();
  }
}
window.addEventListener('mochimono:sources-changed', invalidateStorageMap);
window.addEventListener('mochimono:protection-changed', invalidateStorageMap);
window.addEventListener('mochimono:storage-map-locations', event => { locations = event.detail; });
list.addEventListener('toggle', event => {
  const node = event.target;
  if (!list.contains(node) || !node.matches('[data-map-folder]')) return;
  if (!node.open) { if (activeDetail?.node === node) cancelDetail(); return; }
  for (const other of list.querySelectorAll('[data-map-folder][open]')) if (other !== node) other.open = false;
  void loadDetail(node);
}, true);
drives.addEventListener('click', event => {
  const id = event.target.closest('[data-drive]')?.dataset.drive;
  if (!id) return;
  if (!disabledDrives.delete(id)) disabledDrives.add(id);
  renderDrives();
  drives.querySelectorAll('[data-drive]').forEach(button => { if (button.dataset.drive === id) button.focus(); });
  if (activeDetail?.node.open) void loadDetail(activeDetail.node,activeDetail.after);
});
storageMap.addEventListener('click', event => {
  const hash = event.target.closest('[data-copies]')?.dataset.copies;
  if (hash) window.mochimonoNavigationShell.open({file:hash,copies:'1'});
  if (event.target.closest('[data-open-remote]')) window.mochimonoNavigationShell.open({protection:'remote-only',type:'all'});
  if (event.target.closest('[data-reload-map]')) void refresh();
  if (!activeDetail) return;
  const {node, after, next} = activeDetail;
  if (event.target.closest('[data-map-first]')) void loadDetail(node);
  if (event.target.closest('[data-map-next]')) void loadDetail(node,next);
  if (event.target.closest('[data-map-retry]')) void loadDetail(node,after);
});
