import { previewUrl } from './preview-url.js';

const files = document.querySelector('#files');
const viewer = document.querySelector('#viewer');
const CLIENT = document.documentElement.classList.contains('client-library');
const CHECK_LIMITS = [160, 64];
const RECHECK_DELAY = CLIENT ? 140 : 500;
const CARD_PRELOAD_MARGIN = Math.max(900, Math.round(innerHeight * 2.25));
const IMAGE_POOL_MAX = 512;
const IMAGE_POOL_BYTES = 128 * 1024 * 1024;
const MAX_IMAGE_LOADS = CLIENT ? 16 : 8;
const NEAR_LOAD_LIMIT = CLIENT ? 8 : 4;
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
let gridLoadsPaused = false;
let checkTimer = 0;
let checkAt = 0;
let previewEvents = null;
let previewEpoch = 0;
const checking = [false, false];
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
    state = { ready:false, loading:false, failed:false, terminal:false, nextTry:0, nextCheck:0 };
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

function setFailedVisual(hash, failed, terminal = false) {
  for (const card of cardsByHash.get(String(hash || '')) || []) {
    const box = mediaBox(card);
    if (!box) continue;
    if (failed) {
      pending(card);
      box.classList.add('thumb-failed');
      box.title = terminal ? 'Thumbnail unavailable' : stateFor(hash).unavailable ? 'Source unavailable' : 'Waiting for thumbnail';
    } else {
      box.classList.remove('thumb-failed');
      box.removeAttribute('title');
    }
  }
}

function markFailed(hash, failure) {
  const now = performance.now();
  const terminal = failure?.terminal === true;
  const retryAt = terminal ? Infinity : now + Math.max(RECHECK_DELAY, Number(failure?.retryAfterMs) || RECHECK_DELAY);
  const state = stateFor(hash);
  state.ready = false;
  state.loading = false;
  state.failed = true;
  state.unavailable = failure?.unavailable === true;
  state.terminal = terminal;
  state.nextTry = retryAt;
  state.nextCheck = retryAt;
  setFailedVisual(hash, true, terminal);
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

function finishNetwork(image) {
  if (image?.dataset?.thumbActive !== '1') return;
  delete image.dataset.thumbActive;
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
    state.loading = false;
    state.nextCheck = 0;
    if (!state.ready) scheduleCheck(0);
  }
  pending(card);
  return true;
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
  finishNetwork(image);
  image.removeAttribute('src');
  image.remove();
  const state = stateFor(hash);
  state.loading = false;
  state.nextCheck = 0;
}

function adoptPooledImage(card, hash, box) {
  const image = takePooledImage(hash);
  if (!image?.complete || !image.naturalWidth || image.dataset.thumbDecoded !== '1') return false;
  if (!CLIENT && (image.dataset.thumbRevision || '') !== (card.dataset.previewRevision || stateFor(hash).revision || '')) return false;
  image.onload = null;
  image.onerror = null;
  image.hidden = false;
  image.style.objectFit = 'cover';
  image.style.opacity = '1';
  image.dataset.thumbHash = hash;
  box.querySelector('.video-thumb-pending')?.remove();
  box.prepend(image);
  const state = stateFor(hash);
  state.ready = true;
  state.loading = false;
  state.failed = false;
  state.terminal = false;
  state.nextCheck = 0;
  state.nextTry = 0;
  rememberDimensions(hash, image.naturalWidth, image.naturalHeight);
  settleHashWaiters(hash);
  return true;
}

