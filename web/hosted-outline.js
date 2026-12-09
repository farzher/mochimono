// The outline is card data, not provenance, search text, or copy policy.
// Use the same compact shape on the wire and for the repeat-visit outline.
export function packOutline(file) {
  const row = [file.hash, file.filename === file.hash ? '' : file.filename, file.mime, file.size, file.createdAt,
    file.width || 0, file.height || 0, file.previewRevision, file.originalPath || '',
    file.fileDate === file.createdAt ? null : file.fileDate, file.serverStored ? 1 : 0, file.backupCount || 0, file.compactHash];
  if (file.lifecycle || file.protectionState) row.push(file.lifecycle, file.protectionState, file.protectionLevel, file.protected);
  return row;
}

export function unpackOutline([hash, name, mime, size, createdAt, width, height, previewRevision, originalPath,
  fileDate, stored, backupCount, compactHash, lifecycle, protectionState, protectionLevel, meets]) {
  return { hash, filename:name || hash, mime, size, createdAt, width, height, previewRevision, originalPath,
    fileDate:fileDate || createdAt, serverStored:Boolean(stored), backupCount, compactHash, previewReady:Boolean(previewRevision),
    lifecycle, protectionState, protectionLevel, protected:meets };
}

export const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export const sqliteLower = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

export function sortHostedFiles(files, sort) {
  const key = sort === 'name-asc' ? file => sqliteLower(file.filename) : sort === 'size-desc' ? file => file.size :
    sort === 'date-captured' ? file => Date.parse(file.fileDate) || 0 : file => file.createdAt;
  const direction = sort === 'name-asc' ? 1 : -1;
  const ordered = files.map(file => [key(file), file]);
  ordered.sort((a, b) => direction * compareText(a[0], b[0]) || compareText(a[1].hash, b[1].hash));
  return ordered.map(([, file]) => file);
}
