import { hostedDb, hostedFetch, hostedLibrary, hostedSession, idbDone, idbResult, makeCatalogRoom } from './hosted-cache.js';
import { buildSearchText, fileKind, isVisualMedia, queryTerms } from './search-query.js';

const idle = () => new Promise(resolve => setTimeout(resolve, 0));
const plainCompare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const sqliteLower = text => text.replace(/[A-Z]/g, c => c.toLowerCase());
let records, imports, stamp, byName, byId, sourceNames, sourceOptions, search;
let started, timer, task, foreground = 0, lastConfirmed = 0;
const stateKey = item => `${item?.epoch}/${item?.seq}/${item?.after}/${item?.ready}`;

export async function readHostedQuickPage(params) {
  const library = (await hostedSession())?.library;
  const db = await hostedDb(library);
  if (!db) return null;
  const store = db.transaction('state').objectStore('state');
  const [state, quick] = await Promise.all([idbResult(store.get('mirror')), idbResult(store.get('quick'))]);
  if (hostedLibrary() === library && state?.ready && quick?.key === stateKey(state) && quick.params === params) {
    lastConfirmed = Date.now();
    return quick.files;
  }
  return null;
}

export async function saveHostedQuickPage(params, files) {
  const library = hostedLibrary();
  const key = stamp;
  const db = await hostedDb(library);
  if (!db || !key || hostedLibrary() !== library) return;
  const tx = db.transaction('state', 'readwrite');
  tx.objectStore('state').put({ key, params, files }, 'quick');
  await idbDone(tx);
}

function publish(files, sources, key) {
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
  dispatchEvent(new Event('mochimono:hosted-mirror'));
}

export const hostedMirrorFile = hash => hostedLibrary() && records?.get(hash);
export const hostedMirrorSources = () => hostedLibrary() && records ? imports : null;
export const canBrowseLocally = params => Boolean(hostedLibrary() && records && !params.has('protection'));

export async function localHostedPage(params, signal) {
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
  const sort = params.get('sort');
  const key = sort === 'name-asc' ? f => sqliteLower(f.filename) : sort === 'size-desc' ? f => f.size :
    sort === 'date-captured' ? f => Date.parse(f.fileDate) || 0 : f => f.createdAt;
  const direction = sort === 'name-asc' ? 1 : -1;
  const keyed = matches.map(file => [key(file), file]);
  keyed.sort((a, b) => direction * plainCompare(a[0], b[0]) || plainCompare(a[1].hash, b[1].hash));
  return { files:keyed.map(([, file]) => file), nextAfter:null };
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
  return [...names].sort((a, b) => plainCompare(sqliteLower(a), sqliteLower(b)) || plainCompare(a, b));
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
    for (const file of page.files) files.put(file);
    for (const hash of page.deleted || []) { files.delete(hash); tx.objectStore('previews').delete(hash); }
    tx.objectStore('state').put(state, 'mirror');
  }
  return idbDone(tx);
}

async function readFiles(db, library) {
  const files = new Map();
  let after;
  while (hostedLibrary() === library) {
    const batch = await idbResult(db.transaction('files').objectStore('files').getAll(after ? IDBKeyRange.lowerBound(after, true) : null, 1000));
    for (const file of batch) files.set(file.hash, file);
    if (batch.length < 1000) return files;
    after = batch.at(-1).hash;
    await idle();
  }
  return null;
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
          tx.objectStore('state').delete('quick');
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
    const files = await readFiles(db, library);
    if (files && hostedLibrary() === library) publish(files, next.imports, stateKey(next));
  }
  return page.ready ? 30_000 : 850;
}

function schedule(delay, latest = Date.now() + delay + 4000) {
  clearTimeout(timer);
  if (!started || document.hidden) return;
  timer = setTimeout(async () => {
    if (task) return;
    const library = hostedLibrary();
    if (!library) { schedule(5000); return; }
    const now = Date.now();
    const quiet = Math.min(latest, foreground + 1000) - now;
    if (quiet > 0) { schedule(quiet, latest); return; }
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
    } finally { task = null; schedule(next); }
  }, delay);
}

export function startHostedMirror() {
  if (started || !navigator.locks || !window.indexedDB) return;
  started = true;
  for (const event of ['scroll', 'pointerdown', 'keydown', 'input']) {
    addEventListener(event, () => { foreground = Date.now(); }, { passive:true });
  }
  document.addEventListener('visibilitychange', () => schedule(1500));
  schedule(1500);
}

export function nudgeHostedMirror(hashes = []) {
  for (const hash of hashes) records?.delete(hash);
  schedule(0);
}
