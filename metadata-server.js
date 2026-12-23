import { db, json, now, readJson, catalogVersion, yieldToBrowse } from './lib/server-context.js';
import { catalogRows } from './lib/server-io.js';
import { THUMB_VERSION } from './thumbnail-server.js';
import { validHash } from './lib/store.js';
import { catalogVisible } from './lib/db.js';
import { handleFolderTreeServer } from './folder-tree-server.js';
import { handleTags } from './tags-server.js';
import { backedUp, backupLifecycle } from './protection-server.js';
import { metadataDate, sourceTimeline } from './web/local-date.js';

function withFileDate({ mtime, embeddedSource, ...row }) {
  return { ...row, ...sourceTimeline({ ...row, mtime, embeddedSource }) };
}

async function catalogPage(url, res) {
  let after = String(url.searchParams.get('after') || '');
  const limit = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit') || 5000)));
  const query = db.prepare(`
    WITH page AS MATERIALIZED (
      SELECT hash, size, mime, created_at, state FROM objects WHERE state='active' AND hash > ?
      ORDER BY hash LIMIT ?
    )
    SELECT o.hash, o.size, o.mime, o.created_at AS createdAt,
           COALESCE(MIN(s.filename), o.hash) AS filename,
           COALESCE(MIN(s.original_path), '') AS originalPath,
           CASE WHEN MIN(COALESCE(ir.root_path, '')) = MAX(COALESCE(ir.root_path, '')) THEN MIN(ir.root_path) END AS rootPath,
           MIN(s.mtime) AS mtime, mm.captured_at AS capturedAt, mm.source AS embeddedSource,
           COALESCE(MAX(s.created_at), o.created_at) AS addedAt,
           COALESCE(NULLIF(mm.width, 0), th.width, 0) AS width,
           COALESCE(NULLIF(mm.height, 0), th.height, 0) AS height,
           th.created_at AS previewRevision, th.duration AS duration,
           rd.rendition_hash AS compactHash,
           GROUP_CONCAT(DISTINCT (SELECT MIN(grouped.id) FROM imports grouped WHERE grouped.source_name = i.source_name)) AS importIds,
           GROUP_CONCAT(DISTINCT s.import_id) AS exactImportIds,
           COALESCE(GROUP_CONCAT(DISTINCT s.filename || ' ' || s.original_path || ' ' || COALESCE(ir.root_path, '')), '') AS searchText,
           COALESCE((
             SELECT json_group_array(json_object(
               'id', t.id, 'name', t.name, 'source', tm.source, 'confidence', tm.confidence
             ))
             FROM tag_members tm JOIN tags t ON t.id = tm.tag_id
             WHERE tm.object_hash = o.hash
           ), '[]') AS tagsJson,
           EXISTS (SELECT 1 FROM reviewed_hashes rh WHERE rh.hash = o.hash) AS reviewed,
           (SELECT COUNT(*) FROM replicas r WHERE r.object_hash = o.hash) AS backupCount,
           (oi.status IS NULL OR oi.status = 'healthy') AS serverStored,
           ${backedUp} AS protected, ${backupLifecycle} AS lifecycle,
           COALESCE(oi.status, 'unknown') AS integrityStatus
    FROM page o
    LEFT JOIN sources s ON s.object_hash = o.hash
    LEFT JOIN imports i ON i.id = s.import_id
    LEFT JOIN import_roots ir ON ir.import_id = s.import_id
    LEFT JOIN media_metadata mm ON mm.object_hash = o.hash
    LEFT JOIN thumbnails th ON th.object_hash = o.hash AND th.version = ?
    LEFT JOIN renditions rd ON rd.original_hash = o.hash
    LEFT JOIN object_integrity oi ON oi.hash = o.hash
    GROUP BY o.hash
    ORDER BY o.hash
  `);
  // The Agent follows nextAfter, not the requested count. Don't let a
  // disconnected 5000-object page keep doing cold joins for minutes.
  const files = [];
  const deadline = performance.now() + 1000;
  do {
    if (res.destroyed) return;
    const count = Math.min(32, limit - files.length);
    const rows = await catalogRows(query, [after, count, THUMB_VERSION], 'mirror');
    for (const row of rows) files.push(withFileDate({ ...row, serverStored:Boolean(row.serverStored),
      protected:Boolean(row.protected), previewReady:Boolean(row.previewRevision) }));
    after = rows.length === count ? rows.at(-1).hash : null;
  } while (after && files.length < limit && performance.now() < deadline);
  return { files, nextAfter:after };
}

