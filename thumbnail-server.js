import { createWriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { installFile } from './lib/durable-file.js';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DATA_DIR, db, json, readJson, yieldToBrowse } from './lib/server-context.js';
import { catalogRows } from './lib/server-io.js';
import { ensureStorageDirectory, validHash } from './lib/store.js';
import { catalogVisible, originalStored } from './lib/db.js';
import { removeMedia, reserveMedia } from './lib/server-quota.js';

export const THUMB_VERSION = 1;
const MAX_THUMB_BYTES = 5 * 1024 * 1024;
export const PRIORITY_WINDOW_MS = 120_000;
const uploadLocks = new Map();
const previewListeners = new Set();
const demandListeners = new Set();
let onThumbnailDemand;
export function subscribeThumbnailDemand(callback) { onThumbnailDemand = callback; }
const thumbPath = hash => join(DATA_DIR, 'thumbs', hash.slice(0, 2), `${hash}.webp`);
const isDeclarationName = name => /\.d\.(?:mts|cts|ts)$/i.test(String(name || ''));

const pruneRequests = db.prepare(`DELETE FROM thumbnail_requests WHERE object_id IN (
  SELECT object_id FROM thumbnail_requests WHERE requested_at < ? ORDER BY requested_at LIMIT 256)`);
let nextRequestPrune = 0;

function integerHeader(req, name) {
  const value = Number(req.headers[name]);
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

function durationHeader(req) {
  const value = Number(req.headers['x-mochimono-duration']);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

async function writeThumbnail(input, destination) {
  const temp = join(DATA_DIR, 'tmp', `thumb-${randomUUID()}`);
  await Promise.all([ensureStorageDirectory(dirname(destination)), ensureStorageDirectory(dirname(temp))]);
  const reservation = await reserveMedia(input, destination);
  let size = 0;
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      try { reservation.add(chunk.length); }
      catch (error) { return callback(error); }
      size += chunk.length;
      callback(size > MAX_THUMB_BYTES ? Object.assign(new Error('Thumbnail too large'), { status:413 }) : null, chunk);
    }
  });
  try {
    const source = input.headers ? input.iterator({ destroyOnReturn:false }) : input;
    await pipeline(source, limiter, createWriteStream(temp, { flags:'wx' }));
    await reservation.install(() => installFile(temp, destination));
    return size;
  } catch (error) {
    await rm(temp, { force:true }).catch(() => {});
    throw error;
  } finally {
    reservation.release();
  }
}

const thumbnailObject = db.prepare(`SELECT 1 FROM objects WHERE digest=unhex(?) AND ${catalogVisible()}`);
const thumbnailRow = db.prepare('SELECT * FROM thumbnails WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?)) AND version=?');
const forgetThumbnail = db.prepare('DELETE FROM thumbnails WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))');
const thumbnailTag = (hash, revision) => `"${hash}-thumb-${THUMB_VERSION}-${revision}"`;
const thumbnailCache = revision => revision ? 'private, max-age=31536000, immutable' : 'private, no-cache';

// SQLite processes one preview lookup at a time. Keep the waiting requests
// here so a viewport change can discard them before they touch the disk.
// Only serialize metadata, never file opens, streams or replacement uploads.
let previewQueue = Promise.resolve();
function lookupThumbnail(hash, res) {
  const lookup = previewQueue.then(async () => {
    if (res.destroyed) return;
    const [row] = await catalogRows(thumbnailRow, [hash, THUMB_VERSION], 'preview');
    if (row) row.created_at = new Date(row.created_at).toISOString();
    return row;
  });
  previewQueue = lookup.then(() => {}, () => {});
  return lookup;
}

