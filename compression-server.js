import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA_DIR, db, json, readJson } from './lib/server-context.js';
import { objectPath, readObject, removeObject, validHash, writeVerifiedObject } from './lib/store.js';

const RENDITION_ROOT = join(DATA_DIR, 'renditions');

db.exec(`
  CREATE TABLE IF NOT EXISTS compression_presets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    media_type TEXT NOT NULL CHECK(media_type IN ('image','video')),
    options_json TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(media_type, name)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS renditions (
    object_id INTEGER PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
    rendition_digest BLOB NOT NULL CHECK(length(rendition_digest)=32),
    rendition_hash TEXT AS (lower(hex(rendition_digest))),
    media_type TEXT NOT NULL CHECK(media_type IN ('image','video')),
    preset_id TEXT,
    preset_name TEXT NOT NULL DEFAULT '',
    options_json TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    source_size INTEGER NOT NULL,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    duration REAL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS renditions_hash ON renditions(rendition_digest);

  CREATE TRIGGER IF NOT EXISTS catalog_renditions_insert AFTER INSERT ON renditions BEGIN
    UPDATE catalog_revision SET revision = revision + 1 WHERE singleton = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS catalog_renditions_delete AFTER DELETE ON renditions BEGIN
    UPDATE catalog_revision SET revision = revision + 1 WHERE singleton = 1;
  END;
  CREATE TRIGGER IF NOT EXISTS catalog_renditions_update AFTER UPDATE OF rendition_digest,preset_name,options_json,mime,size,source_size,width,height,duration ON renditions
  WHEN OLD.rendition_hash IS NOT NEW.rendition_hash OR OLD.preset_name IS NOT NEW.preset_name OR OLD.options_json IS NOT NEW.options_json OR OLD.mime IS NOT NEW.mime OR OLD.size IS NOT NEW.size OR OLD.source_size IS NOT NEW.source_size OR OLD.width IS NOT NEW.width OR OLD.height IS NOT NEW.height OR OLD.duration IS NOT NEW.duration BEGIN
    UPDATE catalog_revision SET revision = revision + 1 WHERE singleton = 1;
  END;
`);

const parse = value => {
  try { return JSON.parse(value || '{}'); } catch { return {}; }
};

function preset(row) {
  if (!row) return null;
  return {
    id:row.id,
    name:row.name,
    mediaType:row.media_type,
    options:parse(row.options_json),
    isDefault:Boolean(row.is_default),
    createdAt:new Date(row.created_at).toISOString(),
    updatedAt:new Date(row.updated_at).toISOString()
  };
}

function rendition(row) {
  if (!row) return null;
  return {
    originalHash:row.original_hash,
    hash:row.rendition_hash,
    mediaType:row.media_type,
    presetId:row.preset_id || '',
    presetName:row.preset_name,
    options:parse(row.options_json),
    mime:row.mime,
    size:Number(row.size) || 0,
    sourceSize:Number(row.source_size) || 0,
    width:Number(row.width) || 0,
    height:Number(row.height) || 0,
    duration:row.duration == null ? null : Number(row.duration),
    createdAt:new Date(row.created_at).toISOString(),
    updatedAt:new Date(row.updated_at).toISOString(),
    url:`/api/renditions/${row.original_hash}/file`
  };
}

const cleanName = value => String(value || '').trim().slice(0, 80);
const cleanMediaType = value => ['image','video'].includes(String(value || '')) ? String(value) : '';

