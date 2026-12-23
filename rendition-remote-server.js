import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { DATA_DIR, db, json } from './lib/server-context.js';
import { objectPath, readObject, removeObject } from './lib/store.js';

const RENDITION_ROOT = join(DATA_DIR, 'renditions');
const parse = value => {
  try { return JSON.parse(value || '{}'); } catch { return {}; }
};

function publicRendition(row) {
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
    remote:true
  };
}

const renditionForHash = hash => db.prepare('SELECT r.*,o.hash AS original_hash FROM renditions r JOIN objects o ON o.id=r.object_id WHERE o.digest=unhex(?)').get(hash);
export const fileRendition = hash => publicRendition(renditionForHash(hash));

async function serve(req, res, row, revision) {
  if (revision && revision !== row.rendition_hash) return json(res, 404, { error:'Squished version changed' });
  const path = objectPath(RENDITION_ROOT, row.rendition_hash);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || Number(info.size) !== Number(row.size)) return json(res, 404, { error:'Squished version is unavailable' });
  const etag = `"${row.rendition_hash}"`;
  const headers = { 'content-type':row.mime, 'accept-ranges':'bytes', etag,
    'cache-control':revision ? 'private, max-age=31536000, immutable' : 'private, no-cache' };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const range = String(req.headers.range || '');
  if (!range) {
    res.writeHead(200, { ...headers, 'content-length':info.size });
    if (req.method === 'HEAD') return res.end();
    return pipeline(readObject(RENDITION_ROOT, row.rendition_hash), res);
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
  return pipeline(readObject(RENDITION_ROOT, row.rendition_hash, { start, end }), res);
}

export async function handleRemoteRenditionServer(req, res, url) {
  const metadata = /^\/api\/representations\/([a-f0-9]{64})\/rendition$/.exec(url.pathname);
  if (metadata && req.method === 'GET') {
    return json(res, 200, { rendition:fileRendition(metadata[1]) });
  }
  if (metadata && req.method === 'DELETE') {
    const row = db.prepare('SELECT rendition_hash FROM renditions WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').get(metadata[1]);
    db.prepare('DELETE FROM renditions WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(metadata[1]);
    if (row?.rendition_hash) await removeObject(RENDITION_ROOT, row.rendition_hash).catch(() => {});
    return json(res, 200, { ok:true });
  }

  const compact = /^\/api\/representations\/([a-f0-9]{64})\/compact$/.exec(url.pathname);
  if (compact && (req.method === 'GET' || req.method === 'HEAD')) {
    const row = renditionForHash(compact[1]);
    if (!row) return json(res, 404, { error:'Squished version not found' });
    await serve(req, res, row, url.searchParams.get('v'));
    return true;
  }

  return false;
}