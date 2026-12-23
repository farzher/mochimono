
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { api, serverState, settings } from './agent-context.js';
import { openWorkDatabase } from './representation-schema.js';

const db = openWorkDatabase();
const RENDITION_RETRY_MS = 60_000;
const deferredRenditions = new Map();
let running = false;
let timer = null;

const parse = value => {
  try { return JSON.parse(value || '{}'); } catch { return {}; }
};
const stamp = value => {
  const time = new Date(value || 0).getTime();
  return Number.isFinite(time) ? time : 0;
};
const originalMissing = error => /Original object not found/i.test(String(error?.message || error || ''));

async function serverSnapshot() {
  return api('/api/compression/snapshot');
}

async function syncPresets(remote = []) {
  const locals = db.prepare('SELECT * FROM compression_presets').all();
  const localByName = new Map(locals.map(row => [`${row.media_type}\0${String(row.name).toLowerCase()}`, row]));
  const remoteByName = new Map(remote.map(item => [`${item.mediaType}\0${String(item.name).toLowerCase()}`, item]));

  for (const row of locals) {
    const key = `${row.media_type}\0${String(row.name).toLowerCase()}`;
    const other = remoteByName.get(key);
    if (other && stamp(other.updatedAt) >= row.updated_at) continue;
    await api('/api/compression/presets', {
      method:'POST',
      body:{
        id:row.id,
        name:row.name,
        mediaType:row.media_type,
        options:parse(row.options_json),
        isDefault:Boolean(row.is_default),
        createdAt:new Date(row.created_at).toISOString(),
        updatedAt:new Date(row.updated_at).toISOString()
      }
    });
  }

  const upsert = db.prepare(`INSERT INTO compression_presets(id,name,media_type,options_json,is_default,created_at,updated_at) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(media_type,name) DO UPDATE SET options_json=excluded.options_json,is_default=excluded.is_default,updated_at=excluded.updated_at`);
  for (const item of remote) {
    const key = `${item.mediaType}\0${String(item.name).toLowerCase()}`;
    const local = localByName.get(key);
    if (local && local.updated_at > stamp(item.updatedAt)) continue;
    if (item.isDefault) db.prepare('UPDATE compression_presets SET is_default=0 WHERE media_type=?').run(item.mediaType);
    upsert.run(item.id, item.name, item.mediaType, JSON.stringify(item.options || {}), item.isDefault ? 1 : 0, Date.parse(item.createdAt), Date.parse(item.updatedAt));
  }
}

async function syncRenditions() {
  const rows = db.prepare('SELECT * FROM renditions ORDER BY created_at').all();
  const synced = db.prepare('SELECT rendition_hash FROM compression_server_sync WHERE original_digest=unhex(?)');
  const mark = db.prepare(`INSERT INTO compression_server_sync(original_digest,rendition_digest,synced_at) VALUES(unhex(?),unhex(?),?)
    ON CONFLICT(original_digest) DO UPDATE SET rendition_digest=excluded.rendition_digest,synced_at=excluded.synced_at`);

  for (const row of rows) {
    if (synced.get(row.original_hash)?.rendition_hash === row.rendition_hash) {
      deferredRenditions.delete(row.original_hash);
      continue;
    }
    const deferred = deferredRenditions.get(row.original_hash);
    if (deferred?.renditionHash === row.rendition_hash && deferred.retryAt > Date.now()) continue;

    const info = await stat(row.path).catch(() => null);
    if (!info?.isFile() || Number(info.size) !== Number(row.size)) continue;

    try {
      await api(`/api/renditions/${row.original_hash}/upload/${row.rendition_hash}`, {
        method:'PUT',
        headers:{ 'content-length':String(info.size), 'content-type':'application/octet-stream' },
        body:createReadStream(row.path)
      });
      await api(`/api/renditions/${row.original_hash}`, {
        method:'POST',
        body:{
          hash:row.rendition_hash,
          mediaType:row.media_type,
          presetId:row.preset_id || '',
          presetName:row.preset_name || '',
          options:parse(row.options_json),
          mime:row.mime,
          size:Number(row.size),
          sourceSize:Number(row.source_size),
          width:Number(row.width) || 0,
          height:Number(row.height) || 0,
          duration:row.duration == null ? null : Number(row.duration)
        }
      });
      mark.run(row.original_hash, row.rendition_hash, Date.now());
      deferredRenditions.delete(row.original_hash);
    } catch (error) {
      // Local-only files can have a valid Squished rendition even when their
      // Original is not stored in the server catalog. That is an expected
      // state, not a sync failure. Retry occasionally in case the Original is
      // later uploaded, while allowing every other rendition to keep syncing.
      if (originalMissing(error)) {
        deferredRenditions.set(row.original_hash, {
          renditionHash:row.rendition_hash,
          retryAt:Date.now() + RENDITION_RETRY_MS
        });
        continue;
      }
      throw error;
    }
  }
}

async function syncOnce() {
  if (running || !settings.token || !(await serverState()).online) return;
  running = true;
  try {
    const snapshot = await serverSnapshot();
    await syncPresets(snapshot.presets || []);
    await syncRenditions();
  } catch (error) {
    if (!/not connected|offline|fetch failed|ECONNREFUSED/i.test(String(error?.message || ''))) console.warn('Squish metadata sync failed', error.message || error);
  } finally {
    running = false;
  }
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    await syncOnce();
    schedule();
  }, 3000);
  timer.unref?.();
}

export function startCompressionServerSync() {
  syncOnce().finally(schedule);
}

export function syncCompressionServerNow() {
  return syncOnce();
}