function importSources(url, importId) {
  if (!db.prepare('SELECT 1 FROM imports WHERE id = ?').get(importId)) return null;
  const after = Math.max(0, Number(url.searchParams.get('after') || 0) || 0);
  const limit = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit') || 5000)));
  if (url.searchParams.get('paths') === '1') {
    const sources = db.prepare(`SELECT s.id, s.object_hash AS hash, s.original_path AS path
      FROM sources s JOIN objects o ON o.hash=s.object_hash
      WHERE s.import_id=? AND s.id>? AND ${catalogVisible('o')}
      ORDER BY s.id LIMIT ?`).all(importId, after, limit);
    return { sources, nextAfter:sources.length === limit ? sources.at(-1).id : null };
  }
  const rows = db.prepare(`
    SELECT s.id, s.object_hash AS hash, s.original_path AS path,
           s.original_path AS originalPath, s.filename, ir.root_path AS rootPath,
           o.size, o.mime, o.created_at AS createdAt,
           s.mtime, mm.captured_at AS capturedAt, mm.source AS embeddedSource,
           s.created_at AS addedAt,
           EXISTS (SELECT 1 FROM reviewed_hashes rh WHERE rh.hash = o.hash) AS reviewed,
           (SELECT COUNT(*) FROM replicas r WHERE r.object_hash = o.hash) AS backupCount,
           NOT EXISTS (SELECT 1 FROM object_integrity oi WHERE oi.hash = o.hash AND oi.status != 'healthy') AS serverStored,
           ${backedUp} AS protected, ${backupLifecycle} AS lifecycle,
           COALESCE((SELECT oi.status FROM object_integrity oi WHERE oi.hash = o.hash), 'unknown') AS integrityStatus,
           COALESCE(mm.width, 0) AS width,
           COALESCE(mm.height, 0) AS height
    FROM sources s
    JOIN objects o ON o.hash = s.object_hash
    LEFT JOIN media_metadata mm ON mm.object_hash = o.hash
    LEFT JOIN import_roots ir ON ir.import_id = s.import_id
    WHERE s.import_id = ? AND o.state = 'active' AND s.id > ?
    ORDER BY s.id
    LIMIT ?
  `).all(importId, after, limit);
  return {
    sources: rows.map(row => withFileDate({ ...row, serverStored:Boolean(row.serverStored), protected:Boolean(row.protected) })),
    nextAfter: rows.length === limit ? Number(rows.at(-1).id) : null
  };
}

function dateRows(hashes) {
  if (!hashes.length) return [];
  const marks = hashes.map(() => '?').join(',');
  return db.prepare(`
    SELECT o.hash, o.created_at AS createdAt, MIN(s.original_path) AS originalPath,
           CASE WHEN MIN(COALESCE(ir.root_path, '')) = MAX(COALESCE(ir.root_path, '')) THEN MIN(ir.root_path) END AS rootPath,
           mm.captured_at AS capturedAt, mm.source AS embeddedSource, MIN(s.mtime) AS mtime
    FROM objects o
    LEFT JOIN sources s ON s.object_hash = o.hash
    LEFT JOIN import_roots ir ON ir.import_id = s.import_id
    LEFT JOIN media_metadata mm ON mm.object_hash = o.hash
    WHERE ${catalogVisible('o')} AND o.hash IN (${marks})
    GROUP BY o.hash, o.created_at, mm.captured_at, mm.source
  `).all(...hashes).map(withFileDate).map(({ hash, fileDate, dateSource, capturedAt }) => ({ hash, fileDate, dateSource, capturedAt }));
}

function cleanHashes(body) {
  if (!Array.isArray(body.hashes) || body.hashes.length > 5000) {
    throw Object.assign(new Error('hashes must be an array of at most 5000 SHA-256 hashes'), { status: 400 });
  }
  const hashes = [...new Set(body.hashes.map(String))];
  if (hashes.some(hash => !validHash(hash))) throw Object.assign(new Error('Invalid SHA-256 hash'), { status: 400 });
  return hashes;
}

function mediaExtensionsSql() {
  return ['jpg','jpeg','png','gif','webp','heic','heif','avif','bmp','tif','tiff','mp4','m4v','mov','mkv','webm','avi','mpg','mpeg','m2v','mts','m2ts','3gp']
    .map(ext => `lower(s.filename) LIKE '%.${ext}'`).join(' OR ');
}

