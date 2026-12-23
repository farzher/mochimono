import { previewUrl } from './preview-url.js';
import { hostedPreviewBlob } from './hosted-cache.js';

const files = document.querySelector('#files');
const viewer = document.querySelector('#viewer');
const CLIENT = document.documentElement.classList.contains('client-library');
// Agent-local misses have their own lanes so Cloud latency can't block them.
const CHECK_LIMITS = CLIENT ? [160, 64, 160, 64] : [160, 64];
const RECHECK_DELAY = CLIENT ? 140 : 750;
const HOSTED_MISS_RECHECK = 60_000;
const HOSTED_BATCH_DELAY = 200;
const HOSTED_PREFETCH_IDLE = 220;
const CARD_PRELOAD_MARGIN = Math.max(900, Math.round(innerHeight * 2.25));
const IMAGE_POOL_MAX = 512;
const IMAGE_POOL_BYTES = 128 * 1024 * 1024;
const MAX_IMAGE_LOADS = CLIENT ? 16 : 24;
const HOSTED_DOWNLOAD_LIMIT = 6;
const NEAR_LOAD_LIMIT = CLIENT ? 6 : 2;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

const states = new Map();
const cardsByHash = new Map();
const dimensions = new Map();
const nearby = new Set();
const observedVisible = new Set();
let prioritized = new Set();
let visible = new Set();
const isVisible = card => visible.has(card) || observedVisible.has(card);
const preparedCards = new WeakSet();
const imagePool = new Map();
const externalQueue = new Map();
const waitersByHash = new Map();

const loadWork = [new Set(), new Set()];
const decodingImages = new WeakSet();

let poolBytes = 0;
let activeImageLoads = 0;
let loadTimer = 0;
const motion = () => window.mochimonoStableGrid?.scrubbing?.() || window.mochimonoGridInteraction?.rapid?.();
const paging = () => CLIENT && window.mochimonoGridInteraction?.rapidSource?.() === 'page' && !window.mochimonoStableGrid?.scrubbing?.();
let checkTimer = 0;
let checkAt = 0;
let previewEvents = null;
let browserPreviews;
let hostedCheckAt = 0, hostedCheckFailures = 0;
let prefetchAt = 0, prefetchTimer = 0;
const checking = CHECK_LIMITS.map(() => false);
const checkingHashes = new Set();

const IMAGE_EXTENSIONS = new Set(['jpg','jpeg','png','gif','webp','heic','heif','avif','bmp','tif','tiff']);
const VIDEO_EXTENSIONS = new Set(['mp4','m4v','mov','mkv','webm','avi','mpg','mpeg','m2v','mts','m2ts','3gp']);

const extension = name => String(name || '').toLowerCase().match(/\.([^.]+)$/)?.[1] || '';
const filename = card => card.dataset.filename || card.title || card.querySelector('strong')?.textContent || '';
const imageBytes = image => image.naturalWidth * image.naturalHeight * 4;

function kind(card) {
  if (card.classList.contains('video-card')) return 'video';
  if (card.classList.contains('media-card')) return 'image';
  const ext = extension(filename(card));
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  return '';
}

function cardsIn(node) {
  if (!(node instanceof Element)) return [];
  if (node.matches('.stable-grid-row')) return node.children;
  if (node.matches('.file-card,.file-row')) return node.dataset.hash ? [node] : [];
  return node.querySelectorAll('[data-hash]');
}

function stateFor(hash) {
  let state = states.get(hash);
  if (!state) {
    state = { ready:false, loading:null, failed:false, terminal:false, nextTry:0, nextCheck:0 };
    states.set(hash, state);
  }
  return state;
}

function applyDimensions(card, width, height) {
  width = Number(width) || 0;
  height = Number(height) || 0;
  if (!card || width <= 0 || height <= 0) return;
  card.dataset.width = String(width);
  card.dataset.height = String(height);
  if (card.classList.contains('media-card') && !card.closest('.stable-grid-row')) card.style.setProperty('--ratio', String(width / height));
}

function rememberDimensions(hash, width, height) {
  hash = String(hash || '');
  width = Number(width) || 0;
  height = Number(height) || 0;
  if (!hash || width <= 0 || height <= 0) return;
  const previous = dimensions.get(hash);
  if (previous?.width === width && previous?.height === height) return;
  dimensions.set(hash, { width, height });
  for (const card of cardsByHash.get(hash) || []) applyDimensions(card, width, height);
  try { window.mochimonoCatalogCache?.rememberDimensions?.(hash, width, height); } catch {}
}

function indexCard(card) {
  const hash = String(card?.dataset?.hash || '');
  if (!hash) return;
  let group = cardsByHash.get(hash);
  if (!group) cardsByHash.set(hash, group = new Set());
  group.add(card);
  const known = dimensions.get(hash);
  if (known) applyDimensions(card, known.width, known.height);
}

function unindexCard(card) {
  prioritized.delete(card);
  visible.delete(card);
  observedVisible.delete(card);
  nearby.delete(card);
  loadWork[0].delete(card);
  loadWork[1].delete(card);
  const hash = String(card?.dataset?.hash || '');
  const group = hash && cardsByHash.get(hash);
  if (!group) return;
  group.delete(card);
  if (!group.size) cardsByHash.delete(hash);
}

function mediaBox(card, mediaKind = kind(card)) {
  let box = card.querySelector('.media-thumb');
  if (box) return box;
  if (!card.classList.contains('file-row')) return null;
  box = document.createElement('span');
  box.className = `tiny-preview media-thumb ${mediaKind === 'video' ? 'video' : ''}`;
  const old = card.querySelector('.type');
  old?.replaceWith(box);
  return box;
}

function pending(card) {
  const box = mediaBox(card);
  if (!box || box.querySelector('.video-thumb-pending')) return;
  const item = document.createElement('span');
  item.className = 'video-thumb-pending';
  item.dataset.videoThumb = card.dataset.hash || '';
  box.prepend(item);
}

