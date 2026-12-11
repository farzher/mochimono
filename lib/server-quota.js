import { opendir, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, yieldToBrowse } from './server-context.js';
import { syncDirectory } from './durable-file.js';

const limit = Number(process.env.MOCHIMONO_LIBRARY_QUOTA || 0);
const ledgerPath = join(DATA_DIR, 'media-usage.sqlite');
const previewPrefix = `thumbs${sep}`;
const renditionPrefix = `renditions${sep}objects${sep}`;
const kind = path => path.startsWith(previewPrefix) ? 'previewBytes' : path.startsWith(renditionPrefix) ? 'renditionBytes' : 'originalBytes';
const quotaError = () => Object.assign(new Error('Library storage limit reached'), { status:413 });
const unavailable = () => Object.assign(new Error('Library storage accounting is unavailable'), { status:503, code:'QUOTA_INVENTORY' });
let ready, ledger, media, committedSample, failed = false, retryAt = 0, pending = 0;

async function seed(db, insert) {
  let scanned = 0;
  async function scan(dir, thumbnails = false) {
    const entries = await opendir(dir).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!entries) return;
    for await (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await scan(path, thumbnails);
      else if (!entry.isFile()) throw new Error('Unexpected entry in library media storage');
      else if (thumbnails && /^[a-f0-9]{64}\.webp\.tmp-[a-f0-9-]+$/.test(entry.name)) await rm(path);
      else {
        const key = relative(DATA_DIR, path);
        insert.run(key, kind(key), (await stat(path)).size);
        if (++scanned % 192 === 0) await yieldToBrowse();
      }
    }
  }
  db.exec('BEGIN IMMEDIATE');
  await scan(join(DATA_DIR, 'objects'));
  await scan(join(DATA_DIR, 'renditions', 'objects'));
  await scan(join(DATA_DIR, 'thumbs'), true);
  db.exec('INSERT INTO initialized VALUES(1); COMMIT');
}

