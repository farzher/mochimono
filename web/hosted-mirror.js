import { cacheKey, cacheRecord, readCache } from './cache-records.js';
import { hostedDb, hostedFetch, hostedLibrary, idbDone, idbResult, makeCatalogRoom } from './hosted-cache.js';
import { buildSearchText, fileKind, isVisualMedia, queryTerms } from './search-query.js';
import { compareText, packOutline, sortHostedFiles, sqliteLower, unpackOutline } from './hosted-outline.js';

const idle = () => new Promise(resolve => setTimeout(resolve, 0));
let records, imports, stamp, byName, byId, sourceNames, sourceOptions, search;
let started, timer, task, refreshPending = false, foreground = 0, lastConfirmed = 0, restoreBlocked = false;
const outlineKey = 'outline';
const stateKey = item => `${item?.epoch}/${item?.seq}/${item?.after}/${item?.ready}`;

export async function readHostedOutline(library, params) {
  if (restoreBlocked) return null;
  const db = await hostedDb(library);
  if (!db) return null;
  const store = db.transaction('state').objectStore('state');
  const [state, outline] = await Promise.all([idbResult(store.get('mirror')), idbResult(store.get(outlineKey))]);
  if (hostedLibrary() !== library || outline?.params !== params) return null;
  const current = Boolean(state?.ready && outline.key === stateKey(state));
  if (current) lastConfirmed = Date.now();
  if (current || (outline.key === null && Date.now() - outline.savedAt < 86_400_000)) {
    return { files:outline.rows.map(unpackOutline), current };
  }
  return null;
}

let savedOutline;
export async function saveHostedOutline(params, files, local) {
  const query = new URLSearchParams(params);
  if (query.get('sort') !== 'date-desc' || [...query.keys()].some(key => !['sort', 'type', 'sensitive'].includes(key))) return;
  const library = hostedLibrary();
  const key = local ? stamp : null;
  const id = `${key}/${params}`;
  if (local && (!key || savedOutline === id)) return;
  const db = await hostedDb(library);
  if (!db || (local && stamp !== key) || hostedLibrary() !== library) return;
  const rows = [];
  for (let i = 0; i < files.length; i++) {
    if (i && i % 4000 === 0) { await idle(); if ((local ? stamp !== key : Boolean(stamp)) || hostedLibrary() !== library) return; }
    rows.push(packOutline(files[i]));
  }
  if (!local && stamp) return;
  const tx = db.transaction('state', 'readwrite');
  tx.objectStore('state').put({ key, params, rows, savedAt:Date.now() }, outlineKey);
  await idbDone(tx);
  savedOutline = id;
}

function publish(files, sources, key, notify = true) {
  restoreBlocked = !files;
  records = files;
  stamp = key;
  if (imports !== sources) {
    imports = sources;
    byName = new Map();
    byId = new Map();
    sourceNames = new Map();
    sourceOptions = [];
    for (const { id, sourceName, ids } of sources || []) {
      byName.set(sourceName, id);
      for (const alias of ids.split(',')) byId.set(alias, sourceName);
      sourceNames.set(id, sourceName);
      sourceOptions.push({ value:id, textContent:sourceName });
    }
    search = new WeakMap();
  }
  if (notify) dispatchEvent(new Event('mochimono:hosted-mirror'));
}

export const hostedMirrorFile = hash => hostedLibrary() && records?.get(hash);
export const hostedMirrorSources = () => hostedLibrary() && records ? imports : null;
export const canBrowseLocally = params => Boolean(hostedLibrary() && records && !params.has('protection'));

