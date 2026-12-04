import { browseFolder, chooseFolder, sourceFolders } from './exact-folder.js';
import { ignoreFromFile } from './source-ignore.js';

const CLIENT = document.documentElement.classList.contains('client-library');
const viewer = document.querySelector('#viewer');
const viewerOpen = document.querySelector('#viewer-open');
const viewerCollections = document.querySelector('#viewerCollections');
const viewerContext = document.querySelector('#viewer-context');
const button = document.querySelector('#viewer-info-button');
const panel = document.querySelector('#viewerInfo');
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

function renderHeaderContext() {
  viewerContext?.replaceChildren();
  if (!viewerContext || !folders.length) return;
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'viewer-context-chip';
  chip.textContent = folders.length > 1 ? `${folders[0].name} +${folders.length - 1}` : folders[0].name;
  chip.title = folders.length > 1 ? 'Browse source folders' : `Browse folder: ${folders[0].label}`;
  chip.setAttribute('aria-label', chip.title);
  viewerContext.append(chip);
}

function copyCard(title, kind, detail = '', paths = []) {
  return `<article class="viewer-copy">
    <div class="viewer-copy-head"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(kind)}</span></div>
    ${paths.map(path => `<div class="viewer-info-path" title="${escapeHtml(path)}">${escapeHtml(path)}</div>`).join('')}
    ${detail ? `<small>${escapeHtml(detail)}</small>` : ''}
  </article>`;
}

function renderCopies(data, local) {
  const cards = [];
  for (const { location, paths } of localCopies(local)) {
    const full = paths.map(path => fullPath({ rootPath: location.rootPath, path }));
    cards.push(copyCard(
      location.deviceName || 'This PC',
      location.protected === false ? `${location.name} · Browse only` : location.name || 'Local folder',
      location.available === false ? 'Offline' : paths.length > 1 ? `${paths.length} paths` : '',
      full
    ));
  }
  const browserPaths = (window.mochimonoBrowserFolders?.sourcesForHash(data.object?.hash || currentHash()) || []).map(fullPath);
  if (browserPaths.length) cards.push(copyCard('Browser folders', 'Known source paths', '', [...new Set(browserPaths)]));
  if (data.serverStored !== false) cards.push(copyCard('Mochimono storage', 'Stored copy'));
  for (const backup of data.backups || []) cards.push(copyCard(
    backup.name || 'Local backup',
    'Original backup',
    backup.verifiedAt ? `Verified ${formatDate(backup.verifiedAt)}` : backup.lastSeen ? `Seen ${formatDate(backup.lastSeen)}` : ''
  ));
  return cards.join('') || '<p class="viewer-info-empty">No known copy location.</p>';
}

function renderSources() {
  if (!folders.length) return '<p class="viewer-info-empty">No known source folder.</p>';
  return folders.map((folder, index) => `<article class="viewer-origin">
    <div><strong>${escapeHtml(folder.device)}</strong>${folder.offline ? '<small>Offline</small>' : folder.kind === 'recorded' ? '<small>Recorded origin</small>' : ''}</div>
    <button type="button" class="viewer-source-browse" data-browse-source="${index}" title="Browse ${escapeHtml(folder.label)}">
      <span>${escapeHtml(folder.label)}</span><span aria-hidden="true">↗</span>
    </button>
  </article>`).join('');
}

function renderGroups(groups, editable) {
  const chips = groups.map(group => `<span class="viewer-tag"><span>${escapeHtml(group.name)}</span>${editable ? `<button type="button" data-remove-group="${group.id}" aria-label="Remove ${escapeHtml(group.name)}">×</button>` : ''}</span>`).join('');
  return `<div class="viewer-tags">${chips}${editable ? '<button type="button" class="viewer-tag-add" data-add-group>+ Add</button>' : ''}</div>${!groups.length ? '<p class="viewer-info-empty">No groups.</p>' : ''}`;
}

function renderPanel(data, local, groups) {
  if (!panel) return;
  const object = data.object || {};
  const sources = data.sources || [];
  const filename = object.filename || sources[0]?.filename || document.querySelector('#viewer-name')?.textContent || 'File';
  const mime = object.mime || 'application/octet-stream';
  const editableGroups = data.serverStored !== false;

  panel.innerHTML = `<div class="viewer-info-head"><div><strong>${escapeHtml(filename)}</strong><span>${escapeHtml(bytes(object.size))}</span></div><button type="button" data-info-close aria-label="Close details">×</button></div>
    <section class="viewer-info-section viewer-origins">
      <h3>Source</h3>
      ${renderSources()}
      <div class="viewer-ignore-actions"><button class="viewer-source-browse" type="button" data-info-ignore="file">Ignore file…</button>${folders.some(folder => folder.kind !== 'recorded') ? '<button class="viewer-source-browse" type="button" data-info-ignore="folder">Ignore containing folder…</button>' : ''}</div>
    </section>
    <section class="viewer-info-section" data-copy-section>
      <h3>Copies</h3>
      ${data.serverStored !== false || data.backups?.length ? '<p class="viewer-info-empty">Checking Original protection…</p>' : ''}
      ${renderCopies(data, local)}
    </section>
    <section class="viewer-info-section">
      <div class="viewer-section-head"><h3>Groups</h3></div>
      ${renderGroups(groups, editableGroups)}
    </section>
    <section class="viewer-info-section">
      <h3>Details</h3>
      <dl class="viewer-details">
        <div><dt>${escapeHtml(dateLabel(data.date?.dateSource))}</dt><dd>${escapeHtml(formatDate(data.date?.fileDate))}</dd></div>
        <div><dt>Type</dt><dd>${escapeHtml(mime)}</dd></div>
        <div><dt>Size</dt><dd>${escapeHtml(bytes(object.size))}</dd></div>
        <div><dt>SHA-256</dt><dd class="viewer-hash">${escapeHtml(object.hash || currentHash())}</dd></div>
      </dl>
    </section>`;
}

