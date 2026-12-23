let wrappedLibrary = null;
const signatures = new Map();
const lastSearchText = new Map();
const metrics = { accepted:0, skipped:0, resets:0 };

function normalizedIds(value) {
  return Array.isArray(value) ? [...new Set(value.map(Number).filter(Number.isFinite))].sort((a, b) => a - b).join(',') : '';
}

function signature(file) {
  return JSON.stringify([
    String(file?.hash || ''),
    file?.localId, file?.replacesHash, file?.contentHashReady, file?.backupIntent,
    String(file?.filename || ''),
    Number(file?.size) || 0,
    String(file?.mime || ''),
    Number(file?.width) || 0,
    Number(file?.height) || 0,
    Number(file?.duration) || 0,
    String(file?.rootPath || ''),
    String(file?.originalPath || ''),
    String(file?.fileDate || ''),
    String(file?.createdAt || ''),
    String(file?.addedAt || ''),
    Boolean(file?.localAvailable),
    Boolean(file?.localManaged),
    Boolean(file?.cloudBacked),
    file?.lifecycle,
    file?.protectionState,
    file?.localBackup,
    file?.serverStored,
    file?.cloudConfirmedAt,
    file?.protected,
    normalizedIds(file?.importIds),
    normalizedIds(file?.exactImportIds),
    String(file?.searchText || '')
  ]);
}

function reset() {
  signatures.clear();
  lastSearchText.clear();
  metrics.resets++;
}

function install() {
  const library = window.mochimonoLibrary;
  if (!library) {
    requestAnimationFrame(install);
    return;
  }
  if (wrappedLibrary === library || typeof library.upsertMany !== 'function') return;
  wrappedLibrary = library;

  const originalUpsertMany = library.upsertMany.bind(library);
  const originalRemove = typeof library.remove === 'function' ? library.remove.bind(library) : null;

  library.upsertMany = (items, options) => {
    if (!items?.length) return;
    // Even unchanged rows must participate in the reconciliation's seen set.
    if (options?.localSeen) return originalUpsertMany(items, options);
    const accepted = [];
    for (const raw of items) {
      const hash = String(raw?.hash || '');
      if (!hash) continue;
      const nextSignature = signature(raw);
      const previous = raw.replacesHash || raw.localId;
      if (signatures.get(hash) === nextSignature && library.file(hash) &&
          !(previous && previous !== hash && library.file(previous))) {
        metrics.skipped++;
        continue;
      }

      const searchText = String(raw?.searchText || '');
      const repeatedSearch = Boolean(searchText) && lastSearchText.get(hash) === searchText;
      signatures.set(hash, nextSignature);
      if (searchText) lastSearchText.set(hash, searchText);
      metrics.accepted++;

      // library-app merges incoming searchText into the current record. When an
      // update only changes availability/metadata, do not append the exact same
      // search corpus again and let it grow forever. Partial events with no
      // searchText must not erase this memory of the last full corpus.
      accepted.push(repeatedSearch ? { ...raw, searchText:'' } : raw);
    }
    if (accepted.length) return originalUpsertMany(accepted, options);
  };

  if (originalRemove) {
    library.remove = hashes => {
      for (const hash of hashes || []) {
        signatures.delete(String(hash));
        lastSearchText.delete(String(hash));
      }
      return originalRemove(hashes);
    };
  }
}

window.addEventListener('mochimono:catalog-updated', reset);
window.addEventListener('pageshow', event => { if (event.persisted) reset(); });
window.mochimonoCatalogUpsertStability = {
  stats:() => ({ ...metrics, tracked:signatures.size }),
  reset
};

install();