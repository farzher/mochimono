import { cacheKey } from './cache-records.js';
const hosted = !document.documentElement.classList.contains('client-library');
let account, checking, database, deadline, timer, leaseTimer, ended;
let previewWrites = Promise.resolve();
let previewBackoff = 0;
const LEASE = 45_000;
// Keep a small working set for backtracking on the timeline. Store Blobs,
// never object URLs: each card still owns and revokes its own URL.
const recent = new Map();
let recentBytes = 0;
function rememberPreview(hash, revision, blob) {
  recentBytes -= recent.get(hash)?.blob.size || 0;
  recent.delete(hash);
  recent.set(hash, { revision, blob });
  recentBytes += blob.size;
  while (recent.size > 512 || recentBytes > 8 * 1024 * 1024) {
    const oldest = recent.keys().next().value;
    recentBytes -= recent.get(oldest).blob.size;
    recent.delete(oldest);
  }
  return blob;
}

const status = hosted && document.createElement('p');
if (hosted) {
  status.id = 'hosted-session-status';
  status.setAttribute('role', 'status');
  status.textContent = 'Checking library access…';
  document.body.append(status);
}

function lock(value) {
  document.documentElement.classList.toggle('hosted-session-locked', value);
  if (value) document.querySelector('#viewer video')?.pause();
}

export async function forgetHostedCache() {
  ended = true;
  recent.clear();
  recentBytes = 0;
  clearTimeout(timer);
  clearTimeout(leaseTimer);
  if (account?.library) {
    lock(true);
    // Clear this session's private data without dropping any database.
    const db = await openCache(account.library);
    if (!db) return;
    try {
      const stores = ['files','state','previews'];
      const tx = db.transaction(stores, 'readwrite');
      for (const store of stores) tx.objectStore(store).clear();
      await idbDone(tx);
    } catch (error) {
      console.warn('Could not clear hosted cache:', error);
    } finally { db.close(); }
  }
}

export function hostedSession(recheck = false) {
  if (!hosted || ended) return Promise.resolve(null);
  if (checking) return checking;
  if (!recheck && account !== undefined) return Promise.resolve(account);
  clearTimeout(timer);
  checking = (async () => {
    try {
      const response = await fetch('/api/auth/session', { cache:'no-store', signal:AbortSignal.timeout(10_000) });
      if (!response.ok && ![401, 403].includes(response.status)) throw new Error('Session unavailable');
      const next = response.ok ? await response.json() : null;
      if (ended) return null;
      if (account?.library && account.library !== next?.library) {
        await forgetHostedCache();
        location.reload();
        return null;
      }
      account = next;
      if (account?.library) {
        deadline = Date.now() + LEASE;
        clearTimeout(leaseTimer);
        leaseTimer = setTimeout(() => lock(true), LEASE);
        lock(document.hidden);
        status.textContent = 'Checking library access…';
        timer = setTimeout(() => { if (!document.hidden) void hostedSession(true); }, 30_000);
      }
      return account;
    } catch {
      if (account?.library && !ended) {
        lock(true);
        status.textContent = 'Couldn’t confirm library access. Retrying…';
        deadline = 0;
      }
      if (!ended) timer = setTimeout(() => { if (!document.hidden) void hostedSession(true); }, 5000);
      return null;
    }
  })().finally(() => { checking = null; });
  return checking;
}

if (hosted) {
  document.addEventListener('visibilitychange', () => {
    if (account?.library) { deadline = 0; lock(true); }
    if (!document.hidden) void hostedSession(true);
  });
  addEventListener('pagehide', () => { if (account?.library) lock(true); });
  void hostedSession();
}

export const hostedLibrary = () => !ended && !document.hidden && deadline > Date.now() ? account?.library : null;

export async function hostedFetch(url, library, options = {}) {
  const response = await fetch(url, { cache:'no-store', ...options, headers:{ 'x-mochimono-cache-library':library } });
  if ([401, 403].includes(response.status)) {
    deadline = 0;
    lock(true);
    void hostedSession(true);
  }
  return response;
}

export const idbResult = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

export const idbDone = tx => new Promise((resolve, reject) => {
  tx.oncomplete = resolve;
  tx.onabort = () => reject(tx.error);
});

