import { sourceUpsert } from './db.js';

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
  const existing = db.prepare('SELECT size,state FROM objects WHERE hash=?');
  const activate = db.prepare("UPDATE objects SET state='active',size=?,mime=? WHERE hash=?");
  const unstage = db.prepare('DELETE FROM pending_originals WHERE hash=? AND trashed=0');
  const suppressed = db.prepare(`SELECT 1 FROM ignored_hashes WHERE hash=?
    UNION ALL SELECT 1 FROM protection_trash WHERE object_hash=?
    UNION ALL SELECT 1 FROM source_deletions WHERE object_hash=? LIMIT 1`);
  const object = db.prepare(`INSERT INTO objects(hash,size,mime,state,created_at) VALUES(?,?,?,'active',?)`);
  const integrity = db.prepare(`INSERT INTO object_integrity(hash,status,checked_at,verified_at) VALUES(?,'healthy',?,?)
    ON CONFLICT(hash) DO UPDATE SET status='healthy',checked_at=excluded.checked_at,verified_at=excluded.verified_at,error=NULL`);
  const source = sourceUpsert(db);
  const mode = db.prepare('PRAGMA synchronous');
  // One bounded idle sweep, not one round of random index writes per HTTP group.
  const cache = db.prepare('PRAGMA cache_size');
  return function project(limit=512) {
    const groups = store.pendingGroups(limit);
    if (!groups.length) return 0;
    const previous = mode.get().synchronous;
    const previousCache = cache.get().cache_size;
    const timestamp = new Date().toISOString();
    if (previous < 2) db.exec('PRAGMA synchronous=FULL');
    try {
      db.exec('PRAGMA cache_size=-49152; BEGIN IMMEDIATE');
      const saved = cursor.get();
      if (saved && saved.generation !== generation) throw Error('Wrong pack generation');
      let seq = saved?.seq ?? 0;
      for (const group of groups) {
        if (group.seq <= seq) continue;
        if (group.seq !== seq+1) throw Error('Projection gap');
        for (const {hash,size,mime,path,filename,mtime} of group.sources) {
          if (suppressed.get(hash,hash,hash)) throw Error('Suppressed pack requires reconciliation');
          const row = existing.get(hash);
          if (row?.state === 'deleted') {
            if (!unstage.run(hash).changes) throw Error('Deleted pack requires reconciliation');
            activate.run(size,mime,hash);
            integrity.run(hash,timestamp,timestamp);
          } else if (row && row.size !== size) throw Error('Conflicting pack requires reconciliation');
          else if (!row) {
            object.run(hash,size,mime,timestamp);
            integrity.run(hash,timestamp,timestamp);
          }
          source.run(hash,group.importId,path,filename,mtime ?? null,timestamp);
        }
        seq = group.seq;
      }
      advance.run(generation,seq);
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
