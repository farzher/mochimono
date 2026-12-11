import { updateLibraryLoad, updateLibraryWork } from './library-loading.js';
import { nativeFetch } from './library-app.js';

const CLIENT = document.documentElement.classList.contains('client-library');
const EMBEDDED = window.parent !== window;
const FIRST_PAGE = 240;
const PAGE = 1000;
let generation = 0;
let loading = null;
let events = null;
let pollTimer = 0;
let localSources = [];
let sourceCounts = new Map();
let activeSeen = null;
let reloadRequested = false;

async function json(path) {
  const response = await nativeFetch(path, { cache:'no-store' });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

const turn = delay => new Promise(resolve => setTimeout(resolve, delay));
const pathKey = value => String(value || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();

function publish(files, source = {}) {
  if (!files?.length) return;
  for (const file of files) {
    activeSeen?.add(file.hash);
    if (file.localId) activeSeen?.add(file.localId);
  }
  const importIds = source.importId ? [Number(source.importId)] : [];
  window.mochimonoLibrary.upsertMany(files.map(file => ({ ...file, localManaged:true,
    importIds:file.importIds || importIds, exactImportIds:file.exactImportIds || importIds })));
  window.dispatchEvent(new CustomEvent('mochimono:local-catalog-event', { detail:{ files } }));
  updateLibraryLoad({ phase:window.mochimonoLibrary.state().total ? 'Refreshing library' : 'Loading library' });
}

async function page(source, after = '', limit = PAGE) {
  const params = new URLSearchParams({ limit:String(limit), after });
  if (source.path) params.set('path', source.path);
  return json(`/api/client/local-catalog?${params}`);
}

function setSources(sources) {
  localSources = sources;
  window.mochimonoLibrary.setSourceScopes(sources);
  dispatchEvent(new CustomEvent('mochimono:local-sources'));
}

async function loadLocalLibrary() {
  const token = ++generation;
  const seen = activeSeen = new Set();
  updateLibraryLoad();
  const requested = new URL(location.href).searchParams.get('folder') || '';
  // The fast version read runs in parallel with the cached catalog restore.
  const versionRequest = json('/api/client/local-catalog/version').then(data => {
    if (token === generation) setSources(data.sources);
    return data;
  }).catch(() => ({ version:'', sources:[] }));
  const [restoredCount, { version, sources:configuredSources }] = await Promise.all([window.mochimonoCatalogRestored, versionRequest]);
  if (token !== generation) return;
  if (restoredCount && version && window.mochimonoCatalogCache?.state?.().localVersion === version) {
    window.mochimonoLibrary.finishLoading();
    updateLibraryLoad({ complete:true });
    return;
  }
  const sources = configuredSources.length ? [...configuredSources] : [{ path:'', importId:0 }];
  sources.sort((a, b) => Number(pathKey(b.path) === pathKey(requested)) - Number(pathKey(a.path) === pathKey(requested)));
  // A restored catalog is already visible. Go straight to reconciling its sources.
  const initial = restoredCount ? null : await page({ path:requested }, '', FIRST_PAGE);
  if (token !== generation) return;
  if (initial) publish(initial.files);
  const cachedLocalHashes = window.mochimonoLibrary.allHashes().filter(hash => {
    const file = window.mochimonoLibrary.file(hash);
    return file?.localManaged && !file.cloudBacked;
  });
  await turn(0);
  window.mochimonoLibrary.beginUpdates();
  try {
    const remaining = [];
    let paintedAt = performance.now();
    // Give every source a first page before loading the rest of a large drive.
    for (const source of sources) {
      const reuseInitial = initial && (requested ? pathKey(source.path) === pathKey(requested) : sources.length === 1);
      const data = reuseInitial ? initial : await page(source, '', FIRST_PAGE);
      if (token !== generation) return;
      if (!reuseInitial || source.importId) publish(data.files, source);
      if (data.nextCursor) remaining.push({ source, cursor:data.nextCursor });
      await turn(0);
    }
    while (remaining.length) {
      if (token !== generation) return;
      if (document.hidden || (window.frameElement && !window.frameElement.getClientRects().length)) {
        await turn(500);
        continue;
      }
      const item = remaining.shift();
      const data = await page(item.source, item.cursor);
      if (token !== generation) return;
      publish(data.files, item.source);
      if (data.nextCursor) remaining.push({ ...item, cursor:data.nextCursor });
      if (performance.now() - paintedAt >= 2000) {
        window.mochimonoLibrary.endUpdates();
        await turn(0);
        window.mochimonoLibrary.beginUpdates();
        paintedAt = performance.now();
      }
      await turn(0);
    }
    window.mochimonoLibrary.remove(cachedLocalHashes.filter(hash => !seen.has(hash) && !window.mochimonoLibrary.file(hash)?.cloudBacked));
  } finally { window.mochimonoLibrary.endUpdates(); }
  window.mochimonoLibrary.finishLoading();
  updateLibraryLoad({ complete:true });
  const end = await json('/api/client/local-catalog/version');
  void window.mochimonoLibrary.saveCache({ localVersion:end.version === version ? version : '' });
}

function startLoading() {
  if (loading) return loading;
  window.mochimonoLocalCatalogLoading = true;
  dispatchEvent(new CustomEvent('mochimono:local-catalog-loading'));
  loading = loadLocalLibrary().catch(error => {
    updateLibraryLoad({ error:error.message });
    console.warn('Local library could not load.', error);
  }).finally(() => {
    loading = null;
    activeSeen = null;
    window.mochimonoLocalCatalogLoading = false;
    dispatchEvent(new CustomEvent('mochimono:local-catalog-ready', { detail:{ count:window.mochimonoLibrary.state().total } }));
    if (reloadRequested) { reloadRequested = false; void startLoading(); }
  });
  return loading;
}

function receiveCatalog(message) {
  try {
    const data = JSON.parse(message);
    publish(data.files);
    if (data.reset) {
      if (loading) reloadRequested = true;
      else void startLoading();
    } else if (!loading) updateLibraryLoad({ complete:true });
  } catch (error) { console.warn('Local catalog event failed.', error); }
}

function receivePreviews(message) {
  window.mochimonoThumbnails?.markReady?.(JSON.parse(message));
}

function connectEvents() {
  if (EMBEDDED || events || document.hidden) return;
  events = new EventSource('/api/client/catalog-events');
  events.addEventListener('previews', event => receivePreviews(event.data));
  events.addEventListener('catalog', event => receiveCatalog(event.data));
}

async function pollProgress(folders) {
  clearTimeout(pollTimer);
  if (document.hidden || (EMBEDDED && !folders)) return;
  let working;
  try {
    folders ||= (await json('/api/folder-stats')).folders || [];
    const counts = new Map(folders.map(folder => [pathKey(folder.path), folder.files]));
    if (counts.size !== sourceCounts.size || folders.some(folder => sourceCounts.get(pathKey(folder.path)) !== folder.files)) {
      sourceCounts = counts;
      dispatchEvent(new CustomEvent('mochimono:local-sources'));
    }
    working = folders.find(folder => folder.pending && !folder.hashing) ||
      folders.find(folder => folder.hashing || folder.previewWarming || folder.previewQueueActive || folder.previewQueueBackground || folder.hashPending > 0);
    if (working) {
      const p = working.progress || {};
      const name = String(working.path).replace(/[\\/]+$/, '').split(/[\\/]/).at(-1);
      let phase, metric;
      if (working.available === false) {
        phase = 'Source offline';
      } else if (working.pending && !working.hashing) {
        phase = p.phase && p.phase !== 'Done' ? p.phase : 'Finding files';
        metric = `${Number(p.scanned || working.files || 0).toLocaleString()} files`;
      } else if (working.hashing) {
        phase = 'Hashing content';
        metric = `${Number(p.hashed || 0).toLocaleString()} hashed`;
      } else if (working.previewWarming || working.previewQueueActive || working.previewQueueBackground) {
        phase = working.previewPhase === 'waiting' ? 'Waiting to retry thumbnails' : 'Preparing thumbnails';
        const total = Number(working.previewTotal) || 0;
        const ready = Number(working.previewReady) || 0;
        metric = working.previewTotalKnown && total > 0
          ? `${Math.min(ready, total).toLocaleString()} / ${total.toLocaleString()} ready`
          : `${Number(working.previewGenerated || 0).toLocaleString()} generated`;
      } else {
        phase = 'Content hashes pending';
        metric = `${Number(working.hashPending || 0).toLocaleString()} remaining`;
      }
      updateLibraryWork({ phase, message:[name, metric].filter(Boolean).join(' · ') });
    } else updateLibraryWork(null);
  } catch (error) {
    if (!loading && !window.mochimonoLibrary.state().total) updateLibraryLoad({ error:error.message });
  } finally {
    if (!EMBEDDED && (working || loading)) pollTimer = setTimeout(pollProgress, 5000);
  }
}

if (CLIENT) {
  void startLoading();
  window.mochimonoClientCatalog = {
    refresh:startLoading,
    sources:() => localSources.map(source => ({ ...source, files:sourceCounts.get(pathKey(source.path)) })),
    setSources,
    loading:() => Boolean(loading),
    async loadSource(source) {
      const { files } = await page(source, '', FIRST_PAGE);
      publish(files, source);
    }
  };
  connectEvents();
  if (EMBEDDED) {
    window.addEventListener('message', event => {
      if (event.source !== window.parent || event.origin !== location.origin) return;
      const message = event.data;
      if (message?.type === 'mochimono-local-catalog') receiveCatalog(message.data);
      else if (message?.type === 'mochimono-local-previews') receivePreviews(message.data);
      else if (message?.type === 'mochimono-folder-progress' && Array.isArray(message.folders)) void pollProgress(message.folders);
    });
  } else void pollProgress();
  addEventListener('mochimono:library-retry', () => { void startLoading(); void window.mochimonoLibrary.refresh().catch(() => {}); });
  addEventListener('beforeunload', () => { generation++; clearTimeout(pollTimer); events?.close(); }, { once:true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { clearTimeout(pollTimer); events?.close(); events = null; }
    else { connectEvents(); void pollProgress(); }
  });
}