function trimCache() {
  while (summaryCache.size > 200) summaryCache.delete(summaryCache.keys().next().value);
}

async function clientLocations(hash) {
  if (!CLIENT) return { locations: [], files: [] };
  try {
    const response = await fetch(`/api/client/locations?hash=${encodeURIComponent(hash)}`, { cache: 'no-store' });
    return response.ok ? await response.json() : { locations: [], files: [] };
  } catch {
    return { locations: [], files: [] };
  }
}

async function summaryFor(hash, force = false) {
  if (!force && summaryCache.has(hash)) return summaryCache.get(hash);
  const promise = Promise.all([
    fetch(`/api/provenance/${hash}`, { cache: 'no-store' }).then(async response => response.ok ? await response.json() : null).catch(() => null),
    clientLocations(hash)
  ]).then(([data, local]) => ({
    data: data || {
      object: { hash, filename: document.querySelector('#viewer-name')?.textContent || 'File' },
      sources: [], backups: [], serverStored: false
    },
    local
  }));
  summaryCache.set(hash, promise);
  trimCache();
  return promise;
}

async function foldersFor(hash) {
  const { data, local } = await summaryFor(hash);
  return sourceFolders(hash, data, local);
}

async function groupsFor(hash) {
  try {
    const response = await fetch(`/api/collections/file/${hash}`, { cache: 'no-store' });
    return response.ok ? (await response.json()).collections || [] : [];
  } catch { return []; }
}

async function load(render = Boolean(panel && !panel.hidden)) {
  const hash = currentHash();
  const mine = ++generation;
  if (!hash) return;
  if (render && panel) panel.innerHTML = '<div class="viewer-info-head"><div><strong>Details</strong></div><button type="button" data-info-close aria-label="Close details">×</button></div><p class="viewer-info-loading">Loading…</p>';
  try {
    const { data, local } = await summaryFor(hash);
    if (mine !== generation || hash !== currentHash()) return;
    folders = sourceFolders(hash, data, local);
    renderHeaderContext();
    if (!render || !panel || panel.hidden) return;
    const groups = await groupsFor(hash);
    if (mine !== generation || hash !== currentHash() || panel.hidden) return;
    renderPanel(data, local, groups);
  } catch {
    if (mine !== generation) return;
    viewerContext?.replaceChildren();
    if (render && panel && !panel.hidden) panel.insertAdjacentHTML('beforeend', '<p class="viewer-info-loading">Could not load file details.</p>');
  }
}

function refresh() {
  folders = [];
  viewerContext?.replaceChildren();
  if (!currentHash()) return;
  if (!viewer?.hidden && window.mochimonoViewerPerformance?.defer?.(refresh)) return;
  load(Boolean(panel && !panel.hidden));
}

if (CLIENT && button) {
  button.className = 'viewer-action';
  button.textContent = 'Info';
  button.setAttribute('aria-controls', 'viewerInfo');
  button.setAttribute('aria-expanded', 'false');
  document.querySelector('#viewer-menu')?.before(button);
}

function close() {
  generation++;
  if (panel) panel.hidden = true;
  viewer?.classList.remove('viewer-info-open');
  button?.classList.remove('active');
  if (CLIENT) button?.setAttribute('aria-expanded', 'false');
}

function open() {
  if (!currentHash() || !panel) return;
  document.querySelector('#viewer-menu')?.removeAttribute('open');
  panel.hidden = false;
  viewer?.classList.add('viewer-info-open');
  button?.classList.add('active');
  if (CLIENT) button?.setAttribute('aria-expanded', 'true');
  load(true);
}

button?.addEventListener('click', event => {
  event.preventDefault();
  panel?.hidden ? open() : close();
});

viewerContext?.addEventListener('click', event => {
  const chip = event.target.closest('.viewer-context-chip');
  if (chip) chooseFolder(chip, folders, currentHash());
});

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

document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !panel || panel.hidden || document.querySelector('.source-folder-picker:popover-open')) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  close();
}, true);

if (viewer) new MutationObserver(() => {
  if (viewer.hidden) {
    close();
    viewerContext?.replaceChildren();
  }
}).observe(viewer, { attributes: true, attributeFilter: ['hidden'] });

if (viewerOpen) new MutationObserver(refresh).observe(viewerOpen, { attributes: true, attributeFilter: ['href'] });

if (viewerCollections) new MutationObserver(() => {
  if (panel && !panel.hidden && currentHash()) load(true);
}).observe(viewerCollections, { childList: true, subtree: true });

window.mochimonoFileInfo = { copyDetails:hash => summaryFor(hash), foldersFor };

window.addEventListener('mochimono:locations-updated', () => {
  summaryCache.clear();
  if (!viewer?.hidden && currentHash()) refresh();
});