async function revealLoadedImage(hash, card, image) {
  if (!image.isConnected || image.dataset.thumbHash !== hash || image.dataset.thumbDecoded === '1' || decodingImages.has(image)) return;
  decodingImages.add(image);
  try { await image.decode?.(); } catch {}
  decodingImages.delete(image);
  if (!image.isConnected || image.dataset.thumbHash !== card.dataset.hash) return;
  hash = image.dataset.thumbHash;
  if (!image.naturalWidth || !image.naturalHeight) return;
  image.dataset.thumbDecoded = '1';
  image.hidden = false;
  image.style.objectFit = 'cover';
  image.style.opacity = '1';
  if (!reducedMotion.matches && !gridLoadsPaused && isVisible(card)) {
    image.animate([{ opacity:0.15 }, { opacity:1 }], { duration:170, easing:'ease-out' });
  }
  rememberDimensions(hash, image.naturalWidth, image.naturalHeight);
  const box = mediaBox(card);
  box?.classList.remove('thumb-failed');
  box?.removeAttribute('title');
  box?.querySelector('.video-thumb-pending')?.remove();
  const state = stateFor(hash);
  state.ready = true;
  state.loading = false;
  state.failed = false;
  state.terminal = false;
  state.nextCheck = 0;
  state.nextTry = 0;
  settleHashWaiters(hash);
  loadHash(hash, card);
}

function queueCard(card, tier = 1) {
  if (!card?.isConnected || !kind(card)) return;
  if (tier === 0) loadWork[1].delete(card);
  else if (loadWork[0].has(card)) return;
  loadWork[tier].add(card);
  scheduleImageLoads();
}