export async function localHostedFiles(params, signal) {
  const type = params.get('type');
  const folder = params.get('folder');
  const prefix = folder && params.get('path') ? `${params.get('path')}/` : '';
  const origin = params.get('origin');
  const originName = origin && byId.get(origin);
  const where = params.get('where');
  const tag = Number(params.get('tag'));
  const group = Number(params.get('collection'));
  const showSensitive = params.get('sensitive') === 'show';
  const rawQuery = params.get('q') || '';
  if (rawQuery.length > 1000) throw new Error('Search is too long');
  const terms = queryTerms(rawQuery, sourceOptions);
  const sourceIds = byName, names = sourceNames, texts = search;
  const matches = [];
  const files = [...records.values()];
  for (let index = 0; index < files.length; index++) {
    if (index && index % 1500 === 0) { await idle(); signal.throwIfAborted(); }
    const file = files[index];
    if ((!showSensitive && file.sensitive) || (params.has('tag') && !file.tags.includes(tag)) ||
        (params.has('collection') && !file.groups.includes(group))) continue;
    if (where === 'server' && !file.serverStored || where === 'backup' && !file.backupCount || where === 'unbacked' && file.backupCount) continue;
    if (/(?:^|[\\/])\$recycle\.bin(?:[\\/]|$)/i.test(`${file.rootPath || ''}/${file.originalPath}`)) continue;
    if (origin && (!originName || !file.paths.some(([name]) => name === originName))) continue;
    if (folder && !file.paths.some(([name, path]) => name === folder && path.startsWith(prefix))) continue;
    if (type) {
      const kind = fileKind(file);
      if (!(type === 'media' ? isVisualMedia(kind) : type === 'not-media' ? !isVisualMedia(kind) :
        type === 'application' ? kind === 'application' || kind === 'text' :
        type === 'other' ? !['image','video','audio','application','text'].includes(kind) : kind === type)) continue;
    }
    if (terms.length) {
      let text = texts.get(file);
      if (!text) {
        const importIds = [...new Set(file.paths.map(([name]) => sourceIds.get(name)).filter(Boolean))];
        text = ` ${buildSearchText({ ...file, importIds }, names)} `;
        texts.set(file, text);
      }
      if (!terms.every(term => text.includes(term.startsWith('__sourceid__') ? ` ${term} ` : term))) continue;
    }
    matches.push(file);
  }
  return sortHostedFiles(matches, params.get('sort'));
}

export async function localHostedFolders(source, path, signal) {
  if (!hostedMirrorSources()) return null;
  const prefix = path ? `${path}/` : '';
  const names = new Set();
  let count = 0;
  for (const file of [...records.values()]) {
    if (++count % 1500 === 0) { await idle(); signal.throwIfAborted(); }
    for (const [name, relative] of file.paths) {
      if (name !== source || !relative.startsWith(prefix)) continue;
      const end = relative.indexOf('/', prefix.length);
      if (end > prefix.length) names.add(relative.slice(prefix.length, end));
    }
  }
  return [...names].sort((a, b) => compareText(sqliteLower(a), sqliteLower(b)) || compareText(a, b));
}

function writePage(db, page, state) {
  const stores = ['state', 'files'];
  if (page.reset || page.deleted?.length) stores.push('previews');
  const tx = db.transaction(stores, 'readwrite');
  const files = tx.objectStore('files');
  if (page.reset) {
    files.clear();
    tx.objectStore('previews').clear();
    tx.objectStore('state').clear();
  } else {
    for (const file of page.files) files.put(cacheRecord(file));
    for (const hash of page.deleted || []) {
      const key = cacheKey(hash);
      files.delete(key);
      tx.objectStore('previews').delete(key);
    }
    tx.objectStore('state').put(state, 'mirror');
  }
  return idbDone(tx);
}

async function readFiles(tx, library) {
  const files = await readCache(tx.objectStore('files'), idbResult);
  return hostedLibrary() === library ? files : null;
}

// A previously completed mirror can open without waiting for a worker or
// revision check. Keep it scoped to the confirmed session; catch up after paint.
export async function restoreHostedMirror(library) {
  if (restoreBlocked) return false;
  const db = await hostedDb(library);
  if (!db) return false;
  // Read the completion marker and file rows from the same committed snapshot.
  const tx = db.transaction(['state','files']);
  const state = await idbResult(tx.objectStore('state').get('mirror'));
  if (!state?.ready || hostedLibrary() !== library) return false;
  const files = await readFiles(tx, library);
  if (!files) return false;
  publish(files, state.imports, stateKey(state), false);
  lastConfirmed = Date.now();
  return true;
}

