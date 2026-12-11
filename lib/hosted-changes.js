import { randomUUID } from 'node:crypto';
import { db } from './server-context.js';

// Only production library workers need this journal. Keep it in the same SQLite
// transaction as the catalog edit, including writes made by Cloud backup.
export function openHostedChanges() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hosted_epoch (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS hosted_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS hosted_trim AFTER INSERT ON hosted_changes WHEN NEW.seq % 1024 = 0 BEGIN
      DELETE FROM hosted_changes WHERE seq <= NEW.seq - 524288;
    END;
  `);
  if (!db.prepare('SELECT id FROM hosted_epoch').get()) db.prepare('INSERT INTO hosted_epoch VALUES(?)').run(randomUUID());
  const fields = {
    objects:['hash','size mime state created_at'],
    pending_originals:['hash','trashed'],
    sources:['object_hash','object_hash import_id original_path filename mtime'],
    media_metadata:['object_hash','captured_at source width height'],
    reviewed_hashes:['hash'],
    tag_members:['object_hash','object_hash tag_id'],
    collection_members:['object_hash','object_hash collection_id'],
    replicas:['object_hash','object_hash'],
    object_integrity:['hash','status'],
    thumbnails:['object_hash','version created_at width height duration'],
    renditions:['original_hash','rendition_hash']
  };
  for (const [table, [key, columns]] of Object.entries(fields)) {
    const log = row => `INSERT INTO hosted_changes(hash) VALUES(${row}.${key});`;
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS hosted_${table}_insert AFTER INSERT ON ${table} BEGIN ${log('NEW')} END;
      CREATE TRIGGER IF NOT EXISTS hosted_${table}_delete AFTER DELETE ON ${table} BEGIN ${log('OLD')} END;
      ${columns ? `CREATE TRIGGER IF NOT EXISTS hosted_${table}_update AFTER UPDATE OF ${columns.split(' ').join(',')} ON ${table}
        WHEN ${columns.split(' ').map(col => `OLD.${col} IS NOT NEW.${col}`).join(' OR ')} BEGIN
          ${log('NEW')}
          INSERT INTO hosted_changes(hash) SELECT OLD.${key} WHERE OLD.${key} IS NOT NEW.${key};
        END;` : ''}
    `);
  }
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS hosted_replica_verification AFTER UPDATE OF verified_at ON replicas
    WHEN (OLD.verified_at IS NULL) != (NEW.verified_at IS NULL) BEGIN
      INSERT INTO hosted_changes(hash) VALUES(NEW.object_hash);
    END;
    CREATE TRIGGER IF NOT EXISTS hosted_imports_insert AFTER INSERT ON imports BEGIN INSERT INTO hosted_changes(hash) VALUES(''); END;
    CREATE TRIGGER IF NOT EXISTS hosted_imports_delete AFTER DELETE ON imports BEGIN INSERT INTO hosted_changes(hash) VALUES(''); END;
    CREATE TRIGGER IF NOT EXISTS hosted_imports_rename AFTER UPDATE OF source_name ON imports WHEN OLD.source_name IS NOT NEW.source_name BEGIN
      INSERT INTO hosted_changes(hash) VALUES('');
      INSERT INTO hosted_changes(hash) SELECT DISTINCT object_hash FROM sources WHERE import_id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS hosted_root_insert AFTER INSERT ON import_roots BEGIN
      INSERT INTO hosted_changes(hash) SELECT DISTINCT object_hash FROM sources WHERE import_id=NEW.import_id;
    END;
    CREATE TRIGGER IF NOT EXISTS hosted_root_update AFTER UPDATE OF root_path ON import_roots WHEN OLD.root_path IS NOT NEW.root_path BEGIN
      INSERT INTO hosted_changes(hash) SELECT DISTINCT object_hash FROM sources WHERE import_id=NEW.import_id;
    END;
    CREATE TRIGGER IF NOT EXISTS hosted_root_delete AFTER DELETE ON import_roots BEGIN
      INSERT INTO hosted_changes(hash) SELECT DISTINCT object_hash FROM sources WHERE import_id=OLD.import_id;
    END;
    CREATE TRIGGER IF NOT EXISTS hosted_sensitive_rename AFTER UPDATE OF name ON tags
    WHEN (OLD.name='sensitive') != (NEW.name='sensitive') BEGIN
      INSERT INTO hosted_changes(hash) SELECT object_hash FROM tag_members WHERE tag_id=NEW.id;
    END;
  `);
  return db.prepare('SELECT id FROM hosted_epoch').get().id;
}