function setThumbnailFailureTitle(hash, message = '') {
  for (const card of cardsByHash.get(hash) || []) {
    const box = mediaBox(card);
    if (!box) continue;
    if (message) box.title = message;
    else box.removeAttribute('title');
  }
}

function markFailed(hash, failure) {
  const now = performance.now();
  const terminal = failure?.terminal === true;
  const retryAt = terminal ? Infinity : now + Math.max(RECHECK_DELAY, Number(failure?.retryAfterMs) || RECHECK_DELAY);
  const state = stateFor(hash);
  state.ready = false;
  state.failed = true;
  state.unavailable = failure?.unavailable === true;
  state.terminal = terminal;
  state.nextTry = retryAt;
  state.nextCheck = retryAt;
  setThumbnailFailureTitle(hash, terminal ? 'Thumbnail unavailable' : state.unavailable ? 'Source unavailable' : 'Waiting for thumbnail');
}

function takePooledImage(hash) {
  const entry = imagePool.get(hash);
  if (!entry) return null;
  imagePool.delete(hash);
  poolBytes -= entry.bytes;
  return entry.image;
}

function touchPool(hash, image) {
  takePooledImage(hash);
  const bytes = imageBytes(image);
  imagePool.set(hash, { image, bytes });
  poolBytes += bytes;
  while (imagePool.size > IMAGE_POOL_MAX || poolBytes > IMAGE_POOL_BYTES) takePooledImage(imagePool.keys().next().value);
}

const hostedLoads = new WeakMap();
const hostedBlobs = new WeakMap();
const hostedDownloads = new Map();
let activeHostedDownloads = 0;
// Cache misses queued for the network shouldn't block later cache hits.
const runningImageLoads = () => activeImageLoads - hostedDownloads.size;

// A visible IndexedDB hit should never wait behind a slow Cloud download.
function pumpHostedDownloads() {
  if (!hostedDownloads.size || !imageLoadLimit()) return;
  while (activeHostedDownloads < HOSTED_DOWNLOAD_LIMIT) {
    let next, nearbyDownload;
    for (const entry of hostedDownloads) {
      const { card } = entry[1];
      if (isVisible(card)) { next = entry; break; }
      if (!nearbyDownload && (prioritized.has(card) || nearby.has(card))) nearbyDownload = entry;
    }
    const urgent = Boolean(next);
    if (!next && activeHostedDownloads < NEAR_LOAD_LIMIT && performance.now() >= prefetchAt) next = nearbyDownload;
    if (!next) return;
    const [image, { download, resolve, reject }] = next;
    hostedDownloads.delete(image);
    activeHostedDownloads++;
    void download(urgent ? 'high' : 'low').then(resolve, reject).finally(() => {
      activeHostedDownloads--;
      pumpHostedDownloads();
    });
  }
}

function finishNetwork(image) {
  if (image?.dataset?.thumbActive !== '1') return;
  const load = hostedLoads.get(image);
  if (load) {
    load.controller.abort();
    hostedDownloads.get(image)?.reject(load.controller.signal.reason);
    hostedDownloads.delete(image);
    if (load.url?.startsWith('blob:')) URL.revokeObjectURL(load.url);
    hostedLoads.delete(image);
  }
  delete image.dataset.thumbActive;
  const state = states.get(image.dataset.thumbHash);
  if (state?.loading === image) state.loading = null;
  activeImageLoads = Math.max(0, activeImageLoads - 1);
  scheduleImageLoads();
}

function cancelCardLoad(card) {
  loadWork[0].delete(card);
  loadWork[1].delete(card);
  const image = card?.querySelector('img.cached-thumb[data-thumb-active="1"]');
  if (!image) return false;
  const hash = String(card.dataset.hash || '');
  image.onload = null;
  image.onerror = null;
  finishNetwork(image);
  image.removeAttribute('src');
  image.remove();
  if (hash) {
    const state = stateFor(hash);
    if (image.dataset.thumbProbe === '1') state.probedLocal = false;
    if (state.ready || canProbeLocal(window.mochimonoLibrary?.file?.(hash), state)) loadHash(hash);
    else scheduleOutstanding();
  }
  pending(card);
  return true;
}

function cancelHostedTransfer(card) {
  if (CLIENT) return;
  const image = card.querySelector('img.cached-thumb[data-thumb-active="1"]');
  const load = hostedLoads.get(image);
  if (load && !load.url) cancelCardLoad(card);
}

function stashImage(card) {
  const hash = String(card?.dataset?.hash || '');
  if (!hash) return;
  const image = card.querySelector('img.cached-thumb');
  if (!image) return;
  image.onload = null;
  image.onerror = null;
  if (image.complete && image.naturalWidth && image.dataset.thumbDecoded === '1') {
    image.style.opacity = '1';
    finishNetwork(image);
    image.remove();
    touchPool(hash, image);
    return;
  }
  if (decodingImages.has(image) && image.complete && image.naturalWidth) {
    image.dataset.thumbStashed = '1';
    image.remove();
    return;
  }
  finishNetwork(image);
  image.removeAttribute('src');
  image.remove();
  if (image.dataset.thumbProbe === '1') stateFor(hash).probedLocal = false;
  if (stateFor(hash).ready) loadHash(hash, card);
  else scheduleOutstanding();
}

function adoptPooledImage(card, hash, box) {
  const image = takePooledImage(hash);
  if (!image?.complete || !image.naturalWidth || image.dataset.thumbDecoded !== '1') return false;
  const file = window.mochimonoLibrary?.file?.(hash);
  const revision = file ? file.previewRevision || '' : card.dataset.previewRevision || stateFor(hash).revision || '';
  if (image.dataset.thumbLocal !== '1' && (image.dataset.thumbRevision || '') !== revision) return false;
  image.onload = null;
  image.onerror = null;
  image.hidden = false;
  image.style.objectFit = 'cover';
  image.style.opacity = '1';
  image.dataset.thumbHash = hash;
  box.querySelector('.video-thumb-pending')?.remove();
  box.removeAttribute('title');
  box.prepend(image);
  const state = stateFor(hash);
  if (image.dataset.thumbLocal === '1') state.local = true;
  state.ready = true;
  state.failed = false;
  state.terminal = false;
  state.nextCheck = 0;
  state.nextTry = 0;
  rememberDimensions(hash, image.naturalWidth, image.naturalHeight);
  settleHashWaiters(hash);
  return true;
}

