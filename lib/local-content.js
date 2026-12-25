import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathKey, settings } from './agent-context.js';
import { syncIndex as index } from './sync-index.js';
import { publishLocalCatalogChange, publishLocalCatalogReset } from './local-catalog-events.js';

function roots() {
  return [...settings.folders.map(folder => ({ root:pathKey(folder.path), path:folder.path, protected:true })),
    ...settings.browseFolders.map(path => ({ root:`browse:${pathKey(path)}`, path, protected:false }))];
}
function* indexedPaths(path, sources = roots()) {
  const absolute = resolve(path);
  for (const source of sources) {
    const rel = relative(resolve(source.path), absolute);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    const key = rel.replaceAll('\\', '/');
    yield [source, process.platform === 'win32' && source.protected ? key.toLowerCase() : key];
  }
}

// Resolve unrelated roots once per ingest, not once per new file.
export function folderContentLookup(root, overlapsOnly = false) {
  const inside = (parent, child) => {
    const rel = relative(parent,child);
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  const sources = roots().filter(source => (!overlapsOnly || source.root !== pathKey(root)) &&
    (inside(source.path,root) || inside(root,source.path)));
  if (!sources.length) return () => '';
  return (path,size,mtimeMs) => contentForPath(path,size,mtimeMs,sources);
}

export function contentForPath(path, size, mtimeMs, sources) {
  for (const [source, key] of indexedPaths(path,sources)) {
    const row = index.get(source.root, key);
    if (row?.contentHash && row.size === size && row.mtimeMs === Math.trunc(mtimeMs)) return row.contentHash;
  }
  return '';
}

export function invalidateReadHash(path, hash) {
  let changed = false;
  for (const [source, key] of indexedPaths(path)) {
    if (index.clearContentHash(source.root, key, hash)) changed = true;
  }
  if (changed) publishLocalCatalogReset();
}

// Only call after a complete read and a matching post-read stat. A thumbnail
// decoder can supply the digest from its input instead of reading an image twice.
export function commitReadHash(path, size, mtimeMs, hash) {
  for (const [source, cachePath] of indexedPaths(path)) {
    const row = index.commitReadHash(source.root, cachePath, size, mtimeMs, hash);
    if (row) publishLocalCatalogChange({ rootPath:source.path, relativePath:cachePath, size, mtimeMs,
      id:row.id, hash, replacesHash:row.id, contentHashReady:true, backupIntent:source.protected });
  }
}

export function previewAliases(hash) {
  const sources = new Map(roots().map(source => [source.root, source.path]));
  const rows = index.aliases(hash);
  const aliases = new Set();
  for (const row of rows) {
    if (row.id !== hash) aliases.add(row.id);
    if (row.hash && row.hash !== hash) aliases.add(row.hash);
    const root = sources.get(row.root);
    if (root) {
      const content = contentForPath(resolve(root, row.path), row.size, row.mtimeMs);
      if (content && content !== hash) aliases.add(content);
    }
  }
  return [...aliases];
}