function upsertPreset(body) {
  const mediaType = cleanMediaType(body.mediaType);
  const name = cleanName(body.name);
  if (!mediaType || !name || !body.options || typeof body.options !== 'object') throw Object.assign(new Error('Preset name, type, and settings are required'), { status:400 });
  const stamp = body.updatedAt ? Date.parse(body.updatedAt) : Date.now();
  const existing = db.prepare('SELECT * FROM compression_presets WHERE media_type=? AND name=? COLLATE NOCASE').get(mediaType, name);
  const id = existing?.id || (validHash(String(body.id || '')) ? String(body.id) : String(body.id || '').trim().slice(0, 120)) || crypto.randomUUID();
  if (body.makeDefault === true || body.isDefault === true) db.prepare('UPDATE compression_presets SET is_default=0,updated_at=? WHERE media_type=?').run(stamp, mediaType);
  if (existing) {
    db.prepare('UPDATE compression_presets SET options_json=?,is_default=?,updated_at=? WHERE id=?')
      .run(JSON.stringify(body.options), body.makeDefault === true || body.isDefault === true ? 1 : Number(existing.is_default) || 0, stamp, existing.id);
    return preset(db.prepare('SELECT * FROM compression_presets WHERE id=?').get(existing.id));
  }
  const created = body.createdAt ? Date.parse(body.createdAt) : stamp;
  db.prepare('INSERT INTO compression_presets(id,name,media_type,options_json,is_default,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run(id, name, mediaType, JSON.stringify(body.options), body.makeDefault === true || body.isDefault === true ? 1 : 0, created, stamp);
  return preset(db.prepare('SELECT * FROM compression_presets WHERE id=?').get(id));
}

async function serveRendition(req, res, row) {
  const path = objectPath(RENDITION_ROOT, row.rendition_hash);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || Number(info.size) !== Number(row.size)) return json(res, 404, { error:'Squished version is unavailable' });
  const headers = { 'content-type':row.mime, 'accept-ranges':'bytes', 'cache-control':'private, max-age=3600' };
  const range = String(req.headers.range || '');
  if (!range) {
    res.writeHead(200, { ...headers, 'content-length':info.size });
    if (req.method === 'HEAD') return res.end();
    return readObject(RENDITION_ROOT, row.rendition_hash).pipe(res);
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) { res.writeHead(416, { 'content-range':`bytes */${info.size}` }); return res.end(); }
  let start = match[1] ? Number(match[1]) : 0;
  let end = match[2] ? Number(match[2]) : info.size - 1;
  if (!match[1] && match[2]) { start = Math.max(0, info.size - Number(match[2])); end = info.size - 1; }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= info.size) { res.writeHead(416, { 'content-range':`bytes */${info.size}` }); return res.end(); }
  end = Math.min(end, info.size - 1);
  res.writeHead(206, { ...headers, 'content-range':`bytes ${start}-${end}/${info.size}`, 'content-length':end - start + 1 });
  if (req.method === 'HEAD') return res.end();
  return readObject(RENDITION_ROOT, row.rendition_hash, { start, end }).pipe(res);
}

function knownOriginal(hash) {
  return Boolean(db.prepare("SELECT 1 FROM objects WHERE digest=unhex(?) AND state='active'").get(hash));
}

