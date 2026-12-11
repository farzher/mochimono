import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { cloudTarget, pathKey, settings, SYNC_INDEX_PATH } from './agent-context.js';
import { mimeFor } from './mime.js';
import { localDisplayDate } from '../web/local-date.js';
import { browseStageSubtree } from './browse-staging.js';
import { indexedPathExclusions, isIgnoredFolderPath, isSourceExcluded } from './source-exclusions.js';

const cleanParts = value => String(value || '').replaceAll('\\', '/').split('/').filter(part => part && part !== '.' && part !== '..');
const keyFor = parts => parts.join('/');
const catalogHashSql = "COALESCE(NULLIF(content_hash,''), id)";

function rootParts(path) {
  const normalized = String(path || '').replaceAll('\\', '/');
  if (/^[a-z]:\//i.test(normalized)) {
    const parts = cleanParts(normalized);
    if (parts.length) parts[0] = parts[0].toUpperCase();
    return parts;
  }
  if (normalized.startsWith('/')) return ['Root', ...cleanParts(normalized)];
  return cleanParts(normalized);
}

function configuredFolders() {
  const rows = [];
  for (const item of settings.folders || []) {
    const path = typeof item === 'string' ? item : item?.path;
    if (path) rows.push({ path:String(path), root:pathKey(path), protected:true,
      cloudTarget:settings.token && item.importId ? cloudTarget(item) : '' });
  }
  for (const path of settings.browseFolders || []) {
    if (path) rows.push({ path:String(path), root:`browse:${pathKey(path)}`, protected:false });
  }
  return rows;
}

function startsWithParts(value, prefix) {
  if (prefix.length > value.length) return false;
  for (let index = 0; index < prefix.length; index++) if (value[index] !== prefix[index]) return false;
  return true;
}

function addFolder(folders, name, path, references) {
  if (!name || !references) return;
  const existing = folders.get(path);
  if (existing) existing.references += references;
  else folders.set(path, { name, path, references });
}

function subtreeRows(db, { root, cloudTarget = '' }, prefix, recursive) {
  const start = prefix.length + 1;
  const range = prefix ? 'AND path >= ? AND path < ?' : '';
  const rangeArgs = prefix ? [prefix, `${prefix}\uffff`] : [];

  const folderRows = recursive ? [] : db.prepare(`
    SELECT substr(path, ?, instr(substr(path, ?), '/') - 1) AS name,
           COUNT(*) AS refCount
    FROM files
    WHERE root = ? ${range}
      AND instr(substr(path, ?), '/') > 0
    GROUP BY name
  `).all(start, start, root, ...rangeArgs, start);

  const fileRows = db.prepare(`
    SELECT path,size,date_ms AS dateMs,date_source AS dateSource,${catalogHashSql} AS hash,
           CASE WHEN c.target=? AND c.hash=files.content_hash AND c.mtime_ms=files.mtime_ms THEN c.checked_at END AS cloudConfirmedAt
    FROM files LEFT JOIN cloud_checks c USING (root,path)
    WHERE root = ? ${range}
      ${recursive ? '' : "AND instr(substr(path, ?), '/') = 0"}
    ORDER BY path
  `).all(cloudTarget, root, ...rangeArgs, ...(recursive ? [] : [start]));

  return { folderRows, fileRows };
}

function addIndexedNode(db, configured, rootIndex, wantedParts, folders, files, recursive) {
  const root = configured.parts;
  const aboveRoot = wantedParts.length < root.length && startsWithParts(root, wantedParts);
  if (!aboveRoot && !startsWithParts(wantedParts, root)) return;

  if (aboveRoot && !recursive) {
    const references = Number(db?.prepare('SELECT COUNT(*) AS count FROM files WHERE root = ?').get(configured.root)?.count) || 0;
    addFolder(folders, root[wantedParts.length], keyFor(root.slice(0, wantedParts.length + 1)), references);
    return;
  }

  const relative = keyFor(wantedParts.slice(root.length));
  const prefix = relative ? `${relative}/` : '';
  const { folderRows, fileRows } = db ? subtreeRows(db, configured, prefix, recursive) : { folderRows:[], fileRows:[] };
  // The grid can open staged photos before the browse scan commits its index.
  const staged = recursive ? browseStageSubtree(configured.root, prefix) : [];
  const stagedPaths = new Set(staged.map(row => row.path));
  const rows = fileRows.filter(row => !stagedPaths.has(row.path));
  for (const row of staged) {
    const { ms, source } = localDisplayDate(row.path, row.mtimeMs, 0, null, configured.path);
    rows.push({ ...row, dateMs:ms, dateSource:source });
  }

  for (const row of folderRows) {
    const name = String(row.name || '');
    addFolder(folders, name, keyFor([...wantedParts, name]), Number(row.refCount) || 0);
  }

  const excluded = indexedPathExclusions(configured.path);
  const treeRoot = keyFor(root);
  const wanted = keyFor(wantedParts);
  const wantedPrefix = wanted ? `${wanted}/` : '';
  for (const row of rows) {
    if (!row.hash || excluded(row.path)) continue;
    const virtualPath = `${treeRoot}/${row.path}`;
    const exactKey = `${row.hash}\u0000${virtualPath}`;
    if (files.has(exactKey)) continue;
    if (recursive) {
      const slash = virtualPath.indexOf('/', wantedPrefix.length);
      if (slash >= 0) addFolder(folders, virtualPath.slice(wantedPrefix.length, slash), virtualPath.slice(0, slash), 1);
    }
    files.set(exactKey, [row.hash, rootIndex, row.path, row.size, mimeFor(row.path), row.dateMs, row.dateSource, row.cloudConfirmedAt || null]);
  }
}

export function localFolderTree(path = '', recursive = false, device = null) {
  const wantedParts = cleanParts(path);
  const wanted = keyFor(wantedParts);
  if (device !== null && device !== settings.device) return { path:wanted, configured:false, folders:[], files:[] };
  const configured = configuredFolders();
  const physical = wantedParts[0] === 'Root' ? `/${keyFor(wantedParts.slice(1))}`
    : /^[a-z]:$/i.test(wantedParts[0]) ? `${wantedParts[0]}/${keyFor(wantedParts.slice(1))}` : '';
  const overlapping = configured.map(source => ({ ...source, parts:rootParts(source.path) }))
    .filter(source => startsWithParts(wantedParts, source.parts) || startsWithParts(source.parts, wantedParts));
  const ignored = Boolean(physical && isIgnoredFolderPath(physical)) || (overlapping.length > 0 && overlapping.every(source => {
    const relative = keyFor(wantedParts.slice(source.parts.length));
    return relative ? isSourceExcluded(source.path, relative) : isIgnoredFolderPath(source.path);
  }));
  if (ignored || !overlapping.length) return { path:wanted, ignored, configured:overlapping.length > 0, folders:[], files:[] };

  const folders = new Map();
  const files = new Map();
  const db = existsSync(SYNC_INDEX_PATH) ? new DatabaseSync(SYNC_INDEX_PATH, { readOnly:true, timeout:1500 }) : null;
  try {
    for (const [index, folder] of overlapping.entries()) addIndexedNode(db, folder, index, wantedParts, folders, files, recursive);
  } finally {
    db?.close();
  }

  return {
    path:wanted,
    unavailable:recursive && overlapping.every(source => !existsSync(source.path)),
    folders:[...folders.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric:true, sensitivity:'base' })),
    device:settings.device,
    roots:overlapping.map(folder => [folder.path, keyFor(folder.parts), folder.protected]),
    files:[...files.values()]
  };
}
