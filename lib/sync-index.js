import { mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  const db = new DatabaseSync(path, { timeout:5000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS files (
      root TEXT NOT NULL,
      path TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      id TEXT NOT NULL,
      content_hash TEXT NOT NULL DEFAULT '',
      date_ms INTEGER NOT NULL,
      date_source TEXT NOT NULL,
      date_checked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(root, path)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS files_id ON files(id);
    CREATE INDEX IF NOT EXISTS files_content_hash ON files(content_hash) WHERE content_hash <> '';
    CREATE INDEX IF NOT EXISTS files_mtime ON files(mtime_ms DESC, root);
    CREATE INDEX IF NOT EXISTS files_root_timeline ON files(root, date_ms DESC, path DESC);
    CREATE INDEX IF NOT EXISTS files_timeline ON files(date_ms DESC, root DESC, path DESC);
    CREATE INDEX IF NOT EXISTS files_pending_date ON files(root, path) WHERE date_checked = 0;
    CREATE INDEX IF NOT EXISTS files_pending_content ON files(root, path) WHERE content_hash = '';

    CREATE TABLE IF NOT EXISTS cloud_checks (
      root TEXT NOT NULL,
      path TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      target TEXT NOT NULL,
      hash TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      checked_at INTEGER NOT NULL,
      PRIMARY KEY(root, path)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS source_coverage_checkpoint (
      part TEXT PRIMARY KEY,
      value TEXT NOT NULL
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
    CREATE TRIGGER IF NOT EXISTS files_coverage_update AFTER UPDATE OF size, content_hash ON files
    WHEN OLD.size IS NOT NEW.size OR OLD.content_hash IS NOT NEW.content_hash BEGIN
      UPDATE coverage_meta SET revision = revision + 1 WHERE singleton = 1;
    END;

    CREATE TRIGGER IF NOT EXISTS files_revision_insert AFTER INSERT ON files BEGIN
      UPDATE index_meta SET revision = revision + 1 WHERE singleton = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS files_revision_delete AFTER DELETE ON files BEGIN
      UPDATE index_meta SET revision = revision + 1 WHERE singleton = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS files_revision_update AFTER UPDATE OF size, mtime_ms, id, content_hash, date_ms, date_source ON files
    WHEN OLD.size IS NOT NEW.size OR OLD.mtime_ms IS NOT NEW.mtime_ms OR OLD.id IS NOT NEW.id OR OLD.content_hash IS NOT NEW.content_hash
      OR OLD.date_ms IS NOT NEW.date_ms OR OLD.date_source IS NOT NEW.date_source BEGIN
      UPDATE index_meta SET revision = revision + 1 WHERE singleton = 1;
    END;

    PRAGMA user_version = 1;
    PRAGMA optimize;
  `);
  return db;
}

function coverageCheckpoint(db, transaction) {
  const read = db.prepare('SELECT part, value FROM source_coverage_checkpoint');
  const put = db.prepare('INSERT OR REPLACE INTO source_coverage_checkpoint VALUES(?, ?)');
  const clear = db.prepare('DELETE FROM source_coverage_checkpoint');
  function save(progress, unknown, offset, snapshot) {
    transaction(() => {
      if (snapshot) {
        clear.run();
        put.run('snapshot', JSON.stringify(snapshot));
      }
      put.run('progress', JSON.stringify(progress));
      if (unknown?.length) put.run(`unknown:${offset}`, JSON.stringify(unknown));
    });
  }
  return {
    read() {
      let snapshot, progress;
      const unknown = new Set();
      for (const { part, value } of read.iterate()) {
        const data = JSON.parse(value);
        if (part === 'snapshot') snapshot = data;
        else if (part === 'progress') progress = data;
        else for (const hash of data) unknown.add(hash);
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
  const get = db.prepare(`SELECT ${selectColumns} FROM files WHERE root = ? AND path = ?`);
  const cloudFile = `SELECT f.path,f.size,f.mtime_ms AS mtimeMs,f.id,f.content_hash AS contentHash,
      c.relative_path AS cloudPath,c.checked_at AS cloudCheckedAt
    FROM files f LEFT JOIN cloud_checks c ON c.root=f.root AND c.path=f.path
      AND c.target=? AND c.hash=f.content_hash AND c.mtime_ms=f.mtime_ms
    WHERE f.root=? AND f.path`;
  const getCloudFile = db.prepare(cloudFile + '=?');
  const batchFiles = db.prepare(cloudFile + ' IN (SELECT value FROM json_each(?))');
  const localBatch = db.prepare('SELECT path,size,mtime_ms AS mtimeMs,id,content_hash AS contentHash FROM files WHERE root=? AND path IN (SELECT value FROM json_each(?))');
  const queueChange = db.prepare('INSERT OR REPLACE INTO pending_sync VALUES(?,?,?)');
  const queuePaths = db.prepare('INSERT OR REPLACE INTO pending_sync SELECT ?,value,NULL FROM json_each(?)');
  const deferPaths = db.prepare("INSERT OR IGNORE INTO pending_sync SELECT ?,value,'daily' FROM json_each(?)");
  const pending = db.prepare('SELECT rowid,path,reason FROM pending_sync WHERE root=?');
  const immediate = db.prepare("SELECT rowid,path,reason FROM pending_sync WHERE root=? AND reason IS NOT 'daily'");
  const hasPending = db.prepare("SELECT 1 FROM pending_sync WHERE root=? AND reason IS NOT 'daily' LIMIT 1");
  const clearImmediate = db.prepare("DELETE FROM pending_sync WHERE root=? AND rowid<=? AND reason IS NOT 'daily'");
  // Return one path per immediate child, including directories represented
  // only by their descendants. Don't materialize subtrees in JavaScript.
  const children = db.prepare(`SELECT DISTINCT
    substr(path, 1, length(?) + instr(substr(path, length(?) + 1) || '/', '/') - 1) AS child
    FROM files WHERE root=? AND path>=? AND path<?`);
  const clearPending = db.prepare('DELETE FROM pending_sync WHERE root=? AND rowid<=?');
  const removeJournal = db.prepare('DELETE FROM folder_journal WHERE root=?');
  function clearTracking(root) {
    removeJournal.run(root);
    clearPending.run(root, Number.MAX_SAFE_INTEGER);
  }
  const saveCloudCheck = db.prepare(`INSERT INTO cloud_checks VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(root,path) DO UPDATE SET relative_path=excluded.relative_path,target=excluded.target,
      hash=excluded.hash,mtime_ms=excluded.mtime_ms,checked_at=excluded.checked_at`);
  const removeCloudChecks = db.prepare('DELETE FROM cloud_checks WHERE root=?');
  const pruneCloudChecks = db.prepare(`DELETE FROM cloud_checks WHERE root=? AND NOT EXISTS (
    SELECT 1 FROM files WHERE files.root=cloud_checks.root AND files.path=cloud_checks.path)`);
  const pageAfter = db.prepare(`SELECT ${selectColumns} FROM files WHERE root = ? AND path > ? ORDER BY path LIMIT ?`);
  const mediaPaths = db.prepare('SELECT path FROM files WHERE root=? AND path>? ORDER BY path LIMIT 2000');
  const prefixRows = db.prepare(`SELECT ${selectColumns} FROM files WHERE root = ? AND path >= ? AND path < ? ORDER BY path`);
  const prefixEntry = db.prepare('SELECT 1 AS found FROM files WHERE root = ? AND path >= ? AND path < ? LIMIT 1');
  const sameFile = 'files.size = excluded.size AND files.mtime_ms = excluded.mtime_ms';
  const upsert = db.prepare(`
    INSERT INTO files(root, path, size, mtime_ms, id, content_hash, date_ms, date_source, date_checked)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(root,path) DO UPDATE SET
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      id = excluded.id,
      content_hash = CASE WHEN ${sameFile} AND excluded.content_hash = '' THEN files.content_hash ELSE excluded.content_hash END,
      date_ms = CASE WHEN ${sameFile} THEN files.date_ms ELSE excluded.date_ms END,
      date_source = CASE WHEN ${sameFile} THEN files.date_source ELSE excluded.date_source END,
      date_checked = CASE WHEN ${sameFile} THEN files.date_checked ELSE excluded.date_checked END
    WHERE NOT (${sameFile}) OR files.id IS NOT excluded.id OR (excluded.content_hash <> '' AND files.content_hash IS NOT excluded.content_hash)
  `);
  function save(root, path, size, mtimeMs, id, contentHash, timeline = localDisplayDate(path, mtimeMs, 0, null, filesystemRoot(root)), checked = 0) {
    upsert.run(root, path, size, mtimeMs, id, contentHash, timeline.ms, timeline.source, checked);
  }
  const pendingHashes = db.prepare("SELECT COUNT(*) AS count FROM files WHERE root=? AND content_hash=''");
  const pendingPage = db.prepare(`SELECT ${selectColumns} FROM files WHERE root=? AND content_hash='' AND path>? ORDER BY path LIMIT ?`);
  const readHash = db.prepare("UPDATE files SET content_hash=? WHERE root=? AND path=? AND size=? AND mtime_ms=? AND content_hash='' RETURNING id");
  const aliases = db.prepare("SELECT root,path,size,mtime_ms AS mtimeMs,id,content_hash AS hash FROM files WHERE id=? OR (content_hash<>'' AND content_hash=?) LIMIT 32");
  const pendingDates = db.prepare(`
    SELECT ${selectColumns},date_ms AS dateMs,date_source AS dateSource
    FROM files WHERE root = ? AND date_checked = 0 AND path > ? ORDER BY path LIMIT ?
  `);
  const setDate = db.prepare(`
    UPDATE files SET date_ms = ?, date_source = ?, date_checked = 1
    WHERE root = ? AND path = ? AND size = ? AND mtime_ms = ? AND date_checked = 0
    RETURNING id, COALESCE(NULLIF(content_hash,''), id) AS hash, content_hash <> '' AS contentHashReady
  `);
  const setContentHash = db.prepare(`
    UPDATE files SET content_hash = ?
    WHERE root = ? AND path = ? AND size = ? AND mtime_ms = ? AND content_hash <> ?
  `);
  const clearContentHash = db.prepare("UPDATE files SET content_hash='' WHERE root=? AND path=? AND content_hash=? AND content_hash<>''");
  const removeEntry = db.prepare('DELETE FROM files WHERE root = ? AND path = ?');
  const removePrefix = db.prepare('DELETE FROM files WHERE root = ? AND path >= ? AND path < ?');
  const removeRoot = db.prepare('DELETE FROM files WHERE root = ?');
  const revision = db.prepare('SELECT revision FROM index_meta WHERE singleton = 1');
  const coverageRevision = db.prepare('SELECT revision FROM coverage_meta WHERE singleton = 1');
  const bumpIndex = db.prepare('UPDATE index_meta SET revision = revision + 1 WHERE singleton = 1');
  const statistics = db.prepare(`
    SELECT COALESCE(SUM(paths), 0) AS files, COALESCE(SUM(path_bytes), 0) AS bytes,
           COALESCE(SUM(pending), 0) AS pending, COALESCE(SUM(paths - pending), 0) AS ready,
           COUNT(*) AS uniqueFiles, COALESCE(SUM(file_bytes), 0) AS uniqueBytes
    FROM (
      SELECT COUNT(*) AS paths, SUM(size) AS path_bytes, SUM(content_hash = '') AS pending,
             MAX(size) AS file_bytes
      FROM files WHERE root = ?
      GROUP BY COALESCE(NULLIF(content_hash, ''), id)
    )
  `);
  const statisticsCache = new Map();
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
    finishChanges(root, through, deferred, journal) {
      if (!through && !deferred?.length && !journal) return;
      return transaction(() => {
        if (through) (deferred ? clearImmediate : clearPending).run(root, through);
        if (deferred?.length) deferPaths.run(root, JSON.stringify(deferred));
        if (journal) this.saveJournal(root, journal);
      });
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
      save(root,path,Number(size),Math.trunc(Number(mtimeMs)),String(id),String(contentHash || ''));
    },
    saveBrowseMany(root,rows) {
      if (!rows?.length) return 0;
      return transaction(() => {
        for (const row of rows) save(root,row.path,Number(row.size),Math.trunc(Number(row.mtimeMs)),String(row.id || row.hash),String(row.contentHash || ''));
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
      const page = db.prepare('SELECT path FROM files WHERE root = ? AND path > ? ORDER BY path LIMIT 1000');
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
        const { changes } = db.prepare('UPDATE files SET root = ? WHERE root = ?').run(to, from);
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
    saveCloudChecks(root, target, confirmed, at) {
      return transaction(() => {
        for (const record of confirmed) saveCloudCheck.run(root, record.cachePath, record.relative, target, record.hash, record.mtimeMs, at);
        bumpIndex.run();
      });
    },
    pruneCloudChecks(root) { pruneCloudChecks.run(root); },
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