async function revealLoadedImage(hash, card, image, tier) {
  if (!image.isConnected || image.dataset.thumbHash !== hash || image.dataset.thumbDecoded === '1' || decodingImages.has(image)) return;
  // Loading the bytes offscreen doesn't guarantee the pixels are ready to paint.
  if (tier === 1 || image.dataset.thumbLocal !== '1') {
    decodingImages.add(image);
    try { await image.decode(); }
    catch {
      failImage(card, image);
      return;
    } finally { decodingImages.delete(image); }
  }
  const stashed = image.dataset.thumbStashed === '1';
  if (!stashed && (!image.isConnected || image.dataset.thumbHash !== card.dataset.hash)) return;
  hash = image.dataset.thumbHash;
  image.dataset.thumbDecoded = '1';
  image.hidden = false;
  image.style.objectFit = 'cover';
  image.style.opacity = '1';
  const state = stateFor(hash);
  if (image.dataset.thumbLocal === '1') {
    state.local = true;
    updateLocalPreview({ hash, width:image.naturalWidth, height:image.naturalHeight, local:true });
  }
  state.ready = true;
  state.failed = state.terminal = false;
  state.nextCheck = state.nextTry = state.loadFailures = 0;
  rememberDimensions(hash, image.naturalWidth, image.naturalHeight);
  settleHashWaiters(hash);
  if (stashed) {
    delete image.dataset.thumbStashed;
    touchPool(hash, image);
    finishNetwork(image);
    loadHash(hash);
    return;
  }
  if (!CLIENT && !card.closest('.stable-grid-row') && !reducedMotion.matches && !motion() && isVisible(card)) {
    image.animate([{ opacity:0.15 }, { opacity:1 }], { duration:170, easing:'ease-out' });
  }
  const box = mediaBox(card);
  box?.removeAttribute('title');
  box?.querySelector('.video-thumb-pending')?.remove();
  loadHash(hash, card);
}

function queueCard(card, tier = 1) {
  if (!card?.isConnected || !kind(card)) return;
  if (tier === 0) loadWork[1].delete(card);
  else if (loadWork[0].has(card)) return;
  loadWork[tier].add(card);
  scheduleImageLoads();
}

function imageLoadLimit() {
  return document.hidden || viewer?.hidden === false || (!CLIENT && motion()) ? 0 : MAX_IMAGE_LOADS;
}

function canProbeLocal(file, state) {
  return CLIENT && !state.probedLocal && (!file || file.localManaged || file.browserSourceId || file.localAvailable === true);
}

function canLoadNearby() {
  return (!motion() || paging()) && activeImageLoads < NEAR_LOAD_LIMIT && performance.now() >= prefetchAt;
}

function nextQueuedCard() {
  const localOnly = paging();
  for (let tier = 0; tier < loadWork.length; tier++) {
    if (tier === 1 && !canLoadNearby()) break;
    const queue = loadWork[tier];
    for (const card of queue) {
      if (!card.isConnected || (!prioritized.has(card) && !nearby.has(card) && !observedVisible.has(card))) {
        queue.delete(card);
        continue;
      }
      if (tier === 1 && localOnly) {
        const hash = card.dataset.hash;
        if (!states.get(hash)?.local && !window.mochimonoLibrary?.file?.(hash)?.localPreviewReady) continue;
      }
      queue.delete(card);
      return { card, tier };
    }
  }
  return null;
}

function startImage(card, tier) {
  if (!card?.isConnected || !kind(card)) return false;
  const hash = String(card.dataset.hash || '');
  const box = hash && mediaBox(card);
  if (!hash || !box) return false;
  const current = box.querySelector('img.cached-thumb');
  if (current?.dataset.thumbHash === hash) return false;
  if (adoptPooledImage(card, hash, box)) return false;
  const state = stateFor(hash);
  const now = performance.now();
  if (state.failed && now >= (state.nextTry || 0)) {
    state.failed = false;
    state.terminal = false;
    setThumbnailFailureTitle(hash);
  }
  if (state.terminal || now < (state.nextTry || 0) || now < (state.networkRetryAt || 0) || state.loading) {
    pending(card);
    return false;
  }
  const file = CLIENT && window.mochimonoLibrary?.file?.(hash);
  const cachedLocal = state.local || file?.localPreviewReady;
  const probe = tier === 0 && !cachedLocal && canProbeLocal(file, state);
  if (!state.ready && !cachedLocal && !probe) return false;
  const local = Boolean(cachedLocal || probe);
  if (probe) state.probedLocal = true;
  pending(card);
  const image = document.createElement('img');
  image.className = 'cached-thumb';
  image.alt = '';
  image.decoding = 'async';
  image.loading = 'eager';
  image.style.objectFit = 'cover';
  image.style.opacity = '0';
  image.dataset.thumbHash = hash;
  image.dataset.thumbActive = '1';
  if (local) image.dataset.thumbLocal = '1';
  if (probe) image.dataset.thumbProbe = '1';
  const revision = local ? '' : card.dataset.previewRevision || state.revision || '';
  image.dataset.thumbRevision = revision;
  try { image.fetchPriority = tier === 0 ? 'high' : local ? 'auto' : 'low'; } catch {}
  state.loading = image;
  activeImageLoads++;
  image.onload = async () => {
    try { await revealLoadedImage(image.dataset.thumbHash, card, image, tier); }
    finally { finishNetwork(image); }
  };
  image.onerror = () => failImage(card, image);
  box.prepend(image);
  const url = previewUrl(hash, revision, local);
  if (CLIENT || !revision) image.src = url;
  else {
    const load = { controller:new AbortController() };
    hostedLoads.set(image, load);
    const queueDownload = download => new Promise((resolve, reject) => {
      hostedDownloads.set(image, { card, download, resolve, reject });
      pumpHostedDownloads();
      scheduleImageLoads();
    });
    void hostedPreviewBlob(hash, revision, url, load.controller.signal, tier === 0 ? 'high' : 'low', queueDownload).then(blob => {
      if (load.controller.signal.aborted) return;
      if (blob) {
        hostedBlobs.set(image, blob);
        load.url = URL.createObjectURL(blob);
      }
      image.src = load.url || url;
    }).catch(error => {
      if (load.controller.signal.aborted) return;
      if (error.status === 404) return failImage(card, image);
      // A busy worker or interrupted transfer does not make a known preview
      // missing. Retry its bytes, not the status/generation pipeline.
      finishNetwork(image);
      image.remove();
      state.loadFailures = (state.loadFailures || 0) + 1;
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(5, state.loadFailures - 1));
      state.networkRetryAt = performance.now() + delay;
      setTimeout(() => { state.networkRetryAt = 0; loadHash(hash); }, delay);
    });
  }
  return true;
}