async function serveThumbnail(req, res, hash, url) {
  const started = Date.now();
  const revision = url.searchParams.get('rev');
  if (uploadLocks.has(hash) && req.headers['if-none-match']) {
    // A revalidation of the committed preview doesn't need to open bytes or
    // wait for a replacement upload. Body responses still use the file lock.
    const current = (await lookupThumbnail(hash, res))?.created_at;
    if (res.destroyed) return;
    if (current && (!revision || revision === current) && req.headers['if-none-match'] === thumbnailTag(hash,current)) {
      res.writeHead(304, {etag:thumbnailTag(hash,current), 'cache-control':thumbnailCache(revision), 'server-timing':`thumb_lookup;dur=${Date.now() - started}`});
      return res.end();
    }
  }
  // Re-read the lock after async revalidation. Open a stable byte stream
  // before letting another upload replace the file.
  const previous = uploadLocks.get(hash);
  const pending = (previous || Promise.resolve()).catch(() => {}).then(async () => {
    if (res.destroyed) return null;
    const row = await lookupThumbnail(hash, res);
    if (!row || res.destroyed) return null;
    if (revision && revision !== row.created_at) return null;
    const etag = thumbnailTag(hash,row.created_at);
    const cacheControl = thumbnailCache(revision);
    // A matching private ETag already identifies the bytes the client has.
    if (req.headers['if-none-match'] === etag) return { etag, cacheControl, notModified:true };
    const file = await open(thumbPath(hash), 'r').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      forgetThumbnail.run(hash);
      onThumbnailDemand?.();
      return null;
    });
    return file ? { row, file, etag, cacheControl } : null;
  });
  uploadLocks.set(hash, pending);
  let entry;
  try { entry = await pending; }
  finally { if (uploadLocks.get(hash) === pending) uploadLocks.delete(hash); }
  const lookup = `thumb_lookup;dur=${Date.now() - started}`;
  if (!entry) {
    if (!res.destroyed) {
      res.setHeader('server-timing', lookup);
      res.setHeader('cache-control', 'no-store');
      json(res, 404, { error:'Thumbnail not found' });
    }
    return;
  }

  const { row, file, etag, cacheControl, notModified } = entry;
  try {
    if (res.destroyed) return;
    if (notModified) {
      res.writeHead(304, { etag, 'cache-control':cacheControl, 'server-timing':lookup });
      return res.end();
    }
    res.writeHead(200, {
      'content-type':row.mime,
      'content-length':row.size,
      'cache-control':cacheControl,
      'server-timing':lookup,
      etag,
      'x-mochimono-width':row.width,
      'x-mochimono-height':row.height,
      ...(row.duration == null ? {} : { 'x-mochimono-duration':row.duration })
    });
    if (req.method === 'HEAD') return res.end();
    res.flushHeaders();
    await pipeline(file.createReadStream(), res);
  } finally { await file?.close(); }
}

const mediaExtensions = () => [
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.avif', '.bmp', '.tif', '.tiff',
  '.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.mpg', '.mpeg', '.m2v', '.mts', '.m2ts', '.3gp'
];

// Agent discovery can touch thousands of cold pages. Share the background
// reader, not the preview or backup preflight queues.
const discoveryRows = (sql, ...args) => catalogRows(db.prepare(sql), args, 'mirror');

async function hydrateMissing(objects, imports, extensions) {
  if (!objects.length) return [];
  const hashes = objects.map(object => object.hash);
  const hashMarks = hashes.map(() => 'unhex(?)').join(',');
  const importMarks = imports.map(() => '?').join(',');
  const sourceRows = await discoveryRows(`
    SELECT o.hash, s.import_id AS importId, s.original_path AS originalPath, s.filename, s.mtime
    FROM sources s JOIN objects o ON o.id=s.object_id
    WHERE o.digest IN (${hashMarks}) AND s.import_id IN (${importMarks})
    ORDER BY o.digest, s.import_id, s.id
  `, ...hashes, ...imports);
  const sources = new Map();
  for (const row of sourceRows) {
    if (!sources.has(row.hash)) sources.set(row.hash, []);
    sources.get(row.hash).push({ importId:row.importId, originalPath:row.originalPath, filename:row.filename, mtime:row.mtime });
  }
  const isMediaName = name => !isDeclarationName(name) && extensions.some(extension => String(name || '').toLowerCase().endsWith(extension));
  return objects.map(object => {
    const candidates = sources.get(object.hash) || [];
    const mediaCandidates = candidates.filter(candidate => !isDeclarationName(candidate.filename));
    const first = object.mime.startsWith('image/') || object.mime.startsWith('video/')
      ? mediaCandidates[0]
      : mediaCandidates.find(candidate => isMediaName(candidate.filename)) || mediaCandidates[0];
    return first ? { ...object, ...first, filename:first.filename || object.hash, sources:candidates } : null;
  }).filter(Boolean);
}

