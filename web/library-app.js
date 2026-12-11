import { buildSearchText, defaultFileType, fileKind, isVisualMedia, matchesDetails, matchesSmart, normalizeText, queryTerms } from './search-query.js';
import { sortRandom } from './random-sort.js';
import { installRailHover, nameRailEntries, nameRailLabel } from './rail-hover.js';
import { preferDate } from './local-date.js';
import { previewUrl } from './preview-url.js';
import { hostedFetch, hostedLibrary, hostedPreview, hostedSession } from './hosted-cache.js';
import { canBrowseLocally, hostedMirrorFile, hostedMirrorSources, localHostedFiles, nudgeHostedMirror, readHostedOutline, restoreHostedMirror, saveHostedOutline, startHostedMirror } from './hosted-mirror.js';
import { hostedFileDate, sortHostedFiles, unpackOutline } from './hosted-outline.js';
import { openHostedTimeline } from './hosted-timeline.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const CLIENT = document.documentElement.classList.contains('client-library');
const pendingMetadata = [];
let activeMetadata = 0;

function drainMetadata() {
  // Cloud metadata and images share the local agent's HTTP/1.1 connections.
  // Hold the slot until the JSON body is consumed, not just until headers arrive.
  while (activeMetadata < 2 && pendingMetadata.length) pendingMetadata.shift()();
}

export function clientMetadata(read, { signal, timeout = 10_000 } = {}) {
  if (!CLIENT) return read(signal);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const run = async () => {
      signal?.removeEventListener('abort', discard);
      activeMetadata++;
      try {
        const deadline = AbortSignal.timeout(timeout);
        resolve(await read(signal ? AbortSignal.any([signal, deadline]) : deadline));
      } catch (error) {
        reject(error);
      } finally {
        activeMetadata--;
        drainMetadata();
      }
    };
    const discard = () => {
      const index = pendingMetadata.indexOf(run);
      if (index >= 0) pendingMetadata.splice(index, 1);
      reject(signal.reason);
    };
    pendingMetadata.push(run);
    signal?.addEventListener('abort', discard, { once:true });
    drainMetadata();
  });
}

export const nativeFetch = window.fetch.bind(window);
if (CLIENT) {
  // Local files stream directly from the index, not the Cloud/backup snapshot.
  window.fetch = (input, options) => {
    const value = typeof input === 'string' || input instanceof URL ? input : input.url;
    const url = new URL(value, location.origin);
    if (url.origin === location.origin && ['/api/catalog','/api/catalog/version','/api/imports'].includes(url.pathname)) {
      url.searchParams.set('remote', '1');
      return nativeFetch(input instanceof Request ? new Request(url, input) : url, options);
    }
    return nativeFetch(input, options);
  };
}
const login = $('#login');
const app = $('#app');
const logout = $('#logout');
const filesElement = $('#files');
const PAGE = 160;
const SCROLL_PAGE = 64;
const JUMP_WINDOW = PAGE * 3;
const filenameOrder = new Intl.Collator(undefined, { numeric:true, sensitivity:'base', ignorePunctuation:true });
// Catalog hashes are lowercase hex, so ties need no locale collation.
const compareHashes = (a, b) => a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0;
const fileKinds = new WeakMap();

function kind(file) {
  let value = fileKinds.get(file);
  if (value === undefined) fileKinds.set(file, value = fileKind(file));
  return value;
}