function failImage(card, image) {
  const hash = image.dataset.thumbHash;
  const failed = stateFor(hash);
  const ownsLoad = failed.loading === image;
  const attached = image.isConnected && card.dataset.hash === hash;
  const stashed = image.dataset.thumbStashed === '1';
  finishNetwork(image);
  if (!attached && !stashed) return;
  image.remove();
  if (attached) pending(card);
  if (!ownsLoad) {
    if (failed.ready && !failed.loading) loadHash(hash);
    return;
  }
  const file = window.mochimonoLibrary?.file?.(hash);
  if (image.dataset.thumbLocal === '1') {
    failed.local = false;
    if (file) file.localPreviewReady = false;
    failed.probedLocal = true;
    if (file?.previewRevision || (image.dataset.thumbProbe === '1' && failed.ready && (file?.cloudBacked || file?.serverStored))) {
      failed.ready = true;
      failed.nextTry = 0;
      loadHash(hash);
      return;
    }
  }
  failed.ready = false;
  failed.loadFailures = (failed.loadFailures || 0) + 1;
  const delay = Math.min(30_000, RECHECK_DELAY * 2 ** Math.min(6, failed.loadFailures - 1));
  const localMiss = image.dataset.thumbLocal === '1' && failed.loadFailures === 1;
  if (localMiss) failed.probedLocal = true;
  failed.nextTry = failed.nextCheck = localMiss ? 0 : performance.now() + delay;
  failed.revision = '';
  for (const candidate of cardsByHash.get(hash) || []) {
    candidate.dataset.previewReady = '0';
    delete candidate.dataset.previewRevision;
  }
  if (file) Object.assign(file, { previewReady:false, localPreviewReady:false, previewRevision:null });
  scheduleCheck(localMiss ? 0 : delay);
}

function scheduleImageLoads() {
  if (loadTimer || runningImageLoads() >= imageLoadLimit()) return;
  if (!loadWork[0].size && (!loadWork[1].size || !canLoadNearby())) return;
  loadTimer = setTimeout(pumpImageLoads, 0);
}

function pumpImageLoads() {
  loadTimer = 0;
  const limit = imageLoadLimit();
  while (runningImageLoads() < limit) {
    const next = nextQueuedCard();
    if (!next) break;
    startImage(next.card, next.tier);
  }
  scheduleOutstanding();
}

function prepareCard(card, tier = 1) {
  if (!card?.isConnected) return;
  if (!preparedCards.has(card)) {
    preparedCards.add(card);
    indexCard(card);
  }
  if (!kind(card)) return;
  const hash = String(card.dataset.hash || '');
  const box = mediaBox(card);
  if (!hash || !box) return;
  // Catalog events can arrive after the virtual grid took its metadata snapshot.
  const file = window.mochimonoLibrary?.file?.(hash);
  if (file) {
    card.dataset.previewReady = file.previewReady || file.localPreviewReady ? '1' : '0';
    card.dataset.previewRevision = file.previewRevision || '';
  }
  const image = box.querySelector('img.cached-thumb');
  if (image) {
    if (tier === 0 && image.dataset.thumbActive === '1') image.fetchPriority = 'high';
    return;
  }
  if (imagePool.has(hash) && adoptPooledImage(card, hash, box)) return;
  const state = stateFor(hash);
  if (card.dataset.previewReady === '1') {
    if (card.dataset.previewRevision) state.revision = card.dataset.previewRevision;
    state.ready = true;
    state.failed = state.terminal = false;
    state.nextTry = state.nextCheck = 0;
  }
  if (state.ready || state.local || (tier === 0 && canProbeLocal(file, state))) queueCard(card, tier);
  else {
    pending(card);
    if (state.terminal || state.loading) return;
    const now = performance.now();
    scheduleCheck(Math.max(CLIENT ? 0 : 24, state.nextCheck - now));
  }
}