async function missingThumbnails(res, url) {
  const imports = [...new Set(String(url.searchParams.get('imports') || '').split(',').map(Number).filter(value => Number.isInteger(value) && value > 0))];
  if (!imports.length) return json(res, 400, { error:'imports is required' });
  if (imports.length > 100) return json(res, 400, { error:'Too many imports' });
  const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 100)));
  const priorityOnly = url.searchParams.get('priority') === '1';
  const after = String(url.searchParams.get('after') || '');
  const importMarks = imports.map(() => '?').join(',');
  const extensions = mediaExtensions();
  const declarationSql = `(lower(s.filename) NOT LIKE '%.d.mts' AND lower(s.filename) NOT LIKE '%.d.cts' AND lower(s.filename) NOT LIKE '%.d.ts')`;
  let objects, nextAfter = null;
  if (priorityOnly) {
    const priorityCutoff = Date.now() - PRIORITY_WINDOW_MS;
    objects = await discoveryRows(`
      SELECT o.hash, o.size, o.mime, strftime('%Y-%m-%dT%H:%M:%fZ', r.requested_at/1000.0, 'unixepoch') AS requestedAt, (${originalStored}) AS serverStored
      FROM thumbnail_requests r
      JOIN objects o ON o.id=r.object_id
      LEFT JOIN thumbnails t ON t.object_id=o.id AND t.version = ?
      WHERE r.requested_at >= ? AND ${catalogVisible('o')} AND t.object_id IS NULL
        AND EXISTS (SELECT 1 FROM sources s WHERE s.object_id=o.id AND s.import_id IN (${importMarks}) AND ${declarationSql})
      ORDER BY r.requested_at DESC, o.digest DESC
      LIMIT ?
    `, THUMB_VERSION, priorityCutoff, ...imports, limit);
  } else {
    const extensionSql = extensions.map(extension => `lower(s.filename) LIKE '%${extension}'`).join(' OR ');
    // Scan visible objects once, not once to find the end and again to
    // find matches. NULL skips a row; 0 is a valid unstored candidate.
    const scan = db.prepare(`SELECT o.hash, o.size, o.mime, NULL AS requestedAt,
      CASE WHEN t.object_id IS NULL AND EXISTS (
        SELECT 1 FROM sources s WHERE s.object_id=o.id AND s.import_id IN (${importMarks})
          AND ${declarationSql} AND (o.mime LIKE 'image/%' OR o.mime LIKE 'video/%' OR ${extensionSql})
      ) THEN (${originalStored}) END AS serverStored
      FROM objects o LEFT JOIN thumbnails t ON t.object_id=o.id AND t.version=?
      WHERE ${catalogVisible('o')} AND o.digest>unhex(?) ORDER BY o.digest LIMIT 32`);
    objects = [];
    const deadline = performance.now() + 750;
    for (let scanned = 0; scanned < 1024; scanned += 32) {
      await yieldToBrowse(res);
      if (res.destroyed) return;
      const rows = await catalogRows(scan, [...imports, THUMB_VERSION, nextAfter ?? after], 'mirror');
      for (const row of rows) {
        if (row.serverStored !== null) objects.push(row);
        if (objects.length >= limit) break;
      }
      if (objects.length >= limit) { nextAfter = objects.at(-1).hash; break; }
      nextAfter = rows.length === 32 ? rows.at(-1).hash : null;
      if (!nextAfter || performance.now() >= deadline) break;
    }
  }
  if (res.destroyed) return;
  const files = await hydrateMissing(objects, imports, extensions);
  if (!res.destroyed) json(res, 200, { version:THUMB_VERSION, files, nextAfter });
}

function cleanHashes(body) {
  if (!Array.isArray(body.hashes) || body.hashes.length > 500) {
    throw Object.assign(new Error('hashes must be an array of at most 500 hashes'), { status:400 });
  }
  return [...new Set(body.hashes.map(String).filter(validHash))];
}

