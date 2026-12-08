if (document.documentElement.classList.contains('client-library')) {
  let parentApi = null;
  let ingesting = null;
  let retryTimer = 0;

  async function libraryApi() {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (window.mochimonoLibrary?.upsertMany) return window.mochimonoLibrary;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return null;
  }

  function retryIngest(delay = 150) {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => void ingestParentCatalog(), delay);
  }

  async function readParentCatalog() {
    if (parent !== window && typeof parent.mochimonoBrowserFolderCatalog === 'function') {
      return parent.mochimonoBrowserFolderCatalog();
    }
    if (typeof parentApi?.catalog === 'function') return parentApi.catalog();
    return null;
  }

  async function ingestParentCatalog() {
    if (ingesting) { retryIngest(); return ingesting; }
    ingesting = (async () => {
      let files;
      try { files = await readParentCatalog(); }
      catch { retryIngest(250); return null; }
      if (!Array.isArray(files)) return null;

      const library = await libraryApi();
      if (!library) { retryIngest(100); return null; }
      if (files.length) library.upsertMany(files);
      // The cache can restore temporary browser IDs after their manifest rows
      // have been replaced, so there may be no replacement event to replay.
      const live = new Set(files.map(file => file.hash));
      const stale = library.allHashes().filter(hash => {
        if (live.has(hash)) return false;
        const file = library.file(hash);
        return file?.browserSourceId && file.serverStored === false && !file.localManaged && !file.cloudBacked;
      });
      if (stale.length) {
        library.remove(stale);
        void library.saveCache();
      }
      dispatchEvent(new CustomEvent('mochimono:browser-catalog-ready', { detail:{ count:files.length } }));
      return files;
    })().finally(() => { ingesting = null; });
    return ingesting;
  }

  try {
    if (parent !== window && parent.mochimonoBrowserFolderShell?.activate) {
      parentApi = await parent.mochimonoBrowserFolderShell.activate();
    }
  } catch {}

  if (!parentApi) {
    await import('./browser-folder-sync.js').catch(error => console.warn('Browser folder sync unavailable', error));
    parentApi = window.mochimonoBrowserFolders || null;
  }

  await import('./browser-folder-catalog-reconcile.js')
    .catch(error => console.warn('Browser folder catalog reconciliation unavailable', error));

  if (parentApi) {
    window.mochimonoBrowserFolders = parentApi;
    dispatchEvent(new CustomEvent('mochimono:browser-folders-ready'));
  }

  await Promise.all([
    import('./browser-folder-viewer.js'),
    import('./browser-folder-thumbnail-repair.js')
  ]).catch(error => console.warn('Browser folder media bridge unavailable', error));

  addEventListener('message', event => {
    if (event.source !== parent || event.origin !== location.origin) return;
    if (event.data?.type === 'mochimono-browser-catalog-changed') void ingestParentCatalog();
  });

  addEventListener('mochimono:catalog-cache-restored', () => retryIngest(0));
  addEventListener('mochimono:catalog-updated', () => retryIngest(0));
  addEventListener('mochimono:browser-folders-changed', () => retryIngest(0));
  addEventListener('mochimono:browser-folder-sync', event => {
    if (event.detail?.state === 'done') retryIngest(0);
  });

  addEventListener('beforeunload', () => clearTimeout(retryTimer), { once:true });

  await ingestParentCatalog();
}
