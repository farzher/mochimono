import { createHash } from 'node:crypto';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { db, json, now, readJson, catalogVersion } from './lib/server-context.js';
import { THUMB_VERSION } from './thumbnail-server.js';
import { validHash } from './lib/store.js';
import { handleFolderTreeServer } from './folder-tree-server.js';
import { handleTags } from './tags-server.js';
import { protectionCatalogStates } from './protection-server.js';
import { metadataDate, sourceTimeline } from './web/local-date.js';

function withFileDate({ mtime, embeddedSource, ...row }) {
  return { ...row, ...sourceTimeline({ ...row, mtime, embeddedSource }) };
}

function withProtection(rows) {
  const byHash=new Map(protectionCatalogStates(rows.map(row=>row.hash)).map(item=>[item.hash,item]));
  return rows.map(row=>({ ...row, ...(byHash.get(row.hash)||{}) }));
}

function catalogPage(url) {
  const after = String(url.searchParams.get('after') || '');
  const limit = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit') || 5000)));
  const firstScreen = url.searchParams.get('first') === '1';
  const firstMedia = firstScreen && url.searchParams.get('media') === '1';
  const seek = !firstScreen || Boolean(after);
  const rows = db.prepare(`
    WITH page AS MATERIALIZED (
      SELECT hash, size, mime, created_at FROM objects WHERE state='active' ${seek ? 'AND hash > ?' : ''}
      ${firstMedia ? "AND (mime LIKE 'image/%' OR mime LIKE 'video/%')" : ''}
      ORDER BY ${firstScreen ? 'created_at DESC, hash' : 'hash'} LIMIT ?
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
    ORDER BY ${firstScreen ? 'o.created_at DESC, o.hash' : 'o.hash'}
  `).all(...(seek ? [after] : []), firstScreen ? Math.min(limit, 160) : limit, THUMB_VERSION);
  const files = rows.map(row => withFileDate({ ...row, previewReady:Boolean(row.previewRevision) }));
  return {
    files,
    nextAfter: !firstScreen && rows.length === limit ? rows.at(-1).hash : null
  };
}

function sendCatalogPage(req, res, page, readMs, protectionMs, etag) {
  const started = Date.now();
  const body = JSON.stringify(page);
  const length = Buffer.byteLength(body);
  const headers = {
    'cache-control':'no-store',
    'server-timing':`catalog_read;dur=${readMs}, protection;dur=${protectionMs}, encode;dur=${Date.now() - started}`
  };
  if (etag || !process.env.MOCHIMONO_LIBRARY_SOCKET) {
    headers.etag = etag || `"${createHash('sha256').update(body).digest('base64url')}"`;
    headers['cache-control'] = 'private, no-cache';
    if (req.headers['if-none-match'] === headers.etag) return res.writeHead(304, headers).end();
  }
  res.writeHead(200, { ...headers, 'content-type':'application/json; charset=utf-8', 'content-length':length });
  res.end(body);
}