async function missingMetadata(url, res) {
  const imports = [...new Set(String(url.searchParams.get('imports') || '').split(',').map(Number).filter(id => Number.isInteger(id) && id > 0))];
  if (!imports.length) throw Object.assign(new Error('imports is required'), { status: 400 });
  if (imports.length > 100) throw Object.assign(new Error('Too many imports'), { status: 400 });
  const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 100)));
  const marks = imports.map(() => '?').join(',');
  const after = String(url.searchParams.get('after') || '');
  // LIMIT on the matches of a grouped join can read every source even
  // when nothing needs geometry. Advance over checked/non-media rows too.
  const scan = db.prepare(`SELECT o.hash, o.size, o.mime,
      CASE WHEN COALESCE(mm.geometry_checked,0)=0 THEN EXISTS(
        SELECT 1 FROM sources s WHERE s.object_hash=o.hash AND s.import_id IN (${marks})
          AND (o.mime LIKE 'image/%' OR o.mime LIKE 'video/%' OR ${mediaExtensionsSql()})
      ) END AS missing
    FROM objects o LEFT JOIN media_metadata mm ON mm.object_hash=o.hash
    WHERE o.state='active' AND o.hash>? ORDER BY o.hash LIMIT 32`);
  const objects = [];
  let nextAfter = after;
  const deadline = performance.now() + 750;
  for (let scanned = 0; scanned < 1024; scanned += 32) {
    await yieldToBrowse(res);
    if (res.destroyed) return;
    const rows = await catalogRows(scan, [...imports, nextAfter], 'mirror');
    for (const { missing, ...row } of rows) {
      if (missing) objects.push(row);
      if (objects.length >= limit) break;
    }
    if (objects.length >= limit) { nextAfter = objects.at(-1).hash; break; }
    nextAfter = rows.length === 32 ? rows.at(-1).hash : null;
    if (!nextAfter || performance.now() >= deadline) break;
  }
  if (!objects.length || res.destroyed) return { files:[], nextAfter };

  const hashes = objects.map(item => item.hash);
  const hashMarks = hashes.map(() => '?').join(',');
  const sourceRows = db.prepare(`
    SELECT s.object_hash AS hash, s.import_id AS importId, s.original_path AS originalPath, s.filename, s.mtime
    FROM sources s
    WHERE s.object_hash IN (${hashMarks}) AND s.import_id IN (${marks})
    ORDER BY s.object_hash, s.import_id, s.id
  `);
  const byHash = new Map();
  for (const source of await catalogRows(sourceRows, [...hashes, ...imports], 'mirror')) {
    if (!byHash.has(source.hash)) byHash.set(source.hash, []);
    byHash.get(source.hash).push(source);
  }
  return { files:objects.map(item => ({ ...item, sources:byHash.get(item.hash) || [] })),
    nextAfter };
}

function details(hash) {
  const object = db.prepare(`
    SELECT o.hash, o.size, o.mime, CASE WHEN o.state='active' THEN 'active' ELSE 'pending' END AS state,
           o.created_at AS createdAt,
           EXISTS (SELECT 1 FROM reviewed_hashes rh WHERE rh.hash = o.hash) AS reviewed,
           COALESCE((SELECT oi.status FROM object_integrity oi WHERE oi.hash = o.hash), 'unknown') AS integrityStatus,
           (SELECT oi.verified_at FROM object_integrity oi WHERE oi.hash = o.hash) AS integrityVerifiedAt
    FROM objects o WHERE o.hash = ? AND ${catalogVisible('o')}
  `).get(hash);
  if (!object) return null;
  const sources = db.prepare(`
    SELECT s.import_id AS importId, s.original_path AS path, s.filename, s.mtime,
           i.source_name AS sourceName, i.created_at AS importedAt,
           COALESCE(ir.device_name, i.source_name) AS deviceName, COALESCE(ir.root_path, '') AS rootPath
    FROM sources s
    JOIN imports i ON i.id = s.import_id
    LEFT JOIN import_roots ir ON ir.import_id = i.id
    WHERE s.object_hash = ? ORDER BY i.created_at DESC, s.original_path
  `).all(hash);
  const backups = db.prepare(`
    SELECT d.id, d.name, d.last_seen AS lastSeen, r.verified_at AS verifiedAt
    FROM replicas r JOIN drives d ON d.id = r.drive_id
    WHERE r.object_hash = ? ORDER BY d.name
  `).all(hash);
  const tags = db.prepare(`
    SELECT t.id, t.name, tm.source, tm.confidence, tm.added_at AS addedAt
    FROM tag_members tm JOIN tags t ON t.id = tm.tag_id
    WHERE tm.object_hash = ? ORDER BY lower(t.name), t.name
  `).all(hash).map(row => ({ ...row, confidence:row.confidence == null ? null : Number(row.confidence) }));
  const date = dateRows([hash])[0] || { hash, fileDate: object.createdAt, dateSource: 'imported', capturedAt: null };
  return {
    object,
    sources,
    backups,
    tags,
    date,
    serverStored: object.state === 'active' && !['corrupt', 'missing'].includes(object.integrityStatus)
  };
}