let searchTimer = 0;
let resettingHome = false;
let catalog = [];
let catalogIndex = new Map();
let catalogPaintTimer = 0;
let catalogUpdateDepth = 0;
let catalogNeedsPaint = false;
const pendingCatalogRemovals = new Set();
let catalogVersion = '';
let backupCatalogReady = !CLIENT;
let browseFiles = [];
let filtered = [];
let filteredIndex = new Map();
let imports = [];
let sourceNames = new Map();
let searchIndex = new Map();
let searchIndexDirty = true;
let locationSearch = new Map();
let renderOffset = 0;
let renderEnd = 0;
const typeFilter = $('#typeFilter');
let type = typeFilter.value;
let importId = '';
let collectionHashes = null;
let locationFilter = '';
const normalizedPath = value => String(value || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
let sourcePath = CLIENT ? normalizedPath(new URL(location.href).searchParams.get('folder')) : '';
let sourceFolderHashes = null;
let sourceFolderStatus = '';
let exactFolderFiles = null;
const normalizedFolderEntries = new WeakMap();
const localScopes = new Map();
const browserScopes = new Map();
let localScopesReady = false;
let browserScopesReady = false;
const selectedSourceScope = () => localScopes.get(sourcePath) || browserScopes.get(sourcePath) ||
  (CLIENT && (!localScopesReady || !browserScopesReady) ? 'pending' : 'all');
let locationHashes = null;
let protectionFilter = $('#protectionFilter')?.value || '';
let view = 'grid';
let sort = 'date-desc';
let selected = null;
let folderImportId = '';
let folderPath = '';
let folderData = null;
let folderHashes = null;
let folderLoadGeneration = 0;
let viewerScrollY = 0;
let viewerDirty = false;
let viewerImageLoad = null;
let viewerRequests;
const warmViewerPreviews = new Map();
let viewerWarmTimer = 0, viewerWarmLoad, viewerWarmIndex = -1, viewerDirection = 1;
let viewerFramePainted = false;
export const viewerSignal = () => viewerRequests?.signal;
let viewerDetails;
export function invalidateHostedViewerDetails() { viewerDetails = undefined; }
export function hostedViewerDetails(hash, signal = viewerSignal()) {
  if (viewerDetails?.hash === hash && viewerDetails.signal === signal) return viewerDetails.task;
  const entry = { hash, signal };
  entry.task = (async () => {
    const timeout = AbortSignal.timeout(12_000);
    const response = await fetch(`/api/browse/file/${encodeURIComponent(hash)}?viewer=1`, {
      cache:'no-store', signal:signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (!response.ok) throw new Error(`Could not load viewer details (${response.status})`);
    return response.json();
  })().catch(error => {
    if (viewerDetails === entry) invalidateHostedViewerDetails();
    throw error;
  });
  viewerDetails = entry;
  return entry.task;
}
let viewerCopyStatusTimer = 0;
let viewerCopyPending = false;
let scrubbing = false;
let lastScrubAt = 0;
let lastScrubTarget = -1;
let lastRailKey = '';
let bootGeneration = 0;
let catalogSync = null;
const browseStatus = $('#browseStatus');
let browseController, browseTask, browseTimer, browseParams, renderedBrowseParams;
let hostedStarted = false;
let browseLocal = false;
let browseSaved = false;
let hostedSources;
let hostedTag = '';
const savedSensitiveMode = !CLIENT && localStorage.getItem('mochimono-sensitive-media-mode');
let hostedSensitive = ['show', 'blur'].includes(savedSensitiveMode) ? 'show' : 'hide';

const fileDates = new Map();
window.mochimonoFileDates = fileDates;

const topScrollSentinel = document.createElement('div');
topScrollSentinel.id = 'top-scroll-sentinel';
topScrollSentinel.style.height = '1px';
topScrollSentinel.hidden = true;
filesElement.before(topScrollSentinel);

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body
  });
  if (!CLIENT && [401, 403].includes(response.status)) void hostedSession(true);
  if (response.status === 401) throw Object.assign(new Error('Unauthorized'), { unauthorized: true });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try { message = (await response.json()).error || message; } catch {}
    throw Object.assign(new Error(message), { status:response.status });
  }
  return response.json();
}

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = Number(bytes) || 0;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${Number(value.toFixed(value < 10 && unit ? 2 : unit ? 1 : 0))} ${units[unit]}`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
}

function typeLabel(file) {
  const value = kind(file);
  if (value === 'application' || value === 'text') return 'document';
  return value === 'other' ? 'file' : value;
}

function matchesType(file) {
  if (!type) return true;
  const value = kind(file);
  if (type === 'media') return isVisualMedia(value);
  if (type === 'not-media') return !isVisualMedia(value);
  if (type === 'application') return value === 'application' || value === 'text';
  if (type === 'other') return !['image','video','audio','text','application'].includes(value);
  return value === type;
}

function matchesLocation(file) {
  if (!locationFilter || locationFilter === 'server') return true;
  if (locationFilter === 'backup') return file.backupCount > 0;
  if (locationFilter === 'unbacked') return file.backupCount === 0;
  return Boolean(locationHashes?.has(file.hash));
}

function matchesProtection(file) {
  if (!protectionFilter) return true;
  const state=String(file.protectionState||'');
  const lifecycle=String(file.lifecycle||'');
  if(protectionFilter==='managed')return lifecycle==='current'||(file.backupIntent===true && lifecycle!=='remote-only' && lifecycle!=='unlinked');
  if(protectionFilter==='not-backed-up')return !file.backupIntent && !lifecycle && file.serverStored===false;
  if(protectionFilter==='protected')return file.protectionLevel!=='disposable'&&lifecycle!=='unlinked'&&(state==='protected'||file.protected===true);
  if(protectionFilter==='needs-backup')return lifecycle!=='unlinked'&&(['needs-backup','pending','preparing'].includes(state)||(lifecycle==='remote-only'&&file.protected===false));
  if(protectionFilter==='remote-only')return lifecycle==='remote-only';
  if(protectionFilter==='unlinked')return lifecycle==='unlinked';
  return true;
}

window.mochimonoSearch = {
  raw: () => $('#search').value,
  setRaw(text, notify = true) {
    $('#search').value = String(text || '');
    if (notify) $('#search').dispatchEvent(new Event('input', { bubbles: true }));
  },
  normalize: normalizeText,
  matchesDetails,
  matchesSmart
};

const objectUrl = file => `/api/objects/${file.hash}`;
const canOpenOriginal = file => CLIENT || file.serverStored === true;
const compactUrl = file => `/api/representations/${file.hash}/compact?v=${encodeURIComponent(file.compactHash)}`;

function preview(file) {
  const value = kind(file);
  if (value === 'image') return `<span class="video-thumb-pending" data-video-thumb="${file.hash}"></span>`;
  if (value === 'video') return `<span class="video-thumb-pending" data-video-thumb="${file.hash}"></span><span class="play-badge">▶</span>`;
  return `<div class="file-icon ${escapeHtml(value)}">${value === 'audio' ? '♪' : typeLabel(file) === 'document' ? '▤' : '·'}</div>`;
}

function viewerMedia(file) {
  if (!canOpenOriginal(file)) return file.previewReady && ['image', 'video'].includes(kind(file))
    ? `<img alt="${escapeHtml(file.filename)}">`
    : '<div class="viewer-file-icon">Original unavailable</div>';
  const url = objectUrl(file);
  if (kind(file) === 'image') return CLIENT
    ? `<img fetchpriority="high" alt="${escapeHtml(file.filename)}">`
    : `<img fetchpriority="high" data-full-src="${url}" alt="${escapeHtml(file.filename)}">`;
  if (kind(file) === 'video') return CLIENT ? '<video preload="auto" controls playsinline></video>' : '<video controls playsinline></video>';
  return `<div class="viewer-file-icon">${preview(file)}</div>`;
}

function rememberFileMetadata(file) {
  fileDates.set(file.hash, { fileDate:CLIENT ? file.fileDate || file.createdAt : hostedFileDate(file), addedAt:file.addedAt || file.createdAt });
  // Classify during ingestion, which already yields between catalog batches.
  kind(file);
  return file;
}

const excludedLibraryPath = file => /(?:^|[\\/])\$recycle\.bin(?:[\\/]|$)/i.test(`${file.rootPath || ''}/${file.originalPath || ''}`);

function normalizeFile(file) {
  if (file.dateSource === 'filesystem.unknown') file = { ...file, fileDate:null, createdAt:null, addedAt:null };
  const importIds = Array.isArray(file.importIds) ? file.importIds.map(Number).filter(Boolean) : String(file.importIds || '').split(',').map(Number).filter(Boolean);
  const exactImportIds = Array.isArray(file.exactImportIds) ? file.exactImportIds.map(Number).filter(Boolean) : String(file.exactImportIds || '').split(',').map(Number).filter(Boolean);
  const fileDate = new Date((CLIENT ? file.fileDate || file.createdAt : hostedFileDate(file)) || 0);
  const addedDate = new Date(file.addedAt || file.createdAt || 0);
  return rememberFileMetadata({
    ...file,
    size: Number(file.size) || 0,
    width: Number(file.width) || 0,
    height: Number(file.height) || 0,
    importIds,
    exactImportIds,
    reviewed: Boolean(file.reviewed),
    backupCount: Number(file.backupCount) || 0,
    dateMs: Number.isNaN(fileDate.getTime()) ? 0 : fileDate.getTime(),
    addedMs: Number.isNaN(addedDate.getTime()) ? 0 : addedDate.getTime()
  });
}

function adoptCachedFile(file) {
  if (file?.dateSource === 'filesystem.unknown') return normalizeFile(file);
  if (!file || !Array.isArray(file.importIds) || !Array.isArray(file.exactImportIds) ||
      !Number.isFinite(Number(file.dateMs)) || !Number.isFinite(Number(file.addedMs))) return normalizeFile(file || {});
  return rememberFileMetadata(file);
}

function rebuildSearchIndex() {
  searchIndex = new Map(catalog.map(file => [
    file.hash,
    `${buildSearchText(file, sourceNames)} ${locationSearch.get(file.hash) || ''}`.trim()
  ]));
  searchIndexDirty = false;
}

function ensureSearchIndex() {
  if (searchIndexDirty) rebuildSearchIndex();
}

function rebuildIndexes() {
  catalogIndex = new Map();
  for (let index = 0; index < catalog.length; index++) catalogIndex.set(catalog[index].hash, index);
  sourceNames = new Map(imports.map(item => [Number(item.id), String(item.sourceName || '')]));
  searchIndexDirty = true;
  if (String($('#search')?.value || '').trim()) rebuildSearchIndex();
  renderLibraryTotal();
}

function catalogFile(hash) {
  const index = catalogIndex.get(String(hash || ''));
  if (Number.isInteger(index)) return catalog[index];
  const entry = exactFolderFiles?.get(hash);
  if (!entry) return null;
  let file = normalizedFolderEntries.get(entry);
  if (!file) {
    file = normalizeFile(entry);
    normalizedFolderEntries.set(entry, file);
  }
  return file;
}

function renderLibraryTotal() {
  if (!CLIENT) return;
  const total = $('#libraryTotal');
  let photos = 0;
  for (const file of catalog) if (kind(file) === 'image') photos++;
  total.textContent = `${catalog.length.toLocaleString()} ${catalog.length === 1 ? 'file' : 'files'}`;
  total.title = `${photos.toLocaleString()} ${photos === 1 ? 'photo' : 'photos'} in the library`;
  total.hidden = false;
}

function renderFileCount(count = filtered.length) {
  const element = $('#fileCount');
  if (!element) return;
  if (exactFolderFiles) {
    element.textContent = `${Number(count).toLocaleString()} ${count === 1 ? 'file' : 'files'}`;
    element.title = 'Files in this folder and its subfolders';
    return;
  }
  element.textContent = sourceFolderStatus ? '' : `${Number(count).toLocaleString()} shown`;
  element.title = 'Files in this view';
}

function timelineMs(file) { return sort === 'date-added' ? file.addedMs || file.dateMs || 0 : file.dateMs || 0; }
const timelineDate = file => new Date(timelineMs(file));
const fileDate = file => new Date(file.dateMs || 0);
const shortDate = file => file.dateMs ? fileDate(file).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : 'Unknown date';
const monthKey = file => timelineMs(file) ? `${timelineDate(file).getFullYear()}-${String(timelineDate(file).getMonth() + 1).padStart(2, '0')}` : 'unknown';
const monthName = file => timelineMs(file) ? timelineDate(file).toLocaleDateString(undefined, { month: 'long' }) : 'Unknown date';
const monthRailLabel = file => timelineMs(file) ? timelineDate(file).toLocaleDateString(undefined, { year: 'numeric', month: 'long' }) : 'Unknown date';
const dayKey = file => timelineMs(file) ? `${timelineDate(file).getFullYear()}-${String(timelineDate(file).getMonth() + 1).padStart(2, '0')}-${String(timelineDate(file).getDate()).padStart(2, '0')}` : 'unknown';
const dayLabel = file => timelineMs(file) ? timelineDate(file).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) : 'Unknown date';

function isHomeGrid() {
  return CLIENT && !exactFolderFiles && !sourcePath && !folderImportId && !importId && type === defaultFileType('grid') && !locationFilter &&
    !protectionFilter && !collectionHashes && sort === 'date-desc' && !$('#search').value.trim();
}

function gridModel() {
  return {
    version:catalogVersion,
    loading:!CLIENT && !filtered.length && !browseStatus.hidden && browseStatus.querySelector('button').hidden,
    home:isHomeGrid(),
    sort:exactFolderFiles && !['date-desc', 'date-added', 'size-desc', 'name-asc', 'random'].includes(sort) ? 'date-desc' : sort,
    exactFolder:exactFolderFiles ? document.documentElement.dataset.exactFolder : '',
    sourceFolderStatus:exactFolderFiles ? '' : sourceFolderStatus,
    items:filtered.map(file => [
      String(file.hash || ''),
      String(file.filename || ''),
      kind(file),
      Number(file.width) || 0,
      Number(file.height) || 0,
      timelineMs(file),
      Number(file.size) || 0,
      backupBadgeState(file),
      file.previewReady === true,
      String(file.localId || file.hash || ''),
      file.previewRevision || ''
    ])
  };
}

function publishGridModel(preserveAnchor = false) {
  const snapshot = { ...gridModel(), preserveAnchor };
  window.mochimonoGridModel = snapshot;
  const grid = window.mochimonoStableGrid;
  if (snapshot.exactFolder || snapshot.sourceFolderStatus) grid?.setBaseModel(snapshot);
  else {
    const current = grid?.currentModel();
    const leavingFolder = current?.exactFolder || current?.sourceFolderStatus;
    grid?.setModel(snapshot);
    // Owned visual sorts may keep their prior model instead of installing the
    // base grid. It needs to be mounted again after visiting a folder.
    if (leavingFolder && window.mochimonoGridModel !== snapshot) grid.setBaseModel(window.mochimonoGridModel);
  }
  window.dispatchEvent(new CustomEvent('mochimono:grid-model', { detail:snapshot }));
}

function dateGroups(items) {
  const groups = [];
  for (const file of items) {
    const key = monthKey(file);
    const last = groups.at(-1);
    if (last?.key === key) last.files.push(file);
    else groups.push({ key, year: timelineMs(file) ? timelineDate(file).getFullYear() : 0, month: monthName(file), files: [file] });
  }
  return groups;
}

function timelineGroups() {
  const result = [];
  let previous = '';
  filtered.forEach((file, index) => {
    const key = monthKey(file);
    if (key !== previous) result.push({ key, label: monthRailLabel(file), index, year: timelineMs(file) ? timelineDate(file).getFullYear() : 0 });
    previous = key;
  });
  return result;
}

function mediaRatio(file) {
  return file.width && file.height ? Math.max(.65, Math.min(2.1, file.width / file.height)) : 4 / 3;
}

function backupBadgeState(file) {
  const lifecycle=String(file.lifecycle||'');
  const state=String(file.protectionState||'');
  if(lifecycle==='unlinked')return 'unlinked';
  if(lifecycle==='remote-only')return file.protected===false?'needs-backup':file.protectionLevel==='disposable'?'one-copy':'remote-only';
  if(['preparing','pending'].includes(state))return 'backing-up';
  if(state==='protected'||file.protected===true)return file.protectionLevel==='disposable'?'one-copy':'protected';
  if(lifecycle==='current'||file.backupIntent===true)return 'needs-backup';
  return file.serverStored===false && !file.backupCount ? 'not-backed-up' : '';
}

function backupBadgeMarkup(file, viewer = false) {
  const state=backupBadgeState(file);
  if(!state)return '';
  const value={
    protected:['','Backed up'],
    'one-copy':['1','One copy · no redundancy'],
    'not-backed-up':['—','Not backed up'],
    'backing-up':['','Backing up'],
    'needs-backup':['','Needs backup'],
    'remote-only':['☁','Stored without a source'],
    unlinked:['?','Needs review']
  }[state];
  if (viewer && !value[0]) {
    return `<button type="button" class="file-backup-badge ${state} viewer-backup-link" aria-controls="viewerInfo" aria-label="${value[1]}: View backup locations" title="${value[1]} · View backup locations"></button>`;
  }
  const label = viewer ? `<span class="backup-badge-label">${value[1]}</span>` : '';
  return `<span class="file-backup-badge ${state}" role="img" title="${value[1]}" aria-label="${value[1]}">${value[0]}${label}</span>`;
}

function gridCard(file) {
  const media = ['image','video'].includes(kind(file));
  const ratio = media ? mediaRatio(file) : 0;
  return `<button class="file-card ${media ? 'media-card' : ''} ${kind(file) === 'video' ? 'video-card' : ''}" data-hash="${file.hash}" data-filename="${escapeHtml(file.filename)}" data-day="${dayKey(file)}" data-day-label="${escapeHtml(dayLabel(file))}"${media ? ` data-width="${file.width || 0}" data-height="${file.height || 0}" data-preview-ready="${file.previewReady === true ? '1' : '0'}" data-preview-revision="${escapeHtml(!CLIENT ? file.previewRevision || '' : '')}" style="--ratio:${ratio}"` : ''} title="${escapeHtml(file.filename)}"><div class="thumb ${media ? 'media-thumb' : ''}">${preview(file)}</div>${backupBadgeMarkup(file)}${media ? '' : `<div class="card-copy"><strong>${escapeHtml(file.filename)}</strong><span>${formatBytes(file.size)}</span></div>`}</button>`;
}

function listRow(file) {
  return `<button class="file-row" data-preview-ready="${file.previewReady === true ? '1' : '0'}" data-preview-revision="${escapeHtml(!CLIENT ? file.previewRevision || '' : '')}" data-hash="${file.hash}" data-filename="${escapeHtml(file.filename)}" data-day="${dayKey(file)}" data-day-label="${escapeHtml(dayLabel(file))}"><span class="type">${escapeHtml(typeLabel(file))}</span><div class="file-main"><strong>${escapeHtml(file.filename)}</strong><span>${escapeHtml(file.originalPath || '')}</span></div><span class="file-row-status">${backupBadgeMarkup(file)}</span><span class="refs">${escapeHtml(shortDate(file))}</span><span class="size">${formatBytes(file.size)}</span></button>`;
}

const cardsHtml = items => items.map(file => view === 'grid' ? gridCard(file) : listRow(file)).join('');

function groupHtml(group) {
  return `<section class="date-group" data-date-group="${group.key}" data-year="${group.year}"><h2 class="year-heading"></h2><h3 class="date-heading">${escapeHtml(group.month)}</h3><div class="${view === 'grid' ? 'date-grid' : 'date-list'}">${cardsHtml(group.files)}</div></section>`;
}

function syncYearHeadings() {
  let previousYear = null;
  for (const section of filesElement.querySelectorAll(':scope > .date-group')) {
    const year = Number(section.dataset.year);
    const heading = section.querySelector(':scope > .year-heading');
    if (!heading) continue;
    if (year !== previousYear) {
      heading.textContent = year ? String(year) : 'Unknown date';
      heading.hidden = false;
    } else {
      heading.textContent = '';
      heading.hidden = true;
    }
    previousYear = year;
  }
}

function currentAnchor() {
  if (view === 'grid' || scrollY <= 4 || !$('#viewer').hidden) return null;
  const barBottom = document.querySelector('.commandbar')?.getBoundingClientRect().bottom || 0;
  const bounds = filesElement.getBoundingClientRect();
  const xs = [bounds.left + 8, (bounds.left + bounds.right) / 2, bounds.right - 8]
    .map(x => Math.max(1, Math.min(innerWidth - 2, x)));
  for (const y of [barBottom + 2, barBottom + 40, barBottom + 80, barBottom + 120]) {
    if (y >= innerHeight) break;
    for (const x of xs) {
      const card = document.elementFromPoint(x, y)?.closest?.('#files [data-hash]');
      if (!card) continue;
      const rect = card.getBoundingClientRect();
      return { element: card, hash: card.dataset.hash, top: rect.top };
    }
  }
  return null;
}

function restoreAnchor(anchor) {
  if (view === 'grid' || !anchor) return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const card = anchor.element?.isConnected ? anchor.element : filesElement.querySelector(`[data-hash="${CSS.escape(anchor.hash)}"]`);
    if (!card) return;
    const delta = card.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > .5) scrollBy(0, delta);
  }));
}

function syncSentinels() {
  const virtual = view === 'list';
  topScrollSentinel.hidden = !virtual || renderOffset <= 0;
  $('#scroll-sentinel').hidden = !virtual || renderEnd >= filtered.length;

}

function resetMarkup() {
  filesElement.className = `files ${view}`;
  const folderState = exactFolderFiles ? document.documentElement.dataset.exactFolderState : sourceFolderStatus;
  if (folderState === 'loading' && !filtered.length) {
    filesElement.innerHTML = '<div class="empty loading" role="status">Loading folder…</div>';
  } else if (folderState === 'error') {
    if (exactFolderFiles) filesElement.replaceChildren();
    else filesElement.innerHTML = '<div class="empty" role="status">Couldn’t load this folder.</div>';
  } else if (!CLIENT && !filtered.length && !browseStatus.hidden) {
    filesElement.replaceChildren();
  } else if (!filtered.length) {
    const message = folderState === 'ignored' ? 'Folder ignored.' :
      folderState === 'unavailable' ? 'The source is unavailable and there are no indexed files to show.' :
      folderState === 'no-server-records' ? 'No matching folder records on the Mochimono server.' : 'No files.';
    filesElement.innerHTML = `<div class="empty">${message}</div>`;
  } else if (sort.startsWith('date-')) {
    filesElement.innerHTML = dateGroups(filtered.slice(renderOffset, renderEnd)).map(groupHtml).join('');
    syncYearHeadings();
  } else if (view === 'grid') {
    filesElement.innerHTML = `<div class="date-grid flat-grid">${cardsHtml(filtered.slice(renderOffset, renderEnd))}</div>`;
  } else {
    filesElement.innerHTML = cardsHtml(filtered.slice(renderOffset, renderEnd));
  }
  syncSentinels();
}

function appendItems(items) {
  if (!items.length) return;
  if (sort.startsWith('date-')) {
    const groups = dateGroups(items);
    const lastSection = filesElement.querySelector(':scope > .date-group:last-of-type');
    if (groups.length && lastSection?.dataset.dateGroup === groups[0].key) {
      lastSection.querySelector(`:scope > .${view === 'grid' ? 'date-grid' : 'date-list'}`)?.insertAdjacentHTML('beforeend', cardsHtml(groups.shift().files));
    }
    filesElement.insertAdjacentHTML('beforeend', groups.map(groupHtml).join(''));
    syncYearHeadings();
  } else if (view === 'grid') {
    let grid = filesElement.querySelector(':scope > .flat-grid');
    if (!grid) {
      filesElement.innerHTML = '<div class="date-grid flat-grid"></div>';
      grid = filesElement.querySelector(':scope > .flat-grid');
    }
    grid.insertAdjacentHTML('beforeend', cardsHtml(items));
  } else {
    filesElement.insertAdjacentHTML('beforeend', cardsHtml(items));
  }
  syncSentinels();
}

function prependItems(items, anchor) {
  if (!items.length) return;
  if (sort.startsWith('date-')) {
    const groups = dateGroups(items);
    const firstSection = filesElement.querySelector(':scope > .date-group:first-of-type');
    const last = groups.at(-1);
    if (last && firstSection?.dataset.dateGroup === last.key) {
      firstSection.querySelector(`:scope > .${view === 'grid' ? 'date-grid' : 'date-list'}`)?.insertAdjacentHTML('afterbegin', cardsHtml(last.files));
      groups.pop();
    }
    filesElement.insertAdjacentHTML('afterbegin', groups.map(groupHtml).join(''));
    syncYearHeadings();
  } else if (view === 'grid') {
    let grid = filesElement.querySelector(':scope > .flat-grid');
    if (!grid) {
      resetMarkup();
      return;
    }
    grid.insertAdjacentHTML('afterbegin', cardsHtml(items));
  } else {
    filesElement.insertAdjacentHTML('afterbegin', cardsHtml(items));
  }
  syncSentinels();
  restoreAnchor(anchor);
}

function cleanupEmptyDateGroups() {
  if (!sort.startsWith('date-')) return;
  for (const section of filesElement.querySelectorAll(':scope > .date-group')) {
    if (!section.querySelector('[data-hash]')) section.remove();
  }
  syncYearHeadings();
}

function trimRenderedStart(count, anchor) {
  const cards = [...filesElement.querySelectorAll('[data-hash]')].slice(0, count);
  if (!cards.length) return 0;
  for (const card of cards) card.remove();
  cleanupEmptyDateGroups();
  restoreAnchor(anchor);
  return cards.length;
}

function trimRenderedEnd(count) {
  const cards = [...filesElement.querySelectorAll('[data-hash]')].slice(-count);
  if (!cards.length) return 0;
  for (const card of cards) card.remove();
  cleanupEmptyDateGroups();
  return cards.length;
}

function renderFiles(preserve = false) {
  if (!$('#viewer').hidden) { viewerDirty = true; return; }
  if (view === 'grid') {
    topScrollSentinel.hidden = true;
    $('#scroll-sentinel').hidden = true;
    publishGridModel(preserve);
    return;
  }

  window.mochimonoStableGrid?.release?.();
  const anchor = preserve ? currentAnchor() : null;
  resetMarkup();
  renderRail();
  restoreAnchor(anchor);
}

function sortFiles(items) {
  if (sort === 'random') return sortRandom(items);
  if (sort === 'name-asc') return items.sort((a, b) => filenameOrder.compare(a.filename, b.filename) || compareHashes(a, b));
  if (sort === 'date-added') return items.sort((a, b) => (b.addedMs || b.dateMs || 0) - (a.addedMs || a.dateMs || 0) || compareHashes(a, b));
  if (sort === 'size-desc') return items.sort((a, b) => b.size - a.size || a.filename.localeCompare(b.filename));
  return items.sort((a, b) => b.dateMs - a.dateMs || compareHashes(a, b));
}

function applyFilters(reset = true, preserve = false, keepHash = '') {
  if (resettingHome) return;
  if (!CLIENT) return scheduleBrowse();
  const terms = queryTerms($('#search').value, $('#source').options);
  if (terms.length && !exactFolderFiles) ensureSearchIndex();
  const matchesFilters = file => matchesType(file) && matchesLocation(file) && matchesProtection(file) &&
    (!collectionHashes || collectionHashes.has(file.hash));
  const sourceId = Number(importId) || 0;
  const recordedSource = !folderHashes && currentFolderSource();
  const recordedIds = recordedSource && new Set(imports.filter(item => item.sourceName === recordedSource.sourceName).map(item => Number(item.id)));
  const scope = sourcePath ? selectedSourceScope() : 'all';
  if (exactFolderFiles) {
    const matches = [];
    for (const entry of exactFolderFiles.values()) {
      const file = catalogFile(entry.hash);
      if (!matchesFilters(file)) continue;
      if (terms.length) {
        const path = entry.virtualPath || entry.originalPath || '';
        const text = `${buildSearchText({ ...file, searchText:`${file.searchText || ''} ${path}` }, sourceNames)} ${locationSearch.get(file.hash) || ''}`;
        if (!terms.every(term => text.includes(term))) continue;
      }
      matches.push(file);
    }
    browseFiles = sortFiles(matches);
  } else browseFiles = sourceFolderStatus ? [] : sortFiles(catalog.filter(file => {
    if (scope === 'pending' || (scope === 'media' && !isVisualMedia(kind(file)))) return false;
    if (sourcePath && ![file.rootPath, ...(file.localRoots || [])].some(path => normalizedPath(path) === sourcePath)) return false;
    if (sourceFolderHashes && !sourceFolderHashes.has(file.hash)) return false;
    if (!matchesFilters(file)) return false;
    if (sourceId && !file.importIds.includes(sourceId)) return false;
    if (recordedIds && !file.importIds.some(id => recordedIds.has(id))) return false;
    if (folderHashes && !folderHashes.has(file.hash)) return false;
    return !terms.length || terms.every(term => (searchIndex.get(file.hash) || '').includes(term));
  }));
  filtered = browseFiles;
  filteredIndex = new Map();
  for (let index = 0; index < filtered.length; index++) filteredIndex.set(filtered[index].hash, index);

  if (reset) {
    renderOffset = 0;
    renderEnd = Math.min(filtered.length, PAGE);
  } else {
    const keepIndex = keepHash ? filteredIndex.get(keepHash) : null;
    const currentSize = Math.max(PAGE, renderEnd - renderOffset);
    if (Number.isInteger(keepIndex) && (keepIndex < renderOffset || keepIndex >= renderEnd)) {
      renderOffset = Math.max(0, keepIndex - Math.floor(currentSize / 2));
      renderEnd = Math.min(filtered.length, renderOffset + currentSize);
    } else {
      renderOffset = Math.min(renderOffset, Math.max(0, filtered.length - 1));
      renderEnd = Math.min(filtered.length, Math.max(renderOffset + Math.min(PAGE, filtered.length), renderEnd));
    }
  }

  if (view === 'list') renderFileCount();
  dispatchEvent(new CustomEvent('mochimono:browse-results'));
  renderFiles(preserve);
  if (selected) {
    const current = catalogFile(selected.hash);
    if (current) selected = current;
    updateViewerNav();
  }
}

function extendWindow(direction = 1) {
  if (view === 'grid' || !filtered.length) return false;
  if (direction < 0) {
    if (renderOffset <= 0) return false;
    const anchor = currentAnchor();
    const nextOffset = Math.max(0, renderOffset - SCROLL_PAGE);
    const items = filtered.slice(nextOffset, renderOffset);
    renderOffset = nextOffset;
    prependItems(items, anchor);
    const excess = Math.max(0, renderEnd - renderOffset - JUMP_WINDOW);
    if (excess) renderEnd -= trimRenderedEnd(excess);
  } else {
    if (renderEnd >= filtered.length) return false;
    const nextEnd = Math.min(filtered.length, renderEnd + SCROLL_PAGE);
    const excess = Math.max(0, nextEnd - renderOffset - JUMP_WINDOW);
    const anchor = excess ? currentAnchor() : null;
    const items = filtered.slice(renderEnd, nextEnd);
    renderEnd = nextEnd;
    appendItems(items);
    if (excess) renderOffset += trimRenderedStart(excess, anchor);
  }
  syncSentinels();
  return true;
}

function ensureIndexRendered(index) {
  if (!Number.isInteger(index) || !filtered[index]) return false;
  if (view === 'grid') return Boolean(window.mochimonoStableGrid?.ensureIndex?.(index));
  if (index >= renderOffset && index < renderEnd) return false;
  renderOffset = Math.max(0, Math.min(index - PAGE, Math.max(0, filtered.length - JUMP_WINDOW)));
  renderEnd = Math.min(filtered.length, renderOffset + JUMP_WINDOW);
  renderFiles(false);
  return true;
}

function railEntries() {
  if (view === 'grid' || !filtered.length || sort === 'random') return [];
  if (sort === 'size-desc') {
    const count = Math.min(18, filtered.length);
    const indexes = [...new Set(Array.from({ length: count }, (_, i) => Math.round(i * (filtered.length - 1) / Math.max(1, count - 1))))];
    return indexes.map((index, i) => ({ index, label: formatBytes(filtered[index].size), position: filtered.length === 1 ? 0 : index / (filtered.length - 1), major: i % 3 === 0 || i === indexes.length - 1 }));
  }
  if (sort === 'name-asc') return nameRailEntries(filtered, file => file.filename);
  if (!sort.startsWith('date-')) return [];
  const groups = timelineGroups();
  const compact = groups.length > 18;
  let lastYear;
  return groups.map(group => {
    const major = !compact || group.year !== lastYear;
    lastYear = group.year;
    return { index: group.index, label: group.label, short: compact && major && group.year ? String(group.year) : group.label, position: filtered.length === 1 ? 0 : group.index / (filtered.length - 1), major };
  });
}

function railLabel(index) {
  if (sort === 'random' && filtered.length) return `${Math.round(index / Math.max(1, filtered.length - 1) * 100)}%`;
  const file = filtered[Math.max(0, Math.min(filtered.length - 1, index))];
  if (!file) return '';
  if (sort === 'name-asc') return nameRailLabel(file.filename);
  return sort === 'size-desc' ? formatBytes(file.size) : monthRailLabel(file);
}

function setRailThumb(index) {
  const thumb = $('#railThumb');
  if (!thumb || !filtered.length) return;
  const safe = Math.max(0, Math.min(filtered.length - 1, index));
  thumb.style.top = `${(filtered.length === 1 ? 0 : safe / (filtered.length - 1)) * 100}%`;
  thumb.querySelector('span').textContent = railLabel(safe);
}

function visibleIndex() {
  if (view === 'grid') return Number(window.mochimonoStableGrid?.visibleIndex?.()) || 0;
  const visible = currentAnchor()?.element;
  return visible ? filteredIndex.get(visible.dataset.hash) ?? renderOffset : renderOffset;
}

function updateRailActive() {
  if (view === 'grid') return;
  const rail = $('#dateRail');
  if (rail.hidden || !filtered.length) return;
  const page = document.scrollingElement;
  const index = renderOffset === 0 && scrollY <= 1 ? 0
    : renderEnd === filtered.length && scrollY > 1 && scrollY >= page.scrollHeight - page.clientHeight - 1 ? filtered.length - 1
    : visibleIndex();
  setRailThumb(index);
  const buttons = [...rail.querySelectorAll('[data-index]')];
  let active = buttons[0];
  let distance = Infinity;
  for (const button of buttons) {
    const next = Math.abs(Number(button.dataset.index) - index);
    if (next < distance) { distance = next; active = button; }
  }
  buttons.forEach(button => button.classList.toggle('active', button === active));
}

function renderRail() {
  if (view === 'grid') return;
  const rail = $('#dateRail');
  rail.hidden = !filtered.length;
  document.documentElement.classList.toggle('library-scroll', !rail.hidden);
  if (rail.hidden) {
    lastRailKey = '';
    rail.replaceChildren();
    return;
  }
  const entries = railEntries();
  const key = sort === 'random' ? 'random' : entries.map(entry => `${entry.index}:${entry.position.toFixed(5)}:${entry.short || entry.label}:${entry.major ? 1 : 0}`).join('|');
  if (key !== lastRailKey) {
    lastRailKey = key;
    rail.innerHTML = `<div class="rail-track"></div>${entries.map(entry => `<button data-index="${entry.index}" class="rail-tick ${entry.major ? 'major' : ''}" style="top:${(entry.position * 100).toFixed(3)}%" title="${escapeHtml(entry.label)}"><span>${escapeHtml(entry.short || entry.label)}</span></button>`).join('')}<div id="railThumb" class="rail-thumb"><span></span><i></i></div>`;
  }
  updateRailActive();
}

function renderImports() {
  $('#source').innerHTML = '<option value="">All sources</option>' + imports.map(item => `<option value="${item.id}">${escapeHtml(item.sourceName)}</option>`).join('');
  $('#source').value = importId;
}

function jumpToIndex(index) {
  if (!Number.isInteger(index) || !filtered[index]) return;
  if (view === 'grid') {
    window.mochimonoStableGrid?.scrollToIndex?.(index, 'center');
    return;
  }
  ensureIndexRendered(index);
  const hash = filtered[index].hash;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (index === 0) window.scrollTo({ top:0, behavior:'instant' });
    else if (index === filtered.length - 1) window.scrollTo({ top:document.scrollingElement.scrollHeight, behavior:'instant' });
    else filesElement.querySelector(`[data-hash="${CSS.escape(hash)}"]`)?.scrollIntoView({ behavior:'instant', block:'center' });
  }));
}

function scrubFromPointer(event, final = false) {
  if (view === 'grid' || !filtered.length) return;
  const rect = $('#dateRail').getBoundingClientRect();
  const index = Math.round(Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) * (filtered.length - 1));
  setRailThumb(index);
  const now = performance.now();
  const endpoint = index === 0 || index === filtered.length - 1;
  if (final || (index !== lastScrubTarget && (endpoint || now - lastScrubAt > 90))) {
    lastScrubAt = now;
    lastScrubTarget = index;
    jumpToIndex(index);
  }
}

let statsLoading = false, statsTimer;
async function loadStats(retries = 3) {
  if (CLIENT || app.hidden || statsLoading) return;
  clearTimeout(statsTimer);
  statsLoading = true;
  const header = $('#stats');
  header.hidden = false;
  if (!header.textContent) header.textContent = 'Checking storage…';
  try {
    const stats = await request('/api/stats', { signal:AbortSignal.timeout(35_000) });
    const exact = stats.storedMediaBytes != null;
    const used = stats.storedMediaBytes ?? stats.bytes;
    const limit = stats.quotaBytes ? formatBytes(stats.quotaBytes) : '';
    const percent = exact && limit ? Math.min(100, used / stats.quotaBytes * 100) : null;
    const usage = used == null ? (stats.catalogPending ? 'Checking storage…' : 'Usage unavailable')
      : exact && limit ? `${formatBytes(used)} of ${limit} used`
      : `${formatBytes(used)} ${exact ? 'used' : 'cataloged originals'}${stats.usageStale ? ' · last known' : ''}`;
    const meter = percent == null ? '' : `<span class="storage-meter" aria-hidden="true"><span style="width:${percent}%"></span></span>`;
    const open = header.querySelector('details')?.open;
    header.innerHTML = exact ? `<details class="storage-breakdown"${open ? ' open' : ''}>
      <summary><span>${usage}</span></summary>${meter}
      <dl>
        <dt>Stored originals</dt><dd>${formatBytes(stats.originalBytes)}</dd>
        <dt>Previews</dt><dd>${formatBytes(stats.previewBytes)}</dd>
        <dt>Optimized copies</dt><dd>${formatBytes(stats.renditionBytes)}</dd>
        <dt>${limit ? 'Available' : 'Free on server'}</dt><dd>${stats.freeBytes == null ? (stats.diskPending ? 'Checking…' : 'Unavailable') : formatBytes(stats.freeBytes)}</dd>
        ${stats.damagedOriginals ? `<dt>Originals need repair</dt><dd>${stats.damagedOriginals.toLocaleString()}</dd>` : ''}
      </dl></details>` : `<span>${usage}${limit ? ` · ${limit} limit` : ''}</span>`;
    if (stats.usagePending && retries > 0) statsTimer = setTimeout(() => void loadStats(retries - 1), 5000);
  } catch (error) {
    header.textContent = 'Usage unavailable';
    console.warn('Could not load server usage.', error);
  } finally { statsLoading = false; }
}

const catalogRequest = (path, timeout = 35_000) => CLIENT
  ? clientMetadata(signal => request(path, { signal }), { timeout })
  : request(path, { signal:AbortSignal.timeout(timeout) });

function hostedQuery() {
  const url = new URLSearchParams(location.search);
  const params = new URLSearchParams({ type, sort, sensitive:hostedSensitive });
  for (const [key, value] of Object.entries({
    q:$('#search').value.trim(), origin:importId || url.get('origin'), where:locationFilter,
    protection:protectionFilter, folder:url.get('source'), path:url.get('path'), tag:hostedTag,
    collection:/^\d+$/.test(url.get('collection') || '') ? url.get('collection') : ''
  })) if (value) params.set(key, value);
  return params.toString();
}

function openHostedApp() {
  const opening = app.hidden;
  login.hidden = true;
  app.hidden = false;
  logout.hidden = false;
  finishBoot();
  if (opening) setTimeout(() => {
    if (app.hidden) return;
    void loadStats();
    dispatchEvent(new Event('mochimono:hosted-open'));
  }, 0);
}

async function fetchHostedOutline(params, signal, stream, showProgress) {
  const {library, files} = stream;
  const search = new URLSearchParams(params);
  if (stream.cursor) search.set('cursor', JSON.stringify(stream.cursor));
  const url = `/api/browse?${search}`;
  const stalled = new AbortController();
  const options = { signal:AbortSignal.any([signal, stalled.signal]) };
  const sort = params.get('sort');
  if (!['date-desc','date-added','size-desc'].includes(sort)) showProgress = null;
  let pending = '', reader, timer, complete = false, shown = files.size, nextPaint = 0;
  const waitForBytes = timeout => {
    timer = setTimeout(() => stalled.abort(Object.assign(new Error('Library request timed out.'), { code:'BROWSE_STALLED' })), timeout);
  };
  try {
    waitForBytes(20_000);
    const response = await (library ? hostedFetch(url, library, options) : fetch(url, options));
    clearTimeout(timer);
    if ([401, 403].includes(response.status)) void hostedSession(true);
    if (!response.ok) throw Object.assign(new Error(`Library outline unavailable (${response.status})`), { unauthorized:response.status === 401 });
    reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) {
      waitForBytes(30_000);
      const { value, done } = await reader.read();
      clearTimeout(timer);
      if (done) break;
      const lines = (pending + value).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const frame = JSON.parse(line);
        for (const row of frame.rows) files.set(row[0], unpackOutline(row));
        if (frame.cursor) stream.cursor = frame.cursor;
        if (frame.done) complete = true;
      }
      // Keep work between network reads bounded; the final paint uses the full outline.
      const grow = files.size - shown >= Math.max(192, shown * .3);
      if (showProgress && !complete && files.size && (!shown || (grow && performance.now() >= nextPaint && $('#viewer').hidden &&
          !window.mochimonoGridInteraction?.rapid?.()))) {
        await showProgress(sortHostedFiles([...files.values()], sort));
        shown = files.size;
        nextPaint = performance.now() + 1000;
      }
    }
    if (!complete || pending) throw new Error('Incomplete library outline');
  } catch (error) {
    await reader?.cancel().catch(() => {});
    throw stalled.signal.aborted ? stalled.signal.reason : error;
  } finally {
    clearTimeout(timer);
    reader?.releaseLock();
  }
  return sortHostedFiles([...files.values()], sort);
}

function loadHostedView(preserve, restore, reorder, resume) {
  const controller = browseController;
  const query = browseParams;
  const params = new URLSearchParams(query);
  const button = browseStatus.querySelector('button');
  const status = browseStatus.querySelector('span');
  browseStatus.hidden = preserve;
  status.textContent = 'Loading library…';
  button.hidden = true;
  button.onclick = null;
  function showFiles(files, index, keepPosition) {
    catalog = filtered = browseFiles = files;
    catalogIndex = filteredIndex = index;
    renderOffset = keepPosition ? Math.min(renderOffset, Math.max(0, filtered.length - PAGE)) : 0;
    renderEnd = Math.min(filtered.length, Math.max(renderOffset + PAGE, renderEnd));
    if (view === 'list') renderFileCount();
    openHostedApp();
    renderFiles(keepPosition);
    dispatchEvent(new CustomEvent('mochimono:browse-results'));
  }
  let stream, openingTimeline, showingFirst = Boolean(resume?.progressive && preserve && catalog.length);
  browseTask = (async () => {
    try {
      let saved = null, refreshSaved = false;
      if (!reorder && !params.has('protection') && !canBrowseLocally(params)) {
        const library = (await hostedSession())?.library;
        if (restore && library) {
          const cached = await readHostedOutline(library, query).catch(() => null);
          saved = cached?.files || null;
          refreshSaved = Boolean(cached && !cached.current);
        }
        if (library && !saved && !controller.signal.aborted && await restoreHostedMirror(library).catch(() => false)) {
          imports = hostedMirrorSources() || imports;
          renderImports();
        }
      }
      controller.signal.throwIfAborted();
      const local = !reorder && !saved && canBrowseLocally(params);
      const remote = !local && !saved && !reorder;
      const library = hostedLibrary();
      if (remote) {
        stream = resume && resume.library === library ? resume : {library, files:new Map(), progressive:!preserve};
        if (!resume && !preserve) {
          openingTimeline = await openHostedTimeline(library, params, controller.signal, rows => {
            if (!$('#viewer').hidden) return;
            fileDates.clear();
            const files = rows.map(normalizeFile);
            const index = new Map(files.map((file, i) => [file.hash, i]));
            renderOffset = renderEnd = 0;
            window.scrollTo({ top:0, behavior:'instant' });
            browseStatus.hidden = true;
            showFiles(files, index, false);
            showingFirst = true;
          });
          if (openingTimeline) await openingTimeline.first;
          controller.signal.throwIfAborted();
        }
      }
      const rows = reorder ? await Promise.resolve(sortHostedFiles(reorder.files, params.get('sort'))) : saved ||
        (local ? await localHostedFiles(params, controller.signal) : await fetchHostedOutline(params, controller.signal, stream, openingTimeline || !stream.progressive ? null : async partial => {
          controller.signal.throwIfAborted();
          const files = [], index = new Map();
          if (!showingFirst) fileDates.clear();
          for (const row of partial) {
            if (index.has(row.hash)) continue;
            const previous = showingFirst && catalog[catalogIndex.get(row.hash)];
            index.set(row.hash, files.length);
            files.push(previous || normalizeFile(row));
          }
          browseStatus.hidden = true;
          showFiles(files, index, showingFirst);
          showingFirst = true;
          await new Promise(resolve => setTimeout(resolve, 0));
        }));
      controller.signal.throwIfAborted();
      const files = [], index = new Map();
      if (!reorder && !showingFirst) fileDates.clear();
      for (let i = 0; i < rows.length; i++) {
        if (i && i % 4000 === 0) {
          await new Promise(resolve => setTimeout(resolve, 0));
          controller.signal.throwIfAborted();
        }
        const row = rows[i];
        if (index.has(row.hash)) continue;
        const previous = showingFirst && catalog[catalogIndex.get(row.hash)];
        index.set(row.hash, files.length);
        files.push(reorder ? row : previous || normalizeFile(row));
      }
      if (openingTimeline) {
        await openingTimeline.settle();
        controller.signal.throwIfAborted();
      }
      renderedBrowseParams = query;
      browseSaved = Boolean(saved || reorder?.saved);
      browseLocal = local;
      browseStatus.hidden = true;
      browseTask = null;
      if (openingTimeline && view === 'list' && showingFirst) {
        const anchor = currentAnchor()?.hash || filtered[renderOffset]?.hash;
        if (index.has(anchor)) {
          renderOffset = index.get(anchor);
          renderEnd = renderOffset + PAGE;
        }
      }
      openingTimeline?.close();
      if (local && selected && !hostedMirrorFile(selected.hash)) closeViewer({ reveal:false });
      showFiles(files, index, preserve || showingFirst);
      startHostedMirror();
      if (selected) refreshHostedViewer(catalogFile(selected.hash) || hostedMirrorFile(selected.hash));
      if ((local || remote) && library && hostedLibrary() === library) void saveHostedOutline(query, rows, local).catch(() => {});
      if (refreshSaved) setTimeout(() => {
        if (browseController === controller && !controller.signal.aborted) void startBrowse(true, true);
      }, 1500);
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      if (error.unauthorized) {
        finishBoot();
        document.documentElement.classList.remove('viewer-restore-pending');
        login.hidden = false;
        app.hidden = logout.hidden = true;
        login.querySelector('input[name="username"]').focus();
        return false;
      }
      openHostedApp();
      browseStatus.hidden = false;
      status.textContent = showingFirst ? 'Couldn’t load the rest of the library.'
        : error.code === 'BROWSE_STALLED' ? error.message : 'Couldn’t load the library.';
      button.onclick = () => {
        if (hostedQuery() === query) void startBrowse(true, preserve || showingFirst, false, stream);
        else void startBrowse();
      };
      button.hidden = false;
      console.warn(error);
      return false;
    } finally {
      openingTimeline?.close();
      if (!controller.signal.aborted) {
        browseTask = null;
        updateViewerNav();
      }
    }
  })();
  return browseTask;
}

function startBrowse(force = false, preserve = false, restore = false, resume) {
  const params = hostedQuery();
  if (!force && browseParams === params && !browseController?.signal.aborted) return browseTask;
  let reorder;
  const viewParams = new URLSearchParams(params);
  if (!force && !browseTask && catalog.length && renderedBrowseParams && !viewParams.has('protection') && !canBrowseLocally(viewParams)) {
    const previous = new URLSearchParams(renderedBrowseParams);
    const sortChanged = previous.get('sort') !== viewParams.get('sort');
    previous.delete('sort');
    viewParams.delete('sort');
    if (sortChanged && previous.toString() === viewParams.toString()) reorder = { files:catalog, saved:browseSaved };
  }
  browseController?.abort();
  browseController = new AbortController();
  browseTask = null;
  browseParams = params;
  renderedBrowseParams = null;
  if (!preserve) {
    browseSaved = browseLocal = false;
    catalog = filtered = browseFiles = [];
    catalogIndex = filteredIndex = new Map();
    renderOffset = renderEnd = 0;
    updateViewerNav();
    if ($('#viewer').hidden) window.scrollTo({ top:0, behavior:'instant' });
  }
  const task = loadHostedView(preserve, restore, reorder, resume);
  if (!preserve) renderFiles();
  return task;
}

function scheduleBrowse() {
  if (!hostedStarted) return;
  if (browseParams !== hostedQuery()) browseController?.abort();
  clearTimeout(browseTimer);
  browseTimer = setTimeout(startBrowse, 0);
}

function readHostedSources() {
  const local = hostedMirrorSources();
  if (local) return Promise.resolve(local);
  return hostedSources ||= catalogRequest('/api/browse/sources').then(data => {
    imports = hostedMirrorSources() || data.imports;
    renderImports();
    return imports;
  }).catch(error => { hostedSources = null; throw error; });
}

async function fetchCatalog(start) {
  const readImports = () => catalogRequest('/api/imports').catch(error => {
    console.warn('Could not load sources.', error);
    return { imports };
  });
  const importsPromise = readImports();
  const files = [];
  let after = '';
  do {
    const page = await catalogRequest(`/api/catalog?limit=5000&after=${encodeURIComponent(after)}`);
    files.push(...(page.files || []));
    const nextAfter = page.nextAfter || '';
    if (nextAfter && nextAfter <= after) throw new Error('The server did not advance the catalog page.');
    after = nextAfter;
  } while (after);
  // Keep the starting revision. If the catalog changed while paging, a later
  // refresh can reconcile it without immediately paging the same library again.
  const sources = await importsPromise;
  return { version:String(start.version || ''), imports:sources.imports || [], files };
}

function syncCatalog(force = false) {
  if (!CLIENT) {
    nudgeHostedMirror();
    return startBrowse(force);
  }
  catalogSync ||= refreshCatalog(force).finally(() => { catalogSync = null; });
  return catalogSync;
}

async function refreshCatalog(force) {
  const remote = await catalogRequest('/api/catalog/version', 10_000);
  await window.mochimonoCatalogRestored;
  if (!force && catalogVersion && catalogVersion === String(remote.version || '')) {
    backupCatalogReady = true;
    if (selected) updateViewerNav();
    return false;
  }
  const fresh = await fetchCatalog(remote);
  imports = fresh.imports;
  sourceNames = new Map(imports.map(item => [Number(item.id), String(item.sourceName || '')]));
  renderImports();
  window.mochimonoLibrary.beginUpdates();
  try {
    for (let offset = 0; offset < fresh.files.length; offset += 5000) {
      window.mochimonoLibrary.upsertMany(fresh.files.slice(offset, offset + 5000).map(file => normalizeFile({ ...file, cloudBacked:true })), { normalized:true });
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    catalogVersion = fresh.version;
    backupCatalogReady = true;
  } finally { window.mochimonoLibrary.endUpdates(); }
  if (selected) updateViewerNav();
  if (fresh.version && !window.mochimonoLocalCatalogLoading) window.mochimonoCatalogCache?.save?.(catalog.slice(), { version:fresh.version, imports:fresh.imports }).catch(error => console.warn('Could not save local catalog.', error));
  window.dispatchEvent(new CustomEvent('mochimono:catalog-updated', { detail: { version: fresh.version, count: catalog.length } }));
  return true;
}

function currentFolderSource() { return imports.find(item => String(item.id) === String(folderImportId)); }
function folderState() {
  return { importId: String(folderImportId || ''), path: folderPath, sourceName: currentFolderSource()?.sourceName || '' };
}
function notifyFolderChanged() {
  window.dispatchEvent(new CustomEvent('mochimono:folder-changed', { detail: folderState() }));
}

async function openFolder(nextImportId = '', nextPath = '') {
  const generation = ++folderLoadGeneration;
  const id = String(nextImportId || '');
  const path = id ? String(nextPath || '').split('/').filter(part => part && part !== '.' && part !== '..').join('/') : '';
  if (!path) {
    folderImportId = id;
    folderPath = '';
    folderData = folderHashes = null;
    applyFilters(true);
    notifyFolderChanged();
  }
  if (!id) return;
  const data = await request(`/api/folders?recursive=1&import=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`);
  if (generation !== folderLoadGeneration) return;
  folderData = data;
  if (path) {
    folderImportId = id;
    folderPath = path;
    folderHashes = new Set(data.files.map(file => file.hash));
    applyFilters(true);
    notifyFolderChanged();
  }
  return data;
}

function setView(next) {
  if (view === next) return;
  view = next;
  if (!new URLSearchParams(location.search).has('type')) typeFilter.value = type = defaultFileType(view);
  lastRailKey = '';
  if (view === 'list') window.mochimonoStableGrid?.release?.();
  $('#mediaSizeControl').hidden = view !== 'grid';
  for (const item of $$('#views button')) {
    const active = item.dataset.view === view;
    item.classList.toggle('active', active);
    item.setAttribute('aria-pressed', String(active));
  }
  applyFilters(true);
  if (!CLIENT && browseParams === hostedQuery()) {
    renderOffset = 0;
    renderEnd = Math.min(filtered.length, PAGE);
    renderFiles();
  }
  window.dispatchEvent(new CustomEvent('mochimono:view-changed', { detail:{ view } }));
}

function setCollectionHashes(hashes) {
  const next = hashes instanceof Set ? hashes : null;
  // Catalog updates already refresh the view. Reapplying the same scope must
  // not sort the whole library or replace its grid during navigation.
  if (collectionHashes === next) return;
  if (collectionHashes && next && collectionHashes.size === next.size) {
    let same = true;
    for (const hash of next) {
      if (!collectionHashes.has(hash)) { same = false; break; }
    }
    if (same) return;
  }
  collectionHashes = next;
  applyFilters(true);
}
window.mochimonoSetCollectionHashes = setCollectionHashes;

const viewerIndex = () => filteredIndex.get(selected?.hash) ?? -1;
function updateViewerNav() {
  const items = filtered;
  const index = viewerIndex();
  $('#viewer-prev').disabled = index <= 0;
  $('#viewer-next').disabled = index < 0 || index >= items.length - 1;
  const backup = $('#viewer-backup');
  const state = selected && backupBadgeState(selected);
  const badge = state && (backupCatalogReady || state !== 'not-backed-up') ? backupBadgeMarkup(selected, true) : '';
  if (backup.innerHTML !== badge) backup.innerHTML = badge;
}

function viewerNeighbors() {
  const index = viewerIndex();
  if (index < 0) return [];
  return [filtered[index + viewerDirection], filtered[index - viewerDirection]].filter(file =>
    file && kind(file) === 'image' && (file.previewReady || file.localPreviewReady));
}

function viewerPreviewRequest(file) {
  if (!CLIENT) return previewUrl(file.hash, file.previewRevision || '');
  return previewUrl(file.hash, file.previewRevision || '', Boolean(file.localPreviewReady || !file.previewRevision));
}

function disposeViewerPreview(entry) {
  entry.controller.abort();
  entry.image.removeAttribute('src');
  if (entry.url?.startsWith('blob:')) URL.revokeObjectURL(entry.url);
}

function pruneViewerPreviews(neighbors = []) {
  for (const [hash, entry] of warmViewerPreviews) {
    if (neighbors.some(file => file.hash === hash && viewerPreviewRequest(file) === entry.request)) continue;
    warmViewerPreviews.delete(hash);
    disposeViewerPreview(entry);
  }
}

function scheduleViewerWarm() {
  if (!viewerFramePainted || viewerWarmTimer || viewerWarmLoad || document.hidden || $('#viewer').hidden) return;
  viewerWarmTimer = setTimeout(async () => {
    viewerWarmTimer = 0;
    if (!viewerFramePainted || !selected || kind(selected) !== 'image' || document.hidden || $('#viewer').hidden ||
        window.mochimonoViewerPerformance?.rapid?.()) return;
    const file = viewerNeighbors().find(item => !warmViewerPreviews.has(item.hash));
    if (!file) return;
    const image = new Image(), controller = new AbortController();
    const request = viewerPreviewRequest(file);
    const entry = { image, controller, request };
    image.fetchPriority = 'low';
    warmViewerPreviews.set(file.hash, entry);
    viewerWarmLoad = entry;
    const timeout = setTimeout(() => disposeViewerPreview(entry), 8000);
    try {
      entry.url = CLIENT ? request : await hostedPreview(file.hash, file.previewRevision, request, controller.signal, 'low');
      controller.signal.throwIfAborted();
      image.src = entry.url;
      await image.decode();
      entry.ready = !controller.signal.aborted;
    } catch {
      disposeViewerPreview(entry);
    } finally {
      clearTimeout(timeout);
      viewerWarmLoad = null;
      scheduleViewerWarm();
    }
  }, 150);
}

function takeViewerPreview(file, signal) {
  const entry = warmViewerPreviews.get(file.hash);
  if (!entry?.ready || entry.request !== viewerPreviewRequest(file)) return null;
  warmViewerPreviews.delete(file.hash);
  signal.addEventListener('abort', () => disposeViewerPreview(entry), { once:true });
  return entry;
}

function viewerFrameReady(media) {
  if (!media.isConnected) return;
  viewerFramePainted = true;
  scheduleViewerWarm();
}

function viewerMeta(file) {
  const resolution = file.width && file.height ? `${file.width.toLocaleString()}×${file.height.toLocaleString()}` : '';
  return [formatBytes(file.size), resolution, shortDate(file)].filter(Boolean).join(' · ');
}

function viewerPlaceholder(media) {
  const placeholder = document.createElement('span');
  placeholder.className = 'viewer-image-placeholder';
  const status = document.createElement('span');
  status.className = 'viewer-media-status';
  status.setAttribute('role', 'status');
  status.dataset.loading = '';
  const label = document.createElement('span');
  label.textContent = 'Loading…';
  status.append(label);
  placeholder.append(status);
  media.after(placeholder);
  return { placeholder, status };
}

function viewerImageUnavailable(image) {
  if (!image.isConnected) return;
  image.dataset.viewerPending = '';
  const status = image.nextElementSibling?.querySelector('.viewer-media-status') || viewerPlaceholder(image).status;
  delete status.dataset.loading;
  status.textContent = 'Image unavailable';
}

export function watchViewerImage(image) {
  image.dataset.viewerPending = '';
  viewerPlaceholder(image);
  image.addEventListener('load', async () => {
    if (!image.isConnected || !image.naturalWidth) return;
    delete image.dataset.viewerPending;
    if (image.nextElementSibling?.matches('.viewer-image-placeholder')) image.nextElementSibling.remove();
    const src = image.src;
    await image.decode().catch(() => {});
    if (image.src === src) viewerFrameReady(image);
  });
  image.addEventListener('error', () => {
    if (!image.isConnected) return;
    image.dataset.viewerPending = '';
    if (!image.dataset.fullSrc || image.hasAttribute('data-viewer-full-failed')) viewerImageUnavailable(image);
    else if (!image.nextElementSibling?.matches('.viewer-image-placeholder')) viewerPlaceholder(image);
  });
}

function loadFullViewerImage(file, preferredUrl) {
  const shown = $('#viewer-media img[data-full-src]');
  if (!shown) return;
  const hash = file.hash;
  const fullUrl = preferredUrl || shown.dataset.fullSrc;
  const image = new Image();
  image.decoding = 'async';
  viewerImageLoad = image;
  const swap = () => {
    if (selected?.hash !== hash || viewerImageLoad !== image || !shown.isConnected) return;
    shown.src = fullUrl;
    shown.removeAttribute('data-full-src');
    viewerImageLoad = null;
  };
  image.onload = async () => {
    try { await image.decode(); } catch {}
    if ((!file.width || !file.height) && image.naturalWidth && image.naturalHeight) {
      file.width = image.naturalWidth;
      file.height = image.naturalHeight;
      if (selected?.hash === hash) $('#viewer-meta').textContent = viewerMeta(file);
    }
    swap();
  };
  image.onerror = () => {
    if (viewerImageLoad !== image) return;
    viewerImageLoad = null;
    if (selected?.hash !== hash || !shown.isConnected || !shown.dataset.fullSrc) return;
    if (preferredUrl) loadFullViewerImage(file);
    else {
      shown.dataset.viewerFullFailed = '';
      if (shown.complete && !shown.naturalWidth && !shown.hasAttribute('data-viewer-preview-pending')) viewerImageUnavailable(shown);
    }
  };
  image.src = fullUrl;
}

function prepareClientViewerPreview(file, media, warmed) {
  const { hash } = file;
  const image = media.matches('img');
  const local = previewUrl(hash, '', true);
  const remote = file.previewReady && !file.localPreviewReady ? previewUrl(hash, file.previewRevision || '') : '';
  const displayed = window.mochimonoThumbnails?.displayedUrl?.(hash);
  const { placeholder, status } = viewerPlaceholder(media);
  media.dataset.viewerPending = '';
  const preview = warmed?.image || new Image();
  preview.alt = '';
  preview.fetchPriority = 'high';
  preview.hidden = true;
  placeholder.prepend(preview);

  let originalFailed = false;
  const showThumbnail = () => {
    if (image && preview.naturalWidth && media.src !== preview.src) media.src = preview.src;
  };
  const showPreview = () => {
    if (!placeholder.isConnected) return;
    preview.hidden = false;
    status.hidden = true;
    if (originalFailed) showThumbnail();
    viewerFrameReady(media);
  };
  preview.onload = () => { void preview.decode().then(showPreview, () => {}); };
  preview.onerror = () => {
    if (remote && preview.getAttribute('src') !== remote) preview.src = remote;
  };
  media.addEventListener(image ? 'load' : 'loadeddata', async () => {
    const src = media.src;
    if (image) await media.decode().catch(() => {});
    if (!media.isConnected || media.src !== src) return;
    delete media.dataset.viewerPending;
    placeholder.remove();
    viewerFrameReady(media);
  });
  media.addEventListener('error', () => {
    if (!media.isConnected) return;
    originalFailed = true;
    media.dataset.viewerPending = '';
    delete status.dataset.loading;
    status.textContent = 'Original unavailable';
    status.hidden = Boolean(preview.naturalWidth);
    showThumbnail();
  });
  // Cache bytes can already exist even when the catalog hasn't reported them.
  if (warmed) showPreview();
  else preview.src = displayed || (file.localManaged || file.localPreviewReady || file.browserSourceId ? local : remote || local);
  window.addEventListener('mochimono:local-viewer-preview', event => {
    if (event.detail === hash && placeholder.isConnected && preview.complete && !preview.naturalWidth) preview.src = local;
  }, { signal:viewerSignal() });
}

async function settleViewerMedia(hash) {
  if (!selected || selected.hash !== hash || $('#viewer').hidden || !canOpenOriginal(selected)) return;
  const value = kind(selected);
  const file = selected;
  const media = $('#viewer-media').firstElementChild;
  let compact = '';
  if (!CLIENT && (value === 'image' || value === 'video')) {
    const signal = viewerSignal();
    const compactHash = file.compactHash !== undefined ? file.compactHash :
      (await request(`/api/representations/${hash}/rendition`, { signal }).catch(() => null))?.rendition?.hash;
    if (signal?.aborted || $('#viewer').hidden || selected !== file || !media?.isConnected) return;
    if (compactHash) compact = compactUrl({ hash, compactHash });
  }
  if (value === 'image') {
    if (!CLIENT) loadFullViewerImage(file, compact);
    else if (media?.matches('img:not([src])')) media.src = objectUrl(file);
  } else if (value === 'video' && media?.matches('video:not([src])')) {
    if (compact) media.addEventListener('error', () => {
      if (media.getAttribute('src') === compact) media.src = objectUrl(file);
    }, { once:true });
    media.src = compact || objectUrl(file);
    media.autoplay = true;
    media.play().catch(() => {});
  }
}

async function viewerImagePng(image) {
  if (!image.complete) await image.decode();
  if (!image.naturalWidth || !image.naturalHeight) throw new Error('Image not loaded');
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  canvas.getContext('2d').drawImage(image, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Could not encode image')), 'image/png');
  });
}

async function copyViewerImage(image) {
  if (viewerCopyPending) return;
  viewerCopyPending = true;
  let message = 'Image copied';
  try {
    if (!navigator.clipboard?.write || !window.ClipboardItem) throw new Error('Image clipboard unavailable');
    // Start the clipboard write during the key press, before encoding finishes.
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': viewerImagePng(image) })]);
  } catch {
    message = 'Couldn’t copy image';
  } finally {
    viewerCopyPending = false;
  }
  if (!image.isConnected) return;
  const status = $('#viewer-copy-status');
  status.textContent = message;
  clearTimeout(viewerCopyStatusTimer);
  viewerCopyStatusTimer = setTimeout(() => { status.textContent = ''; }, 2000);
}

function settleCurrentViewerMedia() {
  if (selected) void settleViewerMedia(selected.hash);
}

function cancelViewerRead() {
  viewerRequests?.abort();
  viewerRequests = undefined;
  invalidateHostedViewerDetails();
  viewerImageLoad?.removeAttribute('src');
  viewerImageLoad = null;
}

function stopClientViewerMedia(stage) {
  if (!CLIENT) return;
  const media = stage.firstElementChild;
  if (media?.matches('video[src]')) {
    media.pause();
    media.removeAttribute('src');
    media.load();
  } else if (media?.matches('img[src]') && !media.complete) media.removeAttribute('src');
  const thumbnail = stage.querySelector('.viewer-image-placeholder img');
  if (thumbnail && !thumbnail.complete) thumbnail.removeAttribute('src');
}

function renderViewerState() {
  if (!selected) return;
  $('#viewer-copy-status').textContent = '';
  const rapid = Boolean(window.mochimonoViewerPerformance?.rapid?.());
  const stage = $('#viewer-media');
  const index = viewerIndex();
  if (index >= 0 && viewerWarmIndex >= 0 && index !== viewerWarmIndex) viewerDirection = Math.sign(index - viewerWarmIndex);
  viewerWarmIndex = index;
  clearTimeout(viewerWarmTimer);
  viewerWarmTimer = 0;
  viewerFramePainted = false;
  cancelViewerRead();
  viewerRequests = new AbortController();
  const signal = viewerSignal();
  const warmed = takeViewerPreview(selected, signal);
  pruneViewerPreviews(viewerNeighbors());
  stopClientViewerMedia(stage);
  $('#viewer-name').textContent = selected.filename;
  $('#viewer-meta').textContent = viewerMeta(selected);
  const open = $('#viewer-open');
  open.dataset.hash = selected.hash;
  open.hidden = !canOpenOriginal(selected);
  if (open.hidden) open.removeAttribute('href');
  else open.href = objectUrl(selected);
  stage.innerHTML = viewerMedia(selected);
  const media = stage.firstElementChild;
  if (CLIENT && media?.matches('img,video')) prepareClientViewerPreview(selected, media, warmed);
  if (!CLIENT && media?.matches('img')) watchViewerImage(media);
  if (!CLIENT && warmed && media?.matches('img')) {
    media.dataset.previewRevision = selected.previewRevision || '';
    media.src = warmed.url;
  } else if (!CLIENT && selected.previewReady && ['image', 'video'].includes(kind(selected))) {
    const { hash, previewRevision } = selected;
    media.dataset.previewRevision = previewRevision || '';
    if (media.matches('img')) media.dataset.viewerPreviewPending = '';
    void hostedPreview(hash, previewRevision, previewUrl(hash, previewRevision), signal, 'high').then(url => {
      if (url.startsWith('blob:')) {
        if (signal.aborted) { URL.revokeObjectURL(url); return; }
        signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once:true });
      }
      if (signal.aborted || !media.isConnected) return;
      delete media.dataset.viewerPreviewPending;
      if (media.matches('video')) media.poster = url;
      else if (media.dataset.fullSrc || open.hidden) media.src = url;
    }).catch(() => {
      delete media.dataset.viewerPreviewPending;
      if (!signal.aborted && media.matches('img:not([src])') &&
          (!media.dataset.fullSrc || media.hasAttribute('data-viewer-full-failed'))) viewerImageUnavailable(media);
    });
  } else if (open.hidden && ['image', 'video'].includes(kind(selected))) {
    const { hash } = selected;
    const signal = viewerSignal();
    void window.mochimonoThumbnails?.ensureHashes([hash]).then(({ ready }) => {
      if (!signal.aborted && ready.includes(hash)) refreshHostedViewer(catalogFile(hash) || hostedMirrorFile(hash));
    });
  }
  updateViewerNav();
  if (rapid && (!CLIENT || kind(selected) === 'video' || selected.previewReady || selected.localPreviewReady) &&
      window.mochimonoViewerPerformance?.defer?.(settleCurrentViewerMedia)) return;
  settleCurrentViewerMedia();
}

function refreshHostedViewer(file) {
  if (!file || selected?.hash !== file.hash) return;
  const open = $('#viewer-open');
  const media = $('#viewer-media').firstElementChild;
  const originalUnavailable = !canOpenOriginal(file);
  if (open.hidden !== originalUnavailable ||
      (open.hidden && file.previewReady && (!media?.matches('img') || (file.previewRevision || '') > (media.dataset.previewRevision || '')))) {
    selected = file;
    renderViewerState();
  }
}

function openViewer(hash, fallback = null) {
  selected = catalogFile(hash) || folderData?.files?.find(file => file.hash === hash) || (!CLIENT && hostedMirrorFile(hash)) || fallback;
  if (!selected) return false;
  if (!catalogFile(selected.hash)) selected = normalizeFile(selected);
  if ($('#viewer').hidden) {
    const returning = history.state?.mochimonoFolderReturn;
    viewerScrollY = returning?.viewer && returning.url === location.href && returning.hash === hash ? returning.scroll : window.scrollY;
  }
  $('#viewer').hidden = false;
  renderViewerState();
  return true;
}
window.mochimonoOpenViewer = openViewer;

function revealViewerHash(hash) {
  if (!hash) return requestAnimationFrame(() => window.scrollTo(0, viewerScrollY));
  if (view === 'grid') {
    const index = filteredIndex.get(hash);
    if (Number.isInteger(index)) window.mochimonoStableGrid?.ensureIndex?.(index);
    requestAnimationFrame(() => {
      window.scrollTo({ top:viewerScrollY, left:0, behavior:'auto' });
      window.mochimonoStableGrid?.ensureIndex?.(Number.isInteger(index) ? index : -1);
      window.dispatchEvent(new CustomEvent('mochimono-viewer-return', { detail: { hash } }));
    });
    return;
  }
  const index = filteredIndex.get(hash);
  if (Number.isInteger(index)) ensureIndexRendered(index);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const card = filesElement.querySelector(`[data-hash="${CSS.escape(hash)}"]`);
    if (card) card.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
    else window.scrollTo(0, viewerScrollY);
    window.dispatchEvent(new CustomEvent('mochimono-viewer-return', { detail: { hash } }));
  }));
}

function closeViewer({ reveal = true } = {}) {
  if ($('#viewer').hidden) return;
  const returnHash = selected?.hash || '';
  $('#viewer').hidden = true;
  $('#viewer-menu').open = false;
  const stage = $('#viewer-media');
  stopClientViewerMedia(stage);
  stage.innerHTML = '';
  cancelViewerRead();
  clearTimeout(viewerWarmTimer);
  viewerWarmTimer = 0;
  viewerFramePainted = false;
  viewerWarmIndex = -1;
  viewerDirection = 1;
  pruneViewerPreviews();
  selected = null;
  if (viewerDirty) {
    viewerDirty = false;
    if (CLIENT) applyFilters(false, true, returnHash);
    else renderFiles(true);
  }
  if (reveal) revealViewerHash(returnHash);
  window.mochimonoThumbnails?.resume?.();
}
window.mochimonoCloseViewer = closeViewer;

function navigateViewer(step) {
  const index = viewerIndex();
  if (!CLIENT && index < 0) return;
  const next = filtered[index + step];
  if (next) { selected = next; renderViewerState(); }
}

async function refreshImports() {
  imports = (await request('/api/imports')).imports;
  rebuildIndexes();
  renderImports();
}

async function removeSelected(ignore) {
  if (!selected || !confirm(ignore ? 'Delete + ignore on future imports?' : 'Delete this file?')) return;
  const hash = selected.hash;
  await request(`/api/objects/${hash}/delete`, { method: 'POST', body: { ignore } });
  if (!CLIENT) {
    closeViewer();
    nudgeHostedMirror([hash]);
    await startBrowse(true);
    return;
  }
  catalog = catalog.filter(file => file.hash !== hash);
  searchIndex.delete(hash);
  locationSearch.delete(hash);
  fileDates.delete(hash);
  rebuildIndexes();
  viewerDirty = false;
  closeViewer();
  await Promise.allSettled([loadStats(), refreshImports()]);
  applyFilters(true);
  window.mochimonoCatalogCache?.save?.(catalog, { version: catalogVersion, imports }).catch(() => {});
}

function paintCatalogUpdates() {
  catalogPaintTimer = 0;
  if (catalogUpdateDepth || !catalogNeedsPaint) return;
  if (CLIENT && window.frameElement && !window.frameElement.getClientRects().length) {
    catalogPaintTimer = setTimeout(paintCatalogUpdates, 500);
    return;
  }
  if (window.mochimonoStableGrid?.count?.() &&
      (window.mochimonoStableGrid.scrubbing() || window.mochimonoGridInteraction?.rapid?.() || window.mochimonoGridInteraction?.active?.())) {
    catalogPaintTimer = setTimeout(paintCatalogUpdates, 120);
    return;
  }
  catalogNeedsPaint = false;
  if (pendingCatalogRemovals.size) {
    catalog = catalog.filter(file => !pendingCatalogRemovals.has(file.hash));
    for (const hash of pendingCatalogRemovals) { searchIndex.delete(hash); fileDates.delete(hash); }
    pendingCatalogRemovals.clear();
    rebuildIndexes();
  } else renderLibraryTotal();
  applyFilters(false, true, currentAnchor()?.hash || selected?.hash || '');
}

window.mochimonoLibrary = {
  resetHome(resetControls) {
    resettingHome = true;
    try {
      void openFolder();
      resetControls();
    } finally {
      clearTimeout(searchTimer);
      resettingHome = false;
    }
    applyFilters(true);
  },
  beginUpdates() { catalogUpdateDepth++; },
  endUpdates() {
    catalogUpdateDepth = Math.max(0, catalogUpdateDepth - 1);
    if (!catalogUpdateDepth && catalogNeedsPaint) {
      clearTimeout(catalogPaintTimer);
      paintCatalogUpdates();
    }
  },
  setSort(value) { sort = String(value || 'date-desc'); $('#sort').value = sort; applyFilters(true); },
  setSourcePath(path, { scope, browserId, folderHashes = null, folderStatus = '' } = {}) {
    sourcePath = normalizedPath(path);
    sourceFolderHashes = folderHashes;
    sourceFolderStatus = folderStatus;
    if (sourcePath && scope) (browserId ? browserScopes : localScopes).set(sourcePath, scope);
    applyFilters(true);
  },
  setSourceScopes(sources, { browser = false } = {}) {
    const before = selectedSourceScope();
    const scopes = browser ? browserScopes : localScopes;
    scopes.clear();
    for (const { path, scope } of sources) if (path && scope) scopes.set(normalizedPath(path), scope);
    if (browser) browserScopesReady = true;
    else localScopesReady = true;
    if (sourcePath && before !== selectedSourceScope()) applyFilters(true);
  },
  setExactFolder(files) {
    exactFolderFiles = files ? new Map() : null;
    for (const file of files || []) if (!excludedLibraryPath(file)) exactFolderFiles.set(file.hash, file);
    applyFilters(true);
  },
  finishLoading:finishBoot,
  saveCache(options = {}) { return window.mochimonoCatalogCache?.save?.(catalog.slice(), { version:catalogVersion || 'agent-local', imports, ...options }).catch(error => console.warn('Could not save library cache.', error)); },
  setLocationFilter(mode, hashes = null) {
    locationFilter = String(mode || '');
    locationHashes = hashes instanceof Set ? hashes : hashes ? new Set(hashes) : null;
    applyFilters(true);
  },
  setLocationSearch(entries) {
    locationSearch = entries instanceof Map ? entries : new Map(entries || []);
    searchIndexDirty = true;
    if (!String($('#search')?.value || '').trim()) return;
    const anchor = currentAnchor();
    applyFilters(false, true, anchor?.hash || '');
  },
  upsert(file) { this.upsertMany(file ? [file] : []); },
  upsertMany(items, { normalized = false } = {}) {
    if (!items?.length) return;
    if (CLIENT) app.hidden = false;
    const firstBatch = !catalog.length;
    let changed = false;
    for (const raw of items) {
      if (excludedLibraryPath(raw)) continue;
      const hash = String(raw?.hash || '');
      if (!hash) continue;
      const replacedHash = String(raw.replacesHash || raw.localId || '');
      const replacedIndex = replacedHash !== hash ? catalogIndex.get(replacedHash) : undefined;
      const canonicalIndex = catalogIndex.get(hash);
      const index = canonicalIndex ?? replacedIndex;
      if (canonicalIndex !== undefined && replacedIndex !== undefined && canonicalIndex !== replacedIndex) pendingCatalogRemovals.add(replacedHash);
      if (Number.isInteger(index)) {
        const current = catalog[index];
        if (current.hash === hash && Object.entries(raw).every(([key, value]) => {
          if ((key === 'width' || key === 'height') && !(Number(value) > 0) && current[key] > 0) return true;
          if (key === 'searchText') return !value || current.searchText?.includes(value);
          if (Array.isArray(value)) return Array.isArray(current[key]) && value.length === current[key].length && value.every((item, at) => item === current[key][at]);
          return current[key] === value;
        })) continue;
        if (current.hash !== hash) {
          catalogIndex.delete(current.hash);
          searchIndex.delete(current.hash);
          fileDates.delete(current.hash);
          catalogIndex.set(hash, index);
        }
        const incoming={...raw};
        if (current.localPreviewReady && !incoming.previewReady) {
          incoming.previewReady = true;
        }
        incoming.localId ||= current.localId || (current.hash !== hash ? current.hash : '');
        if (current.hash === hash && preferDate(incoming, current) && current.dateSource !== incoming.dateSource) {
          incoming.fileDate = current.fileDate;
          incoming.dateSource = current.dateSource;
          incoming.capturedAt = current.capturedAt;
        }
        if (!(Number(incoming.width) > 0 && Number(incoming.height) > 0) && current.width > 0 && current.height > 0) {
          incoming.width = current.width;
          incoming.height = current.height;
        }
        if(incoming.backupIntent===true&&current.lifecycle==='current'){
          incoming.lifecycle='current';
          incoming.protectionState=current.protectionState;
          incoming.protectionLevel=current.protectionLevel;
          incoming.protected=current.protected;
        }
        const localRoots = [...new Set([...(current.localRoots || []), ...(incoming.localRoots || []), current.rootPath, incoming.rootPath].filter(Boolean))];
        const mergedImports = [...new Set([...(current.importIds || []), ...(incoming.importIds || [])])];
        catalog[index] = normalizeFile({ ...current, ...incoming, localRoots, importIds:mergedImports,
          searchText:incoming.searchText && current.searchText?.includes(incoming.searchText) ? current.searchText : [current.searchText, incoming.searchText].filter(Boolean).join(' ') });
      } else {
        catalogIndex.set(hash, catalog.length);
        catalog.push(normalized ? adoptCachedFile(raw) : normalizeFile(raw));
      }
      if (!searchIndexDirty) {
        const file = catalog[catalogIndex.get(hash)];
        searchIndex.set(hash, `${buildSearchText(file, sourceNames)} ${locationSearch.get(hash) || ''}`.trim());
      }
      changed = true;
    }
    if (changed && CLIENT) finishBoot();
    if (changed) catalogNeedsPaint = true;
    if (changed && !catalogUpdateDepth && !catalogPaintTimer) {
      catalogPaintTimer = setTimeout(paintCatalogUpdates, firstBatch ? 0 : 500);
    }
  },
  extend: extendWindow,
  refresh: ({ force = true } = {}) => syncCatalog(force),
  readHostedSources,
  browseChanged:scheduleBrowse,
  setHostedTagScope(tag, hide) {
    const sensitive = hide ? 'hide' : 'show';
    if (hostedTag === tag && hostedSensitive === sensitive) return;
    hostedTag = tag;
    hostedSensitive = sensitive;
    scheduleBrowse();
  },
  ensureIndex: ensureIndexRendered,
  allHashes: () => catalog.map(file => file.hash),
  filteredHashes: () => filtered.map(file => file.hash),
  browseFiles: () => browseFiles,
  file: hash => catalogFile(hash),
  gridModel,
  sources: () => imports.map(item => ({ ...item })),
  folderState,
  folderContents: () => folderData,
  openFolder,
  remove(hashes) {
    const removed = new Set(hashes || []);
    if (!removed.size) return;
    if (!CLIENT) { nudgeHostedMirror(removed); void startBrowse(true); return; }
    const anchor = currentAnchor();
    catalog = catalog.filter(file => !removed.has(file.hash));
    for (const hash of removed) { searchIndex.delete(hash); locationSearch.delete(hash); fileDates.delete(hash); }
    rebuildIndexes();
    if (catalogUpdateDepth) catalogNeedsPaint = true;
    else applyFilters(false, true, anchor?.hash || '');
  },
  state: () => ({
    total: CLIENT ? catalog.length : null,
    filtered: filtered.length,
    offset: view === 'grid' ? 0 : renderOffset,
    loaded: view === 'grid' ? filtered.length : Math.max(0, renderEnd - renderOffset),
    hasMore: view !== 'grid' && renderEnd < filtered.length,
    hasPrevious: view === 'grid' ? false : renderOffset > 0,
    view,
    sort,
    locationFilter,
    sourcePath,
    sourceFolderStatus,
    protectionFilter,
    version: catalogVersion,
    searchIndexed:!searchIndexDirty,
    stableGrid:view === 'grid'
  })
};

dispatchEvent(new CustomEvent('mochimono:library-ready'));

function finishBoot() {
  const opening = document.documentElement.classList.contains('mochimono-library-booting');
  document.documentElement.classList.remove('mochimono-library-booting');
  if (opening && !CLIENT) window.dispatchEvent(new Event('mochimono:library-opened'));
  if (CLIENT && !catalog.length) {
    renderLibraryTotal();
    if (view === 'grid') publishGridModel();
  }
}

async function boot() {
  const generation = ++bootGeneration;
  const mediaSize = Math.max(96, Math.min(420, Number(localStorage.getItem('mochimono-media-size')) || 170));
  $('#mediaSize').value = mediaSize;
  document.documentElement.style.setProperty('--media-size', `${mediaSize}px`);

  if (CLIENT) {
    login.hidden = true;
    app.hidden = false;
    logout.hidden = false;
    window.mochimonoCatalogRestored = (async () => {
      const opened = new Set();
      const showOpeningPage = location.search ? undefined : files => {
        if (generation !== bootGeneration || catalog.length || location.search || view !== 'grid' || !isHomeGrid()) return;
        window.mochimonoLibrary.beginUpdates();
        try {
          window.mochimonoLibrary.upsertMany(files, { normalized:true });
          for (const file of files) if (catalogIndex.has(file.hash)) opened.add(file.hash);
        } finally { window.mochimonoLibrary.endUpdates(); }
      };
      const snapshot = await window.mochimonoCatalogCache?.load?.(showOpeningPage);
      if (generation !== bootGeneration || !snapshot?.files?.length) return;
      imports = snapshot.imports;
      sourceNames = new Map(imports.map(item => [Number(item.id), String(item.sourceName || '')]));
      renderImports();
      window.mochimonoLibrary.beginUpdates();
      const chunk = 4000;
      let restoredCloud = true;
      try {
        for (let offset = 0; offset < snapshot.files.length; offset += chunk) {
          if (generation !== bootGeneration) return;
          const missing = snapshot.files.slice(offset, offset + chunk).filter(file => {
            const current = catalog[catalogIndex.get(file.hash)];
            if (!current) return !opened.has(file.hash);
            // Live local updates can install a row before its cached Cloud fields.
            if (file.cloudBacked && !current.cloudBacked) restoredCloud = false;
            return false;
          });
          window.mochimonoLibrary.upsertMany(missing, { normalized:true });
          if (offset + chunk < snapshot.files.length) await new Promise(resolve => setTimeout(resolve, 0));
        }
        if (restoredCloud) catalogVersion = snapshot.version;
      } finally { window.mochimonoLibrary.endUpdates(); }
      dispatchEvent(new CustomEvent('mochimono:catalog-cache-restored', { detail:{ count:catalog.length, version:snapshot.version } }));
      return snapshot.files.length;
    })().catch(error => console.warn('Catalog cache unavailable.', error));
    // Give the local first page a head start without making Cloud-only libraries wait.
    const loadRemote = () => {
      clearTimeout(timer);
      removeEventListener('mochimono:local-catalog-ready', loadRemote);
      void syncCatalog(false).catch(error => console.warn('Cloud catalog unavailable.', error));
    };
    const timer = setTimeout(loadRemote, 1500);
    addEventListener('mochimono:local-catalog-ready', loadRemote);
    return;
  }
  await new Promise(resolve => setTimeout(resolve, 0));
  if ((await hostedSession())?.library) openHostedApp();
  hostedStarted = true;
  await startBrowse(false, false, true);
}

if (!CLIENT) {
  addEventListener('mochimono:hosted-preview', event => {
    if (selected?.hash === event.detail.hash && !canOpenOriginal(selected)) {
      refreshHostedViewer({ ...selected, ...event.detail, previewReady:true });
    }
  });
  addEventListener('mochimono:hosted-mirror', () => {
    const local = hostedMirrorSources();
    if (local) { imports = local; renderImports(); }
    else hostedSources = null;
    const params = hostedQuery();
    if (browseLocal || browseSaved || (!browseTask && canBrowseLocally(new URLSearchParams(params)))) {
      void startBrowse(true, params === browseParams && Boolean(local));
    }
  });
  const filters = $('.library-filter-menu');
  filters.addEventListener('toggle', () => { if (filters.open) readHostedSources().catch(console.warn); });
  addEventListener('popstate', () => setTimeout(() => {
    if (hostedStarted && hostedQuery() !== browseParams) startBrowse();
  }, 0));
}
$('#search').addEventListener('input', () => {
  if (!CLIENT && browseTask && hostedQuery() !== browseParams) browseController.abort();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => applyFilters(true), 55);
});
$('#source').addEventListener('change', event => {
  importId = event.target.value;
  applyFilters(true);
});
typeFilter.addEventListener('change', event => { type = event.target.value; applyFilters(true); });
$('#protectionFilter')?.addEventListener('change', event => { protectionFilter=event.target.value; applyFilters(true); });
$('#sort').addEventListener('change', event => { sort = event.target.value; applyFilters(true); });
$('#mediaSize').addEventListener('input', event => {
  const size = Number(event.target.value);
  document.documentElement.style.setProperty('--media-size', `${size}px`);
  localStorage.setItem('mochimono-media-size', String(size));
  window.dispatchEvent(new CustomEvent('mochimono:media-size'));
});
$('#views').addEventListener('click', event => { const button = event.target.closest('[data-view]'); if (button) setView(button.dataset.view); });

const rail = $('#dateRail');
installRailHover(rail,
  () => view === 'grid' ? window.mochimonoStableGrid.count() : filtered.length,
  index => view === 'grid' ? window.mochimonoStableGrid.railLabel(index) : railLabel(index)
);
rail.addEventListener('pointerdown', event => {
  if (view === 'grid' || event.button !== 0) return;
  if (!rail.hidden) {
    scrubbing = true;
    rail.setPointerCapture?.(event.pointerId);
    rail.classList.add('dragging');
    scrubFromPointer(event, true);
    event.preventDefault();
  }
});
rail.addEventListener('pointermove', event => { if (view !== 'grid' && scrubbing) { scrubFromPointer(event); event.preventDefault(); } });
rail.addEventListener('pointerup', event => {
  if (view !== 'grid' && scrubbing) {
    scrubbing = false;
    rail.classList.remove('dragging');
    scrubFromPointer(event, true);
    rail.releasePointerCapture?.(event.pointerId);
  }
});
rail.addEventListener('pointercancel', () => { scrubbing = false; rail.classList.remove('dragging'); });
rail.addEventListener('click', event => {
  if (view === 'grid') return;
  const tick = event.target.closest('[data-index]');
  if (tick && !scrubbing) jumpToIndex(Number(tick.dataset.index));
});

filesElement.addEventListener('click', event => {
  const item = event.target.closest('[data-hash]');
  if (item) openViewer(item.dataset.hash);
});

function observeWindowEdge(target, direction, rootMargin) {
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) extendWindow(direction);
  }, { rootMargin });
  observer.observe(target);
}

observeWindowEdge(topScrollSentinel, -1, '240px 0px');
observeWindowEdge($('#scroll-sentinel'), 1, '240px 0px');

window.addEventListener('mochimono:grid-interaction-end', () => {
  if (view !== 'grid' && !scrubbing) updateRailActive();
});

document.addEventListener('keydown', event => {
  if ($('#viewer').hidden) return;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'c') {
    if (event.defaultPrevented || event.repeat || window.getSelection()?.isCollapsed === false ||
        event.target?.isContentEditable || event.target?.closest?.('input, textarea, select, dialog[open]')) return;
    const image = $('#viewer-media > img');
    if (!image) return;
    event.preventDefault();
    void copyViewerImage(image);
    return;
  }
  if (event.key === 'Escape') { event.preventDefault(); closeViewer(); }
  if (event.key === 'ArrowLeft') { event.preventDefault(); navigateViewer(-1); }
  if (event.key === 'ArrowRight') { event.preventDefault(); navigateViewer(1); }
});
$('#viewer-close').onclick = closeViewer;
$('#viewer-prev').onclick = () => navigateViewer(-1);
$('#viewer-next').onclick = () => navigateViewer(1);
$('#delete').onclick = () => removeSelected(false).catch(console.error);
$('#delete-ignore').onclick = () => removeSelected(true).catch(console.error);
$('#viewer').addEventListener('wheel', event => event.preventDefault(), { passive: false });

boot().catch(error => {
  console.error(error);
  document.body.insertAdjacentHTML('beforeend', `<pre class="fatal">${escapeHtml(error.stack || error.message)}</pre>`);
});