function importSources(url, importId) {
  if (!db.prepare('SELECT 1 FROM imports WHERE id = ?').get(importId)) return null;
  const after = Math.max(0, Number(url.searchParams.get('after') || 0) || 0);
  const limit = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit') || 5000)));
  const rows = db.prepare(`
    SELECT s.id, s.object_hash AS hash, s.original_path AS path,
           s.original_path AS originalPath, s.filename, ir.root_path AS rootPath,
           o.size, o.mime, o.created_at AS createdAt,
           s.mtime, mm.captured_at AS capturedAt, mm.source AS embeddedSource,
           s.created_at AS addedAt,
           EXISTS (SELECT 1 FROM reviewed_hashes rh WHERE rh.hash = o.hash) AS reviewed,
           (SELECT COUNT(*) FROM replicas r WHERE r.object_hash = o.hash) AS backupCount,
           NOT EXISTS (SELECT 1 FROM object_integrity oi WHERE oi.hash = o.hash AND oi.status != 'healthy') AS serverStored,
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
    sources: withProtection(rows.map(withFileDate)),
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
    WHERE o.state = 'active' AND o.hash IN (${marks})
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

function missingMetadata(url) {
  const imports = [...new Set(String(url.searchParams.get('imports') || '').split(',').map(Number).filter(id => Number.isInteger(id) && id > 0))];
  if (!imports.length) throw Object.assign(new Error('imports is required'), { status: 400 });
  if (imports.length > 100) throw Object.assign(new Error('Too many imports'), { status: 400 });
  const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 100)));
  const marks = imports.map(() => '?').join(',');
  const after = String(url.searchParams.get('after') || '');
  const objects = db.prepare(`
    SELECT o.hash, o.size, o.mime
    FROM sources s
    JOIN objects o ON o.hash = s.object_hash
    LEFT JOIN media_metadata mm ON mm.object_hash = o.hash
    WHERE s.import_id IN (${marks}) AND o.state = 'active' AND o.hash > ?
      AND (mm.object_hash IS NULL OR COALESCE(mm.geometry_checked, 0) = 0)
      AND (o.mime LIKE 'image/%' OR o.mime LIKE 'video/%' OR ${mediaExtensionsSql()})
    GROUP BY o.hash, o.size, o.mime
    ORDER BY o.hash
    LIMIT ?
  `).all(...imports, after, limit);
  if (!objects.length) return { files:[], nextAfter:null };

  const hashes = objects.map(item => item.hash);
  const hashMarks = hashes.map(() => '?').join(',');
  const sourceRows = db.prepare(`
    SELECT s.object_hash AS hash, s.import_id AS importId, s.original_path AS originalPath, s.filename, s.mtime
    FROM sources s
    WHERE s.object_hash IN (${hashMarks}) AND s.import_id IN (${marks})
    ORDER BY s.object_hash, s.import_id, s.id
  `).all(...hashes, ...imports);
  const byHash = new Map();
  for (const source of sourceRows) {
    if (!byHash.has(source.hash)) byHash.set(source.hash, []);
    byHash.get(source.hash).push(source);
  }
  return { files:objects.map(item => ({ ...item, sources:byHash.get(item.hash) || [] })),
    nextAfter:objects.length === limit ? objects.at(-1).hash : null };
}

function details(hash) {
  const object = db.prepare(`
    SELECT o.hash, o.size, o.mime, o.created_at AS createdAt,
           EXISTS (SELECT 1 FROM reviewed_hashes rh WHERE rh.hash = o.hash) AS reviewed,
           COALESCE((SELECT oi.status FROM object_integrity oi WHERE oi.hash = o.hash), 'unknown') AS integrityStatus,
           (SELECT oi.verified_at FROM object_integrity oi WHERE oi.hash = o.hash) AS integrityVerifiedAt
    FROM objects o WHERE o.hash = ? AND o.state = 'active'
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
    serverStored: !['corrupt', 'missing'].includes(object.integrityStatus)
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
    const browse = url.searchParams.get('browse') === '1';
    const first = url.searchParams.get('first') === '1';
    const started = Date.now();
    const version = browse ? `${catalogVersion()}:browse-v1` : catalogVersion();
    // The opening page contains only revision-tracked catalog data, not live
    // protection evaluation. A warm reload can validate it without the joins.
    const etag = browse && first
      ? `"${createHash('sha256').update(`${version}\n${req.url}`).digest('base64url')}"` : null;
    if (etag && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control':'private, no-cache', 'server-timing':`catalog_revision;dur=${Date.now() - started}` }).end();
      return true;
    }
    const page = catalogPage(url);
    const readMs = Date.now() - started;
    const protectionStarted = Date.now();
    if (!first && browse) {
      for (let offset = 0; offset < page.files.length; offset += 500) {
        await yieldToRequests();
        if (res.destroyed) return true;
        const rows = withProtection(page.files.slice(offset, offset + 500));
        page.files.splice(offset, rows.length, ...rows);
      }
    } else if (!first) page.files = withProtection(page.files);
    if (browse) sendCatalogPage(req, res, first ? { ...page, version } : page, readMs, Date.now() - protectionStarted, etag);
    else json(res, 200, { ...page, version });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/catalog/version') {
    json(res, 200, { version: `${catalogVersion()}${url.searchParams.get('browse') === '1' ? ':browse-v1' : ''}` });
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
    json(res, 200, missingMetadata(url));
    return true;
  }

  const metadataMatch = /^\/api\/media-metadata\/([a-f0-9]{64})$/.exec(url.pathname);
  if (metadataMatch && req.method === 'POST') {
    const hash = metadataMatch[1];
    if (!db.prepare("SELECT 1 FROM objects WHERE hash = ? AND state = 'active'").get(hash)) {
      json(res, 404, { error: 'File not found' });
      return true;
    }
    const body = await readJson(req, 16 * 1024);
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
