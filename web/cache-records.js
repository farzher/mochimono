// IndexedDB compares binary keys by value. Keep the public objects and
// in-memory maps hex keyed; only the persistent representation is compact.
export const cacheKey = hash => Uint8Array.fromHex(hash);

const fields = [
  'filename','mime','size','createdAt','width','height','previewRevision','originalPath',
  'fileDate','serverStored','backupCount','compactHash','protected','lifecycle','sensitive',
  'searchText','paths','tags','groups','rootPath','addedAt','previewReady','dateSource',
  'dateMs','localId','localAvailable','deviceName','backupIntent','cloudConfirmedAt',
  'protectionState','contentHashReady','localPreviewReady','reviewed','duration','capturedAt'
];
const columns = new Map(fields.map((key, index) => [key,index]));

export function cacheRecord(file) {
  const data = [];
  let extra;
  for (const key of Object.keys(file)) {
    if (key === 'hash') continue;
    const column = columns.get(key);
    if (column === undefined) (extra ||= {})[key] = file[key];
    else data[column] = file[key];
  }
  return { hash:cacheKey(file.hash), data, extra };
}

export function cachedFile({ hash, data, extra }) {
  const file = { hash:hash.toHex() };
  for (let i=0; i<data.length; i++) if (i in data) file[fields[i]] = data[i];
  return extra ? Object.assign(file, extra) : file;
}

// Keep one transaction snapshot without materializing a second full catalog.
export async function readCache(store, result, restore) {
  const files = new Map();
  let range;
  for (;;) {
    const rows = await result(store.getAll(range, 2048));
    for (const row of rows) {
      const file = cachedFile(row);
      files.set(file.hash, restore ? restore(file) : file);
    }
    if (rows.length < 2048) return files;
    range = IDBKeyRange.lowerBound(rows.at(-1).hash, true);
  }
}