function retargetCard(card, hash) {
  hash = String(hash || '');
  if (!hash || card.dataset.hash === hash) return;
  const prepared = preparedCards.has(card);
  const priority = prioritized.has(card), onScreen = visible.has(card), near = nearby.has(card);
  const observed = observedVisible.has(card);
  if (prepared) unindexCard(card);
  card.dataset.hash = hash;
  const box = mediaBox(card);
  const image = box?.querySelector('img.cached-thumb');
  if (image) {
    // Hash promotion changes the URL identity, not these already-read pixels.
    const previousHash = image.dataset.thumbHash;
    const previousState = stateFor(previousHash);
    if (previousState.loading === image) {
      previousState.loading = null;
      if (previousState.ready) loadHash(previousHash, card);
      else scheduleOutstanding();
    }
    image.dataset.thumbHash = hash;
    const state = stateFor(hash);
    state.ready ||= previousState.ready || image.dataset.thumbDecoded === '1';
    if (image.dataset.thumbLocal === '1' && image.naturalWidth) state.local = true;
    if (image.dataset.thumbActive === '1' && !state.loading) state.loading = image;
    state.failed = state.terminal = false;
    state.nextTry = state.nextCheck = 0;
  }
  const placeholder = box?.querySelector('.video-thumb-pending');
  if (placeholder) placeholder.dataset.videoThumb = hash;
  if (prepared) {
    indexCard(card);
    if (priority) prioritized.add(card);
    if (onScreen) visible.add(card);
    if (observed) observedVisible.add(card);
    if (near) nearby.add(card);
    if (priority || observed || near) prepareCard(card, onScreen || observed ? 0 : 1);
  }
}

function cleanupCard(card) {
  if (!preparedCards.has(card)) return;
  stashImage(card);
  nearObserver?.unobserve(card);
  visibleObserver?.unobserve(card);
  unindexCard(card);
  preparedCards.delete(card);
}

function repairBrowserPreview(hash) {
  if (!CLIENT) return;
  const file = window.mochimonoLibrary?.file?.(hash);
  if (!file?.browserSourceId) return;
  const state = stateFor(hash);
  const now = performance.now();
  if (now < (state.browserRepairAt || 0)) return;
  state.browserRepairAt = now + 15_000;
  browserPreviews ||= import('./browser-thumbnail-fallback.js');
  browserPreviews.then(module => module.queueBrowserThumbnail({
    hash, filename:file.filename, mime:file.mime, kind:file.mime?.startsWith('video/') ? 'video' : 'image',
    localOnly:!file.cloudBacked && !file.serverStored,
    urgent:true
  })).catch(() => { browserPreviews = null; });
}

function prepareVisibleCard(card) {
  const state = stateFor(card.dataset.hash);
  if (state.failed && state.unavailable) repairBrowserPreview(card.dataset.hash);
  if (state.checkedInBackground && !state.failed && !state.loadFailures) state.nextCheck = 0;
  prepareCard(card, 0);
}

const observeCards = (onEntries, options) => files && typeof IntersectionObserver === 'function'
  ? new IntersectionObserver(onEntries, options)
  : null;
const nearObserver = observeCards(entries => {
  for (const { target:card, isIntersecting } of entries) {
    if (isIntersecting && card.isConnected) {
      nearby.add(card);
      prepareCard(card, isVisible(card) ? 0 : 1);
    } else {
      nearby.delete(card);
      if (!prioritized.has(card) && !isVisible(card)) cancelHostedTransfer(card);
    }
  }
}, { rootMargin:`${CARD_PRELOAD_MARGIN}px 0px` });
const visibleObserver = observeCards(entries => {
  for (const { target:card, isIntersecting } of entries) {
    if (isIntersecting && card.isConnected) {
      observedVisible.add(card);
      prepareVisibleCard(card);
    } else {
      observedVisible.delete(card);
      if (!visible.has(card)) {
        if (loadWork[0].delete(card) && nearby.has(card)) queueCard(card);
        if (!nearby.has(card) || loadWork[0].size) cancelHostedTransfer(card);
      }
    }
  }
  pumpHostedDownloads();
});

function prepare(node) {
  if (!(node instanceof Element) || node.matches('.stable-grid-row')) return;
  for (const card of cardsIn(node)) {
    if (card.closest('.stable-grid-row') || !kind(card)) continue;
    if (!preparedCards.has(card)) {
      preparedCards.add(card);
      indexCard(card);
    }
    nearObserver?.observe(card);
    visibleObserver?.observe(card);
  }
}

function release(node) {
  if (!(node instanceof Element)) return;
  for (const card of cardsIn(node)) cleanupCard(card);
}

function loadHash(hash, except) {
  for (const card of cardsByHash.get(String(hash || '')) || []) {
    if (card === except || !card.isConnected) continue;
    if (isVisible(card)) queueCard(card, 0);
    else if (prioritized.has(card) || nearby.has(card)) queueCard(card, 1);
  }
}

function scheduleCheck(delay = 50) {
  if (document.hidden || (motion() && !externalQueue.size)) return;
  const now = performance.now();
  const at = CLIENT ? now + Math.max(0, delay) : Math.max(now + Math.max(HOSTED_BATCH_DELAY, delay), hostedCheckAt);
  if (checkTimer && checkAt <= at) return;
  if (checkTimer) clearTimeout(checkTimer);
  checkAt = at;
  checkTimer = setTimeout(runChecks, at - now);
}

function scheduleOutstanding() {
  const now = performance.now();
  let next = Infinity;
  for (const { hash, urgent, due } of checkCandidates().values()) {
    if (!checking[checkLane(hash, urgent)]) next = Math.min(next, due);
  }
  if (Number.isFinite(next)) scheduleCheck(Math.max(0, next - now));
}

function connectPreviewEvents() {
  if (CLIENT || previewEvents || document.hidden || document.documentElement.classList.contains('mochimono-library-booting') ||
      document.querySelector('#app')?.hidden) return;
  const events = new EventSource('/api/thumbs/events');
  previewEvents = events;
  const changed = () => dispatchEvent(new Event('mochimono:hosted-change'));
  events.addEventListener('catalog', changed);
  let connected = false;
  events.onopen = () => {
    if (connected) changed();
    connected = true;
  };
  events.addEventListener('preview', event => {
    const item = JSON.parse(event.data);
    const hash = item.hash;
    if (states.has(hash)) markReady(item);
    else updatePreviewRevision(item);
    if (!viewer?.hidden && document.querySelector('#viewer-open')?.dataset.hash === hash) {
      dispatchEvent(new CustomEvent('mochimono:hosted-preview', { detail:item }));
    }
  });
}

