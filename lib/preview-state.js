import { initializeSchema, openFormatted } from './sqlite-format.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR } from './agent-context.js';

mkdirSync(CONFIG_DIR, { recursive:true });
const db = openFormatted(join(CONFIG_DIR, 'previews.sqlite'), 205);
db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=NORMAL;
`);
initializeSchema(db, 205, `
  CREATE TABLE IF NOT EXISTS previews (
    digest BLOB PRIMARY KEY CHECK(length(digest)=32), storage_digest BLOB CHECK(length(storage_digest)=32), width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0, duration REAL,
    retry_at INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT ''
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS thumbnail_attempts (
    digest BLOB PRIMARY KEY CHECK(length(digest)=32), attempts INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS scans (
    root TEXT PRIMARY KEY, indexed_at TEXT NOT NULL, after_path TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS completed_scans (
    root TEXT PRIMARY KEY, indexed_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS uploads (
    digest BLOB PRIMARY KEY CHECK(length(digest)=32), mime TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT ''
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL) STRICT;
  INSERT OR IGNORE INTO meta VALUES(1,1);
  CREATE TRIGGER IF NOT EXISTS preview_insert AFTER INSERT ON previews WHEN NEW.size>0 BEGIN
    UPDATE meta SET revision=revision+1;
  END;
  CREATE TRIGGER IF NOT EXISTS preview_delete AFTER DELETE ON previews WHEN OLD.size>0 BEGIN
    UPDATE meta SET revision=revision+1;
  END;
  CREATE TRIGGER IF NOT EXISTS preview_update AFTER UPDATE ON previews
    WHEN OLD.width IS NOT NEW.width OR OLD.height IS NOT NEW.height OR OLD.size IS NOT NEW.size BEGIN
    UPDATE meta SET revision=revision+1;
  END;
`);
const get = db.prepare('SELECT lower(hex(digest)) AS hash,lower(hex(coalesce(storage_digest,digest))) AS storage_hash,width,height,size,duration,retry_at,error FROM previews WHERE digest=unhex(?)');
const revision = db.prepare('SELECT revision FROM meta WHERE id=1');
const ready = db.prepare(`INSERT INTO previews(digest,storage_digest,width,height,size,duration) VALUES(unhex(?),unhex(?),?,?,?,?)
  ON CONFLICT(digest) DO UPDATE SET storage_digest=excluded.storage_digest,width=excluded.width,height=excluded.height,size=excluded.size,duration=excluded.duration,retry_at=0,error=''
  WHERE previews.storage_digest IS NOT excluded.storage_digest OR previews.width<>excluded.width OR previews.height<>excluded.height OR previews.size<>excluded.size OR previews.duration IS NOT excluded.duration OR previews.retry_at<>0`);
const failed = db.prepare(`INSERT INTO previews(digest,retry_at,error) VALUES(unhex(?),?,?)
  ON CONFLICT(digest) DO UPDATE SET width=0,height=0,size=0,retry_at=excluded.retry_at,error=excluded.error`);
const forget = db.prepare('DELETE FROM previews WHERE digest=unhex(?)');
const attempts = db.prepare('SELECT attempts FROM thumbnail_attempts WHERE digest=unhex(?)');
const saveAttempts = db.prepare('INSERT INTO thumbnail_attempts VALUES(unhex(?),?) ON CONFLICT(digest) DO UPDATE SET attempts=excluded.attempts');
const clearAttempts = db.prepare('DELETE FROM thumbnail_attempts WHERE digest=unhex(?)');
const queueUpload = db.prepare('INSERT INTO uploads(digest,mime) VALUES(unhex(?),?) ON CONFLICT(digest) DO UPDATE SET mime=excluded.mime');
const uploadRetry = db.prepare('SELECT retry_at FROM uploads WHERE digest=unhex(?)');
const finishUpload = db.prepare('DELETE FROM uploads WHERE digest=unhex(?)');
const deferUpload = db.prepare('UPDATE uploads SET retry_at=?,error=? WHERE digest=unhex(?)');
const uploadRows = db.prepare('SELECT lower(hex(digest)) AS hash,mime FROM uploads WHERE retry_at<=? ORDER BY digest LIMIT ?');
const uploadStats = db.prepare("SELECT COUNT(*) AS pending,COALESCE(MAX(error),'') AS error FROM uploads");
const completed = db.prepare('SELECT 1 FROM completed_scans WHERE root=? AND indexed_at=?');
const complete = db.prepare('INSERT OR REPLACE INTO completed_scans VALUES(?,?)');
const invalidate = db.prepare('DELETE FROM completed_scans WHERE root=?');
const scan = db.prepare('SELECT indexed_at AS indexedAt,after_path AS afterPath FROM scans WHERE root=?');
const saveScan = db.prepare(`INSERT INTO scans VALUES(?,?,?) ON CONFLICT(root) DO UPDATE SET indexed_at=excluded.indexed_at,after_path=excluded.after_path`);

export const previewState = {
  get:hash => get.get(hash),
  readyFor(hash, localId) {
    const entry = get.get(hash);
    if (entry?.size) return entry;
    if (!localId || localId === hash) return null;
    const alias = get.get(localId);
    return alias?.size ? alias : null;
  },
  queueUpload:(hash,mime) => queueUpload.run(hash,mime),
  finishUpload:hash => finishUpload.run(hash),
  uploadRetryAt:hash => uploadRetry.get(hash)?.retry_at || 0,
  deferUpload:(hash,until,error) => deferUpload.run(until,String(error || ''),hash),
  uploads:limit => uploadRows.all(Date.now(),limit),
  uploadStats:() => uploadStats.get(),
  revision:() => revision.get().revision,
  attempts:hash => Number(attempts.get(hash)?.attempts) || 0,
  ready(thumb) {
    ready.run(thumb.hash, thumb.storageHash && thumb.storageHash !== thumb.hash ? thumb.storageHash : null, thumb.width, thumb.height, thumb.size, thumb.duration ?? null);
    clearAttempts.run(thumb.hash);
  },
  failed(hash, retryAt, error, count) {
    saveAttempts.run(hash, count);
    failed.run(hash, Number.isFinite(retryAt) ? retryAt : -1, String(error || ''));
  },
  forget(hash) {
    forget.run(hash);
    clearAttempts.run(hash);
  },
  completed:(root,indexedAt) => Boolean(indexedAt && completed.get(root,indexedAt)),
  complete:(root,indexedAt) => complete.run(root,indexedAt),
  invalidate:root => invalidate.run(root),
  scan:root => scan.get(root),
  saveScan:(root,indexedAt,afterPath) => saveScan.run(root,indexedAt,afterPath)
};