function cleanDimension(value) {
  value = Number(value);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export async function handleMetadata(req, res, url) {
  if (await handleTags(req, res, url)) return true;
  if (await handleFolderTreeServer(req, res, url)) return true;
  const detailsMatch = /^\/api\/files\/([a-f0-9]{64})\/details$/.exec(url.pathname);
  const importSourcesMatch = /^\/api\/imports\/(\d+)\/sources$/.exec(url.pathname);
  const isRoute = url.pathname === '/api/catalog' ||
    url.pathname === '/api/catalog/version' ||
    url.pathname === '/api/file-dates' ||
    url.pathname === '/api/import-roots' ||
    url.pathname.startsWith('/api/media-metadata') ||
    url.pathname.startsWith('/api/provenance/') ||
    Boolean(detailsMatch) ||
    Boolean(importSourcesMatch);
  if (!isRoute) return false;

  if (req.method === 'GET' && url.pathname === '/api/catalog') {
    const version = catalogVersion();
    const page = await catalogPage(url, res);
    if (!res.destroyed) json(res, 200, { ...page, version });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/catalog/version') {
    json(res, 200, { version:catalogVersion() });
    return true;
  }
  if (importSourcesMatch && req.method === 'GET') {
    const data = importSources(url, Number(importSourcesMatch[1]));
    json(res, data ? 200 : 404, data || { error:'Import not found' });
    return true;
  }
  if (detailsMatch && req.method === 'GET') {
    const data = details(detailsMatch[1]);
    json(res, data ? 200 : 404, data || { error: 'File not found' });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/file-dates') {
    json(res, 200, { dates: dateRows(cleanHashes(await readJson(req, 512 * 1024))) });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/import-roots') {
    const body = await readJson(req, 128 * 1024);
    if (!Array.isArray(body.roots) || body.roots.length > 100) throw Object.assign(new Error('roots must be an array of at most 100 entries'), { status: 400 });
    const upsert = db.prepare(`
      INSERT INTO import_roots(import_id, device_name, root_path, updated_at) VALUES(?, ?, ?, ?)
      ON CONFLICT(import_id) DO UPDATE SET device_name=excluded.device_name, root_path=excluded.root_path, updated_at=excluded.updated_at
      WHERE import_roots.device_name IS NOT excluded.device_name OR import_roots.root_path IS NOT excluded.root_path
    `);
    const timestamp = now();
    let changed = 0;
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const item of body.roots) {
        const importId = Number(item.importId);
        if (!Number.isInteger(importId) || importId < 1 || !db.prepare('SELECT 1 FROM imports WHERE id = ?').get(importId)) continue;
        changed += Number(upsert.run(importId, String(item.deviceName || '').slice(0, 200), String(item.rootPath || '').slice(0, 2000), timestamp).changes || 0);
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    json(res, 200, { ok: true, count: changed });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/media-metadata/missing') {
    const page = await missingMetadata(url, res);
    if (!res.destroyed) json(res, 200, page);
    return true;
  }

  const metadataMatch = /^\/api\/media-metadata\/([a-f0-9]{64})$/.exec(url.pathname);
  if (metadataMatch && req.method === 'POST') {
    const hash = metadataMatch[1];
    // Drain the bounded POST before replying, even if the object is not yet
    // active. Closing the worker socket early can race the gateway's write.
    const body = await readJson(req, 16 * 1024);
    if (!db.prepare("SELECT 1 FROM objects WHERE hash = ? AND state = 'active'").get(hash)) {
      json(res, 404, { error: 'File not found' });
      return true;
    }
    const capturedAt = metadataDate(body.capturedAt);
    if (body.capturedAt && !capturedAt) throw Object.assign(new Error('Invalid captured date'), { status: 400 });
    const source = String(body.source || 'none').slice(0, 80);
    const width = cleanDimension(body.width);
    const height = cleanDimension(body.height);
    db.prepare(`
      INSERT INTO media_metadata(object_hash, captured_at, source, width, height, geometry_checked, checked_at)
      VALUES(?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(object_hash) DO UPDATE SET
        captured_at=COALESCE(excluded.captured_at, media_metadata.captured_at),
        source=CASE WHEN excluded.captured_at IS NOT NULL THEN excluded.source ELSE media_metadata.source END,
        width=CASE WHEN excluded.width > 0 THEN excluded.width ELSE media_metadata.width END,
        height=CASE WHEN excluded.height > 0 THEN excluded.height ELSE media_metadata.height END,
        geometry_checked=1, checked_at=excluded.checked_at
    `).run(hash, capturedAt, source, width, height, now());
    json(res, 200, { ok: true, hash, capturedAt, source, width, height });
    return true;
  }

  const provenanceMatch = /^\/api\/provenance\/([a-f0-9]{64})$/.exec(url.pathname);
  if (provenanceMatch && req.method === 'GET') {
    const data = details(provenanceMatch[1]);
    json(res, data ? 200 : 404, data || { error: 'File not found' });
    return true;
  }

  json(res, 405, { error: 'Method not allowed' });
  return true;
}