function nextQueuedCard() {
  for (let tier = 0; tier < loadWork.length; tier++) {
    if (tier === 1 && activeImageLoads >= NEAR_LOAD_LIMIT) break;
    const queue = loadWork[tier];
    for (const card of queue) {
      queue.delete(card);
      if (!card.isConnected || (!prioritized.has(card) && !nearby.has(card) && !observedVisible.has(card))) continue;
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
  if (current?.dataset.thumbHash === hash) {
    if (current.complete && current.naturalWidth) revealLoadedImage(hash, card, current);
    return false;
  }
  if (adoptPooledImage(card, hash, box)) return false;
  const state = stateFor(hash);
  const now = performance.now();
  if (state.failed && now >= (state.nextTry || 0)) {
    state.failed = false;
    state.terminal = false;
    setFailedVisual(hash, false);
  }
  if (state.terminal || now < (state.nextTry || 0) || state.loading) {
    pending(card);
    return false;
  }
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
  const revision = card.dataset.previewRevision || state.revision || '';
  image.dataset.thumbRevision = revision;
  try { image.fetchPriority = tier === 0 ? 'high' : CLIENT ? 'auto' : 'low'; } catch {}
  state.loading = true;
  activeImageLoads++;
  image.onload = async () => {
    if (!CLIENT) finishNetwork(image);
    try { await revealLoadedImage(image.dataset.thumbHash, card, image); }
    finally { if (CLIENT) finishNetwork(image); }
  };
  image.onerror = () => {
    finishNetwork(image);
    const hash = image.dataset.thumbHash;
    if (!image.isConnected || card.dataset.hash !== hash) return;
    image.remove();
    const failed = stateFor(hash);
    failed.ready = false;
    failed.loading = false;
    failed.nextTry = performance.now() + RECHECK_DELAY;
    failed.nextCheck = performance.now();
    failed.revision = '';
    for (const candidate of cardsByHash.get(hash) || []) {
      candidate.dataset.previewReady = '0';
      delete candidate.dataset.previewRevision;
    }
    if (CLIENT) window.mochimonoLibrary?.upsert?.({ hash, previewReady:false });
    else {
      const file = window.mochimonoLibrary?.file?.(hash);
      if (file) Object.assign(file, { previewReady:false, previewRevision:null });
    }
    pending(card);
    scheduleCheck(0);
  };
  box.prepend(image);
  image.src = previewUrl(hash, revision);
  return true;
}

function scheduleImageLoads() {
  if (loadTimer || gridLoadsPaused || document.hidden || viewer?.hidden === false) return;
  if (!loadWork[0].size && !(loadWork[1].size && activeImageLoads < NEAR_LOAD_LIMIT)) return;
  if (activeImageLoads < MAX_IMAGE_LOADS) loadTimer = setTimeout(pumpImageLoads, 0);
}

function pumpImageLoads() {
  loadTimer = 0;
  if (gridLoadsPaused || document.hidden || viewer?.hidden === false) return;
  while (activeImageLoads < MAX_IMAGE_LOADS) {
    const next = nextQueuedCard();
    if (!next) break;
    startImage(next.card, next.tier);
  }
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
  if (state.ready) queueCard(card, tier);
  else {
    pending(card);
    if (state.terminal || state.loading) return;
    const now = performance.now();
    if (tier === 0 && !state.failed) state.nextCheck = Math.min(state.nextCheck, now + RECHECK_DELAY);
    scheduleCheck(Math.max(0, state.nextCheck - now));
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
    image.dataset.thumbHash = hash;
    const state = stateFor(hash);
    state.ready = image.dataset.thumbDecoded === '1';
    state.loading = image.dataset.thumbActive === '1';
    state.failed = state.terminal = false;
    state.nextTry = state.nextCheck = 0;
    if (image.complete && image.naturalWidth) void revealLoadedImage(hash, card, image);
  }
  const placeholder = box?.querySelector('.video-thumb-pending');
  if (placeholder) placeholder.dataset.videoThumb = hash;
  if (prepared) {
    indexCard(card);
    if (priority) prioritized.add(card);
    if (onScreen) visible.add(card);
    if (observed) observedVisible.add(card);
    if (near) nearby.add(card);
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

function prepareVisibleCard(card) {
  const state = stateFor(card.dataset.hash);
  if (!state.failed) state.nextCheck = 0;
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
    } else nearby.delete(card);
  }
}, { rootMargin:`${CARD_PRELOAD_MARGIN}px 0px` });
const visibleObserver = observeCards(entries => {
  for (const { target:card, isIntersecting } of entries) {
    if (isIntersecting && card.isConnected) {
      observedVisible.add(card);
      prepareVisibleCard(card);
    } else {
      observedVisible.delete(card);
      if (!visible.has(card) && loadWork[0].delete(card) && nearby.has(card)) queueCard(card);
    }
  }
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
  if (document.hidden || (gridLoadsPaused && !externalQueue.size)) return;
  const at = performance.now() + Math.max(0, delay);
  if (checkTimer && checkAt <= at) return;
  if (checkTimer) clearTimeout(checkTimer);
  checkAt = at;
  checkTimer = setTimeout(runChecks, Math.max(0, delay));
}

function scheduleOutstanding() {
  const now = performance.now();
  let next = Infinity;
  for (const { urgent, due } of checkCandidates().values()) {
    if (!checking[urgent ? 0 : 1]) next = Math.min(next, due);
  }
  if (Number.isFinite(next)) scheduleCheck(Math.max(0, next - now));
}

function resetPreviewWaiters() {
  previewEpoch++;
  for (const state of states.values()) {
    if (!state.awaitingPreviewEvent) continue;
    state.awaitingPreviewEvent = state.previewRequested = false;
    state.nextCheck = 0;
  }
  scheduleOutstanding();
}

function connectPreviewEvents() {
  if (CLIENT || previewEvents || document.hidden) return;
  const events = new EventSource('/api/thumbs/events');
  previewEvents = events;
  events.onopen = () => {
    resetPreviewWaiters();
    for (const { hash } of checkCandidates().values()) {
      const state = stateFor(hash);
      if (!state.failed) state.nextCheck = 0;
    }
    scheduleOutstanding();
  };
  events.onerror = resetPreviewWaiters;
  events.addEventListener('preview', event => {
    const item = JSON.parse(event.data);
    const state = states.get(item.hash);
    if (state && !state.ready) markReady(item);
  });
}

function closePreviewEvents() {
  if (!previewEvents) return;
  previewEvents.close();
  previewEvents = null;
  resetPreviewWaiters();
}

function previewChanged(card) {
  const hash = card.dataset.hash;
  const state = stateFor(hash);
  const revision = card.dataset.previewRevision || '';
  const image = card.querySelector('img.cached-thumb');
  if (image && (image.dataset.thumbRevision || '') !== revision) {
    if (!cancelCardLoad(card)) image.remove();
  }
  if (state.revision !== revision) takePooledImage(hash);
  state.revision = revision;
  state.ready = card.dataset.previewReady === '1';
  state.failed = state.terminal = false;
  state.awaitingPreviewEvent = state.previewRequested = false;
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

function markReady({ hash, width, height, previewRevision }) {
  const state = stateFor(hash);
  state.checkDelay = 0;
  state.awaitingPreviewEvent = state.previewRequested = false;
  const wasFailed = state.failed;
  if (previewRevision && !CLIENT) {
    state.revision = previewRevision;
    const file = window.mochimonoLibrary?.file?.(hash);
    if (file) Object.assign(file, { previewReady:true, previewRevision });
    for (const card of cardsByHash.get(hash) || []) {
      card.dataset.previewReady = '1';
      card.dataset.previewRevision = previewRevision;
    }
  }
  state.ready = true;
  state.failed = state.terminal = false;
  state.nextCheck = state.nextTry = 0;
  externalQueue.delete(hash);
  if (wasFailed) setFailedVisual(hash, false);
  rememberDimensions(hash, width, height);
  loadHash(hash);
  settleHashWaiters(hash);
}

function checkDelay(state, minimum) {
  if (CLIENT) return minimum;
  state.checkDelay = Math.min(30_000, Math.max(minimum, (state.checkDelay || 0) * 2));
  return state.checkDelay;
}

async function checkBatch(hashes, background) {
  if (!hashes.length) return;
  const epoch = previewEvents?.readyState === EventSource.OPEN ? previewEpoch : -1;
  const response = await fetch('/api/thumbs/check', {
    method:'POST',
    headers:{ 'content-type':'application/json' },
    body:JSON.stringify({ hashes, background, request:!CLIENT && !background, statusOnly:!CLIENT }),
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
    if (item) {
      markReady(item);
    } else if (state.ready || state.loading) {
      state.nextCheck = now + RECHECK_DELAY;
    } else if (failure) {
      markFailed(hash, failure);
    } else {
      state.ready = false;
      state.failed = false;
      state.terminal = false;
      const delay = Math.max(RECHECK_DELAY, Number(pendingByHash.get(hash)?.retryAfterMs) || (CLIENT || !background ? 1000 : 5000));
      const promoted = background && [...(cardsByHash.get(hash) || [])].some(isVisible);
      state.nextCheck = promoted ? now : now + checkDelay(state, delay);
      if (epoch === previewEpoch && previewEvents?.readyState === EventSource.OPEN) {
        state.awaitingPreviewEvent = true;
        if (!background) state.previewRequested = true;
      }
      setFailedVisual(hash, false);
    }
    settleHashWaiters(hash);
  }
}

function checkCandidates() {
  const byHash = new Map();
  const add = (hash, urgent) => {
    if (!hash || checkingHashes.has(hash)) return;
    const state = states.get(hash);
    if (!state || state.ready || state.loading || state.terminal) return;
    if (state.awaitingPreviewEvent && (state.previewRequested || !urgent)) return;
    const current = byHash.get(hash);
    if (!current) byHash.set(hash, { hash, urgent, due:state.nextCheck });
    else if (urgent) current.urgent = true;
  };
  if (!gridLoadsPaused && viewer?.hidden !== false) {
    for (const card of prioritized) if (card.isConnected) add(card.dataset.hash, isVisible(card));
    for (const card of observedVisible) if (card.isConnected) add(card.dataset.hash, true);
    for (const card of nearby) if (card.isConnected) add(card.dataset.hash, isVisible(card));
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

async function runCheckLane(hashes, lane) {
  checking[lane] = true;
  for (const hash of hashes) checkingHashes.add(hash);
  try {
    await checkBatch(hashes, lane === 1);
  } catch {
    const now = performance.now();
    for (const hash of hashes) {
      const state = stateFor(hash);
      if (!state.ready) state.nextCheck = now + checkDelay(state, 1000);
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
  const batches = [[], []];
  let next = Infinity;
  for (const { hash, urgent, due } of checkCandidates().values()) {
    const lane = urgent ? 0 : 1;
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
      if (state.ready) {
        waiter.ready.add(hash);
        continue;
      }
      if (state.terminal || state.failed) {
        waiter.failed.add(hash);
        continue;
      }
      waiter.remaining.add(hash);
      if (!background && state.awaitingPreviewEvent && !state.previewRequested) state.nextCheck = 0;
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

window.mochimonoThumbnails = {
  prepare,
  release,
  retarget:retargetCard,
  previewChanged,
  ensureHashes,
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
    for (const item of items) if (states.has(item.hash) && !states.get(item.hash).ready) markReady(item);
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
      if (tier === 0 && !previousVisible.has(card)) prepareVisibleCard(card);
      else if (refresh || !previous.has(card)) prepareCard(card, isVisible(card) ? 0 : 1);
      else if (queued) queueCard(card, isVisible(card) ? 0 : 1);
    }
    for (const card of previous) {
      if (!prioritized.has(card) && !nearby.has(card) && !observedVisible.has(card)) {
        loadWork[0].delete(card);
        loadWork[1].delete(card);
      }
    }
    scheduleImageLoads();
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
      checking:checking[0] || checking[1]
    };
  }
};

if (files) {
  connectPreviewEvents();
  addEventListener('pageshow', connectPreviewEvents);
  addEventListener('pagehide', closePreviewEvents);
  prepare(files);
  new MutationObserver(records => {
    for (const record of records) {
      if (record.target.classList?.contains('media-thumb')) continue;
      // Moving/reusing a card during layout is not an unmount. Cleaning up a
      // connected card here strips its decoded image from the new grid.
      for (const node of record.removedNodes) if (node instanceof Element && !node.isConnected) release(node);
      for (const node of record.addedNodes) if (node instanceof Element) prepare(node);
    }
  }).observe(files, { childList:true, subtree:true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) closePreviewEvents();
    else {
      connectPreviewEvents();
      scheduleImageLoads();
      scheduleOutstanding();
    }
  });
  window.addEventListener('mochimono:grid-fast-scroll-start', () => {
    // Finish in-flight work for still-mounted cards, but don't start downloads
    // or thumbnail-generation checks for tiles that are flying past.
    gridLoadsPaused = true;
    if (loadTimer) clearTimeout(loadTimer);
    loadTimer = 0;
    if (checkTimer && !externalQueue.size) {
      clearTimeout(checkTimer);
      checkTimer = checkAt = 0;
    }
  });
  window.addEventListener('mochimono:grid-fast-scroll-end', () => {
    requestAnimationFrame(() => {
      if (window.mochimonoGridInteraction?.rapid?.()) return;
      gridLoadsPaused = false;
      // These tasks run after the grid has reprioritized the resting viewport.
      scheduleImageLoads();
      scheduleOutstanding();
    });
  });
  window.addEventListener('mochimono:grid-interaction-end', () => {
    scheduleImageLoads();
    scheduleOutstanding();
  });
  window.addEventListener('mochimono:catalog-updated', () => {
    scheduleOutstanding();
  });
  window.addEventListener('mochimono:browser-thumbnail-ready', event => {
    const hash = String(event.detail?.hash || '');
    if (!hash) return;
    const state = stateFor(hash);
    state.ready = false;
    state.loading = false;
    state.failed = false;
    state.terminal = false;
    state.nextCheck = 0;
    state.nextTry = 0;
    setFailedVisual(hash, false);
    scheduleCheck(0);
  });
  if (viewer && typeof MutationObserver === 'function') {
    new MutationObserver(() => {
      if (viewer.hidden) {
        scheduleImageLoads();
        scheduleOutstanding();
      }
    }).observe(viewer, { attributes:true, attributeFilter:['hidden'] });
  }
  addEventListener('beforeunload', () => {
    if (loadTimer) clearTimeout(loadTimer);
    if (checkTimer) clearTimeout(checkTimer);
  }, { once:true });
}
