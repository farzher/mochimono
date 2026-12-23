import { db, json, catalogVersion, readJson } from './lib/server-context.js';

import { sourceTimeline } from './web/local-date.js';

let cachedVersion = '';
let cachedNodes = null;

const cleanParts = value => String(value || '')
  .replaceAll('\\', '/')
  .split('/')
  .map(part => part.trim())
  .filter(part => part && part !== '.' && part !== '..');

function rootParts(row) {
  const raw = String(row.rootPath || '').trim();
  const normalized = raw.replaceAll('\\', '/');
  if (/^[a-z]:\//i.test(normalized)) {
    const parts = cleanParts(normalized);
    if (parts.length) parts[0] = parts[0].toUpperCase();
    return parts;
  }
  if (normalized.startsWith('/')) return ['Root', ...cleanParts(normalized)];
  if (raw) return ['Browser', ...cleanParts(raw)];
  return ['Browser', String(row.sourceName || row.deviceName || `Source ${row.importId}`)];
}

const keyFor = parts => parts.join('/');

function freshTree() {
  const version = catalogVersion();
  if (cachedNodes && cachedVersion === version) return cachedNodes;

  const nodes = new Map();
  const node = parts => {
    const key = keyFor(parts);
    let value = nodes.get(key);
    if (!value) {
      value = { path:key, folders:new Map(), files:[], fileKeys:new Set() };
      nodes.set(key, value);
    }
    return value;
  };
  node([]);

  const rows = db.prepare(`
    SELECT s.id AS sourceId, s.import_id AS importId, o.hash,
           s.original_path AS originalPath, s.filename, s.mtime,
           o.size, o.mime, strftime('%Y-%m-%dT%H:%M:%fZ', o.created_at/1000.0, 'unixepoch') AS createdAt,
           COALESCE(NULLIF(mm.width,0), NULLIF(t.width,0), 0) AS width,
           COALESCE(NULLIF(mm.height,0), NULLIF(t.height,0), 0) AS height,
           mm.captured_at AS capturedAt, mm.source AS embeddedSource,
           i.source_name AS sourceName,
           COALESCE(ir.device_name, i.source_name) AS deviceName,
           COALESCE(ir.root_path, '') AS rootPath
    FROM sources s
    JOIN objects o ON o.id=s.object_id AND o.state='active'
    JOIN imports i ON i.id=s.import_id
    LEFT JOIN import_roots ir ON ir.import_id=s.import_id
    LEFT JOIN media_metadata mm ON mm.object_id=o.id
    LEFT JOIN thumbnails t ON t.object_id=o.id
    ORDER BY s.id
  `).all();

  for (const row of rows) {
    const root = rootParts(row);
    const relative = cleanParts(row.originalPath || row.filename);
    if (!relative.length && row.filename) relative.push(String(row.filename));
    if (!relative.length) continue;
    const full = [...root, ...relative];
    const parent = full.slice(0, -1);

    for (let depth = 0; depth < parent.length; depth++) {
      const parentParts = parent.slice(0, depth);
      const childName = parent[depth];
      const parentNode = node(parentParts);
      const childPath = keyFor(parent.slice(0, depth + 1));
      const existing = parentNode.folders.get(childName) || { name:childName, path:childPath, references:0, devices:new Map() };
      existing.references++;
      existing.devices.set(row.deviceName, (existing.devices.get(row.deviceName) || 0) + 1);
      parentNode.folders.set(childName, existing);
      node(parent.slice(0, depth + 1));
    }

    const parentNode = node(parent);
    const virtualPath = keyFor(full);
    const exactKey = JSON.stringify([row.hash, virtualPath, row.deviceName]);
    if (parentNode.fileKeys.has(exactKey)) continue;
    parentNode.fileKeys.add(exactKey);
    parentNode.files.push({
      hash:row.hash,
      size:Number(row.size) || 0,
      mime:row.mime,
      filename:row.filename || relative.at(-1) || row.hash,
      originalPath:row.originalPath || '',
      virtualPath,
      rootPath:row.rootPath || '',
      sourceName:row.sourceName || '',
      deviceName:row.deviceName || '',
      importId:Number(row.importId) || 0,
      sourceId:Number(row.sourceId) || 0,
      createdAt:row.createdAt,
      ...sourceTimeline(row),
      width:Number(row.width) || 0,
      height:Number(row.height) || 0
    });
  }

  for (const value of nodes.values()) {
    value.files.sort((a, b) => String(a.filename).localeCompare(String(b.filename), undefined, { numeric:true, sensitivity:'base' }));
  }

  cachedVersion = version;
  cachedNodes = nodes;
  return nodes;
}

