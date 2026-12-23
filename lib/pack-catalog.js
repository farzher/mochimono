import { catalogBatch, sourceUpsert } from './db.js';

// Requires an idle library mutation fence. Project before subsequent source
// edits/deletions; the cursor prevents an ambiguous commit replaying over them.
// Existing suppressed/removed entries are never reactivated by this importer.
export function packProjector(store, db, fault=()=>{}) {
  db.exec(`CREATE TABLE IF NOT EXISTS pack_projection (
    id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL, seq INTEGER NOT NULL
  ) STRICT`);
  const generation = store.stats().generation;
  const cursor = db.prepare('SELECT generation, seq FROM pack_projection');
  const advance = db.prepare(`INSERT INTO pack_projection VALUES(1,?,?)
    ON CONFLICT(id) DO UPDATE SET seq=excluded.seq`);
  const existing = db.prepare(`SELECT o.id,o.size,o.state,
    EXISTS(SELECT 1 FROM protection_trash WHERE object_id=o.id) OR
    EXISTS(SELECT 1 FROM source_deletions WHERE object_id=o.id) AS suppressed
    FROM objects o WHERE o.digest=unhex(?)`);
  const activate = db.prepare("UPDATE objects SET state='active',size=?,mime=? WHERE id=?");
  const unstage = db.prepare('DELETE FROM pending_originals WHERE object_id=? AND trashed=0');
  const ignored = db.prepare('SELECT 1 FROM ignored_hashes WHERE digest=unhex(?)');
  const object = db.prepare(`INSERT INTO objects(digest,size,mime,state,created_at) VALUES(unhex(?),?,?,'active',?)`);
  const integrity = db.prepare(`INSERT INTO object_integrity(object_id,status,checked_at,verified_at) VALUES(?,'healthy',?,?)
    ON CONFLICT(object_id) DO UPDATE SET status='healthy',checked_at=excluded.checked_at,verified_at=excluded.verified_at,error=NULL`);
  const source = sourceUpsert(db);
  const mode = db.prepare('PRAGMA synchronous');
  // One bounded idle sweep, not one round of random index writes per HTTP group.
  const cache = db.prepare('PRAGMA cache_size');
  return function project(limit=512) {
    const groups = store.pendingGroups(limit);
    if (!groups.length) return 0;
    const previous = mode.get().synchronous;
    const previousCache = cache.get().cache_size;
    const timestamp = Date.now();
    if (previous < 2) db.exec('PRAGMA synchronous=FULL');
    try {
      db.exec('PRAGMA cache_size=-49152; BEGIN IMMEDIATE');
      const saved = cursor.get();
      if (saved && saved.generation !== generation) throw Error('Wrong pack generation');
      let seq = saved?.seq ?? 0;
      catalogBatch(db, () => {
        for (const group of groups) {
          if (group.seq <= seq) continue;
          if (group.seq !== seq+1) throw Error('Projection gap');
          for (const {hash,size,mime,path,filename,mtime} of group.sources) {
            const row = existing.get(hash);
            if (row?.suppressed || ignored.get(hash)) throw Error('Suppressed pack requires reconciliation');
            let id = row?.id;
            if (row?.state === 'deleted') {
              if (!unstage.run(id).changes) throw Error('Deleted pack requires reconciliation');
              activate.run(size,mime,id);
              integrity.run(id,timestamp,timestamp);
            } else if (row && row.size !== size) throw Error('Conflicting pack requires reconciliation');
            else if (!row) {
              id = object.run(hash,size,mime,timestamp).lastInsertRowid;
              integrity.run(id,timestamp,timestamp);
            }
            source.run(id,group.importId,path,filename,mtime ?? null,timestamp);
          }
          seq = group.seq;
        }
        advance.run(generation,seq);
      });
      fault('catalog');
      db.exec('COMMIT');
      fault('projected');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.exec(`PRAGMA cache_size=${previousCache}`);
      if (previous < 2) db.exec(`PRAGMA synchronous=${previous}`);
    }
    store.applied(groups.at(-1).seq,groups.length);
    return groups.length;
  };
}