function thumbnailStatuses(hashes, includeSource) {
  if (!hashes.length) return [];
  const marks = hashes.map(() => 'unhex(?)').join(',');
  const query = db.prepare(`
    SELECT o.hash,
           ${includeSource ? `o.size, o.mime,
           CASE WHEN t.object_id IS NULL THEN COALESCE((SELECT MIN(s.filename) FROM sources s WHERE s.object_id=o.id), o.hash) END AS filename,` : ''}
           CASE WHEN t.object_id IS NULL THEN 0 ELSE 1 END AS ready,
           COALESCE(t.width, 0) AS width,
           COALESCE(t.height, 0) AS height,
           t.duration AS duration, strftime('%Y-%m-%dT%H:%M:%fZ', t.created_at/1000.0, 'unixepoch') AS previewRevision, f.retry_at AS retryAt
    FROM objects o
    LEFT JOIN thumbnails t ON t.object_id=o.id AND t.version = ?
    LEFT JOIN thumbnail_backfill_failures f ON f.object_id=o.id
    WHERE ${catalogVisible('o')} AND o.digest IN (${marks})
  `);
  return catalogRows(query, [THUMB_VERSION, ...hashes]);
}

async function checkThumbnails(req, res) {
  const body = await readJson(req, 128 * 1024);
  const hashes = cleanHashes(body);
  const statusOnly = body.statusOnly === true;
  const request = body.request === true;
  const statuses = await thumbnailStatuses(hashes, request || !statusOnly);
  if (res.destroyed) return;
  const thumbnails = [];
  const missing = [];
  const failures = [];
  const demand = [];
  const timestamp = Date.now();
  for (const { hash, ready, width, height, duration, previewRevision, retryAt, size, mime, filename } of statuses) {
    if (ready) {
      thumbnails.push({ hash, width, height, duration, previewRevision });
    } else if (!isDeclarationName(filename)) {
      if (!statusOnly) missing.push({ hash, size, mime, filename });
      // A server decode failure doesn't mean an Agent can't supply the preview.
      if (request) demand.push(hash);
      if (retryAt > timestamp) failures.push({ hash, unavailable:true, retryAfterMs:30_000 });
    }
  }
  if (demand.length) requestThumbnails(demand);
  json(res, 200, { version:THUMB_VERSION, thumbnails, failures, ...(statusOnly ? {} : { missing }) });
}

// Share the browser event stream, not the agent's thumbnail demand feed.
// One invalidation per burst; the browser reads authoritative catalog rows.
let catalogTimer;
export function notifyCatalogChange() {
  if (!previewListeners.size || catalogTimer) return;
  catalogTimer = setTimeout(() => {
    catalogTimer = null;
    for (const send of previewListeners) send('event: catalog\ndata: {}\n\n');
  }, 250);
  catalogTimer.unref();
}

function streamPreviewEvents(res, demandOnly) {
  const listeners = demandOnly ? demandListeners : previewListeners;
  res.writeHead(200, {
    'content-type':'text/event-stream',
    'cache-control':'no-store',
    'x-accel-buffering':'no'
  });
  const send = message => { if (!res.destroyed && !res.write(message)) res.destroy(); };
  const heartbeat = setInterval(() => send(': heartbeat\n\n'), 25_000);
  heartbeat.unref();
  listeners.add(send);
  res.once('close', () => {
    listeners.delete(send);
    clearInterval(heartbeat);
  });
  send(': connected\n\n');
}

function requestThumbnails(hashes) {
  const insert = db.prepare(`
    INSERT INTO thumbnail_requests(object_id, requested_at) VALUES((SELECT id FROM objects WHERE digest=unhex(?)), ?)
    ON CONFLICT(object_id) DO UPDATE SET requested_at = excluded.requested_at
    WHERE thumbnail_requests.requested_at < ?
  `);
  const timestamp = Date.now();
  const refreshBefore = Date.now() - PRIORITY_WINDOW_MS / 2;
  let changed = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const hash of hashes) changed += Number(insert.run(hash, timestamp, refreshBefore).changes);
    if (Date.now() >= nextRequestPrune) {
      pruneRequests.run(Date.now() - 24 * 60 * 60 * 1000);
      nextRequestPrune = Date.now() + 60_000;
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
  // A requested original may have become available since the last demand.
  onThumbnailDemand?.();
  if (changed) for (const send of demandListeners) send('event: demand\ndata: {}\n\n');
}

