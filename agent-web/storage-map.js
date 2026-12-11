import { backupRequest } from './folder-review.js';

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
      <p class="map-note" data-map-message role="status" hidden></p>
      <div class="map-folders" data-map-folders hidden></div>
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
const folderKey = (browserId, device, path) => browserId ? `browser:${browserId}` : `device:${device}:${path}`;
let state, inventory, locations = [], request = 0, renderedRows, pendingFolder;

function badge(label, tone = '', description = label) {
  return `<span class="map-badge ${tone}" title="${esc(description)}">${esc(label)}</span>`;
}

function copyStatus(recorded) {
  if (recorded.noOriginal) return badge(`${n(recorded.noOriginal)} without original`, 'lost', 'No known verified original remaining');
  if (recorded.needsOffsite) return badge('Needs off-site copy', 'warn');
  if (recorded.needsIndependentDrive) return badge('Needs another drive', 'warn');
  return recorded.needsBackup ? badge('Needs backup', 'warn') : badge('Backed up');
}

function render() {
  if (!state || !inventory) return;
  const {model, localState, stats} = state;
  const localDevice = localState.settings.device;
  const map = inventory.map;
  const available = new Map(locations.map(item => [item.protectionId || item.backup?.meta?.id || item.targetId || (item.type === 'cloud' ? 'primary' : ''), item.online]));
  for (const peer of model?.peers || []) available.set(peer.id,peer.online);
  const folders = stats.filter(stat => stat.protected).map(stat => {
    const source = localState.settings.folders.find(item => item.path === stat.path);
    return { ...stat, base:source?.protectionLevel || 'normal', importId:source?.importId, device:localState.settings.device,
      checked:stat.available && stat.lastSynced && !stat.lastError && !stat.pending };
  });
  for (const row of pane.querySelectorAll('[data-browser-folder][data-source-cloud="1"]')) {
    const d = row.dataset;
    folders.push({ path:d.browserPath, available:d.sourceHealth !== 'warn', base:d.protectionLevel || 'normal',
      browser:true, browserId:d.browserFolder, importId:Number(d.folderImportId), checked:d.sourceChecked === '1' && d.sourceHealth === 'ok' && !row.matches('.source-busy,.source-queued'),
      files:d.sourceFiles === '' ? null : Number(d.sourceFiles), lastSynced:d.sourceSynced });
  }
  for (const recorded of map?.folders || []) {
    const alreadyShown = folders.some(folder => folder.browser ? folder.importId && folder.importId === recorded.importId : folder.path === recorded.path && folder.device === recorded.deviceName);
    if (!alreadyShown && !recorded.deviceName.startsWith('Browser:') && recorded.deviceName !== localState.settings.device) {
      folders.push({path:recorded.path, device:recorded.deviceName, otherDevice:true, checked:false});
    }
  }
  let rows = folders.map(folder => {
    const recorded = map?.folders.find(item => folder.browser ? folder.importId && folder.importId === item.importId : item.deviceName === folder.device && item.path === folder.path);
    const goal = recorded?.goal || folder.base;
    if (!recorded?.files && (goal === 'disposable' || folder.otherDevice)) return '';
    const sourceRevision = inventory.sourceRevision;
    const fresh = folder.browser ? recorded?.publishedAt >= folder.lastSynced : sourceRevision != null && sourceRevision === folder.sourceRevision;
    const current = folder.checked && fresh && recorded && !recorded.publishing && recorded.indexed === folder.files && !recorded.unchecked;
    const total = folder.files === 0 ? 0 : recorded?.files;
    const copies = [...(recorded?.locations || [])].sort((a, b) => a.name.localeCompare(b.name));
    const coverage = copies.map(location => {
      let online = available.get(location.id);
      if (location.kind === 'source') {
        if (location.id === `source:${localDevice}`) {
          online = folder.device !== localDevice || folder.available;
        } else if (folder.browser && current && location.id === `source:${recorded.deviceName}`) {
          online = true;
        }
      }
      const notes = [online === false ? 'Offline' : online == null ? 'Reachability unknown' : '',
        location.smaller && `${n(location.smaller)} smaller`, location.unknown && `${n(location.unknown)} unverified`].filter(Boolean);
      const verified = `${n(location.verified)}${current ? ` / ${n(recorded.files)}` : ''}`;
      const extent = current && recorded.files ? 100 * Math.min(1, location.verified / recorded.files) : null;
      return `<div class="map-copy"><span class="map-copy-name">${esc(location.name)}${notes.length ? `<small>${notes.join(' · ')}</small>` : ''}</span>
        ${extent == null ? '' : `<span class="map-meter" aria-hidden="true"><i style="width:${extent}%"></i></span>`}
        <span class="map-copy-count">${verified}<span class="storage-visually-hidden"> verified originals</span></span></div>`;
    }).join('');
    const simulated = map?.simulated && total > 0;
    const status = simulated ? copyStatus(recorded)
      : folder.available === false ? badge('Source unavailable', 'warn')
      : !folder.checked ? badge('Check incomplete', 'warn')
      : folder.files === 0 ? badge('No files selected')
      : !current ? badge('Unconfirmed', 'warn')
      : total === 0 ? badge('No files selected') : copyStatus(recorded);
    const key = folderKey(folder.browserId, folder.device, folder.path);
    const name = folder.path.split(/[\\/]/).filter(Boolean).at(-1) || folder.path;
    const meta = [folder.otherDevice && folder.device, total != null && `${n(total)} ${total === 1 ? 'file' : 'files'}`, total > 0 && bytes(recorded.bytes),
      total > 0 && `${n(copies.length)} ${copies.length === 1 ? 'location' : 'locations'}`].filter(Boolean).join(' · ');
    const path = folder.path !== name ? `<span>${esc(folder.path)}</span>` : '';
    const policy = goal !== 'normal' && goalName[goal] ? `<span>${goalName[goal]}</span>` : '';
    return `<details class="map-folder" data-map-folder="${esc(key)}"><summary class="map-folder-head">
      <span class="map-chevron" aria-hidden="true"></span><span class="map-folder-name"><strong>${esc(name)}</strong>${meta ? `<small>${esc(meta)}</small>` : ''}</span>
      ${status}
      </summary><div class="map-folder-detail">
      ${path || policy ? `<div class="map-folder-meta">${path}${policy}</div>` : ''}
      ${coverage ? `<div class="map-coverage" role="group" aria-label="Verified originals by location"><div class="map-coverage-head" aria-hidden="true"><span>Locations</span><span>Verified originals</span></div>${coverage}</div>` : total > 0 ? `<p class="map-note">${simulated ? 'No known copies remain' : 'No known copies'}</p>` : ''}
      ${recorded?.attention?.length ? `<div class="map-attention"><strong>Needs backup · ${n(recorded.needsBackup)}</strong><ul>${recorded.attention.map(file => `<li>${fileLink(file.hash,file.path)}</li>`).join('')}</ul></div>` : ''}
      ${recorded?.unchecked ? `<p class="map-note">${n(recorded.unchecked)} unchecked</p>` : simulated && !current ? '<p class="map-note">Folder check incomplete</p>' : ''}
      ${recorded?.exceptions?.length ? `<details><summary>Stronger protection · ${n(recorded.exceptions.length)}</summary><ul>${recorded.exceptions.map(file => `<li>${fileLink(file.hash,file.path)} · ${goalName[file.level]}</li>`).join('')}</ul></details>` : ''}
      </div></details>`;
  }).join('');
  const remote = map?.remoteOnly;
  if (remote?.files) {
    rows += `<button type="button" class="map-folder map-folder-head map-remote" data-map-filter="remote-only"><span class="map-chevron" aria-hidden="true"></span>
      <span class="map-folder-name"><strong>Remote only</strong><small>${n(remote.files)} ${remote.files === 1 ? 'file' : 'files'}</small></span>${copyStatus(remote)}</button>`;
  }
  rows ||= '<p class="map-note map-empty">No folders selected for backup</p>';
  if (rows !== renderedRows) {
    const expanded = new Set([...list.querySelectorAll('[data-map-folder][open]')].map(item => item.dataset.mapFolder));
    list.innerHTML = rows;
    renderedRows = rows;
    for (const item of list.querySelectorAll('[data-map-folder]')) item.open = expanded.has(item.dataset.mapFolder);
  }
  const spacePanel = find('[data-map-space]');
  spacePanel.hidden = Boolean(map?.simulated);
  if (!spacePanel.hidden) {
    const full = locations.filter(item => item.online && (item.capacityLimited || (item.capacityBytes && !item.freeBytes)));
    const space = (inventory.space || []).filter(item => map?.folders.some(folder => folder.needsBackup && (item.folder === folder.path || item.folder.startsWith(`${folder.path}/`))) || (item.folder === 'Remote only' && remote?.files));
    spacePanel.innerHTML = `${full.length ? `<div>${badge('Low on space', 'warn')} ${esc(full.map(item => item.name).join(', '))}</div>` : ''}${space.length ? `<details><summary>Space needed · last plan</summary><ul>${space.map(item => `<li>${esc(item.folder)} · ${bytes(item.bytes)} more on one drive</li>`).join('')}</ul></details>` : ''}`;
  }
}

