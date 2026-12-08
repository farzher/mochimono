import { browseFolder, chooseFolder, folderContents, sourceFolders } from './exact-folder.js';
import { ignoreFromFile } from './source-ignore.js';
import { viewerSignal } from './library-app.js';

const CLIENT = document.documentElement.classList.contains('client-library');
const viewer = document.querySelector('#viewer');
const viewerOpen = document.querySelector('#viewer-open');
const viewerCollections = document.querySelector('#viewerCollections');
const viewerContext = document.querySelector('#viewer-context');
const button = document.querySelector('#viewer-info-button');
const panel = document.querySelector('#viewerInfo');
const DETAILS_KEY = 'mochimono:viewer-details-open';
const summaryCache = new Map();
let generation = 0;
let folders = [];

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
}

function currentHash() {
  return viewerOpen?.getAttribute('href')?.match(/\/api\/objects\/([a-f0-9]{64})/)?.[1] || '';
}

function formatDate(value) {
  if (!value) return 'Unknown';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function bytes(number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = Number(number) || 0;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${value < 10 && unit ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function dateLabel(source) {
  return ({
    'exif.DateTimeOriginal': 'Taken',
    'exif.DateTimeDigitized': 'Created',
    'exif.DateTime': 'Image date',
    'xmp.DateTimeOriginal': 'Taken',
    'xmp.DateCreated': 'Created',
    'xmp.CreateDate': 'Created',
    'video.creationdate': 'Recorded',
    'video.creation_time': 'Created',
    filename: 'Date from filename',
    'folder.date': 'Date from folder',
    'filesystem.created': 'Created',
    'filesystem.mtime': 'Modified',
    imported: 'Added'
  })[source] || 'Date';
}

function fullPath(source) {
  const relative = String(source?.path || source?.originalPath || '');
  const root = String(source?.rootPath || '').replace(/[\\/]+$/, '');
  if (!root) return relative;
  if (!relative) return root;
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  const clean = relative.replace(/^[\\/]+/, '').replace(/[\\/]+/g, separator);
  return `${root}${separator}${clean}`;
}

function localCopies(local) {
  const definitions = new Map((local?.locations || []).map(location => [location.id, location]));
  const grouped = new Map();
  for (const [, id, relativePath] of local?.files || []) {
    const location = definitions.get(id);
    if (!location) continue;
    if (!grouped.has(id)) grouped.set(id, { location, paths: [] });
    grouped.get(id).paths.push(relativePath);
  }
  return [...grouped.values()];
}

function renderHeaderContext(loading = false) {
  if (!viewerContext) return;
  if (!folders.length && !loading) {
    viewerContext.replaceChildren();
    return;
  }
  let chip = viewerContext.firstElementChild;
  if (!chip) {
    chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'viewer-action';
    chip.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h5l1.5 2H17v8H3z"/></svg><span class="viewer-source-name"></span><span class="viewer-source-count"></span>';
    viewerContext.append(chip);
  }
  const first = folders[0];
  chip.querySelector('.viewer-source-name').textContent = first?.name || 'Source folder';
  chip.querySelector('.viewer-source-count').textContent = folders.length > 1 ? `+${folders.length - 1}` : '';
  chip.title = folders.length > 1 ? `Browse ${folders.length} source folders` : first ? `Browse folder: ${first.label}` : 'Browse source folder';
  chip.setAttribute('aria-label', chip.title);
}

const infoIcons = {
  file:'M6 3h6l4 4v10H6z M12 3v5h4 M8.5 11h5m-5 3h5',
  folder:'M3 5h5l1.5 2H17v8H3z',
  drive:'M5 5h10l2 7v4H3v-4z M3 12h14 M6 14h.01',
  computer:'M3 4h14v10H3z M10 14v3m-3 0h6',
  cloud:'M6 15a3.5 3.5 0 0 1-.8-6.9 5 5 0 0 1 9.5 1 3 3 0 0 1-.7 5.9z',
  browser:'M3 4h14v12H3z M3 8h14 M6 6h.01',
  close:'m5.5 5.5 9 9m0-9-9 9'
};

function infoIcon(name) {
  return `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="${infoIcons[name]}"/></svg>`;
}

export function copyAge(value) {
  const time = new Date(value || 0).getTime();
  if (!time) return '';
  const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 60) return `${days}d ago`;
  const months = Math.round(days / 30.44);
  if (months < 24) return `${months}mo ago`;
  return `${Math.round(months / 12)}y ago`;
}

function folderPathLabel(path, filePath) {
  if (!filePath) return path;
  const end = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  if (end < 0) return '';
  const root = end === 0 || (end === 2 && /^[a-z]:/i.test(path));
  return path.slice(0, root ? end + 1 : end);
}

export function copyCard({ title, icon = 'drive', meta = '', status = '', tone = '', paths = [], filePaths = false, verifiedAt }) {
  const verifiedAge = status === 'Verified' ? copyAge(verifiedAt) : '';
  const pathRows = paths.map(path => {
    const label = folderPathLabel(path, filePaths);
    return label ? `<div class="viewer-info-path" title="${escapeHtml(path)}"><bdi dir="ltr">${escapeHtml(label)}</bdi></div>` : '';
  }).join('');
  return `<article class="viewer-copy-card" data-copy-kind="${icon}">
    <span class="viewer-location-icon">${icon === 'mochi' ? '<span class="mini" aria-hidden="true"></span>' : infoIcon(icon)}</span>
    <div class="viewer-location-copy"><strong>${escapeHtml(title)}</strong>${meta ? `<small>${escapeHtml(meta)}</small>` : ''}</div>
    ${verifiedAge ? `<time class="viewer-location-status ${tone}" datetime="${escapeHtml(verifiedAt)}" title="${escapeHtml(`Verified ${formatDate(verifiedAt)}`)}">${verifiedAge}</time>` : status ? `<span class="viewer-location-status ${tone}">${escapeHtml(status)}</span>` : ''}
    ${pathRows ? `<div class="viewer-copy-paths">${pathRows}</div>` : ''}
  </article>`;
}

function renderCopies(data, local) {
  const cards = [];
  for (const { location, paths } of localCopies(local)) {
    const full = paths.map(path => fullPath({ rootPath: location.rootPath, path }));
    cards.push(copyCard({ title:location.deviceName || 'This PC', icon:'computer',
      meta:location.name || 'Local folder', status:location.available === false ? 'Folder unavailable' : '', tone:'warn', paths:full, filePaths:true }));
  }
  const browserPaths = (window.mochimonoBrowserFolders?.sourcesForHash(data.object?.hash || currentHash()) || []).map(fullPath);
  if (browserPaths.length) cards.push(copyCard({ title:'Browser folders', icon:'browser', paths:[...new Set(browserPaths)], filePaths:true }));
  if (data.serverStored !== false) cards.push(copyCard({ title:'Mochimono server', icon:'mochi' }));
  for (const backup of data.backups || []) cards.push(copyCard({ title:backup.name || 'Local backup',
    status:backup.verifiedAt ? 'Verified' : '', tone:'good', verifiedAt:backup.verifiedAt }));
  return cards.length ? `<div class="viewer-copy-grid">${cards.join('')}</div>` : '<p class="viewer-info-empty">No known copies.</p>';
}

const previewUrl = hash => `/api/thumbs/${encodeURIComponent(hash)}?v=1`;
const previewImage = hash => hash ? `<img src="${previewUrl(hash)}" alt="" decoding="async">` : '';

function renderSources(preview) {
  if (!folders.length) return '<p class="viewer-info-empty">No known source folder.</p>';
  return `<div class="viewer-location-list">${folders.map((folder, index) => `<button type="button" class="viewer-location-row viewer-source-browse" data-browse-source="${index}" title="Browse ${escapeHtml(folder.label)}">
    <span class="viewer-location-icon viewer-folder-preview">${infoIcon(folder.kind === 'browser' ? 'browser' : 'folder')}${previewImage(preview)}</span>
    <span class="viewer-location-copy"><strong><bdi dir="ltr">${escapeHtml(folder.label)}</bdi></strong><small>${escapeHtml(folder.device)}</small></span>
  </button>`).join('')}</div>`;
}

function renderGroups(groups, editable) {
  const chips = groups.map(group => `<span class="viewer-tag"><span>${escapeHtml(group.name)}</span>${editable ? `<button type="button" data-remove-group="${group.id}" aria-label="Remove ${escapeHtml(group.name)}">×</button>` : ''}</span>`).join('');
  if (!chips && !editable) return '';
  return `<section class="viewer-info-section"><div class="viewer-section-head"><h3>Groups</h3>${editable ? '<button type="button" class="viewer-info-action" data-add-group>+ Add group</button>' : ''}</div>${chips ? `<div class="viewer-tags">${chips}</div>` : ''}</section>`;
}

function loadFolderPreviews(hash) {
  if (!CLIENT) return;
  for (const [index, folder] of folders.slice(0, 6).entries()) {
    const slot = panel.querySelector(`[data-browse-source="${index}"] .viewer-folder-preview`);
    if (!slot) continue;
    void folderContents(folder, { recursive:false, signal:AbortSignal.timeout(3500) }).then(tree => {
      if (!slot.isConnected || panel.hidden) return;
      const media = (tree.files || []).filter(file => file.hash && file.hash !== hash && file.mime?.startsWith('image/'));
      const file = media.find(file => file.width || window.mochimonoLibrary?.file(file.hash)?.previewReady) || media[0];
      if (!file) return;
      const image = new Image();
      image.alt = '';
      image.decoding = 'async';
      image.onload = () => {
        if (!slot.isConnected || panel.hidden) return;
        slot.querySelector('img')?.remove();
        slot.append(image);
      };
      image.src = previewUrl(file.hash);
    }).catch(() => {});
  }
}

const viewerFilename = () => document.querySelector('#viewer-name')?.textContent?.trim();
function panelHeader(filename, metadata = [], preview = '') {
  return `<header class="viewer-info-head">
    <div class="viewer-file-preview">${infoIcon('file')}${previewImage(preview)}</div>
    <div><h2 title="${escapeHtml(filename)}">${escapeHtml(filename)}</h2><div class="viewer-file-meta">${metadata.map(value => `<span>${escapeHtml(value)}</span>`).join('')}</div></div>
    <button type="button" data-info-close aria-label="Close file details">${infoIcon('close')}</button>
  </header>`;
}

function renderPanel(data, local, groups) {
  if (!panel) return;
  const object = data.object || {};
  const sources = data.sources || [];
  const hash = object.hash || currentHash();
  const file = window.mochimonoLibrary?.file(hash);
  const hasManagedCopies = data.serverStored === true || data.backups?.length > 0;
  const localSources = localCopies(local);
  const backupIntent = localSources.length
    ? localSources.some(({ location }) => location.protected === true)
    : file?.backupIntent === true;
  const waitingForBackup = !hasManagedCopies && backupIntent && ['pending', 'preparing'].includes(file?.protectionState);
  const filename = [object.filename, sources[0]?.filename, file?.filename, viewerFilename()].find(name => name?.trim() && name !== hash) || 'File details';
  const mime = object.mime || file?.mime;
  const size = object.size ?? file?.size;
  const date = data.date?.fileDate || file?.fileDate;
  const metadata = [size == null ? '' : bytes(size), file?.width && file?.height ? `${file.width} × ${file.height}` : ''].filter(Boolean);
  const preview = /^(image|video)\//.test(mime || '') && hash;

  panel.innerHTML = `${panelHeader(filename, metadata, preview)}
    ${hasManagedCopies ? `<section class="viewer-info-section" data-copy-section>
      <div class="viewer-section-head"><h3>Copies</h3><span class="viewer-copy-check" data-copy-check>Checking…</span></div>
      ${renderCopies(data, local)}
    </section>` : ''}
    <section class="viewer-info-section">
      <div class="viewer-section-head"><h3>Sources</h3>${waitingForBackup ? '<span class="viewer-copy-check">Waiting for backup</span>' : ''}</div>
      ${renderSources(preview)}
    </section>
    ${renderGroups(groups, data.serverStored !== false)}
    <details class="viewer-info-section viewer-info-disclosure" open>
      <summary>Technical details</summary>
      <dl class="viewer-details">
        ${date ? `<div><dt title="${escapeHtml(dateLabel(data.date?.dateSource || file?.dateSource))}">Date</dt><dd>${escapeHtml(formatDate(date))}</dd></div>` : ''}
        ${mime ? `<div><dt>Type</dt><dd>${escapeHtml(mime)}</dd></div>` : ''}
        <div class="viewer-digest"><dt>SHA-256</dt><dd class="viewer-hash">${escapeHtml(hash)}</dd></div>
      </dl>
    </details>
    <details class="viewer-info-section viewer-info-disclosure" open>
      <summary>File actions</summary>
      <div class="viewer-ignore-actions"><button class="viewer-info-action" type="button" data-info-ignore="file">Ignore file…</button>${folders.some(folder => folder.kind !== 'recorded') ? '<button class="viewer-info-action" type="button" data-info-ignore="folder">Ignore containing folder…</button>' : ''}</div>
    </details>`;
  loadFolderPreviews(hash);
}

function trimCache() {
  while (summaryCache.size > 200) summaryCache.delete(summaryCache.keys().next().value);
}

async function clientLocations(hash) {
  if (!CLIENT) return { locations: [], files: [] };
  try {
    const response = await fetch(`/api/client/locations?hash=${encodeURIComponent(hash)}&includeOffline=1`, { cache: 'no-store' });
    return response.ok ? await response.json() : { locations: [], files: [] };
  } catch {
    return { locations: [], files: [] };
  }
}

function lookupSummary(hash, signal) {
  if (summaryCache.has(hash)) return summaryCache.get(hash);
  const locations = clientLocations(hash);
  const summary = Promise.all([
    fetch(`/api/provenance/${hash}`, { cache: 'no-store', signal }).then(async response => response.ok ? await response.json() : null).catch(() => null),
    locations
  ]).then(([data, local]) => ({
    data: data || {
      sources: [], backups: [], serverStored: false
    },
    local
  }));
  const lookup = { locations, summary };
  summaryCache.set(hash, lookup);
  if (signal) {
    const discard = () => { if (summaryCache.get(hash) === lookup) summaryCache.delete(hash); };
    signal.addEventListener('abort', discard, { once:true });
    void summary.then(() => signal.removeEventListener('abort', discard));
  }
  trimCache();
  return lookup;
}

const summaryFor = hash => lookupSummary(hash).summary;

async function foldersFor(hash) {
  const { data, local } = await summaryFor(hash);
  return sourceFolders(hash, data, local);
}

async function groupsFor(hash, signal) {
  try {
    const response = await fetch(`/api/collections/file/${hash}`, { cache: 'no-store', signal });
    return response.ok ? (await response.json()).collections || [] : [];
  } catch { return []; }
}

let jumpToCopies = false;

async function load(render = Boolean(panel && !panel.hidden)) {
  const hash = currentHash();
  const mine = ++generation;
  if (!hash) return;
  folders = sourceFolders(hash);
  renderHeaderContext(true);
  if (render && panel) panel.innerHTML = `${panelHeader(viewerFilename() || 'File details')}<p class="viewer-info-loading">Loading…</p>`;
  try {
    const signal = viewerSignal();
    const lookup = lookupSummary(hash, signal);
    // Local and browser sources need not wait for Cloud provenance.
    lookup.locations.then(local => {
      if (mine !== generation || hash !== currentHash()) return;
      folders = sourceFolders(hash, null, local);
      renderHeaderContext(true);
    });
    const { data, local } = await lookup.summary;
    if (signal?.aborted || mine !== generation || hash !== currentHash()) return;
    folders = sourceFolders(hash, data, local);
    renderHeaderContext();
    if (!render || !panel || panel.hidden) return;
    const groups = await groupsFor(hash, signal);
    if (signal?.aborted || mine !== generation || hash !== currentHash() || panel.hidden) return;
    renderPanel(data, local, groups);
    if (jumpToCopies) {
      jumpToCopies = false;
      panel.querySelector('[data-copy-section]')?.scrollIntoView({ block:'start' });
    }
  } catch {
    if (mine !== generation) return;
    viewerContext?.replaceChildren();
    if (render && panel && !panel.hidden) panel.insertAdjacentHTML('beforeend', '<p class="viewer-info-loading">Could not load file details.</p>');
  }
}

function refresh() {
  folders = [];
  viewerContext?.replaceChildren();
  if (!currentHash() || (!CLIENT && panel?.hidden)) return;
  if (!viewer?.hidden && window.mochimonoViewerPerformance?.defer?.(refresh)) return;
  load(Boolean(panel && !panel.hidden));
}

function close({ remember = true } = {}) {
  if (remember) localStorage.removeItem(DETAILS_KEY);
  generation++;
  jumpToCopies = false;
  if (panel) panel.hidden = true;
  viewer?.classList.remove('viewer-info-open');
  button?.setAttribute('aria-expanded', 'false');
}

function open({ copies = false } = {}) {
  const hash = currentHash();
  if (!hash || !panel) return;
  summaryCache.delete(hash);
  localStorage.setItem(DETAILS_KEY, '1');
  jumpToCopies = copies;
  document.querySelector('#viewer-menu')?.removeAttribute('open');
  panel.hidden = false;
  viewer?.classList.add('viewer-info-open');
  button?.setAttribute('aria-expanded', 'true');
  load(true);
}

button?.addEventListener('click', event => {
  event.preventDefault();
  if (panel?.hidden) open();
  else close();
});

document.querySelector('#viewer-backup')?.addEventListener('click', event => {
  if (event.target.closest('.viewer-backup-link')) open({ copies:true });
});

viewerContext?.addEventListener('click', async event => {
  const button = event.target.closest('button');
  const hash = currentHash();
  if (!button || !hash || button.hasAttribute('aria-busy')) return;
  button.setAttribute('aria-busy', 'true');
  try {
    const choices = await foldersFor(hash);
    if (button.isConnected && !viewer.hidden && currentHash() === hash) chooseFolder(button, choices, hash);
  } finally {
    button.removeAttribute('aria-busy');
  }
});

panel?.addEventListener('error', event => {
  if (event.target.matches?.('.viewer-file-preview img, .viewer-folder-preview img')) event.target.remove();
}, true);

panel?.addEventListener('click', event => {
  if (event.target.closest('[data-info-close]')) return close();
  const ignore = event.target.closest('[data-info-ignore]');
  if (ignore) {
    const hash = currentHash();
    const rect = ignore.getBoundingClientRect();
    void ignoreFromFile(hash,ignore.dataset.infoIgnore === 'folder',{x:rect.left,y:rect.bottom},() => {
      if (currentHash() === hash) document.querySelector('#viewer-close')?.click();
    }).catch(error => alert(error.message));
    return;
  }
  const source = event.target.closest('[data-browse-source]');
  if (source) {
    const folder = folders[Number(source.dataset.browseSource)];
    if (folder) browseFolder(folder, currentHash());
    return;
  }
  if (event.target.closest('[data-add-group]')) {
    const hash = currentHash();
    if (hash) window.dispatchEvent(new CustomEvent('mochimono:add-to-collection', { detail: { hashes: [hash] } }));
    return;
  }
  const remove = event.target.closest('[data-remove-group]');
  if (remove) {
    const id = remove.dataset.removeGroup;
    const existing = viewerCollections?.querySelector(`[data-remove-collection="${CSS.escape(id)}"]`);
    if (existing) existing.click();
    else fetch(`/api/collections/${encodeURIComponent(id)}/items/${currentHash()}`, { method: 'DELETE' }).then(() => {
      window.dispatchEvent(new CustomEvent('mochimono:groups-changed'));
      load(true);
    });
  }
});

const detailsVisible = () => panel && !panel.hidden && viewer && !viewer.hidden && !viewer.matches('.image-optimize-active,.video-optimize-active');

document.addEventListener('pointerdown', event => {
  if (!detailsVisible() || event.button !== 0 || !viewer.contains(event.target) || panel.contains(event.target)) return;
  if (event.target.closest('#viewer-media > img, #viewer-media > video, .viewer-nav, .viewer-bar :is(button,a,summary)')) return;
  close();
}, true);

document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !detailsVisible() || document.querySelector('.source-folder-picker:popover-open')) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  close();
}, true);

