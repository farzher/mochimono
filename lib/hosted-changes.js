import { randomUUID } from 'node:crypto';
import { db } from './server-context.js';

// Keep the digest even after physical deletion. A missing/invisible card is a
// tombstone; a later recreation supersedes it. X'' denotes the import list.
export const changeWindow = 524288;
export const recordChanges = select => `INSERT INTO hosted_changes(digest) ${select}
  ON CONFLICT(digest) DO UPDATE SET seq=excluded.seq;`;

export function openHostedChanges() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hosted_epoch (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS hosted_changes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, digest BLOB NOT NULL UNIQUE CHECK(length(digest) IN (0,32))
    ) STRICT;
  `);
  if (!db.prepare('SELECT id FROM hosted_epoch').get()) db.prepare('INSERT INTO hosted_epoch VALUES(?)').run(randomUUID());
  // AUTOINCREMENT allocates a new sequence on both paths of the upsert.
  // Gaps from superseded changes are not evidence of expiration.
  for (const op of ['INSERT','UPDATE']) db.exec(`
    CREATE TRIGGER IF NOT EXISTS hosted_trim_${op} AFTER ${op} ON hosted_changes WHEN NEW.seq % 1024 = 0 BEGIN
      DELETE FROM hosted_changes WHERE seq <= NEW.seq - ${changeWindow};
    END;
  `);
  const fields = {
    objects:['digest','digest size mime state created_at'],
    pending_originals:['object_id','trashed'],
    source_entries:['object_id','object_id folder_id leaf display_name mtime'],
    media_metadata:['object_id','captured_at source width height'],
    reviewed_hashes:['digest'],
    tag_members:['object_hash','object_hash tag_id'],
    collection_members:['object_id','object_id collection_id'],
    replicas:['object_id','object_id'],
    object_integrity:['object_id','status'],
    thumbnails:['object_id','version created_at width height duration'],
    renditions:['object_id','rendition_digest']
  };
  for (const [table,[key,columns]] of Object.entries(fields)) {
    const log = (row, condition='1') => recordChanges(key === 'object_id'
      ? `SELECT digest FROM objects WHERE id=${row}.object_id AND ${condition}
          AND NOT EXISTS (SELECT 1 FROM catalog_batch b CROSS JOIN hosted_changes c
            WHERE c.digest=objects.digest AND c.seq>b.seq)`
      : `SELECT ${row}.${key} WHERE ${condition}`);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS hosted_${table}_insert AFTER INSERT ON ${table} BEGIN ${log('NEW')} END;
      CREATE TRIGGER IF NOT EXISTS hosted_${table}_delete AFTER DELETE ON ${table} BEGIN ${log('OLD')} END;
      ${columns ? `CREATE TRIGGER IF NOT EXISTS hosted_${table}_update AFTER UPDATE OF ${columns.split(' ').join(',')} ON ${table}
        WHEN ${columns.split(' ').map(col => `OLD.${col} IS NOT NEW.${col}`).join(' OR ')} BEGIN
          ${log('NEW')}
          ${log('OLD',`OLD.${key} IS NOT NEW.${key}`)}
        END;` : ''}
    `);
  }
  const imports = recordChanges("VALUES(X'')");
  const paths = id => recordChanges(`SELECT DISTINCT o.digest FROM sources s JOIN objects o ON o.id=s.object_id WHERE s.import_id=${id}`);
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS hosted_replica_verification AFTER UPDATE OF verified_at ON replicas
    WHEN (OLD.verified_at IS NULL) != (NEW.verified_at IS NULL) BEGIN
      ${recordChanges('SELECT digest FROM objects WHERE id=NEW.object_id')}
    END;
    CREATE TRIGGER IF NOT EXISTS hosted_imports_insert AFTER INSERT ON imports BEGIN ${imports} END;
    CREATE TRIGGER IF NOT EXISTS hosted_imports_delete AFTER DELETE ON imports BEGIN ${imports} END;
    CREATE TRIGGER IF NOT EXISTS hosted_imports_rename AFTER UPDATE OF source_name ON imports WHEN OLD.source_name IS NOT NEW.source_name BEGIN
      ${imports} ${paths('NEW.id')}
    END;
    CREATE TRIGGER IF NOT EXISTS hosted_root_insert AFTER INSERT ON import_roots BEGIN ${paths('NEW.import_id')} END;
    CREATE TRIGGER IF NOT EXISTS hosted_root_update AFTER UPDATE OF root_path ON import_roots WHEN OLD.root_path IS NOT NEW.root_path BEGIN
      ${paths('NEW.import_id')}
    END;
    CREATE TRIGGER IF NOT EXISTS hosted_root_delete AFTER DELETE ON import_roots BEGIN ${paths('OLD.import_id')} END;
    CREATE TRIGGER IF NOT EXISTS hosted_sensitive_rename AFTER UPDATE OF name ON tags
    WHEN (OLD.name='sensitive') != (NEW.name='sensitive') BEGIN
      ${recordChanges('SELECT object_hash FROM tag_members WHERE tag_id=NEW.id')}
    END;
  `);
  return db.prepare('SELECT id FROM hosted_epoch').get().id;
}