export async function hostedDb(library) {
  if (!library || hostedLibrary() !== library) return null;
  const db = await openCache(library);
  return hostedLibrary() === library ? db : null;
}

function openCache(library) {
  return database ||= new Promise((resolve, reject) => {
    const open = indexedDB.open(`mochimono-hosted-cards-${library}`, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore('files', { keyPath:'hash' });
      db.createObjectStore('state');
      db.createObjectStore('previews', { keyPath:'hash' }).createIndex('used', 'used');
    };
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => { db.close(); database = null; };
      resolve(db);
    };
    open.onerror = () => reject(open.error);
  }).catch(() => null);
}

function evictPreviews(db, bytes) {
  const tx = db.transaction('previews', 'readwrite');
  const cursor = tx.objectStore('previews').index('used').openCursor();
  cursor.onsuccess = () => {
    if (!cursor.result || bytes <= 0) return;
    bytes -= cursor.result.value.blob.size;
    cursor.result.delete();
    cursor.result.continue();
  };
  return idbDone(tx);
}

export async function makeCatalogRoom(db) {
  previewBackoff = Date.now() + 60_000;
  await evictPreviews(db, 64 * 1024 * 1024);
}

function savePreview(db, library, record) {
  if (Date.now() < previewBackoff) return;
  const write = async () => {
    if (hostedLibrary() !== library || Date.now() < previewBackoff) return;
    const put = () => {
      const tx = db.transaction('previews', 'readwrite');
      tx.objectStore('previews').put(record);
      return idbDone(tx);
    };
    try { await put(); }
    catch (error) {
      if (error?.name !== 'QuotaExceededError') return;
      await evictPreviews(db, Math.max(record.blob.size, 16 * 1024 * 1024));
      await put();
    }
  };
  previewWrites = previewWrites.then(write).catch(() => { previewBackoff = Date.now() + 60_000; });
}

export async function hostedPreview(hash, revision, url, signal, priority) {
  const blob = await hostedPreviewBlob(hash, revision, url, signal, priority);
  return blob ? URL.createObjectURL(blob) : url;
}

// Never cache an original, an unrevisioned thumbnail, or a response from a
// different session scope. Callers own any object URL they create.
export async function hostedPreviewBlob(hash, revision, url, signal, priority, queueDownload) {
  if (!revision || !/^[a-f0-9]{64}$/.test(hash)) return null;
  if (!hostedLibrary() && checking) await checking;
  signal.throwIfAborted();
  const library = hostedLibrary();
  if (!library) return null;
  const hit = recent.get(hash);
  if (hit?.revision === revision) return rememberPreview(hash, revision, hit.blob);
  const db = await hostedDb(library).catch(() => null);
  if (signal.aborted || hostedLibrary() !== library) throw new DOMException('Preview canceled', 'AbortError');
  const cached = db && await idbResult(db.transaction('previews').objectStore('previews').get(cacheKey(hash))).catch(() => null);
  if (signal.aborted || hostedLibrary() !== library) throw new DOMException('Preview canceled', 'AbortError');
  if (cached?.revision === revision) {
    if (Date.now() - cached.used > 86400_000) savePreview(db, library, { ...cached, used:Date.now() });
    return rememberPreview(hash, revision, cached.blob);
  }
  const download = async (fetchPriority = priority) => {
    if (signal.aborted || hostedLibrary() !== library) throw new DOMException('Preview canceled', 'AbortError');
    // Let a revisioned HTTP entry revalidate when IndexedDB doesn't have it.
    // The gateway still authenticates the request before the worker can reply 304.
    const response = await hostedFetch(url, library, { cache:'no-cache', signal:AbortSignal.any([signal, AbortSignal.timeout(35_000)]), priority:fetchPriority });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw Object.assign(new Error('Preview unavailable'), { status:response.status });
    return response.blob();
  };
  const blob = await (queueDownload ? queueDownload(download) : download());
  if (signal.aborted || hostedLibrary() !== library) throw new DOMException('Preview canceled', 'AbortError');
  if (db) savePreview(db, library, { hash:cacheKey(hash), revision, blob, used:Date.now() });
  return rememberPreview(hash, revision, blob);
}