function showRequestedCopies() {
  const url = new URL(location.href);
  if (url.searchParams.get('copies') !== '1' || viewer?.hidden || !currentHash() || currentHash() !== url.searchParams.get('file')) return false;
  url.searchParams.delete('copies');
  history.replaceState(history.state,'',url);
  open({ copies:true });
  return true;
}
function syncViewerDetails() {
  if (viewer.hidden) {
    close({ remember:false });
    viewerContext?.replaceChildren();
  } else if (!showRequestedCopies()) {
    if (panel?.hidden && localStorage.getItem(DETAILS_KEY) === '1') open();
    else refresh();
  }
}

if (viewer && viewerOpen) {
  const observer = new MutationObserver(syncViewerDetails);
  observer.observe(viewer, { attributes:true, attributeFilter:['hidden'] });
  observer.observe(viewerOpen, { attributes:true, attributeFilter:['href'] });
  syncViewerDetails();
}

if (viewerCollections) new MutationObserver(() => {
  if (panel && !panel.hidden && currentHash()) load(true);
}).observe(viewerCollections, { childList: true, subtree: true });

window.mochimonoFileInfo = { copyDetails:hash => summaryFor(hash), foldersFor };

window.addEventListener('mochimono:locations-updated', () => {
  summaryCache.clear();
  if (!viewer?.hidden && currentHash()) refresh();
});