export async function handleCompressionServer(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/compression/presets') {
    return json(res, 200, { presets:db.prepare('SELECT * FROM compression_presets ORDER BY media_type,is_default DESC,name COLLATE NOCASE').all().map(preset) });
  }

  if (req.method === 'POST' && url.pathname === '/api/compression/presets') {
    try { return json(res, 200, { preset:upsertPreset(await readJson(req, 256 * 1024)) }); }
    catch (error) { return json(res, error.status || 400, { error:error.message }); }
  }

  const defaultPreset = /^\/api\/compression\/presets\/([^/]+)\/default$/.exec(url.pathname);
  if (defaultPreset && req.method === 'POST') {
    const row = db.prepare('SELECT * FROM compression_presets WHERE id=?').get(decodeURIComponent(defaultPreset[1]));
    if (!row) return json(res, 404, { error:'Preset not found' });
    const stamp = Date.now();
    db.prepare('UPDATE compression_presets SET is_default=0,updated_at=? WHERE media_type=?').run(stamp, row.media_type);
    db.prepare('UPDATE compression_presets SET is_default=1,updated_at=? WHERE id=?').run(stamp, row.id);
    return json(res, 200, { ok:true });
  }

  const deletePreset = /^\/api\/compression\/presets\/([^/]+)$/.exec(url.pathname);
  if (deletePreset && req.method === 'DELETE') {
    const id = decodeURIComponent(deletePreset[1]);
    const row = db.prepare('SELECT * FROM compression_presets WHERE id=?').get(id);
    if (!row) return json(res, 404, { error:'Preset not found' });
    if (row.is_default) return json(res, 409, { error:'Choose another default before deleting this preset' });
    db.prepare('DELETE FROM compression_presets WHERE id=?').run(id);
    return json(res, 200, { ok:true });
  }

  if (req.method === 'GET' && url.pathname === '/api/compression/snapshot') {
    return json(res, 200, {
      presets:db.prepare('SELECT * FROM compression_presets ORDER BY media_type,is_default DESC,name COLLATE NOCASE').all().map(preset)
    });
  }

  const upload = /^\/api\/renditions\/([a-f0-9]{64})\/upload\/([a-f0-9]{64})$/.exec(url.pathname);
  if (upload && req.method === 'PUT') {
    const [originalHash, renditionHash] = upload.slice(1);
    if (!knownOriginal(originalHash)) return json(res, 404, { error:'Original object not found' });
    try {
      const stored = await writeVerifiedObject({ root:RENDITION_ROOT, hash:renditionHash, input:req });
      return json(res, 201, { hash:renditionHash, size:stored.size });
    } catch (error) {
      if (!res.destroyed) return json(res, error.status || 400, { error:error.code ? 'Could not store rendition' : error.message });
      return;
    }
  }

  const renditionMatch = /^\/api\/renditions\/([a-f0-9]{64})$/.exec(url.pathname);
  if (renditionMatch && req.method === 'GET') {
    return json(res, 200, { rendition:rendition(db.prepare('SELECT r.*,o.hash AS original_hash FROM renditions r JOIN objects o ON o.id=r.object_id WHERE o.digest=unhex(?)').get(renditionMatch[1])) });
  }

  if (renditionMatch && req.method === 'POST') {
    const originalHash = renditionMatch[1];
    if (!knownOriginal(originalHash)) return json(res, 404, { error:'Original object not found' });
    const body = await readJson(req, 512 * 1024);
    const renditionHash = String(body.hash || '');
    const mediaType = cleanMediaType(body.mediaType);
    if (!validHash(renditionHash) || !mediaType) return json(res, 400, { error:'Valid rendition hash and media type are required' });
    const file = await stat(objectPath(RENDITION_ROOT, renditionHash)).catch(() => null);
    if (!file?.isFile() || (body.size && Number(file.size) !== Number(body.size))) return json(res, 409, { error:'Upload the Squished version before registering it' });
    const old = db.prepare('SELECT rendition_hash FROM renditions WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').get(originalHash);
    const stamp = Date.now();
    db.prepare(`INSERT INTO renditions(object_id,rendition_digest,media_type,preset_id,preset_name,options_json,mime,size,source_size,width,height,duration,created_at,updated_at)
      VALUES((SELECT id FROM objects WHERE digest=unhex(?)),unhex(?),?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(object_id) DO UPDATE SET rendition_digest=excluded.rendition_digest,media_type=excluded.media_type,preset_id=excluded.preset_id,preset_name=excluded.preset_name,options_json=excluded.options_json,mime=excluded.mime,size=excluded.size,source_size=excluded.source_size,width=excluded.width,height=excluded.height,duration=excluded.duration,updated_at=excluded.updated_at`)
      .run(originalHash, renditionHash, mediaType, String(body.presetId || '') || null, cleanName(body.presetName), JSON.stringify(body.options || {}), String(body.mime || 'application/octet-stream').slice(0,200), Number(file.size), Math.max(0, Number(body.sourceSize) || 0), Math.max(0, Number(body.width) || 0), Math.max(0, Number(body.height) || 0), body.duration == null ? null : Math.max(0, Number(body.duration) || 0), stamp, stamp);
    if (old?.rendition_hash && old.rendition_hash !== renditionHash) await removeObject(RENDITION_ROOT, old.rendition_hash).catch(() => {});
    return json(res, 200, { rendition:rendition(db.prepare('SELECT r.*,o.hash AS original_hash FROM renditions r JOIN objects o ON o.id=r.object_id WHERE o.digest=unhex(?)').get(originalHash)) });
  }

  if (renditionMatch && req.method === 'DELETE') {
    const row = db.prepare('SELECT rendition_hash FROM renditions WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').get(renditionMatch[1]);
    db.prepare('DELETE FROM renditions WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(renditionMatch[1]);
    if (row?.rendition_hash) await removeObject(RENDITION_ROOT, row.rendition_hash).catch(() => {});
    return json(res, 200, { ok:true });
  }

  const renditionFile = /^\/api\/renditions\/([a-f0-9]{64})\/file$/.exec(url.pathname);
  if (renditionFile && (req.method === 'GET' || req.method === 'HEAD')) {
    const row = db.prepare('SELECT r.*,o.hash AS original_hash FROM renditions r JOIN objects o ON o.id=r.object_id WHERE o.digest=unhex(?)').get(renditionFile[1]);
    if (!row) return json(res, 404, { error:'Squished version not found' });
    return serveRendition(req, res, row);
  }

  if (req.method === 'POST' && url.pathname === '/api/renditions/check') {
    const body = await readJson(req, 512 * 1024);
    if (!Array.isArray(body.hashes) || body.hashes.length > 2000) return json(res, 400, { error:'hashes must contain at most 2000 items' });
    const hashes = [...new Set(body.hashes.map(String).filter(validHash))];
    if (!hashes.length) return json(res, 200, { renditions:[] });
    const marks = hashes.map(() => 'unhex(?)').join(',');
    const rows = db.prepare(`SELECT r.*,o.hash AS original_hash FROM renditions r JOIN objects o ON o.id=r.object_id WHERE o.digest IN (${marks})`).all(...hashes);
    return json(res, 200, { renditions:rows.map(rendition) });
  }

  return false;
}
