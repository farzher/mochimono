import { cacheKey, cacheRecord, cachedFile, readCache } from './cache-records.js';
import { active as viewingMap, waitForClose } from './experimental-performance-guard.js';
import { fileKind, isVisualMedia } from './search-query.js';

const DB_NAME = 'mochimono-library-cards';
const DB_VERSION = 1;
const SCHEMA = 1;
const META_KEY = 'catalog';
const WRITE_BATCH = 1500;
const OPENING_PAGE = 240;
const CLIENT = document.documentElement.classList.contains('client-library');
const MEDIA_EXTENSIONS = new Set(['jpg','jpeg','png','gif','webp','heic','heif','avif','bmp','tif','tiff','mp4','mov','webm','mkv','avi','m4v','mpg','mpeg','3gp']);

let dbPromise = null;
let loadPromise = null;
let meta = null;
let records = new Map();
const pendingGeometry = new Map();
let geometryJob = 0;
let writeChain = Promise.resolve();
let lastFullLoadMs = 0;

const requestResult = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

const transactionDone = transaction => new Promise((resolve, reject) => {
  transaction.oncomplete = () => resolve();
  transaction.onerror = () => reject(transaction.error);
  transaction.onabort = () => reject(transaction.error);
});

const idle = () => new Promise(resolve => {
  if ('requestIdleCallback' in window) requestIdleCallback(() => resolve(), { timeout:500 });
  else setTimeout(resolve, 0);
});

function enqueueWrite(work) {
  const result = writeChain.then(work, work);
  writeChain = result.catch(() => {});
  return result;
}

function openDb() {
  if (!('indexedDB' in window)) return Promise.resolve(null);
  dbPromise ||= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('files', { keyPath:'hash' });
      db.createObjectStore('meta', { keyPath:'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => {
    console.warn('Mochimono local catalog is unavailable.', error);
    return null;
  });
  return dbPromise;
}

