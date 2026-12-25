import { mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema, openFormatted } from './sqlite-format.js';
import { serialize, deserialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { isMediaFile } from './mime.js';
import { SYNC_INDEX_PATH } from './agent-context.js';
import { localDisplayDate } from '../web/local-date.js';

export const syncIndex = openSyncIndex(SYNC_INDEX_PATH);
export const indexReader = new DatabaseSync(SYNC_INDEX_PATH, { readOnly:true, timeout:5000 });

const filesystemRoot = root => String(root).startsWith('browse:') ? String(root).slice('browse:'.length) : String(root);
const indexedPath = (root, relativePath) => join(filesystemRoot(root), ...String(relativePath || '').replaceAll('\\', '/').split('/').filter(Boolean));

function confirmedAbsent(root, relativePath) {
  try {
    statSync(indexedPath(root, relativePath));
    return false;
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return false;
    // ENOENT for every child of an offline drive is not evidence of deletion.
    try { return statSync(filesystemRoot(root)).isDirectory(); }
    catch { return false; }
  }
}

function openDatabase(path) {
  mkdirSync(dirname(path), { recursive:true });
  const db = openFormatted(path, 203);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = -32768;
    PRAGMA busy_timeout = 5000;

    PRAGMA foreign_keys = ON;
  `);
  initializeSchema(db, 203, `
    CREATE TABLE IF NOT EXISTS roots (
      root_id INTEGER PRIMARY KEY, root TEXT UNIQUE NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS files (
      file_id INTEGER PRIMARY KEY,
      root_id INTEGER NOT NULL REFERENCES roots,
      path TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      local_digest BLOB NOT NULL CHECK(length(local_digest)=32),
      digest BLOB NOT NULL CHECK(length(digest) IN (0,32)),
      id TEXT AS (lower(hex(local_digest))),
      content_hash TEXT AS (lower(hex(digest))),
      date_ms INTEGER NOT NULL,
      date_source TEXT NOT NULL,
      date_checked INTEGER NOT NULL DEFAULT 0,
      UNIQUE(root_id,path)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS files_id ON files(local_digest);
    CREATE INDEX IF NOT EXISTS files_content_hash ON files(digest) WHERE digest <> X'';
    CREATE INDEX IF NOT EXISTS files_root_timeline ON files(root_id,date_ms);
    CREATE INDEX IF NOT EXISTS files_timeline ON files(date_ms);
    CREATE INDEX IF NOT EXISTS files_pending_date ON files(root_id,path) WHERE date_checked=0;
    CREATE INDEX IF NOT EXISTS files_pending_content ON files(root_id,path) WHERE digest=X'';

    CREATE TABLE IF NOT EXISTS cloud_targets (
      target_id INTEGER PRIMARY KEY, target BLOB NOT NULL UNIQUE CHECK(length(target)=32)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS cloud_checks (
      file_id INTEGER PRIMARY KEY REFERENCES files ON DELETE CASCADE,
      target_id INTEGER NOT NULL REFERENCES cloud_targets,
      relative_path TEXT,
      checked_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pending_copies (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL REFERENCES cloud_checks ON DELETE CASCADE,
      destination TEXT NOT NULL,
      UNIQUE(file_id,destination)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS copies_destination ON pending_copies(destination,sequence);
    CREATE TRIGGER IF NOT EXISTS invalidate_check AFTER UPDATE OF size,mtime_ms,digest ON files
    WHEN (OLD.size,OLD.mtime_ms,OLD.digest) IS NOT (NEW.size,NEW.mtime_ms,NEW.digest) BEGIN
      DELETE FROM cloud_checks WHERE file_id=NEW.file_id;
    END;

    CREATE TABLE IF NOT EXISTS source_coverage_checkpoint (
      part TEXT PRIMARY KEY,
      value BLOB NOT NULL,
      digests BLOB
    ) STRICT;

    CREATE TABLE IF NOT EXISTS folder_journal (
      root TEXT PRIMARY KEY, checkpoint TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pending_sync (
      root TEXT NOT NULL, path TEXT NOT NULL, reason TEXT,
      UNIQUE(root, path)
    );
    CREATE INDEX IF NOT EXISTS immediate_sync ON pending_sync(root) WHERE reason IS NOT 'daily';
    CREATE TABLE IF NOT EXISTS root_meta (
      root TEXT PRIMARY KEY,
      indexed_at TEXT NOT NULL DEFAULT ''
    ) STRICT;

    CREATE TABLE IF NOT EXISTS index_meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      revision INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO index_meta(singleton, revision) VALUES(1, 1);

    CREATE TABLE IF NOT EXISTS coverage_meta (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      revision INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO coverage_meta SELECT singleton, revision FROM index_meta;
    CREATE TRIGGER IF NOT EXISTS files_coverage_insert AFTER INSERT ON files BEGIN
      UPDATE coverage_meta SET revision = revision + 1 WHERE singleton = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS files_coverage_delete AFTER DELETE ON files BEGIN
      UPDATE coverage_meta SET revision = revision + 1 WHERE singleton = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS files_coverage_update AFTER UPDATE OF size, digest ON files
    WHEN OLD.size IS NOT NEW.size OR OLD.digest IS NOT NEW.digest BEGIN
      UPDATE coverage_meta SET revision = revision + 1 WHERE singleton = 1;
    END;

    CREATE TRIGGER IF NOT EXISTS files_revision_insert AFTER INSERT ON files BEGIN
      UPDATE index_meta SET revision = revision + 1 WHERE singleton = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS files_revision_delete AFTER DELETE ON files BEGIN
      UPDATE index_meta SET revision = revision + 1 WHERE singleton = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS files_revision_update AFTER UPDATE OF size, mtime_ms, local_digest, digest, date_ms, date_source ON files
    WHEN OLD.size IS NOT NEW.size OR OLD.mtime_ms IS NOT NEW.mtime_ms OR OLD.local_digest IS NOT NEW.local_digest OR OLD.digest IS NOT NEW.digest
      OR OLD.date_ms IS NOT NEW.date_ms OR OLD.date_source IS NOT NEW.date_source BEGIN
      UPDATE index_meta SET revision = revision + 1 WHERE singleton = 1;
    END;

  `);
  db.exec('PRAGMA optimize');
  return db;
}

function coverageCheckpoint(db, transaction) {
  const read = db.prepare('SELECT part, value, digests FROM source_coverage_checkpoint ORDER BY rowid');
  const put = db.prepare('INSERT OR REPLACE INTO source_coverage_checkpoint(part,value) VALUES(?, ?)');
  const clear = db.prepare('DELETE FROM source_coverage_checkpoint');
  // Keep replay order and the original publication baseline, independent of
  // subsequent file edits. Bound temporary serialization buffers by chunk.
  const putPaths = db.prepare('INSERT INTO source_coverage_checkpoint VALUES(?,?,?)');
  function savePaths(rows) {
    for (let i=0; i<rows.length; i+=2048) {
      // Compress repetitive path text, not random SHA-256 bytes.
      const hashes = [];
      const paths = rows.slice(i,i+2048).map(e => {
        if (e.hash) hashes.push(e.hash);
        return [e.rootPath,e.path,Boolean(e.hash),e.size,e.importId];
      });
      putPaths.run('paths:' + i, deflateRawSync(JSON.stringify(paths), { level:1 }), Buffer.from(hashes.join(''),'hex'));
    }
  }
  function save(progress, unknown, offset, snapshot) {
    transaction(() => {
      if (snapshot) {
        clear.run();
        const { byPath, verifiedHashes, ...meta } = snapshot.snapshot;
        put.run('snapshot', serialize({ ...snapshot, snapshot:meta }));
        savePaths(byPath);
        for (let i=0; i<verifiedHashes.length; i+=2048) {
          put.run('verified:' + i, Buffer.from(verifiedHashes.slice(i,i+2048).join(''),'hex'));
        }
      }
      put.run('progress', serialize(progress));
      for (let i=0; i<(unknown?.length || 0); i+=2048) {
        put.run(`unknown:${offset+i}`, Buffer.from(unknown.slice(i,i+2048).join(''),'hex'));
      }
    });
  }
  return {
    read() {
      let snapshot, progress;
      const unknown = new Set();
      for (const { part, value, digests } of read.iterate()) {
        if (part === 'snapshot') {
          snapshot = deserialize(value);
          snapshot.snapshot.byPath = [];
          snapshot.snapshot.verifiedHashes = [];
        } else if (part === 'progress') progress = deserialize(value);
        else if (part.startsWith('paths:')) {
          const bytes = Buffer.from(digests.buffer, digests.byteOffset, digests.byteLength);
          let offset = 0;
          for (const [rootPath,path,hashed,size,importId] of JSON.parse(inflateRawSync(value))) {
            const hash = hashed ? bytes.toString('hex',offset,offset+32) : '';
            if (hashed) offset += 32;
            snapshot.snapshot.byPath.push({ rootPath,path,hash,size,importId });
          }
          if (offset !== bytes.length) throw new Error('Incomplete coverage checkpoint');
        } else {
          const verified = part.startsWith('verified:');
          const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          if (bytes.length % 32) throw new Error('Incomplete coverage checkpoint');
          for (let i=0;i<bytes.length;i+=32) {
            const hash = bytes.toString('hex',i,i+32);
            if (verified) snapshot.snapshot.verifiedHashes.push(hash);
            else unknown.add(hash);
          }
        }
      }
      return snapshot && progress ? { snapshot, progress, unknown } : null;
    },
    replace: (snapshot, progress, unknown) => save(progress, unknown, 0, snapshot),
    advance: (progress, unknown, offset) => save(progress, unknown, offset),
    clear: () => clear.run()
  };
}

export function openSyncIndex(path) {
  const db = openDatabase(path);
  const selectColumns = "path, size, mtime_ms AS mtimeMs, id, content_hash AS contentHash, COALESCE(NULLIF(content_hash,''), id) AS hash";
  const get = db.prepare(`SELECT ${selectColumns} FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path = ?`);
  const cloudFile = `SELECT f.path,f.size,f.mtime_ms AS mtimeMs,f.id,f.content_hash AS contentHash,
      CASE WHEN c.file_id IS NOT NULL THEN coalesce(c.relative_path,f.path) END AS cloudPath,c.checked_at AS cloudCheckedAt
    FROM files f LEFT JOIN cloud_checks c ON c.file_id=f.file_id
      AND c.target_id=(SELECT target_id FROM cloud_targets WHERE target=unhex(?))
    WHERE f.root_id=(SELECT root_id FROM roots WHERE root=?) AND f.path`;
  const getCloudFile = db.prepare(cloudFile + '=?');
  const batchFiles = db.prepare(cloudFile + ' IN (SELECT value FROM json_each(?))');
  const localBatch = db.prepare('SELECT path,size,mtime_ms AS mtimeMs,id,content_hash AS contentHash FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path IN (SELECT value FROM json_each(?))');
  const queueChange = db.prepare('INSERT OR REPLACE INTO pending_sync VALUES(?,?,?)');
  const queuePaths = db.prepare('INSERT OR REPLACE INTO pending_sync SELECT ?,value,NULL FROM json_each(?)');
  const queueUploads = db.prepare("INSERT OR IGNORE INTO pending_sync SELECT ?,value,'upload' FROM json_each(?)");
  const finishUploads = db.prepare("DELETE FROM pending_sync WHERE root=? AND reason='upload' AND path IN (SELECT value FROM json_each(?))");
  const deferPaths = db.prepare("INSERT OR IGNORE INTO pending_sync SELECT ?,value,'daily' FROM json_each(?)");
  const pending = db.prepare('SELECT rowid,path,reason FROM pending_sync WHERE root=?');
  const immediate = db.prepare("SELECT rowid,path,reason FROM pending_sync WHERE root=? AND reason IS NOT 'daily'");
  const hasPending = db.prepare("SELECT 1 FROM pending_sync WHERE root=? AND reason IS NOT 'daily' LIMIT 1");
  const clearImmediate = db.prepare("DELETE FROM pending_sync WHERE root=? AND rowid<=? AND reason IS NOT 'daily'");
  // Return one path per immediate child, including directories represented
  // only by their descendants. Don't materialize subtrees in JavaScript.
  const children = db.prepare(`SELECT DISTINCT
    substr(path, 1, length(?) + instr(substr(path, length(?) + 1) || '/', '/') - 1) AS child
    FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path>=? AND path<?`);
  const clearPending = db.prepare('DELETE FROM pending_sync WHERE root=? AND rowid<=?');
  const removeJournal = db.prepare('DELETE FROM folder_journal WHERE root=?');
  function clearTracking(root) {
    removeJournal.run(root);
    clearPending.run(root, Number.MAX_SAFE_INTEGER);
  }
  const enqueueCopy = db.prepare('INSERT OR IGNORE INTO pending_copies(file_id,destination) VALUES(?,?)');
  const saveTarget = db.prepare('INSERT OR IGNORE INTO cloud_targets(target) VALUES(unhex(?))');
  const saveCloudCheck = db.prepare(`INSERT OR REPLACE INTO cloud_checks
    SELECT file_id,(SELECT target_id FROM cloud_targets WHERE target=unhex(?)),nullif(?,path),?
    FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path=? AND digest=unhex(?) AND mtime_ms=? AND size=?`);
  const removeCloudChecks = db.prepare('DELETE FROM cloud_checks WHERE file_id IN (SELECT file_id FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?))');
  const pageAfter = db.prepare(`SELECT ${selectColumns} FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path > ? ORDER BY path LIMIT ?`);
  const mediaPaths = db.prepare('SELECT path FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path>? ORDER BY path LIMIT 2000');
  const prefixRows = db.prepare(`SELECT ${selectColumns} FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path >= ? AND path < ? ORDER BY path`);
  const prefixEntry = db.prepare('SELECT 1 AS found FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path >= ? AND path < ? LIMIT 1');
  const sameFile = 'files.size = excluded.size AND files.mtime_ms = excluded.mtime_ms';
  const addRoot = db.prepare('INSERT OR IGNORE INTO roots(root) VALUES(?)');
  const findRoot = db.prepare('SELECT root_id FROM roots WHERE root=?');
  function rootId(root) {
    const row = findRoot.get(root);
    return row ? row.root_id : addRoot.run(root).lastInsertRowid;
  }
  const upsert = db.prepare(`
    INSERT INTO files(root_id, path, size, mtime_ms, local_digest, digest, date_ms, date_source, date_checked)
    VALUES(?, ?, ?, ?, unhex(?), unhex(?), ?, ?, ?)
    ON CONFLICT(root_id,path) DO UPDATE SET
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      local_digest = excluded.local_digest,
      digest = CASE WHEN ${sameFile} AND excluded.digest = X'' THEN files.digest ELSE excluded.digest END,
      date_ms = CASE WHEN ${sameFile} THEN files.date_ms ELSE excluded.date_ms END,
      date_source = CASE WHEN ${sameFile} THEN files.date_source ELSE excluded.date_source END,
      date_checked = CASE WHEN ${sameFile} THEN files.date_checked ELSE excluded.date_checked END
    WHERE NOT (${sameFile}) OR files.local_digest IS NOT excluded.local_digest OR (excluded.digest <> X'' AND files.digest IS NOT excluded.digest)
  `);
  function save(root, rootKey, path, size, mtimeMs, id, contentHash) {
    const timeline = localDisplayDate(path, mtimeMs, 0, null, filesystemRoot(root));
    upsert.run(rootKey, path, size, mtimeMs, id, contentHash, timeline.ms, timeline.source, 0);
  }
  const pendingHashes = db.prepare("SELECT COUNT(*) AS count FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND digest=X''");
  const pendingPage = db.prepare(`SELECT ${selectColumns} FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND digest=X'' AND path>? ORDER BY path LIMIT ?`);
  const readHash = db.prepare("UPDATE files SET digest=unhex(?) WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path=? AND size=? AND mtime_ms=? AND digest=X'' RETURNING lower(hex(local_digest)) AS id");
  const aliases = db.prepare("SELECT root,path,size,mtime_ms AS mtimeMs,id,content_hash AS hash FROM files JOIN roots USING(root_id) WHERE local_digest=unhex(?) OR (digest<>X'' AND digest=unhex(?)) LIMIT 32");
  const pendingDates = db.prepare(`
    SELECT ${selectColumns},date_ms AS dateMs,date_source AS dateSource
    FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND date_checked = 0 AND path > ? ORDER BY path LIMIT ?
  `);
  const setDate = db.prepare(`
    UPDATE files SET date_ms = ?, date_source = ?, date_checked = 1
    WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path = ? AND size = ? AND mtime_ms = ? AND date_checked = 0
    RETURNING lower(hex(local_digest)) AS id, lower(hex(coalesce(nullif(digest,X''),local_digest))) AS hash, digest<>X'' AS contentHashReady
  `);
  const setContentHash = db.prepare(`
    UPDATE files SET digest=unhex(?)
    WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path = ? AND size = ? AND mtime_ms = ? AND digest<>unhex(?)
  `);
  const clearContentHash = db.prepare("UPDATE files SET digest=X'' WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path=? AND digest=unhex(?) AND digest<>X''");
  const removeEntry = db.prepare('DELETE FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path = ?');
  const removePrefix = db.prepare('DELETE FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path >= ? AND path < ?');
  const removeRoot = db.prepare('DELETE FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?)');
  const revision = db.prepare('SELECT revision FROM index_meta WHERE singleton = 1');
  const coverageRevision = db.prepare('SELECT revision FROM coverage_meta WHERE singleton = 1');
  const bumpIndex = db.prepare('UPDATE index_meta SET revision = revision + 1 WHERE singleton = 1');
  const statistics = db.prepare(`
    SELECT COALESCE(SUM(paths), 0) AS files, COALESCE(SUM(path_bytes), 0) AS bytes,
           COALESCE(SUM(pending), 0) AS pending, COALESCE(SUM(paths - pending), 0) AS ready,
           COUNT(*) AS uniqueFiles, COALESCE(SUM(file_bytes), 0) AS uniqueBytes
    FROM (
      SELECT COUNT(*) AS paths, SUM(size) AS path_bytes, SUM(digest=X'') AS pending,
             MAX(size) AS file_bytes
      FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?)
      GROUP BY COALESCE(NULLIF(digest, X''), local_digest)
    )
  `);
  const statisticsCache = new Map();
  const copyStats = new Map();
  function rootStatistics(root) {
    const current = coverageRevision.get().revision;
    const cached = statisticsCache.get(root);
    if (cached?.revision === current) return cached.row;
    const row = statistics.get(root);
    statisticsCache.set(root, { revision:current, row });
    return row;
  }
  const loadMeta = db.prepare('SELECT indexed_at AS indexedAt FROM root_meta WHERE root = ?');
  const saveIndexed = db.prepare(`
    INSERT INTO root_meta(root,indexed_at) VALUES(?,?)
    ON CONFLICT(root) DO UPDATE SET indexed_at=excluded.indexed_at
  `);
  const removeMeta = db.prepare('DELETE FROM root_meta WHERE root = ?');
  function transaction(write) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  return {
    checkpoint:coverageCheckpoint(db, transaction),
    getMany(root, paths, target = '') {
      const keys = JSON.stringify(paths);
      const rows = target ? batchFiles.all(target, root, keys) : localBatch.all(root, keys);
      return new Map(rows.map(row => [row.path, row]));
    },
    journal(root) {
      const row = db.prepare('SELECT checkpoint FROM folder_journal WHERE root=?').get(root);
      return row ? JSON.parse(row.checkpoint) : null;
    },
    saveJournal(root, journal) {
      if (!journal) return removeJournal.run(root);
      db.prepare('INSERT OR REPLACE INTO folder_journal VALUES(?,?)').run(root, JSON.stringify(journal.checkpoint));
    },
    queueChange(root, path, reason = null) {
      queueChange.run(root, path, reason);
    },
    queuePaths(root, paths) {
      if (paths.length) queuePaths.run(root, JSON.stringify(paths));
    },
    hasPending(root) {
      return Boolean(hasPending.get(root));
    },
    directChildren(root, prefix) {
      return children.all(prefix, prefix, root, prefix, prefix + '\u{10ffff}').map(row => row.child);
    },
    pendingChanges(root, includeDaily) {
      const paths = new Set();
      let all, through = 0;
      for (const row of (includeDaily ? pending : immediate).iterate(root)) {
        through = Math.max(through, row.rowid);
        if (row.path) paths.add(row.path);
        else all = row.reason;
      }
      return { paths, all, through };
    },
    // Commit replay and its cursor together. Never overwrite a newer watcher
    // event, even when the scanned file has since become a directory.
    finishChanges(root, through, deferred, journal, uploads) {
      if (!through && !deferred?.length && !journal && !uploads) return;
      return transaction(() => {
        if (through) (deferred ? clearImmediate : clearPending).run(root, through);
        if (uploads) {
          queueUploads.run(root, JSON.stringify(uploads));
          this.markIndexed(root);
        }
        if (deferred?.length) deferPaths.run(root, JSON.stringify(deferred));
        if (journal) this.saveJournal(root, journal);
      });
    },
    finishUploads(root, records) {
      // Watcher events replace the upload row with a new, independent change.
      finishUploads.run(root, JSON.stringify(records.map(record => record.relative)));
    },
    get(root, path, target) {
      path = String(path || '');
      return (target ? getCloudFile.get(target, root, path) : get.get(root, path)) || null;
    },
    loadPrefix(root,prefix) {
      const start = String(prefix || '');
      if (!start) return new Map();
      return new Map(prefixRows.all(root,start,`${start}\uffff`).map(row => [row.path,row]));
    },
    hasPrefix(root,prefix) {
      const start = String(prefix || '');
      if (!start) return false;
      return Boolean(prefixEntry.get(root,start,`${start}\uffff`)?.found);
    },
    pendingBrowseHashes(root, afterPath = '', limit = 256) {
      return pendingPage.all(root, afterPath, limit);
    },
    pendingHashCount(root) {
      return pendingHashes.get(root).count;
    },
    commitReadHash(root, path, size, mtimeMs, hash) {
      return readHash.get(hash, root, path, size, Math.trunc(mtimeMs));
    },
    aliases(hash) {
      return aliases.all(hash, hash);
    },
    pageAfter(root,afterPath = '',limit = 256) {
      const safeLimit = Math.max(1,Math.min(1000,Number(limit) || 256));
      return pageAfter.all(root,String(afterPath || ''),safeLimit);
    },
    saveBrowse(root,path,size,mtimeMs,id,contentHash = '') {
      save(root,rootId(root),path,Number(size),Math.trunc(Number(mtimeMs)),String(id),String(contentHash || ''));
    },
    saveBrowseMany(root,rows) {
      if (!rows?.length) return 0;
      return transaction(() => {
        const key = rootId(root);
        for (const row of rows) save(root,key,row.path,Number(row.size),Math.trunc(Number(row.mtimeMs)),String(row.id || row.hash),String(row.contentHash || ''));
        return rows.length;
      });
    },
    pendingDates(root, after, limit) {
      return pendingDates.all(root, after, limit);
    },
    saveDates(root, rows) {
      if (!rows.length) return [];
      return transaction(() => {
        const changed = [];
        for (const { row, timeline } of rows) {
          const current = setDate.get(timeline.ms, timeline.source, root, row.path, row.size, row.mtimeMs);
          if (current && (timeline.ms !== row.dateMs || timeline.source !== row.dateSource)) changed.push({ ...row, ...current, dateMs:timeline.ms, dateSource:timeline.source });
        }
        return changed;
      });
    },
    saveBrowseContentHashes(root, rows) {
      if (!rows.length) return [];
      return transaction(() => {
        const changed = [];
        for (const row of rows) {
          const hash = String(row.contentHash || '');
          if (setContentHash.run(hash, root, row.path, Number(row.size), Math.trunc(row.mtimeMs), hash).changes) changed.push(row);
        }
        return changed;
      });
    },
    clearContentHash(root, path, expected) {
      return clearContentHash.run(root, path, expected).changes > 0;
    },
    markIndexed(root,value = new Date().toISOString()) {
      saveIndexed.run(root,String(value));
    },
    lastIndexed(root) {
      return loadMeta.get(root)?.indexedAt || null;
    },
    forget(root,path) {
      if (!confirmedAbsent(root,path)) return 0;
      return Number(removeEntry.run(root,path).changes) || 0;
    },
    forgetPrefix(root,prefix) {
      const start = String(prefix || '');
      if (!start) return 0;
      const directory = start.replace(/[\\/]+$/, '');
      if (!directory || !confirmedAbsent(root,directory)) return 0;
      return Number(removePrefix.run(root,start,`${start}\uffff`).changes) || 0;
    },
    exclude(root,path) {
      return Number(removeEntry.run(root,path).changes) || 0;
    },
    async prune(root,currentPaths,check,onProgress,isExcluded) {
      const keep = currentPaths instanceof Set ? currentPaths : new Set(currentPaths);
      const page = db.prepare('SELECT path FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path > ? ORDER BY path LIMIT 1000');
      let after = '';
      let removed = 0;
      let checked = 0;
      for (;;) {
        check();
        const rows = page.all(root, after);
        if (!rows.length) break;
        const stale = rows.filter(row => !keep.has(row.path) && (isExcluded(row.path) || confirmedAbsent(root,row.path)));
        if (stale.length) transaction(() => {
          for (const row of stale) removed += removeEntry.run(root, row.path).changes;
        });
        after = rows.at(-1).path;
        checked += rows.length;
        onProgress(checked);
        await new Promise(resolve => setImmediate(resolve));
      }
      return removed;
    },
    moveRoot(from,to) {
      if (from === to) return 0;
      return transaction(() => {
        clearTracking(from);
        clearTracking(to);
        removeRoot.run(to);
        removeMeta.run(to);
        removeCloudChecks.run(from);
        removeCloudChecks.run(to);
        const { changes } = db.prepare('UPDATE files SET root_id=? WHERE root_id=(SELECT root_id FROM roots WHERE root=?)').run(rootId(to), from);
        db.prepare('UPDATE root_meta SET root = ? WHERE root = ?').run(to, from);
        bumpIndex.run();
        db.exec('UPDATE coverage_meta SET revision = revision + 1 WHERE singleton = 1');
        return changes;
      });
    },
    forgetRoot(root) {
      transaction(() => {
        clearTracking(root);
        removeRoot.run(root);
        removeMeta.run(root);
        removeCloudChecks.run(root);
      });
    },
    changeDestinations(root, target, previous, next) {
      const files = 'SELECT file_id FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?)';
      transaction(() => {
        for (const id of previous) if (!next.includes(id)) {
          db.prepare(`DELETE FROM pending_copies WHERE destination=? AND file_id IN (${files})`).run(id,root);
        }
        for (const id of next) if (!previous.includes(id)) {
          db.prepare(`INSERT OR IGNORE INTO pending_copies(file_id,destination) SELECT file_id,? FROM cloud_checks
            WHERE target_id=(SELECT target_id FROM cloud_targets WHERE target=unhex(?)) AND file_id IN (${files})`).run(id,target,root);
        }
        bumpIndex.run();
      });
    },
    retryCopies(root, target, destination, hashes) {
      const result = db.prepare(`INSERT OR IGNORE INTO pending_copies(file_id,destination)
        SELECT f.file_id,? FROM files f JOIN cloud_checks c USING(file_id)
        WHERE f.root_id=(SELECT root_id FROM roots WHERE root=?)
          AND c.target_id=(SELECT target_id FROM cloud_targets WHERE target=unhex(?))
          AND f.digest<>X'' AND f.digest IN (SELECT unhex(value) FROM json_each(?))`)
        .run(destination,root,target,JSON.stringify(hashes));
      if (result.changes) bumpIndex.run();
    },
    destinationCoverage(root, target, destinations) {
      const stamp = this.revision();
      const cached = copyStats.get(root);
      if (cached?.stamp === stamp && cached.target === target && cached.destinations === destinations) return cached.value;
      const rows = db.prepare(`SELECT p.destination, count(DISTINCT f.digest) AS pending
        FROM files f JOIN cloud_checks c USING(file_id) JOIN pending_copies p USING(file_id)
        WHERE f.root_id=(SELECT root_id FROM roots WHERE root=?)
          AND c.target_id=(SELECT target_id FROM cloud_targets WHERE target=unhex(?))
        GROUP BY p.destination`).all(root,target);
      const published = db.prepare(`SELECT count(DISTINCT f.digest) AS total
        FROM files f JOIN cloud_checks c USING(file_id)
        WHERE f.root_id=(SELECT root_id FROM roots WHERE root=?)
        AND c.target_id=(SELECT target_id FROM cloud_targets WHERE target=unhex(?))`).get(root,target).total;
      const total = rootStatistics(root).uniqueFiles;
      const value = Object.fromEntries(destinations.map(id => {
        const pending = rows.find(row => row.destination === id)?.pending || 0;
        return [id,{done:published - pending,total,pending}];
      }));
      copyStats.set(root,{stamp,target,destinations,value});
      return value;
    },
    hasCopies(root) {
      return Boolean(db.prepare(`SELECT 1 FROM pending_copies p JOIN files f USING(file_id)
        WHERE f.root_id=(SELECT root_id FROM roots WHERE root=?) LIMIT 1`).get(root));
    },
    forgetPublication(row) {
      db.prepare(`DELETE FROM cloud_checks WHERE file_id=? AND EXISTS
        (SELECT 1 FROM files WHERE file_id=? AND digest=unhex(?))`).run(row.fileId,row.fileId,row.hash);
      bumpIndex.run();
    },
    copyPage(root, target, destination, after) {
      return db.prepare(`SELECT p.sequence,f.file_id AS fileId,coalesce(c.relative_path,f.path) AS relative,
          f.content_hash AS hash,f.size,f.mtime_ms AS mtimeMs FROM pending_copies p JOIN files f USING(file_id)
          JOIN cloud_checks c USING(file_id)
        WHERE p.destination=? AND p.sequence>? AND f.root_id=(SELECT root_id FROM roots WHERE root=?)
          AND c.target_id=(SELECT target_id FROM cloud_targets WHERE target=unhex(?))
        ORDER BY p.sequence LIMIT 1000`).all(destination,after,root,target);
    },
    finishCopies(destination, rows) {
      if (!rows.length) return;
      // A watcher can replace a file while its old original is in transit.
      const ids = JSON.stringify(rows.map(row => [row.fileId,row.hash,row.sequence]));
      transaction(() => {
        const matched = `SELECT f.file_id FROM json_each(?) j JOIN files f
          ON f.file_id=json_extract(j.value,'$[0]') AND f.digest=unhex(json_extract(j.value,'$[1]'))
          JOIN pending_copies q ON q.file_id=f.file_id AND q.sequence=json_extract(j.value,'$[2]')`;
        if (destination === 'primary') db.prepare(`UPDATE cloud_checks SET checked_at=? WHERE file_id IN (${matched})`).run(Date.now(),ids);
        db.prepare(`DELETE FROM pending_copies WHERE destination=? AND file_id IN (${matched})`).run(destination,ids);
        bumpIndex.run();
      });
    },
    saveCloudChecks(root, target, confirmed, at, drives) {
      return transaction(() => {
        saveTarget.run(target);
        for (const record of confirmed) {
          const checked = at || (record.primaryStored ? Date.now() : 0);
          const saved = saveCloudCheck.run(target, record.relative, checked, root, record.cachePath, record.hash, record.mtimeMs, record.size);
          if (saved.changes) for (const id of drives) {
            if (id !== 'primary' || !checked) enqueueCopy.run(saved.lastInsertRowid,id);
          }
        }
        bumpIndex.run();
      });
    },

    async mediaCount(root) {
      let after = '', count = 0;
      for (;;) {
        const rows = mediaPaths.all(root, after);
        for (const row of rows) if (isMediaFile(row.path)) count++;
        if (rows.length < 2000) return count;
        after = rows.at(-1).path;
        await new Promise(resolve => setImmediate(resolve));
      }
    },
    stats(root, includeHashes = false) {
      const { pending, ready, ...totals } = rootStatistics(root);
      return includeHashes ? { ...totals, pending, ready } : totals;
    },
    revision() {
      return Number(revision.get()?.revision) || 0;
    },
    coverageRevision() {
      return Number(coverageRevision.get()?.revision) || 0;
    },
    close() {
      db.close();
    }
  };
}
