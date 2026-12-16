import { createReadStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import http from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { pipeline } from 'node:stream/promises';
import { backupCatalog, catalogVisible, originalStored, sourceUpsert } from './lib/db.js';
import { batchBytes, batchRoute, decodeOriginals } from './lib/original-batch.js';
import { objectPath, readObject, removeObject, validHash, writeOriginalGroup, writeVerifiedObject } from './lib/store.js';
import { DATA_DIR, TOKEN, db, json, now, readJson, requireAuth, prioritizeBrowseRead } from './lib/server-context.js';
import { handleServerAuth } from './server-auth.js';
import { initializeQuota } from './lib/server-quota.js';
import { storageStats } from './lib/server-stats.js';
import { serveWeb } from './lib/server-web.js';
import { handleThumbnails, cleanupThumbnail, THUMB_VERSION } from './thumbnail-server.js';
import { handleCollections } from './collections-server.js';
import { handleBackupPolicy, getDrive } from './backup-policy-server.js';
import { backedUp } from './protection-server.js';
import { catalogRows, commitUploadCatalog, deferIngestFlush, pendingIngestFlush, publishCatalog } from './lib/server-io.js';
import { handleMetadata } from './metadata-server.js';
import { sourceTimeline } from './web/local-date.js';
import { handleIntegrity } from './integrity-server.js';
import { handleCompressionServer } from './compression-server.js';
import { handleBrowse, warmHostedTimeline } from './browse-server.js';
import { handleSourceScopeServer } from './source-scope-server.js';
import { startServerThumbnailWorker } from './lib/server-thumbnail-worker.js';

const socketPath = process.env.MOCHIMONO_LIBRARY_SOCKET;
const handleFriendSignaling = socketPath ? null : (await import('./friend-signaling-server.js')).handleFriendSignaling;
const PORT = Number(process.env.PORT || 8642);
const HOST = process.env.HOST || '127.0.0.1';
const featureRoutes = [handleThumbnails, handleCollections, handleBackupPolicy, handleSourceScopeServer, handleCompressionServer, handleBrowse, handleMetadata, handleIntegrity];
let exportingCatalog, importReport;
const catalogChanges = db.prepare('SELECT total_changes() AS version');
let activeUploads = 0;
let lastUploadAt = 0;
let lastBackupRequestAt = 0;
let uploadSample;
function recordUpload(bytes, started, timing, committedAt) {
  if (!socketPath) return;
  if (!uploadSample) {
    uploadSample = { count:0, bytes:0, prepare:0, receive:0, install:0, catalog:0, checkpoint:0 };
    setTimeout(() => {
      const sample = uploadSample;
      uploadSample = null;
      console.info(`Original PUTs in 30s: ${sample.count}, ${sample.bytes} bytes; mean ms ` +
        ['prepare','receive','install','catalog','checkpoint'].map(key => `${key}=${Math.round(sample[key] / sample.count)}`).join(' '));
    }, 30_000).unref();
  }
  uploadSample.count++;
  uploadSample.bytes += bytes;
  uploadSample.prepare += timing.readyAt - started;
  uploadSample.receive += timing.verifiedAt - timing.readyAt;
  uploadSample.install += timing.installedAt - timing.verifiedAt;
  uploadSample.catalog += committedAt - timing.installedAt;
  uploadSample.checkpoint += Date.now() - committedAt;
}
const upsertObject = db.prepare(`
  INSERT INTO objects(hash, size, mime, state, created_at) VALUES(?, ?, ?, 'active', ?)
  ON CONFLICT(hash) DO UPDATE SET size = excluded.size, mime = excluded.mime, state = 'active'
`);
const publishedObject = db.prepare(`SELECT 1 FROM objects WHERE hash=? AND ${catalogVisible()}`);
const forgetPending = db.prepare('DELETE FROM pending_originals WHERE hash=?');
const inTrash = db.prepare('SELECT 1 FROM protection_trash WHERE object_hash=?');
const markVerified = db.prepare(`
  INSERT INTO object_integrity(hash, status, checked_at, verified_at, error) VALUES(?, 'healthy', ?, ?, NULL)
  ON CONFLICT(hash) DO UPDATE SET status='healthy', checked_at=excluded.checked_at, verified_at=excluded.verified_at, error=NULL
`);

const batchTarget = db.prepare(`SELECT size FROM objects WHERE hash=? AND ${catalogVisible()}`);
const activateOriginal = db.prepare("UPDATE objects SET state='active' WHERE hash=?");
let batchBusy = false;
async function receiveOriginalGroup(req, res) {
  const size = Number(req.headers['content-length']);
  if (batchBusy || !Number.isSafeInteger(size) || size <= 0 || size > batchBytes) {
    req.resume();
    return batchBusy ? json(res, 503, { error:'Ingest busy' }, { 'retry-after':'2' }) :
      json(res, size > batchBytes ? 413 : 400, { error:'Invalid ingest length' });
  }
  batchBusy = true;
  activeUploads++;
  const started = Date.now();
  try {
    const body = Buffer.alloc(size);
    let at = 0;
    for await (const chunk of req) at += chunk.copy(body, at);
    if (!req.complete || at !== size) return json(res, 400, { error:'Incomplete ingest' });
    const files = decodeOriginals(body);
    const received = Date.now();
    await pendingIngestFlush();
    if (res.destroyed) return;
    const ready = Date.now();
    await initializeQuota();
    const stored = [], removed = [];
    let installed;
    await writeOriginalGroup(files, () => {
      for (const { hash, data } of files) {
        if (batchTarget.get(hash)?.size !== data.length) {
          throw Object.assign(new Error('Catalog changed'), { status:409 });
        }
      }
    }, () => {
      installed = Date.now();
      const timestamp = now();
      // Recheck visibility after all filesystem awaits. As on a single PUT,
      // concurrent trash wins. Only report durable, still-published originals.
      const checkpoint = publishCatalog(() => {
        for (const { hash, data } of files) {
          if (batchTarget.get(hash)?.size === data.length) {
            activateOriginal.run(hash);
            stored.push(hash);
          } else {
            removed.push(hash);
            if (!inTrash.get(hash)) continue;
            db.prepare('UPDATE objects SET size=? WHERE hash=?').run(data.length, hash);
          }
          forgetPending.run(hash);
          markVerified.run(hash, timestamp, timestamp);
        }
      });
      deferIngestFlush(checkpoint);
    });
    console.info(`Original batch: ${stored.length}/${files.length} confirmed, ${size} wire bytes; ms receive=${received-started} wait=${ready-received} install=${installed-ready} catalog=${Date.now()-installed}`);
    return json(res, 201, { stored, removed });
  } catch (error) {
    if (res.destroyed) return;
    if (error.status) return json(res, error.status, { error:error.message, code:error.code });
    if (['ENOSPC','EDQUOT'].includes(error.code)) return json(res, 507, { error:'Server storage is full' });
    throw error;
  } finally {
    batchBusy = false;
    activeUploads--;
    lastUploadAt = Date.now();
  }
}

if (!TOKEN) {
  console.error('MOCHIMONO_TOKEN is required.');
  process.exit(1);
}

function hashSet(sql, hashes) {
  const found=new Set();
  for(let offset=0;offset<hashes.length;offset+=400){
    const batch=hashes.slice(offset,offset+400);
    for(const row of db.prepare(`${sql} (${batch.map(()=>'?').join(',')})`).all(...batch))found.add(row.hash);
  }
  return found;
}

function fileTypeSql(type, alias = 'o') {
  if (!type) return { sql: '1=1', params: [] };
  if (type === 'application') return { sql: `(${alias}.mime LIKE 'application/%' OR ${alias}.mime LIKE 'text/%')`, params: [] };
  if (type === 'other') return {
    sql: `(${alias}.mime NOT LIKE 'image/%' AND ${alias}.mime NOT LIKE 'video/%' AND ${alias}.mime NOT LIKE 'audio/%' AND ${alias}.mime NOT LIKE 'text/%' AND ${alias}.mime NOT LIKE 'application/%')`, params: []
  };
  if (['image', 'video', 'audio', 'text'].includes(type)) return { sql: `${alias}.mime LIKE ?`, params: [`${type}/%`] };
  return { sql: '1=0', params: [] };
}

function reviewSql(review, alias = 'o') {
  if (review === 'unreviewed') return `NOT EXISTS (SELECT 1 FROM reviewed_hashes rh WHERE rh.hash = ${alias}.hash)`;
  if (review === 'reviewed') return `EXISTS (SELECT 1 FROM reviewed_hashes rh WHERE rh.hash = ${alias}.hash)`;
  return '1=1';
}

function fileSortSql(sort) {
  if (sort === 'name') return 'filename COLLATE NOCASE ASC, o.hash';
  if (sort === 'size-desc') return 'o.size DESC, filename COLLATE NOCASE ASC';
  return 'fileDate DESC, o.hash';
}

function cleanRelativePath(value) {
  const parts = String(value || '').replaceAll('\\', '/').split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..')) throw Object.assign(new Error('Invalid folder path'), { status: 400 });
  return parts.join('/');
}

async function serveObject(req, res, hash) {
  const started = Date.now();
  const row = db.prepare("SELECT size, mime FROM objects WHERE hash = ? AND state = 'active'").get(hash);
  if (!row) return json(res, 404, { error: 'Object not found' });
  const integrity = db.prepare('SELECT status FROM object_integrity WHERE hash = ?').get(hash);
  if (integrity && integrity.status !== 'healthy') return json(res, 503, { error: `Object is marked ${integrity.status}; restore or repair it before use` });
  let info;
  try { info = await stat(objectPath(DATA_DIR, hash)); }
  catch { return json(res, 503, { error: 'Object is cataloged but missing from primary storage' }); }

  if (!info.isFile() || info.size !== row.size) return json(res, 503, { error:'Primary object size does not match its catalog' });
  const headers = { 'content-type': row.mime, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600',
    'server-timing':`object_lookup;dur=${Date.now() - started}` };
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { ...headers, 'content-length': info.size });
    if (req.method === 'HEAD') return res.end();
    res.flushHeaders();
    return pipeline(readObject(DATA_DIR, hash), res);
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) {
    res.writeHead(416, { 'content-range': `bytes */${info.size}` });
    return res.end();
  }
  let start = match[1] ? Number(match[1]) : 0;
  let end = match[2] ? Number(match[2]) : info.size - 1;
  if (!match[1] && match[2]) {
    start = Math.max(0, info.size - Number(match[2]));
    end = info.size - 1;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= info.size) {
    res.writeHead(416, { 'content-range': `bytes */${info.size}` });
    return res.end();
  }
  end = Math.min(end, info.size - 1);
  res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${info.size}`, 'content-length': end - start + 1 });
  if (req.method === 'HEAD') return res.end();
  res.flushHeaders();
  await pipeline(readObject(DATA_DIR, hash, { start, end }), res);
}

async function handleCoreApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok: true });

  if (req.method === 'GET' && url.pathname === '/api/stats') return json(res, 200, storageStats(!socketPath));

  if (req.method === 'GET' && url.pathname === '/api/imports') {
    const query = db.prepare(`
      SELECT MIN(i.id) AS id, i.source_name AS sourceName, MIN(i.created_at) AS createdAt,
             COUNT(DISTINCT o.hash) AS files, COALESCE(SUM(o.size), 0) AS referencedBytes
      FROM imports i
      LEFT JOIN sources s ON s.import_id = i.id
      LEFT JOIN objects o ON o.hash = s.object_hash AND o.state = 'active'
      GROUP BY i.source_name
      HAVING COUNT(DISTINCT o.hash) > 0
      ORDER BY MAX(i.id) DESC
      LIMIT 100
    `);
    // Agent retries can arrive while a cold aggregate is still reading.
    // Only share a report if this library hasn't changed since it started.
    const version = catalogChanges.get().version;
    if (importReport?.version !== version) {
      const pending = catalogRows(query, [], 'reports');
      importReport = { version, pending };
    }
    const report = importReport;
    try {
      const imports = await report.pending;
      if (!res.destroyed) json(res, 200, { imports });
    } finally { if (importReport === report) importReport = null; }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/imports') {
    const sourceName = String((await readJson(req)).sourceName || '').trim();
    if (!sourceName) return json(res, 400, { error: 'sourceName is required' });
    const result = db.prepare('INSERT INTO imports(source_name, created_at) VALUES(?, ?)').run(sourceName, now());
    return json(res, 201, { id: Number(result.lastInsertRowid), sourceName });
  }

  const importMatch = /^\/api\/imports\/(\d+)$/.exec(url.pathname);
  if (importMatch && req.method === 'POST') {
    const sourceName = String((await readJson(req)).sourceName || '').trim();
    if (!sourceName) return json(res, 400, { error: 'sourceName is required' });
    const id = Number(importMatch[1]);
    const existing = db.prepare('SELECT source_name FROM imports WHERE id=?').get(id);
    if (!existing) return json(res, 404, { error:'Import not found' });
    if (existing.source_name !== sourceName) db.prepare('UPDATE imports SET source_name=? WHERE id=?').run(sourceName, id);
    return json(res, 200, { ok:true, sourceName });
  }

  if (req.method === 'GET' && url.pathname === '/api/folders') {
    const importId = Number(url.searchParams.get('import'));
    if (!Number.isInteger(importId) || importId < 1) return json(res, 400, { error: 'Valid import is required' });
    const source = db.prepare('SELECT id, source_name AS sourceName, created_at AS createdAt FROM imports WHERE id = ?').get(importId);
    if (!source) return json(res, 404, { error: 'Source not found' });
    const path = cleanRelativePath(url.searchParams.get('path'));
    const prefix = path ? `${path}/` : '';
    const prefixLength = prefix.length;
    if (url.searchParams.get('recursive') === '1') {
      const range = path ? 'AND s.original_path >= ? AND s.original_path < ?' : '';
      const files = db.prepare(`
        SELECT DISTINCT s.object_hash AS hash, s.original_path AS originalPath
        FROM sources s JOIN objects o ON o.hash = s.object_hash
        WHERE s.import_id IN (SELECT id FROM imports WHERE source_name = ?) AND ${catalogVisible('o')} ${range}
      `).all(source.sourceName, ...(path ? [prefix, `${path}0`] : []));
      return json(res, 200, { source, path, folders:[], files });
    }
    const folders = db.prepare(`
      WITH scoped AS (
        SELECT substr(s.original_path, ? + 1) AS rest, o.hash, o.mime, t.object_hash AS thumbnail
        FROM sources s JOIN objects o ON o.hash = s.object_hash
        LEFT JOIN thumbnails t ON t.object_hash = o.hash
        WHERE s.import_id IN (SELECT id FROM imports WHERE source_name = ?) AND ${catalogVisible('o')}
          AND substr(s.original_path, 1, ?) = ?
      )
      SELECT substr(rest, 1, instr(rest, '/') - 1) AS name, COUNT(*) AS files,
             COALESCE(MIN(thumbnail), MIN(CASE WHEN mime LIKE 'image/%' OR mime LIKE 'video/%' THEN hash END)) AS preview
      FROM scoped WHERE instr(rest, '/') > 0
      GROUP BY name ORDER BY lower(name), name
    `).all(prefixLength, source.sourceName, prefixLength, prefix);
    const files = db.prepare(`
      SELECT o.hash, o.size, o.mime, o.created_at AS createdAt,
             MIN(s.filename) AS filename, MIN(s.original_path) AS originalPath, MIN(s.mtime) AS mtime,
             CASE WHEN MIN(COALESCE(ir.root_path, '')) = MAX(COALESCE(ir.root_path, '')) THEN MIN(ir.root_path) END AS rootPath,
             mm.captured_at AS capturedAt, mm.source AS embeddedSource,
             (${originalStored}) AS serverStored, ${backedUp} AS protected, th.created_at AS previewRevision,
             EXISTS (SELECT 1 FROM reviewed_hashes rh WHERE rh.hash = o.hash) AS reviewed,
             (SELECT COUNT(*) FROM replicas r WHERE r.object_hash = o.hash) AS backupCount
      FROM sources s JOIN objects o ON o.hash = s.object_hash
      LEFT JOIN import_roots ir ON ir.import_id = s.import_id
      LEFT JOIN media_metadata mm ON mm.object_hash = o.hash
      LEFT JOIN thumbnails th ON th.object_hash=o.hash AND th.version=${THUMB_VERSION}
      WHERE s.import_id IN (SELECT id FROM imports WHERE source_name = ?) AND ${catalogVisible('o')}
        AND substr(s.original_path, 1, ?) = ?
        AND instr(substr(s.original_path, ? + 1), '/') = 0
      GROUP BY o.hash, s.original_path
      ORDER BY lower(filename), filename
    `).all(source.sourceName, prefixLength, prefix, prefixLength);
    return json(res, 200, { source, path, folders, files:files.map(row => ({ ...row, ...sourceTimeline(row), serverStored:Boolean(row.serverStored), protected:Boolean(row.protected), previewReady:Boolean(row.previewRevision) })) });
  }

  const objectMatch = /^\/api\/objects\/([a-f0-9]{64})$/.exec(url.pathname);
  if (objectMatch && req.method === 'PUT') {
    const hash = objectMatch[1];
    const catalogBackup = req.headers['x-mochimono-catalog-backup'] === '1';
    const removed = () => json(res, 409, { error:'Catalog record was removed' });
    if (catalogBackup && !publishedObject.get(hash)) return removed();
    const started = Date.now();
    const timing = {};
    const uploadId = req.headers['x-mochimono-upload-id'];
    const trace = /^[a-f0-9-]{36}$/.test(uploadId || '');
    activeUploads++;
    try {
      if (pendingIngestFlush()) await pendingIngestFlush();
      const stored = await writeVerifiedObject({ root:DATA_DIR, hash, input:req, timing });
      const mime = String(req.headers['x-mochimono-mime'] || 'application/octet-stream').slice(0, 200);
      const timestamp = now();
      const stillPublished = !catalogBackup || publishedObject.get(hash);
      let checkpoint;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (stillPublished) {
          upsertObject.run(hash, stored.size, mime, timestamp);
          forgetPending.run(hash);
          markVerified.run(hash, timestamp, timestamp);
        } else if (inTrash.get(hash)) {
          // A concurrent move to trash still wins. Undo can now restore verified bytes.
          db.prepare('UPDATE objects SET size=?,mime=? WHERE hash=?').run(stored.size, mime, hash);
          forgetPending.run(hash);
          markVerified.run(hash, timestamp, timestamp);
        }
        checkpoint = commitUploadCatalog();
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
      const committedAt = Date.now();
      await checkpoint;
      if (stillPublished) recordUpload(stored.size, started, timing, committedAt);
      return stillPublished ? json(res, 201, { hash, size: stored.size }) : removed();
    } catch (error) {
      if (res.destroyed) return;
      if (error.code === 'HASH_MISMATCH') {
        console.warn(`Object PUT${trace ? ` ${uploadId}` : ''}: SHA-256 mismatch for ${hash}; rejected`);
        return json(res, error.status, { error:error.message, code:error.code });
      }
      if (error.status) return json(res, error.status, { error:error.message });
      if (error.code === 'ENOSPC' || error.code === 'EDQUOT') return json(res, 507, { error:'Server storage is full' });
      throw error;
    } finally {
      activeUploads--;
      lastUploadAt = Date.now();
      if (trace || lastUploadAt - started >= 5000) {
        const { readyAt, verifiedAt, installedAt } = timing;
        const phases = [
          `prepare ${(readyAt || lastUploadAt) - started} ms`,
          readyAt && `receive/hash/write ${(verifiedAt || lastUploadAt) - readyAt} ms`,
          verifiedAt && `durable install ${(installedAt || lastUploadAt) - verifiedAt} ms`,
          installedAt && `catalog/reply ${lastUploadAt - installedAt} ms`
        ].filter(Boolean).join(', ');
        console.warn(`Object PUT${trace ? ` ${uploadId}` : ''} (${Number(req.headers['content-length']) || 0} bytes): ${phases}${req.complete ? '' : ' (incomplete body)'}`);
      }
    }
  }
  if (objectMatch && (req.method === 'GET' || req.method === 'HEAD')) return serveObject(req, res, objectMatch[1]);

  const reviewMatch = /^\/api\/objects\/([a-f0-9]{64})\/review$/.exec(url.pathname);
  if (reviewMatch && req.method === 'POST') {
    const hash = reviewMatch[1];
    const body = await readJson(req);
    if (!db.prepare("SELECT 1 FROM objects WHERE hash = ? AND state = 'active'").get(hash)) return json(res, 404, { error: 'Object not found' });
    if (body.reviewed === false) db.prepare('DELETE FROM reviewed_hashes WHERE hash = ?').run(hash);
    else db.prepare('INSERT OR REPLACE INTO reviewed_hashes(hash, reviewed_at) VALUES(?, ?)').run(hash, now());
    return json(res, 200, { ok: true, reviewed: body.reviewed !== false });
  }

  const deleteMatch = /^\/api\/objects\/([a-f0-9]{64})\/delete$/.exec(url.pathname);
  if (deleteMatch && req.method === 'POST') {
    const hash = deleteMatch[1];
    const body = await readJson(req);
    if (!db.prepare('SELECT 1 FROM objects WHERE hash = ?').get(hash)) return json(res, 404, { error: 'Object not found' });
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("UPDATE objects SET state = 'deleted' WHERE hash = ?").run(hash);
      forgetPending.run(hash);
      db.prepare('DELETE FROM reviewed_hashes WHERE hash = ?').run(hash);
      db.prepare('DELETE FROM object_integrity WHERE hash = ?').run(hash);
      if (body.ignore === true) db.prepare('INSERT OR IGNORE INTO ignored_hashes(hash, ignored_at) VALUES(?, ?)').run(hash, now());
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    await Promise.all([removeObject(DATA_DIR, hash), cleanupThumbnail(hash)]);
    return json(res, 200, { ok: true, ignored: body.ignore === true });
  }

  if (req.method === 'POST' && url.pathname === '/api/sources') {
    const body = await readJson(req);
    const importId = Number(body.importId);
    if (!Number.isInteger(importId) || !db.prepare('SELECT 1 FROM imports WHERE id = ?').get(importId)) return json(res, 400, { error: 'Valid importId is required' });
    if (!Array.isArray(body.sources) || body.sources.length > 1000) return json(res, 400, { error: 'sources must be an array of at most 1000 records' });
    const hashes = body.sources.map(source => String(source.hash));
    for (const hash of hashes) if (!validHash(hash)) return json(res, 400, { error: `Invalid hash: ${hash}` });
    const active = hashSet("SELECT hash FROM objects WHERE state = 'active' AND hash IN", [...new Set(hashes)]);
    for (const hash of hashes) if (!active.has(hash)) return json(res, 400, { error: `Unknown active object: ${hash}` });
    const insert = sourceUpsert(db);
    try {
      db.exec('BEGIN IMMEDIATE');
      const timestamp = now();
      for (const source of body.sources) insert.run(String(source.hash), importId, String(source.path), String(source.filename), source.mtime ? String(source.mtime) : null, timestamp);
      db.exec('COMMIT');
      return json(res, 200, { ok: true, count: body.sources.length });
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      return json(res, 400, { error: error.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/files') {
    const q = String(url.searchParams.get('q') || '').slice(0, 200);
    const type = String(url.searchParams.get('type') || '');
    const review = String(url.searchParams.get('review') || '');
    const backup = String(url.searchParams.get('backup') || '');
    const sort = String(url.searchParams.get('sort') || 'date-desc');
    const importId = Math.max(0, Number(url.searchParams.get('import') || 0) || 0);
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 100)));
    const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
    const filter = fileTypeSql(type, 'o');
    const like = `%${q}%`;
    const rows = db.prepare(`
      SELECT o.hash, o.size, o.mime, o.created_at AS createdAt,
             COALESCE(MIN(s.filename), o.hash) AS filename,
             COALESCE(MIN(s.original_path), '') AS originalPath,
             COALESCE(mm.captured_at, MIN(s.mtime), o.created_at) AS fileDate,
             COUNT(s.id) AS referencesCount,
             EXISTS (SELECT 1 FROM reviewed_hashes rh WHERE rh.hash = o.hash) AS reviewed,
             (SELECT COUNT(*) FROM replicas r WHERE r.object_hash = o.hash) AS backupCount
      FROM objects o
      LEFT JOIN sources s ON s.object_hash = o.hash
      LEFT JOIN media_metadata mm ON mm.object_hash = o.hash
      WHERE o.state = 'active' AND ${filter.sql} AND ${reviewSql(review, 'o')}
        AND (? != 'missing' OR NOT EXISTS (SELECT 1 FROM replicas rb WHERE rb.object_hash = o.hash))
        AND (? = 0 OR EXISTS (
          SELECT 1 FROM sources si JOIN imports ii ON ii.id = si.import_id
          WHERE si.object_hash = o.hash AND ii.source_name = (SELECT source_name FROM imports WHERE id = ?)
        ))
        AND (? = '' OR EXISTS (
          SELECT 1 FROM sources sx JOIN imports ix ON ix.id = sx.import_id
          WHERE sx.object_hash = o.hash AND (sx.filename LIKE ? OR sx.original_path LIKE ? OR ix.source_name LIKE ?)
        ))
      GROUP BY o.hash
      ORDER BY ${fileSortSql(sort)}
      LIMIT ? OFFSET ?
    `).all(...filter.params, backup, importId, importId, q, like, like, like, limit, offset);
    return json(res, 200, { files: rows, limit, offset, hasMore: rows.length === limit });
  }

  const sourcesMatch = /^\/api\/files\/([a-f0-9]{64})\/sources$/.exec(url.pathname);
  if (sourcesMatch && req.method === 'GET') {
    const rows = db.prepare(`
      SELECT s.original_path AS path, s.filename, s.mtime, i.source_name AS sourceName, i.created_at AS importedAt
      FROM sources s JOIN imports i ON i.id = s.import_id
      WHERE s.object_hash = ? ORDER BY i.created_at DESC, s.original_path
    `).all(sourcesMatch[1]);
    return json(res, 200, { sources: rows });
  }

  const replicasMatch = /^\/api\/drives\/([^/]+)\/replicas$/.exec(url.pathname);
  if (replicasMatch && req.method === 'POST') {
    const id = decodeURIComponent(replicasMatch[1]);
    if (!getDrive(id)) return json(res, 404, { error: 'Backup not registered' });
    const body = await readJson(req);
    if (!Array.isArray(body.replicas) || body.replicas.length > 5000) return json(res, 400, { error: 'replicas must be an array of at most 5000 records' });
    const hashes = [...new Set(body.replicas.map(replica => String(replica.hash)).filter(validHash))];
    const known = hashSet('SELECT hash FROM objects WHERE hash IN', hashes);
    const insert = db.prepare(`
      INSERT INTO replicas(object_hash, drive_id, verified_at) VALUES(?, ?, ?)
      ON CONFLICT(object_hash, drive_id) DO UPDATE SET verified_at = excluded.verified_at
      WHERE replicas.verified_at IS NOT excluded.verified_at
    `);
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const replica of body.replicas) {
        const hash = String(replica.hash);
        if (known.has(hash)) insert.run(hash, id, replica.verifiedAt || null);
      }
      db.prepare('UPDATE drives SET last_seen = ? WHERE id = ?').run(now(), id);
      db.exec('COMMIT');
      return json(res, 200, { ok: true });
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  const removeReplicasMatch = /^\/api\/drives\/([^/]+)\/replicas\/remove$/.exec(url.pathname);
  if (removeReplicasMatch && req.method === 'POST') {
    const id = decodeURIComponent(removeReplicasMatch[1]);
    const body = await readJson(req);
    if (!Array.isArray(body.hashes) || body.hashes.length > 5000) return json(res, 400, { error: 'hashes must be an array of at most 5000 hashes' });
    const remove = db.prepare('DELETE FROM replicas WHERE drive_id = ? AND object_hash = ?');
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const hash of body.hashes) if (validHash(hash)) remove.run(id, hash);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/catalog/export') {
    const tempDir = join(DATA_DIR, 'exports');
    const version = catalogChanges.get().version;
    const temp = join(tempDir, 'catalog.sqlite');
    if (!exportingCatalog || exportingCatalog.version !== version || exportingCatalog.failed) {
      if (exportingCatalog?.readers) return json(res, 429, { error:'A catalog export is already running' }, { 'retry-after':'5' });
      exportingCatalog = {
        version, readers:0, ready:(async () => {
          await mkdir(tempDir, { recursive:true });
          await rm(temp, { force:true });
          await backupCatalog(db, temp);
          return stat(temp);
        })()
      };
    }
    const snapshot = exportingCatalog;
    snapshot.readers++;
    try {
      const info = await snapshot.ready.catch(error => { snapshot.failed = true; throw error; });
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type':'application/vnd.sqlite3', 'content-length':info.size, 'content-disposition':'attachment; filename="catalog.sqlite"' });
      await pipeline(createReadStream(temp), res);
    } finally { snapshot.readers--; }
    return;
  }

  json(res, 404, { error: 'Not found' });
}

const server = http.createServer({ requestTimeout:30 * 60_000 }, async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (!socketPath && await handleFriendSignaling(req, res, url)) return;
    if (!socketPath && await handleServerAuth(req, res, url)) return;
    if (url.pathname.startsWith('/api/')) {
      if (!requireAuth(req, res)) return;
      // Don't dispatch status through the feature routes or wait for disk work.
      if (req.method === 'GET' && (url.pathname === '/api/health' || url.pathname === '/api/stats')) return await handleCoreApi(req, res, url);
      const read = req.method === 'GET' || req.method === 'HEAD';
      if (!read && socketPath) res.once('finish', warmHostedTimeline);
      const thumbnail = read && /^\/api\/thumbs\/[a-f0-9]{64}$/.test(url.pathname);
      if (read && (thumbnail || url.pathname === '/api/browse' || /^\/api\/(?:objects|browse\/file|representations)\/[a-f0-9]{64}(?:\/|$)/.test(url.pathname))) {
        prioritizeBrowseRead(res, thumbnail);
      }
      if (process.env.MOCHIMONO_LIBRARY_ID && req.method === 'PUT' && url.pathname === batchRoute) {
        return await receiveOriginalGroup(req, res);
      }
      // Wait before acquiring a media upload lock; existing previews remain readable.
      if (req.method === 'PUT' && /^\/api\/(?:objects|thumbs|integrity\/repair|renditions\/[a-f0-9]{64}\/upload)\/[a-f0-9]{64}$/.test(url.pathname)) await initializeQuota();
      if (res.destroyed) return;
      if (req.method === 'POST' && ['/api/objects/check', '/api/objects/presence', '/api/sources', '/api/sources/publish'].includes(url.pathname)) lastBackupRequestAt = Date.now();
      if (req.method === 'GET' && url.pathname === '/api/browse/mirror' &&
          (!url.searchParams.has('epoch') || url.searchParams.has('after'))) {
        // A cold mirror can still discover previews during a long backup. Pace
        // its bounded snapshot reads instead of waiting for all originals.
        if (activeUploads || Date.now() - Math.max(lastUploadAt, lastBackupRequestAt) < 3000) {
          res.setHeader('x-mochimono-backup-busy', '1');
        }
      }
      for (const route of featureRoutes) if (await route(req, res, url) || res.headersSent) return;
      return await handleCoreApi(req, res, url);
    }
    if (!socketPath && await serveWeb(req, res, decodeURIComponent(url.pathname))) return;
    json(res, 404, { error: 'Not found' });
  } catch (error) {
    if (error.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
        (error.code === 'ERR_STREAM_UNABLE_TO_PIPE' && res.destroyed)) return;
    if (error.code === 'QUOTA_INVENTORY') {
      if (!res.destroyed) json(res, 503, { error:error.message }, { 'retry-after':'30' });
      return;
    }
    console.error(error);
    if (res.destroyed) return;
    if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : 'Internal server error' });
    else res.destroy();
  }
});

function listening() {
  if (socketPath) {
    const lag = monitorEventLoopDelay({ resolution:100 });
    lag.enable();
    setInterval(() => {
      const max = Math.round(lag.max / 1e6);
      if (max >= 500) console.warn(`Library ${process.env.MOCHIMONO_LIBRARY_ID} event loop stalled for up to ${max} ms`);
      lag.reset();
    }, 5000).unref();
    process.send('ready');
  } else console.log(`Mochimono listening on http://${HOST}:${PORT}`);
  setImmediate(warmHostedTimeline);
  startServerThumbnailWorker(() => activeUploads > 0 || Date.now() - Math.max(lastUploadAt, lastBackupRequestAt) < 2000, initializeQuota);
}
if (socketPath) {
  process.on('disconnect', () => {
    server.close(() => process.exit());
    server.closeAllConnections();
  });
  server.listen(socketPath, listening);
} else server.listen(PORT, HOST, listening);