function closePreviewEvents() {
  if (!previewEvents) return;
  previewEvents.close();
  previewEvents = null;
}

function previewChanged(card) {
  const hash = card.dataset.hash;
  const state = stateFor(hash);
  const file = window.mochimonoLibrary?.file?.(hash);
  if (file) {
    card.dataset.previewReady = file.previewReady || file.localPreviewReady ? '1' : '0';
    card.dataset.previewRevision = file.previewRevision || '';
  }
  const revision = card.dataset.previewRevision || '';
  const image = card.querySelector('img.cached-thumb');
  if (image && image.dataset.thumbLocal !== '1' && (image.dataset.thumbRevision || '') !== revision) {
    if (!cancelCardLoad(card)) image.remove();
  }
  if (state.revision !== revision) takePooledImage(hash);
  state.revision = revision;
  state.ready = card.dataset.previewReady === '1';
  state.failed = state.terminal = false;
  state.nextCheck = state.nextTry = 0;
  if (isVisible(card) || prioritized.has(card) || nearby.has(card)) prepareCard(card, isVisible(card) ? 0 : 1);
}

function settleHashWaiters(hash) {
  const waiters = waitersByHash.get(hash);
  if (!waiters?.size) return;
  waitersByHash.delete(hash);
  const state = stateFor(hash);
  for (const waiter of waiters) {
    waiter.remaining.delete(hash);
    if (state.ready) waiter.ready.add(hash);
    else if (state.terminal || state.failed) waiter.failed.add(hash);
    if (!waiter.remaining.size) waiter.resolve({ ready:[...waiter.ready], failed:[...waiter.failed] });
  }
}

function updatePreviewRevision({ hash, width, height, previewRevision }) {
  const file = window.mochimonoLibrary?.file?.(hash);
  if (!file || !previewRevision || previewRevision < (file.previewRevision || '')) return;
  Object.assign(file, { previewReady:true, previewRevision });
  if (!file.width || !file.height) Object.assign(file, { width, height });
}

function updateLocalPreview({ hash, width, height, local }) {
  const file = window.mochimonoLibrary?.file?.(hash);
  if (!file) return;
  file.previewReady = true;
  if (local) file.localPreviewReady = true;
  if (!file.width || !file.height) Object.assign(file, { width, height });
}

function markReady({ hash, width, height, previewRevision, local }) {
  const state = stateFor(hash);
  if (previewRevision) {
    if (previewRevision < (state.revision || '')) return;
    updatePreviewRevision({ hash, width, height, previewRevision });
    if (state.revision !== previewRevision) {
      if (imagePool.get(hash)?.image.dataset.thumbLocal !== '1') takePooledImage(hash);
      state.revision = previewRevision;
      for (const card of cardsByHash.get(hash) || []) {
        const image = card.querySelector('img.cached-thumb');
        if (image && image.dataset.thumbLocal !== '1' && image.dataset.thumbRevision !== previewRevision && !cancelCardLoad(card)) image.remove();
        card.dataset.previewReady = '1';
        card.dataset.previewRevision = previewRevision;
      }
    }
  }
  if (CLIENT) {
    if (local) state.local = true;
    updateLocalPreview({ hash, width, height, local });
    for (const card of cardsByHash.get(hash) || []) card.dataset.previewReady = '1';
  }
  state.checkedInBackground = false;
  const wasFailed = state.failed;
  state.ready = true;
  state.failed = state.terminal = false;
  state.nextCheck = state.nextTry = 0;
  externalQueue.delete(hash);
  if (wasFailed) setThumbnailFailureTitle(hash);
  rememberDimensions(hash, width, height);
  loadHash(hash);
  settleHashWaiters(hash);
}

