const frame = document.querySelector('#filesFrame');
const DB_NAME = 'mochimono-browser-folders';
const DB_VERSION = 1;
const SOURCES = 'sources';
const FILES = 'files';
const SHA256 = /^[a-f0-9]{64}$/;

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SOURCES)) db.createObjectStore(SOURCES, { keyPath:'id' });
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES, { keyPath:'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Browser folder database is unavailable'));
  });
}

function all(store) {
  return new Promise((resolve, reject) => {
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}

async function snapshot() {
  const db = await openDb();
  try {
    const tx = db.transaction([SOURCES, FILES], 'readonly');
    const [sources, files] = await Promise.all([all(tx.objectStore(SOURCES)), all(tx.objectStore(FILES))]);
    return { sources, files };
  } finally { db.close(); }
}

function sourceIdFromRow(row) {
  const key = String(row?.key || '');
  const split = key.indexOf('\u0000');
  return split > 0 ? key.slice(0, split) : '';
}

function libraryFile(row, source) {
  const date = new Date(Number(row.lastModified) || Date.now()).toISOString();
  const filename = String(row.path || '').split('/').at(-1) || row.path;
  return {
    hash:String(row.hash || ''),
    replacesHash:String(row.replacesHash || ''),
    size:Number(row.size) || 0,
    mime:row.mime || 'application/octet-stream',
    filename,
    originalPath:row.path,
    rootPath:source.rootPath || source.name,
    fileDate:date,
    createdAt:source.createdAt || date,
    addedAt:source.createdAt || date,
    width:Number(row.width) || 0,
    height:Number(row.height) || 0,
    searchText:`${source.name || ''} ${source.rootPath || ''} ${row.path || ''}`.trim(),
    serverStored:Boolean(source.cloud === true && row.cloudSynced === true),
    browserSourceId:String(source.id || '')
  };
}

async function browserCatalog() {
  const { sources, files } = await snapshot();
  const byId = new Map(sources.map(source => [String(source.id || ''), source]));
  const result = [];
  for (const row of files) {
    const source = byId.get(sourceIdFromRow(row));
    if (!source || !SHA256.test(String(row.hash || ''))) continue;
    result.push(libraryFile(row, source));
  }
  return result;
}

function notifyFrame() {
  try { frame?.contentWindow?.postMessage({ type:'mochimono-browser-catalog-changed' }, location.origin); } catch {}
}

function patchCurrentApi() {
  if (window.mochimonoBrowserFolders) window.mochimonoBrowserFolders.catalog = browserCatalog;
}

window.mochimonoBrowserFolderCatalog = browserCatalog;
window.addEventListener('mochimono:browser-folders-ready', () => {
  patchCurrentApi();
  notifyFrame();
});
window.addEventListener('mochimono:browser-folders-changed', notifyFrame);
window.addEventListener('mochimono:browser-folder-sync', event => {
  if (event.detail?.state === 'done' || event.detail?.state === 'error') notifyFrame();
});
frame?.addEventListener('load', notifyFrame);

patchCurrentApi();