async function syncPage(library) {
  const db = await hostedDb(library);
  if (!db) return 30_000;
  const state = await idbResult(db.transaction('state').objectStore('state').get('mirror'));
  const params = new URLSearchParams();
  if (state) {
    params.set('epoch', state.epoch);
    params.set('since', state.seq);
    if (state.after) params.set('after', state.after);
    if (!state.imports) params.set('sources', '1');
  }
  const response = await hostedFetch(`/api/browse/mirror?${params}`, library, { signal:AbortSignal.timeout(25_000), priority:'low' });
  if (response.status === 429) return 10_000;
  if (!response.ok) throw new Error('Catalog sync unavailable');
  const page = await response.json();
  if (hostedLibrary() !== library) return 5000;
  lastConfirmed = Date.now();
  if (page.reset) {
    publish(null, null, null);
    await writePage(db, page);
    return 1500;
  }
  const next = { epoch:page.epoch, seq:page.seq, after:page.after, ready:page.ready === true, imports:page.imports || state?.imports };
  const changed = page.files.length || page.deleted?.length || page.imports || stateKey(state) !== stateKey(next);
  if (changed) {
    try { await writePage(db, page, next); }
    catch (error) {
      if (error?.name !== 'QuotaExceededError') throw error;
      await makeCatalogRoom(db);
      try { await writePage(db, page, next); }
      catch (retryError) {
        if (retryError?.name === 'QuotaExceededError') {
          publish(null, null, null);
          const tx = db.transaction('state', 'readwrite');
          tx.objectStore('state').delete(outlineKey);
          await idbDone(tx);
        }
        throw retryError;
      }
    }
  }
  if (hostedLibrary() !== library) return 5000;
  if (records && stamp === stateKey(state)) {
    for (const file of page.files) records.set(file.hash, file);
    for (const hash of page.deleted || []) records.delete(hash);
    stamp = stateKey(next);
    if (page.ready && changed) publish(records, next.imports, stamp);
  } else if (page.ready) {
    const files = await readFiles(db.transaction('files'), library);
    if (files && hostedLibrary() === library) publish(files, next.imports, stateKey(next));
  }
  return page.ready ? 30_000 : response.headers.has('x-mochimono-backup-busy') ? 3000 : 850;
}

function schedule(delay, latest = Date.now() + delay + 4000) {
  clearTimeout(timer);
  if (!started || document.hidden) return;
  if (task) {
    refreshPending = true;
    return;
  }
  timer = setTimeout(async () => {
    const library = hostedLibrary();
    if (!library) { schedule(5000); return; }
    const now = Date.now();
    const quiet = Math.min(latest, foreground + 1000) - now;
    if (quiet > 0) { schedule(quiet, latest); return; }
    if (!records && now < latest && window.mochimonoThumbnails?.busy()) { schedule(1500, latest); return; }
    let next = 30_000;
    try {
      task = navigator.locks.request(`mochimono-mirror-${library}`, { ifAvailable:true }, lock => lock ? syncPage(library) : 3000);
      next = await task;
    } catch (error) {
      if (lastConfirmed && Date.now() - lastConfirmed > 120_000) {
        lastConfirmed = 0;
        publish(null, null, null);
      }
      if (error?.name === 'QuotaExceededError') next = 120_000;
    } finally {
      task = null;
      schedule(refreshPending ? 0 : next);
      refreshPending = false;
    }
  }, delay);
}

export function startHostedMirror() {
  if (started || !navigator.locks || !window.indexedDB) return;
  started = true;
  for (const event of ['scroll', 'pointerdown', 'keydown', 'input']) {
    addEventListener(event, () => { foreground = Date.now(); }, { passive:true });
  }
  document.addEventListener('visibilitychange', () => schedule(0));
  addEventListener('focus', () => {
    if (!document.hidden && !task && Date.now() - lastConfirmed > 2000) schedule(0);
  });
  addEventListener('online', () => schedule(0));
  schedule(1500);
}

export function nudgeHostedMirror(hashes = []) {
  for (const hash of hashes) records?.delete(hash);
  schedule(0, Date.now());
}