function renderDrives(map) {
  const options = (map?.drives || []).map(drive => `<button type="button" data-drive="${esc(drive.id)}"><i aria-hidden="true"></i><span>${esc(drive.name)}</span>${drive.unknown ? '<abbr title="Unknown disk" aria-label="Unknown disk">?</abbr>' : ''}</button>`).join('');
  if (options !== drives.dataset.rendered) {
    drives.innerHTML = options;
    drives.dataset.rendered = options;
  }
  const ids = new Set((map?.drives || []).map(drive => drive.id));
  for (const id of disabledDrives) if (!ids.has(id)) disabledDrives.delete(id);
  for (const button of drives.querySelectorAll('button')) button.setAttribute('aria-pressed', String(!disabledDrives.has(button.dataset.drive)));
  find('[data-loss-controls]').hidden = !options;
  const note = find('[data-loss-note]');
  note.textContent = !map?.simulated ? '' : map.unknownDisk ? 'Unknown disk off · no copy can be confirmed independent'
    : map.drives.some(drive => drive.unknown) ? 'Copies on unknown disks are excluded' : 'Simulation active';
  note.hidden = !note.textContent;
}

async function refresh(interactive = false) {
  if (storageMap.hidden || !state) return;
  const mine = ++request;
  if (interactive || !inventory) {
    message.textContent = inventory ? 'Updating map…' : 'Loading map…';
    message.classList.toggle('storage-visually-hidden', !list.hidden);
    message.hidden = false;
    list.setAttribute('aria-busy', 'true');
  }
  const query = new URLSearchParams([...disabledDrives].map(id => ['exclude', id]));
  try {
    const result = await backupRequest(`/api/client/protection/storage-map?${query}`);
    if (mine !== request) return;
    inventory = result;
    renderDrives(result.map);
    render();
    message.hidden = true;
    list.hidden = false;
  } catch (error) {
    if (mine !== request) return;
    list.hidden = true;
    find('[data-map-space]').hidden = true;
    message.textContent = error.message;
    message.classList.remove('storage-visually-hidden');
    message.hidden = false;
  } finally {
    if (mine === request) {
      list.removeAttribute('aria-busy');
      if (pendingFolder) {
        const key = folderKey(pendingFolder.browserFolder, state.localState.settings.device, pendingFolder.folderPath);
        const folder = !list.hidden && [...list.querySelectorAll('[data-map-folder]')].find(item => item.dataset.mapFolder === key);
        pendingFolder = null;
        if (folder) {
          folder.open = true;
          folder.querySelector('summary').focus({preventScroll:true});
          folder.scrollIntoView({block:'start'});
        } else storageMap.scrollIntoView({block:'start'});
      }
    }
  }
}
export function setStorageMapOpen(open, source) {
  pendingFolder = source;
  storageMap.hidden = !open;
  if (open) refresh(Boolean(source));
}

export function updateStorageMap(detail) {
  state = detail;
  if (!storageMap.hidden && inventory) render();
}
window.addEventListener('mochimono:protection-changed', () => refresh());

window.addEventListener('mochimono:storage-map-locations', event => { locations = event.detail; if (!storageMap.hidden && !list.hidden) render(); });
drives.addEventListener('click', event => {
  const button = event.target.closest('[data-drive]');
  if (!button) return;
  const id = button.dataset.drive;
  if (!disabledDrives.delete(id)) disabledDrives.add(id);
  button.setAttribute('aria-pressed', String(!disabledDrives.has(id)));
  refresh(true);
});
storageMap.addEventListener('click', event => {
  const hash = event.target.closest('[data-copies]')?.dataset.copies;
  if (hash) window.mochimonoNavigationShell.open({file:hash,copies:'1'});
  const protection = event.target.closest('[data-map-filter]')?.dataset.mapFilter;
  if (protection) window.mochimonoNavigationShell.open({protection,type:'all'});
});