function folderTree(url) {
  const parts = cleanParts(url.searchParams.get('path'));
  const path = keyFor(parts);
  const nodes = freshTree();
  const current = nodes.get(path);
  if (!current) return { path, folders:[], files:[] };
  const device = url.searchParams.get('device');
  const folders = [...current.folders.values()]
    .map(({ name, path, references, devices }) => ({ name, path, references:device == null ? references : devices.get(device) || 0 }))
    .filter(folder => folder.references)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric:true, sensitivity:'base' }));
  let files = current.files;
  if (url.searchParams.get('recursive') === '1') {
    files = [];
    const pending = [current];
    while (pending.length) {
      const node = pending.pop();
      for (const file of node.files) files.push(file);
      for (const child of node.folders.values()) {
        if (device == null || child.devices.has(device)) pending.push(nodes.get(child.path));
      }
    }
  }
  return { path, folders, files:device == null ? files : files.filter(file => file.deviceName === device) };
}

function importRoots() {
  return db.prepare(`
    SELECT i.id AS importId, i.source_name AS sourceName,
           COALESCE(ir.device_name, i.source_name) AS deviceName,
           COALESCE(ir.root_path, '') AS rootPath,
           COUNT(s.id) AS references,
           COUNT(DISTINCT s.object_id) AS files
    FROM imports i
    LEFT JOIN import_roots ir ON ir.import_id=i.id
    LEFT JOIN source_folders sf ON sf.import_id=i.id
      LEFT JOIN source_entries s ON s.folder_id=sf.id
    GROUP BY i.id
    HAVING COUNT(s.id) > 0
    ORDER BY lower(COALESCE(NULLIF(ir.root_path,''), i.source_name)), i.id
  `).all();
}

const sourcePathMatch = pathname => /^\/api\/imports\/(\d+)\/source-paths(?:\/remove)?$/.exec(pathname);

export async function handleFolderTreeServer(req, res, url) {

  if (req.method === 'GET' && url.pathname === '/api/folder-tree') {
    json(res, 200, folderTree(url));
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/import-roots') {
    json(res, 200, { roots:importRoots() });
    return true;
  }

  const match = sourcePathMatch(url.pathname);
  if (!match) return false;
  const importId = Number(match[1]);
  if (!db.prepare('SELECT 1 FROM imports WHERE id=?').get(importId)) {
    json(res, 404, { error:'Import not found' });
    return true;
  }

  if (req.method === 'GET' && !url.pathname.endsWith('/remove')) {
    const paths = db.prepare('SELECT original_path AS path FROM sources WHERE import_id=? ORDER BY id').all(importId).map(row => row.path);
    json(res, 200, { importId, paths });
    return true;
  }

  if (req.method === 'POST' && url.pathname.endsWith('/remove')) {
    const body = await readJson(req, 2 * 1024 * 1024);
    if (!Array.isArray(body.paths) || body.paths.length > 2000) {
      json(res, 400, { error:'paths must be an array of at most 2000 entries' });
      return true;
    }
    const remove = db.prepare('DELETE FROM source_entries WHERE folder_id=(SELECT id FROM source_folders WHERE import_id=? AND prefix=?) AND leaf=?');
    let count = 0;
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const value of body.paths) {
        const path = String(value), split = path.lastIndexOf('/') + 1;
        count += Number(remove.run(importId, path.slice(0,split), path.slice(split)).changes);
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    cachedVersion = '';
    json(res, 200, { ok:true, count });
    return true;
  }

  json(res, 405, { error:'Method not allowed' });
  return true;
}