async function uploadThumbnail(req, res, hash) {
  if (!thumbnailObject.get(hash)) return json(res, 404, { error:'Object not found' });
  const version = Number(req.headers['x-mochimono-thumb-version'] || THUMB_VERSION);
  if (version !== THUMB_VERSION) return json(res, 400, { error:'Unsupported thumbnail version' });
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (mime !== 'image/webp') return json(res, 415, { error:'Thumbnail must be image/webp' });

  if (Number(req.headers['content-length'] || 0) > MAX_THUMB_BYTES) return json(res, 413, { error:'Thumbnail too large' });
  const result = await saveThumbnail(hash, req, {
    width:integerHeader(req, 'x-mochimono-width'), height:integerHeader(req, 'x-mochimono-height'),
    duration:durationHeader(req), sourceMime:String(req.headers['x-mochimono-source-mime'] || '').slice(0, 200)
  });
  if (!result) return json(res, 404, { error:'Object not found' });
  json(res, 201, { ok:true, hash, version:THUMB_VERSION, ...result });
}

export async function saveThumbnail(hash, input, { width, height, duration = null, sourceMime = '', onlyMissing = false }) {
  const previous = uploadLocks.get(hash) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    if (!thumbnailObject.get(hash)) return null;
    const current = thumbnailRow.get(hash, THUMB_VERSION);
    if (onlyMissing && current) return null;
    const createdAt = Math.max(Date.now(), (current?.created_at ?? 0) + 1);
    const revision = new Date(createdAt).toISOString();
    const size = await writeThumbnail(input, thumbPath(hash));
    db.prepare(`
      INSERT INTO thumbnails(object_id, version, mime, size, width, height, duration, created_at)
      VALUES((SELECT id FROM objects WHERE digest=unhex(?)), ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(object_id) DO UPDATE SET
        version=excluded.version, mime=excluded.mime, size=excluded.size,
        width=excluded.width, height=excluded.height, duration=excluded.duration,
        created_at=excluded.created_at
    `).run(hash, THUMB_VERSION, 'image/webp', size, width, height, duration, createdAt);
    db.prepare('DELETE FROM thumbnail_requests WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(hash);
    db.prepare('DELETE FROM thumbnail_backfill_failures WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(hash);
    if (sourceMime && sourceMime !== 'application/octet-stream') db.prepare("UPDATE objects SET mime = ? WHERE digest=unhex(?) AND mime = 'application/octet-stream'").run(sourceMime, hash);
    if (previewListeners.size) {
      const event = `event: preview\ndata: ${JSON.stringify({ hash, width, height, previewRevision:revision })}\n\n`;
      for (const send of previewListeners) send(event);
    }
    return { size, width, height, duration, previewRevision:revision };
  });
  uploadLocks.set(hash, operation);
  try { return await operation; }
  finally {
    if (uploadLocks.get(hash) === operation) uploadLocks.delete(hash);
  }
}

export async function cleanupThumbnail(hash) {
  const previous = uploadLocks.get(hash) || Promise.resolve();
  const pending = previous.catch(() => {}).then(async () => {
    db.prepare('DELETE FROM thumbnails WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(hash);
    db.prepare('DELETE FROM thumbnail_requests WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(hash);
    db.prepare('DELETE FROM thumbnail_backfill_failures WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(hash);
    await removeMedia(thumbPath(hash));
  });
  uploadLocks.set(hash, pending);
  try { await pending; }
  finally { if (uploadLocks.get(hash) === pending) uploadLocks.delete(hash); }
}

export async function handleThumbnails(req, res, url) {
  if (!url.pathname.startsWith('/api/thumbs')) return false;
  if (req.method === 'GET' && url.pathname === '/api/thumbs/events') {
    streamPreviewEvents(res, url.searchParams.get('demand') === '1');
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/thumbs/missing') {
    await missingThumbnails(res, url);
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/thumbs/check') {
    await checkThumbnails(req, res);
    return true;
  }
  const match = /^\/api\/thumbs\/([a-f0-9]{64})$/.exec(url.pathname);
  if (!match || !validHash(match[1])) {
    json(res, 404, { error:'Not found' });
    return true;
  }
  if (req.method === 'GET' || req.method === 'HEAD') await serveThumbnail(req, res, match[1], url);
  else if (req.method === 'PUT') await uploadThumbnail(req, res, match[1]);
  else json(res, 405, { error:'Method not allowed' });
  return true;
}