async function checkBatch(hashes, background, localOnly) {
  if (!hashes.length) return;
  const response = await fetch('/api/thumbs/check', {
    method:'POST',
    headers:{ 'content-type':'application/json' },
    body:JSON.stringify({ hashes, background, localOnly, request:!CLIENT && !background, statusOnly:!CLIENT }),
    signal:AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new Error(`Thumbnail check failed (${response.status})`);
  const data = await response.json();
  const ready = new Map((data.thumbnails || []).map(item => [String(item.hash), item]));
  const failures = new Map((data.failures || []).map(item => [String(item.hash), item]));
  const pendingByHash = new Map((data.pending || []).map(item => [String(item.hash), item]));
  const now = performance.now();
  for (const hash of hashes) {
    const item = ready.get(hash);
    const failure = failures.get(hash);
    if (failure) externalQueue.delete(hash);
    const state = stateFor(hash);
    state.checkedInBackground = background;
    if (item) {
      markReady(item);
    } else if (state.ready || state.loading) {
      state.nextCheck = now + RECHECK_DELAY;
    } else if (failure) {
      markFailed(hash, failure);
      if (failure.unavailable && [...(cardsByHash.get(hash) || [])].some(isVisible)) repairBrowserPreview(hash);
    } else {
      state.ready = false;
      if (state.failed) setThumbnailFailureTitle(hash);
      state.failed = false;
      state.terminal = false;
      const delay = CLIENT ? Math.max(RECHECK_DELAY, Number(pendingByHash.get(hash)?.retryAfterMs) || 1000) : HOSTED_MISS_RECHECK;
      const promoted = background && [...(cardsByHash.get(hash) || [])].some(isVisible);
      state.nextCheck = promoted ? now : now + delay;
    }
    settleHashWaiters(hash);
  }
}

function checkCandidates() {
  const byHash = new Map();
  const add = (hash, urgent) => {
    if (!hash || checkingHashes.has(hash)) return;
    const state = states.get(hash);
    if (!state || state.ready || state.local || state.loading || state.terminal) return;
    const due = state.nextCheck;
    const current = byHash.get(hash);
    if (!current) byHash.set(hash, { hash, urgent, due });
    else if (urgent) {
      current.urgent = true;
      current.due = due;
    }
  };
  if (!motion() && viewer?.hidden !== false) {
    const addCard = card => {
      if (!card.isConnected) return;
      const hash = card.dataset.hash;
      const urgent = isVisible(card);
      if (!CLIENT && !urgent) return;
      if (urgent && loadWork[0].has(card) && canProbeLocal(window.mochimonoLibrary?.file?.(hash), stateFor(hash))) return;
      add(hash, urgent);
    };
    for (const card of prioritized) addCard(card);
    for (const card of observedVisible) addCard(card);
    for (const card of nearby) addCard(card);
  }
  for (const [hash, item] of externalQueue) {
    const state = stateFor(hash);
    if (state.ready || state.terminal) {
      settleHashWaiters(hash);
      externalQueue.delete(hash);
    } else add(hash, !item.background);
  }
  return byHash;
}

function checkLane(hash, urgent) {
  const tier = urgent ? 0 : 1;
  if (!CLIENT) return tier;
  const file = window.mochimonoLibrary?.file?.(hash);
  const localOnly = file && !file.serverStored && !file.cloudBacked &&
    ((file.localManaged && file.localAvailable !== false) || file.browserSourceId);
  return localOnly ? tier : tier + 2;
}

async function runCheckLane(hashes, lane) {
  checking[lane] = true;
  for (const hash of hashes) checkingHashes.add(hash);
  try {
    await checkBatch(hashes, lane % 2 === 1, CLIENT && lane < 2);
    if (!CLIENT && performance.now() >= hostedCheckAt) hostedCheckFailures = 0;
  } catch {
    const now = performance.now();
    if (!CLIENT) {
      const delay = Math.min(30_000, 2000 * 2 ** Math.min(4, hostedCheckFailures++));
      hostedCheckAt = Math.max(hostedCheckAt, now + delay);
    }
    for (const hash of hashes) {
      const state = stateFor(hash);
      if (!state.ready) state.nextCheck = CLIENT ? now + 1000 : hostedCheckAt;
    }
  } finally {
    checking[lane] = false;
    for (const hash of hashes) checkingHashes.delete(hash);
    scheduleOutstanding();
  }
}

function runChecks() {
  checkTimer = 0;
  checkAt = 0;
  if (document.hidden) return;
  const now = performance.now();
  if (now < hostedCheckAt) return scheduleCheck(hostedCheckAt - now);
  const batches = CHECK_LIMITS.map(() => []);
  let next = Infinity;
  for (const { hash, urgent, due } of checkCandidates().values()) {
    const lane = checkLane(hash, urgent);
    if (checking[lane]) continue;
    if (due <= now && batches[lane].length < CHECK_LIMITS[lane]) batches[lane].push(hash);
    else if (due > now) next = Math.min(next, due);
  }
  for (let lane = 0; lane < batches.length; lane++) {
    if (batches[lane].length) void runCheckLane(batches[lane], lane);
  }
  if (Number.isFinite(next)) scheduleCheck(next - now);
}

function ensureHashes(hashes, options = {}) {
  const background = options.background === true;
  const unique = [...new Set((Array.isArray(hashes) ? hashes : [hashes]).map(String).filter(hash => /^[a-f0-9]{64}$/.test(hash)))];
  if (!unique.length) return Promise.resolve({ ready:[], failed:[] });
  return new Promise(resolve => {
    const waiter = { remaining:new Set(), ready:new Set(), failed:new Set(), resolve };
    for (const hash of unique) {
      const state = stateFor(hash);
      if (state.ready || window.mochimonoLibrary?.file?.(hash)?.previewReady === true) {
        waiter.ready.add(hash);
        continue;
      }
      if (state.terminal || state.failed) {
        waiter.failed.add(hash);
        continue;
      }
      waiter.remaining.add(hash);
      if (!background && state.checkedInBackground && !state.loadFailures) state.nextCheck = 0;
      let waiters = waitersByHash.get(hash);
      if (!waiters) waitersByHash.set(hash, waiters = new Set());
      waiters.add(waiter);
      const queued = externalQueue.get(hash);
      if (!queued) externalQueue.set(hash, { background });
      else if (!background) queued.background = false;
    }
    if (!waiter.remaining.size) {
      resolve({ ready:[...waiter.ready], failed:[...waiter.failed] });
      return;
    }
    scheduleCheck(0);
  });
}

function resumeVisible() {
  if (document.hidden || viewer?.hidden === false) return;
  if (CLIENT) for (const card of new Set([...visible, ...observedVisible])) prepareVisibleCard(card);
  pumpHostedDownloads();
  scheduleImageLoads();
  scheduleOutstanding();
}

window.mochimonoThumbnails = {
  prepare,
  release,
  retarget:retargetCard,
  previewChanged,
  ensureHashes,
  busy:() => activeImageLoads > 0 || loadWork[0].size > 0,
  resume:resumeVisible,
  displayedUrl(hash) {
    for (const card of cardsByHash.get(hash) || []) {
      const image = card.querySelector('img.cached-thumb');
      if (image?.complete && image.naturalWidth) return image.currentSrc || image.src;
    }
    const image = imagePool.get(hash)?.image;
    return image?.naturalWidth ? image.currentSrc || image.src : '';
  },
  displayedBlob(hash, revision) {
    const blob = image => image?.dataset.thumbDecoded === '1' && image.dataset.thumbRevision === revision && hostedBlobs.get(image);
    for (const card of cardsByHash.get(hash) || []) {
      const preview = blob(card.querySelector('img.cached-thumb'));
      if (preview) return preview;
    }
    return blob(imagePool.get(hash)?.image);
  },
  restorePooledRow(row) {
    if (!imagePool.size) return;
    for (const card of row.children) {
      const hash = card.dataset.hash;
      if (!imagePool.has(hash) || !card.classList.contains('media-card')) continue;
      const box = card.firstElementChild;
      if (!box || box.querySelector('img.cached-thumb') || !adoptPooledImage(card, hash, box)) continue;
      if (!preparedCards.has(card)) {
        preparedCards.add(card);
        indexCard(card);
      }
    }
  },
  markReady(items) {
    const viewerHash = CLIENT && viewer?.hidden === false && document.querySelector('#viewer-open')?.dataset.hash;
    for (const item of items) {
      if (states.has(item.hash)) markReady(item);
      else if (CLIENT) updateLocalPreview(item);
      if (item.local && item.hash === viewerHash) dispatchEvent(new CustomEvent('mochimono:local-viewer-preview', { detail:item.hash }));
    }
  },
  prioritize(cards, { visibleCount = Infinity, refresh = false } = {}) {
    const previous = prioritized;
    const previousVisible = visible;
    prioritized = new Set();
    visible = new Set();
    let index = 0;
    for (const card of cards) {
      const tier = index++ < visibleCount ? 0 : 1;
      if (!card?.isConnected || !kind(card) || prioritized.has(card)) continue;
      prioritized.add(card);
      if (tier === 0) visible.add(card);
      // Reorder waiting work, but let requests for mounted cards finish.
      const queued = loadWork[0].delete(card) || loadWork[1].delete(card);
      if (tier === 0 && (!previousVisible.has(card) || (CLIENT && !card.querySelector('img.cached-thumb')))) prepareVisibleCard(card);
      else if (refresh || !previous.has(card)) prepareCard(card, isVisible(card) ? 0 : 1);
      else if (queued) queueCard(card, isVisible(card) ? 0 : 1);
    }
    for (const card of previous) {
      const outside = !prioritized.has(card) && !nearby.has(card) && !observedVisible.has(card);
      if (outside) {
        loadWork[0].delete(card);
        loadWork[1].delete(card);
      }
      if (outside || (previousVisible.has(card) && !isVisible(card) && loadWork[0].size)) cancelHostedTransfer(card);
    }
    pumpHostedDownloads();
    scheduleImageLoads();
    scheduleOutstanding();
  },
  clearPriority() {
    prioritized.clear();
    visible.clear();
  },
  state() {
    return {
      cards:[...cardsByHash.values()].reduce((sum, group) => sum + group.size, 0),
      nearby:nearby.size,
      prioritized:prioritized.size,
      pooled:imagePool.size,
      queuedImages:loadWork[0].size + loadWork[1].size,
      activeImageLoads,
      states:states.size,
      external:externalQueue.size,
      checking:checking.some(Boolean)
    };
  }
};

if (files) {
  if (!CLIENT) addEventListener('scroll', () => {
    prefetchAt = performance.now() + HOSTED_PREFETCH_IDLE;
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => { prefetchAt = 0; pumpHostedDownloads(); scheduleImageLoads(); }, HOSTED_PREFETCH_IDLE);
  }, { passive:true });
  connectPreviewEvents();
  addEventListener('pageshow', connectPreviewEvents);
  addEventListener('mochimono:library-opened', connectPreviewEvents);
  addEventListener('mochimono:hosted-open', connectPreviewEvents);
  addEventListener('pagehide', closePreviewEvents);
  prepare(files);
  new MutationObserver(records => {
    for (const record of records) {
      if (record.target.classList?.contains('media-thumb')) continue;
      // Moving/reusing a card during layout is not an unmount. Cleaning up a
      // connected card here strips its decoded image from the new grid.
      for (const node of record.removedNodes) {
        if (node instanceof Element && !node.isConnected && !node.matches('.stable-grid-row')) release(node);
      }
      for (const node of record.addedNodes) if (node instanceof Element) prepare(node);
    }
  }).observe(files, { childList:true, subtree:true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) closePreviewEvents();
    else {
      connectPreviewEvents();
      resumeVisible();
    }
  });
  window.addEventListener('mochimono:grid-fast-scroll-start', () => {
    // Only pause all image loads on the hosted grid. Local visible work can finish.
    if (!CLIENT && loadTimer) {
      clearTimeout(loadTimer);
      loadTimer = 0;
    }
    if (checkTimer && !externalQueue.size) {
      clearTimeout(checkTimer);
      checkTimer = checkAt = 0;
    }
  });
  window.addEventListener('mochimono:grid-fast-scroll-end', () => {
    requestAnimationFrame(resumeVisible);
  });
  window.addEventListener('mochimono:grid-interaction-end', resumeVisible);
  window.addEventListener('mochimono:catalog-updated', () => {
    connectPreviewEvents();
    scheduleOutstanding();
  });
  window.addEventListener('mochimono:browser-thumbnail-ready', event => {
    const hash = String(event.detail?.hash || '');
    if (!hash) return;
    const state = stateFor(hash);
    const { width, height, local } = event.detail;
    if (CLIENT && width > 0 && height > 0) {
      markReady({ hash, width, height, local });
      return;
    }
    if (state.ready || state.loading) return;
    state.failed = state.terminal = false;
    state.nextCheck = state.nextTry = 0;
    setThumbnailFailureTitle(hash);
    scheduleCheck(0);
  });
  if (viewer && typeof MutationObserver === 'function') {
    new MutationObserver(() => {
      if (viewer.hidden) {
        resumeVisible();
      } else {
        const currentHash = document.querySelector('#viewer-open')?.dataset.hash;
        for (const image of files.querySelectorAll('img.cached-thumb[data-thumb-active="1"]')) {
          if (!image.complete && image.dataset.thumbHash !== currentHash) {
            const card = image.closest('[data-hash]');
            if (card) cancelCardLoad(card);
          }
        }
      }
    }).observe(viewer, { attributes:true, attributeFilter:['hidden'] });
  }
  addEventListener('beforeunload', () => {
    if (loadTimer) clearTimeout(loadTimer);
    if (checkTimer) clearTimeout(checkTimer);
  }, { once:true });
}