export async function initializeQuota() {
  if (failed || Date.now() < retryAt) throw unavailable();
  return ready ||= (async () => {
    committedSample = null;
    const db = new DatabaseSync(ledgerPath);
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS initialized (id INTEGER PRIMARY KEY CHECK(id=1));
        CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, kind TEXT NOT NULL, size INTEGER NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS interrupted (path TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS totals (kind TEXT PRIMARY KEY, bytes INTEGER NOT NULL) WITHOUT ROWID;
        INSERT OR IGNORE INTO totals VALUES ('originalBytes',0),('previewBytes',0),('renditionBytes',0);
        CREATE TRIGGER IF NOT EXISTS media_added AFTER INSERT ON files BEGIN
          UPDATE totals SET bytes=bytes+NEW.size WHERE kind=NEW.kind;
        END;
        CREATE TRIGGER IF NOT EXISTS media_replaced AFTER UPDATE OF size ON files BEGIN
          UPDATE totals SET bytes=bytes+NEW.size-OLD.size WHERE kind=NEW.kind;
        END;
        CREATE TRIGGER IF NOT EXISTS media_removed AFTER DELETE ON files BEGIN
          UPDATE totals SET bytes=bytes-OLD.size WHERE kind=OLD.kind;
        END;
      `);
      const insert = db.prepare('INSERT INTO files VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET size=excluded.size');
      const remove = db.prepare('DELETE FROM files WHERE path=?');
      const begin = db.prepare('INSERT INTO interrupted VALUES(?)');
      const clear = db.prepare('DELETE FROM interrupted WHERE path=?');
      const totals = db.prepare('SELECT kind,bytes FROM totals');
      const file = db.prepare('SELECT size FROM files WHERE path=?');
      const finish = (key, size, previous) => {
        db.exec('BEGIN IMMEDIATE');
        try {
          if (size == null) remove.run(key);
          else insert.run(key, kind(key), size);
          clear.run(key);
          db.exec('COMMIT');
          if (media) {
            const delta = (size ?? 0) - previous;
            media[kind(key)] += delta;
            media.storedMediaBytes += delta;
          }
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      };
      if (!db.prepare('SELECT id FROM initialized').get()) {
        const started = Date.now();
        await seed(db, insert);
        console.info(`Library media ledger initialized in ${Date.now() - started} ms`);
      }
      for (const { path } of db.prepare('SELECT path FROM interrupted').all()) {
        finish(path, await recoverSize(join(DATA_DIR, path)));
      }
      // Uncommitted request bodies are never counted as installed media.
      await rm(join(DATA_DIR, 'tmp'), { recursive:true, force:true });
      await rm(join(DATA_DIR, 'renditions', 'tmp'), { recursive:true, force:true });
      const stored = Object.fromEntries(totals.all().map(({ kind, bytes }) => [kind, bytes]));
      media = { ...stored, storedMediaBytes:stored.originalBytes + stored.previewBytes + stored.renditionBytes };
      ledger = { begin, finish, file };
    } catch (error) {
      db.close();
      throw error;
    }
  })().catch(error => {
    console.error('Library storage accounting initialization failed:', error);
    ready = null;
    retryAt = Date.now() + 30_000;
    throw unavailable();
  });
}

async function recoverSize(path) {
  const info = await stat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  await syncDirectory(dirname(path)).catch(error => { if (info || error.code !== 'ENOENT') throw error; });
  return info?.size;
}

// Status reads may sample an existing ledger, but must not seed it or recover
// interrupted installs. Only the write path owns those operations.
export async function sampleCommittedUsage() {
  if (ready || failed) return null;
  try { await stat(ledgerPath); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (ready || failed) return null;
  const db = new DatabaseSync(ledgerPath, { readOnly:true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='initialized'").get() ||
        !db.prepare('SELECT id FROM initialized').get() ||
        db.prepare('SELECT 1 FROM interrupted LIMIT 1').get()) return null;
    const bytes = Object.fromEntries(db.prepare('SELECT kind,bytes FROM totals').all().map(row => [row.kind, row.bytes]));
    const storedMediaBytes = bytes.originalBytes + bytes.previewBytes + bytes.renditionBytes;
    committedSample = { ...bytes, storedMediaBytes, ...(limit ? { quotaFreeBytes:Math.max(0, limit - storedMediaBytes) } : {}) };
  } finally { db.close(); }
}

export function quotaStats() {
  const stats = limit ? { quotaBytes:limit } : {};
  if (!ledger || failed) return { ...stats, ...committedSample, usagePending:Boolean(ready && !failed) };
  return { ...stats, ...media, ...(limit ? { quotaFreeBytes:Math.max(0, limit - media.storedMediaBytes - pending) } : {}) };
}

// Callers serialize changes to the same destination. Persist the intent before
// changing the directory, so a crash only requires statting interrupted paths.
async function changeMedia(path, size, work) {
  if (failed) throw unavailable();
  const key = relative(DATA_DIR, path);
  const previous = ledger.file.get(key)?.size ?? 0;
  ledger.begin.run(key);
  try { await work(); }
  catch (error) {
    try { ledger.finish(key, await recoverSize(path), previous); }
    catch (recoveryError) { failed = true; console.error('Could not reconcile media change:', recoveryError); }
    throw error;
  }
  try { ledger.finish(key, size, previous); }
  catch (error) { failed = true; console.error('Could not record media change:', error); throw unavailable(); }
}

export async function removeMedia(path) {
  await initializeQuota();
  return changeMedia(path, null, async () => {
    await rm(path, { force:true });
    await syncDirectory(dirname(path)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  });
}

export function reserveMedia(input, path) {
  if (!ledger || failed) throw unavailable();
  const header = Buffer.isBuffer(input) ? input.length : input.headers?.['content-length'];
  const length = header === undefined ? null : Number(header);
  if (length !== null && (!Number.isSafeInteger(length) || length < 0)) throw quotaError();
  const oldSize = ledger?.file.get(relative(DATA_DIR, path))?.size ?? 0;
  let reserved = 0;
  let size = 0;
  function reserve(bytes) {
    if (!limit) return;
    const growth = Math.max(0, bytes - oldSize);
    const extra = growth - reserved;
    if (extra <= 0) return;
    if (extra > limit - media.storedMediaBytes - pending) throw quotaError();
    pending += extra;
    reserved = growth;
  }
  if (length !== null) reserve(length);
  return {
    add(bytes) {
      if (length !== null && size + bytes > length) throw quotaError();
      if (length === null) reserve(size + bytes);
      size += bytes;
    },
    install(work) { return changeMedia(path, size, work); },
    release() { pending -= reserved; }
  };
}
