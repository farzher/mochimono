import { opendir, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { workerData } from 'node:worker_threads';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { syncDirectory } from './durable-file.js';

const DATA_DIR = workerData.dir;
const ledgerPath = join(DATA_DIR, 'media-usage.sqlite');
const previewPrefix = `thumbs${sep}`;
const renditionPrefix = `renditions${sep}objects${sep}`;
const kind = path => path.startsWith(previewPrefix) ? 'previewBytes' : path.startsWith(renditionPrefix) ? 'renditionBytes' : 'originalBytes';
let ledger, media;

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
        if (++scanned % 192 === 0) await yieldToRequests();
      }
    }
  }
  db.exec('BEGIN IMMEDIATE');
  await scan(join(DATA_DIR, 'objects'));
  await scan(join(DATA_DIR, 'renditions', 'objects'));
  await scan(join(DATA_DIR, 'thumbs'), true);
  db.exec('INSERT INTO initialized VALUES(1); COMMIT');
}

export async function initialize() {
    if (ledger) return media;
    const db = new DatabaseSync(ledgerPath);
    try {
      // Hashed paths scatter even adjacent uploads across the files tree.
      // Keep hot leaves on this single hosted writer, not status readers.
      if (process.env.MOCHIMONO_LIBRARY_ID) db.exec('PRAGMA cache_size=-16384');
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
      const commit = entries => {
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const entry of entries) {
            const key = entry.key;
            if (entry.begin) { begin.run(key); continue; }
            if (entry.size == null) remove.run(key);
            else insert.run(key, kind(key), entry.size);
            clear.run(key);
          }
          db.exec('COMMIT');
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK');
          throw error;
        }
      };
      const readTotals = () => {
        const stored = Object.fromEntries(totals.all().map(({ kind, bytes }) => [kind, bytes]));
        return { ...stored, storedMediaBytes:stored.originalBytes + stored.previewBytes + stored.renditionBytes };
      };
      if (!db.prepare('SELECT id FROM initialized').get()) {
        const started = Date.now();
        await seed(db, insert);
        console.info(`Library media ledger initialized in ${Date.now() - started} ms`);
      }
      for (const { path } of db.prepare('SELECT path FROM interrupted').all()) {
        commit([{ key:path, size:await recoverSize(join(DATA_DIR, path)) }]);
      }
      // Uncommitted request bodies are never counted as installed media.
      await rm(join(DATA_DIR, 'tmp'), { recursive:true, force:true });
      await rm(join(DATA_DIR, 'renditions', 'tmp'), { recursive:true, force:true });
      media = readTotals();
      ledger = { commit, readTotals, file };
      return media;
    } catch (error) {
      db.close();
      throw error;
    }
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
export async function sample() {
  if (ledger) return media;
  try { await stat(ledgerPath); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const db = new DatabaseSync(ledgerPath, { readOnly:true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='initialized'").get() ||
        !db.prepare('SELECT id FROM initialized').get() ||
        db.prepare('SELECT 1 FROM interrupted LIMIT 1').get()) return null;
    const bytes = Object.fromEntries(db.prepare('SELECT kind,bytes FROM totals').all().map(row => [row.kind, row.bytes]));
    const storedMediaBytes = bytes.originalBytes + bytes.previewBytes + bytes.renditionBytes;
    return { ...bytes, storedMediaBytes };
  } finally { db.close(); }
}

export function size(path) {
  return ledger.file.get(relative(DATA_DIR, path))?.size ?? 0;
}

export function commit(entries) {
  ledger.commit(entries.map(entry => ({ ...entry, key:relative(DATA_DIR, entry.path) })));
  media = ledger.readTotals();
  return media;
}

export async function reconcile(path) {
  return commit([{ path, size:await recoverSize(path) }]);
}