function mergeGeometry(file) {
  if (!file || (Number(file.width) > 0 && Number(file.height) > 0)) return file;
  const mime = String(file.mime || '').toLowerCase();
  if (!/^(image|video)\//.test(mime) && !MEDIA_EXTENSIONS.has(String(file.filename || '').toLowerCase().split('.').at(-1))) return file;
  const hash = String(file.hash || '');
  const geometry = pendingGeometry.get(hash) || records.get(hash);
  return Number(geometry?.width) > 0 && Number(geometry?.height) > 0
    ? { ...file, width:geometry.width, height:geometry.height } : file;
}

function snapshot() {
  return { version:meta.complete === false ? '' : String(meta.version), imports:meta.imports || [],
    files:[...records.values()], savedAt:Number(meta.savedAt) || 0 };
}

async function loadFromDb(showOpeningPage) {
  const started = performance.now();
  const db = await openDb();
  if (!db) return null;
  const transaction = db.transaction(['meta', 'files'], 'readonly');
  const store = transaction.objectStore('files');
  const storedMeta = await requestResult(transaction.objectStore('meta').get(META_KEY));
  if (!storedMeta || storedMeta.schema !== SCHEMA || !storedMeta.version) return null;
  // Read both from one snapshot so a cache write in another tab cannot swap
  // out rows between the opening page and the full restore.
  const opening = showOpeningPage && storedMeta.complete !== false && storedMeta.openingHashes?.length
    ? Promise.all(storedMeta.openingHashes.map(hash => requestResult(store.get(cacheKey(hash)))))
    : null;
  const full = readCache(store, requestResult, mergeGeometry);
  const [files] = await Promise.all([full, opening?.then(rows => {
    if (rows.every(Boolean)) showOpeningPage(rows.map(row => mergeGeometry(cachedFile(row))));
  }), transactionDone(transaction)]);
  const complete = storedMeta.complete !== false && files.size === Number(storedMeta.count);
  meta = { ...storedMeta, complete, localVersion:complete ? storedMeta.localVersion : '' };
  records = files;
  lastFullLoadMs = performance.now() - started;
  return snapshot();
}

function load(showOpeningPage) {
  if (meta?.version && meta.complete !== false && records.size === Number(meta.count)) return Promise.resolve(snapshot());
  loadPromise ||= loadFromDb(showOpeningPage).finally(() => { loadPromise = null; });
  return loadPromise;
}

let pendingSave;

function save(files, options = {}) {
  if (pendingSave) {
    pendingSave.files = files;
    pendingSave.options = options;
    return pendingSave.promise;
  }
  if (!viewingMap) return enqueueWrite(() => saveNow(files, options));
  const job = pendingSave = { files, options };
  job.promise = waitForClose().then(() => {
    if (pendingSave !== job) return;
    pendingSave = null;
    return enqueueWrite(() => saveNow(job.files, job.options));
  });
  return job.promise;
}

async function saveNow(files, options) {
  const db = await openDb();
  const version = String(options.version || '');
  if (!db || !version || !Array.isArray(files)) return;
  const restored = new Map();
  const buildOpeningPage = CLIENT && files.length > 4000;
  let openingRows = [];
  for (let offset = 0; offset < files.length; offset += WRITE_BATCH) {
    for (const file of files.slice(offset, offset + WRITE_BATCH)) {
      if (!/^[a-f0-9]{64}$/.test(String(file?.hash || ''))) continue;
      restored.set(file.hash, mergeGeometry(file));
      if (buildOpeningPage && isVisualMedia(fileKind(file))) openingRows.push(file);
    }
    if (openingRows.length > OPENING_PAGE) openingRows = openingRows
      .sort((a, b) => (b.dateMs || 0) - (a.dateMs || 0) || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
      .slice(0, OPENING_PAGE);
    await idle();
  }
  const rows = [...restored.values()];
  const openingHashes = openingRows.map(file => file.hash);
  const nextMeta = { key:META_KEY, schema:SCHEMA, version, count:restored.size, openingHashes,
    imports:Array.isArray(options.imports) ? options.imports : [],
    localVersion:String(options.localVersion ?? meta?.localVersion ?? ''), savedAt:Date.now() };
  // Keep the old rows usable, but don't treat a partially written cache as current.
  meta = { ...nextMeta, complete:false, localVersion:'' };
  {
    const transaction = db.transaction('meta', 'readwrite');
    transaction.objectStore('meta').put(meta);
    await transactionDone(transaction);
  }
  for (let offset = 0; offset < rows.length; offset += WRITE_BATCH) {
    const batch = rows.slice(offset, offset + WRITE_BATCH).filter(file => {
      const cached = records.get(file.hash);
      // Restored cards use column order, not the API's property order.
      return CLIENT || !cached || Object.keys(file).length !== Object.keys(cached).length ||
        Object.keys(file).some(key => !Object.hasOwn(cached, key) ||
          (file[key] !== cached[key] && JSON.stringify(file[key]) !== JSON.stringify(cached[key])));
    });
    if (batch.length) {
      const transaction = db.transaction('files', 'readwrite');
      const store = transaction.objectStore('files');
      for (const file of batch) store.put(cacheRecord(file));
      await transactionDone(transaction);
    }
    await idle();
  }
  let after = '';
  for (;;) {
    const transaction = db.transaction('files', 'readwrite');
    const done = transactionDone(transaction);
    const store = transaction.objectStore('files');
    const keys = await requestResult(store.getAllKeys(after ? IDBKeyRange.lowerBound(after, true) : null, WRITE_BATCH));
    for (const hash of keys) if (!restored.has(new Uint8Array(hash).toHex())) store.delete(hash);
    await done;
    if (keys.length < WRITE_BATCH) break;
    after = keys.at(-1);
    await idle();
  }
  {
    const transaction = db.transaction('meta', 'readwrite');
    transaction.objectStore('meta').put(nextMeta);
    await transactionDone(transaction);
  }
  meta = nextMeta;
  records = restored;
}

function scheduleGeometryWrite() {
  if (geometryJob) return;
  const run = async () => {
    if (viewingMap) await waitForClose();
    geometryJob = 0;
    enqueueWrite(flushDimensions).catch(() => {});
  };
  if ('requestIdleCallback' in window) geometryJob = requestIdleCallback(run, { timeout:650 });
  else geometryJob = setTimeout(run, 100);
}

async function flushDimensions() {
  if (!pendingGeometry.size) return;
  const db = await openDb();
  if (!db) return;
  const batch = [...pendingGeometry];
  pendingGeometry.clear();
  const transaction = db.transaction('files', 'readwrite');
  const store = transaction.objectStore('files');
  await Promise.all([transactionDone(transaction), ...batch.map(async ([hash, geometry]) => {
    const previous = await requestResult(store.get(cacheKey(hash)));
    if (!previous) return;
    const next = { ...cachedFile(previous), width:geometry.width, height:geometry.height };
    if (records.has(hash)) records.set(hash, next);
    store.put(cacheRecord(next));
  })]);
  if (pendingGeometry.size) scheduleGeometryWrite();
}

function rememberDimensions(hash, width, height) {
  hash = String(hash || '');
  width = Number(width) || 0;
  height = Number(height) || 0;
  if (!/^[a-f0-9]{64}$/.test(hash) || !width || !height) return;
  const previous = records.get(hash);
  if (previous && Number(previous.width) === width && Number(previous.height) === height) return;
  if (previous) records.set(hash, { ...previous, width, height });
  pendingGeometry.set(hash, { width, height });
  scheduleGeometryWrite();
}

function clear() {
  pendingSave = null;
  if (geometryJob) {
    if ('cancelIdleCallback' in window) cancelIdleCallback(geometryJob);
    else clearTimeout(geometryJob);
    geometryJob = 0;
  }
  pendingGeometry.clear();
  return enqueueWrite(async () => {
    const db = await openDb();
    if (!db) return;
    const transaction = db.transaction(['files', 'meta'], 'readwrite');
    transaction.objectStore('files').clear();
    transaction.objectStore('meta').clear();
    await transactionDone(transaction);
    meta = null;
    records.clear();
  });
}

window.mochimonoCatalogCache = {
  load,
  save,
  rememberDimensions,
  clear,
  state:() => ({ version:meta?.version || '', localVersion:meta?.localVersion || '', count:records.size,
    savedAt:Number(meta?.savedAt) || 0, fullLoadMs:Math.round(lastFullLoadMs * 10) / 10 })
};
