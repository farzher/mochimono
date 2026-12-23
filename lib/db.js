import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { backup } from 'node:sqlite';

import { initializeSchema, openFormatted } from './sqlite-format.js';

// Only used inside an existing synchronous write transaction. Rollback
// discards the batch boundary along with the edits and notifications.
export function catalogBatch(db, write) {
  if (!db.isTransaction) throw new Error('Catalog batch requires a transaction');
  db.exec(`INSERT INTO catalog_batch SELECT revision,
    coalesce((SELECT seq FROM sqlite_sequence WHERE name='hosted_changes'),0)
    FROM catalog_revision`);
  write();
  db.exec('DELETE FROM catalog_batch');
}

export function openCatalog(path, libraryId) {
  mkdirSync(dirname(path), { recursive:true });
  const db = openFormatted(path, 201);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);
  const bump = `UPDATE catalog_revision SET revision = revision + 1
    WHERE singleton = 1 AND revision IS NOT (SELECT revision + 1 FROM catalog_batch);`;
  initializeSchema(db, 201, `
    CREATE TABLE IF NOT EXISTS catalog_identity (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), library_id TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS catalog_batch (revision INTEGER NOT NULL, seq INTEGER NOT NULL) STRICT;

    CREATE TABLE IF NOT EXISTS objects (
      id INTEGER PRIMARY KEY,
      digest BLOB NOT NULL UNIQUE CHECK(length(digest)=32),
      hash TEXT AS (lower(hex(digest))),
      size INTEGER NOT NULL,
      mime TEXT NOT NULL DEFAULT 'application/octet-stream',
      state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'deleted')),
      created_at INTEGER NOT NULL
    ) STRICT;

    -- Keep the original-storage state independent of catalog publication.
    -- An unpublished original's object row is inactive; only this marker makes it browsable.
    CREATE TABLE IF NOT EXISTS pending_originals (
      object_id INTEGER PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
      trashed INTEGER NOT NULL DEFAULT 0 CHECK (trashed IN (0,1))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS import_roots (
      import_id INTEGER PRIMARY KEY REFERENCES imports(id) ON DELETE CASCADE,
      device_name TEXT NOT NULL DEFAULT '',
      root_path TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS source_folders (
      id INTEGER PRIMARY KEY,
      import_id INTEGER NOT NULL REFERENCES imports(id),
      prefix TEXT NOT NULL,
      UNIQUE(import_id,prefix)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS source_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      object_id INTEGER NOT NULL REFERENCES objects(id),
      folder_id INTEGER NOT NULL REFERENCES source_folders(id),
      leaf TEXT NOT NULL,
      display_name TEXT,
      mtime TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(folder_id,leaf)
    ) STRICT;
    CREATE VIEW IF NOT EXISTS sources AS
      SELECT e.id,e.object_id,f.import_id,f.prefix || e.leaf AS original_path,
             coalesce(e.display_name,e.leaf) AS filename,e.mtime,e.created_at
      FROM source_entries e JOIN source_folders f ON f.id=e.folder_id;

    CREATE TABLE IF NOT EXISTS media_metadata (
      object_id INTEGER PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
      captured_at TEXT,
      source TEXT NOT NULL,
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      geometry_checked INTEGER NOT NULL DEFAULT 0,
      checked_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ignored_hashes (
      digest BLOB PRIMARY KEY CHECK(length(digest)=32),
      ignored_at INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID;

    CREATE VIEW IF NOT EXISTS ignored_content AS
      SELECT digest FROM protection_trash JOIN objects ON objects.id=object_id
      UNION ALL SELECT digest FROM ignored_hashes;

    CREATE TABLE IF NOT EXISTS reviewed_hashes (
      digest BLOB PRIMARY KEY CHECK(length(digest)=32),
      reviewed_at INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS collections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS collection_members (
      collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
      object_id INTEGER NOT NULL REFERENCES objects(id),
      added_at INTEGER NOT NULL,
      PRIMARY KEY(collection_id, object_id)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS smart_collections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      query_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      ai_enabled INTEGER NOT NULL DEFAULT 0 CHECK (ai_enabled IN (0, 1)),
      builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS tag_members (
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      object_hash BLOB NOT NULL CHECK(length(object_hash)=32),
      source TEXT NOT NULL CHECK (source IN ('manual', 'ai', 'system')),
      confidence REAL,
      added_at INTEGER NOT NULL,
      PRIMARY KEY(tag_id, object_hash)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS tag_examples (
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      object_hash BLOB NOT NULL CHECK(length(object_hash)=32),
      polarity INTEGER NOT NULL CHECK (polarity IN (-1, 1)),
      added_at INTEGER NOT NULL,
      PRIMARY KEY(tag_id, object_hash)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS tag_suppressions (
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      object_hash BLOB NOT NULL CHECK(length(object_hash)=32),
      created_at INTEGER NOT NULL,
      PRIMARY KEY(tag_id, object_hash)
    ) STRICT, WITHOUT ROWID;

    INSERT OR IGNORE INTO tags(name, description, ai_enabled, builtin, created_at, updated_at)
    VALUES('Sensitive', 'Potentially explicit or sensitive media', 1, 1, CAST(unixepoch('subsec')*1000 AS INTEGER), CAST(unixepoch('subsec')*1000 AS INTEGER));

    CREATE TABLE IF NOT EXISTS thumbnails (
      object_id INTEGER PRIMARY KEY REFERENCES objects(id),
      version INTEGER NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      duration REAL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS thumbnail_backfill_failures (
      object_id INTEGER PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
      retry_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS thumbnail_requests (
      object_id INTEGER PRIMARY KEY REFERENCES objects(id),
      requested_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS drives (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      last_seen TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS replicas (
      object_id INTEGER NOT NULL REFERENCES objects(id),
      drive_id TEXT NOT NULL REFERENCES drives(id),
      verified_at INTEGER,
      PRIMARY KEY(object_id, drive_id)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS object_integrity (
      object_id INTEGER PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('healthy', 'corrupt', 'missing')),
      checked_at INTEGER NOT NULL,
      verified_at INTEGER,
      error TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS integrity_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS catalog_revision (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      revision INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO catalog_revision(singleton, revision) VALUES(1, 1);

    -- The implicit rowid is the object ID and breaks ties on reverse scans.
    CREATE INDEX IF NOT EXISTS objects_browse_recent ON objects(created_at);
    CREATE INDEX IF NOT EXISTS objects_browse_size ON objects(size);
    CREATE INDEX IF NOT EXISTS objects_deleted ON objects(id) WHERE state='deleted';
    CREATE INDEX IF NOT EXISTS imports_source_name ON imports(source_name);
    CREATE INDEX IF NOT EXISTS sources_object ON source_entries(object_id);
    CREATE INDEX IF NOT EXISTS collection_members_object ON collection_members(object_id);
    CREATE INDEX IF NOT EXISTS tag_members_object_hash ON tag_members(object_hash);
    CREATE INDEX IF NOT EXISTS tag_examples_object_hash ON tag_examples(object_hash);
    CREATE INDEX IF NOT EXISTS tag_suppressions_object_hash ON tag_suppressions(object_hash);
    CREATE INDEX IF NOT EXISTS thumbnail_requests_requested_at ON thumbnail_requests(requested_at);
    CREATE INDEX IF NOT EXISTS replicas_drive_id ON replicas(drive_id);
    CREATE INDEX IF NOT EXISTS object_integrity_status ON object_integrity(status);

    CREATE TRIGGER IF NOT EXISTS catalog_objects_insert AFTER INSERT ON objects BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_objects_delete AFTER DELETE ON objects BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_objects_update AFTER UPDATE OF size, mime, state, created_at ON objects
    WHEN OLD.size IS NOT NEW.size OR OLD.mime IS NOT NEW.mime OR OLD.state IS NOT NEW.state OR OLD.created_at IS NOT NEW.created_at BEGIN
      ${bump}
    END;

    CREATE TRIGGER IF NOT EXISTS catalog_pending_insert AFTER INSERT ON pending_originals BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_pending_delete AFTER DELETE ON pending_originals BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_pending_update AFTER UPDATE OF trashed ON pending_originals
    WHEN OLD.trashed IS NOT NEW.trashed BEGIN
      ${bump}
    END;

    CREATE TRIGGER IF NOT EXISTS catalog_imports_insert AFTER INSERT ON imports BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_imports_delete AFTER DELETE ON imports BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_imports_update AFTER UPDATE OF source_name, created_at ON imports
    WHEN OLD.source_name IS NOT NEW.source_name OR OLD.created_at IS NOT NEW.created_at BEGIN
      ${bump}
    END;

    CREATE TRIGGER IF NOT EXISTS catalog_import_roots_insert AFTER INSERT ON import_roots BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_import_roots_delete AFTER DELETE ON import_roots BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_import_roots_update AFTER UPDATE OF device_name, root_path ON import_roots
    WHEN OLD.device_name IS NOT NEW.device_name OR OLD.root_path IS NOT NEW.root_path BEGIN
      ${bump}
    END;

    CREATE TRIGGER IF NOT EXISTS catalog_sources_insert AFTER INSERT ON source_entries BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_sources_delete AFTER DELETE ON source_entries BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_sources_update AFTER UPDATE ON source_entries
    WHEN OLD.object_id IS NOT NEW.object_id OR OLD.folder_id IS NOT NEW.folder_id OR OLD.leaf IS NOT NEW.leaf OR OLD.display_name IS NOT NEW.display_name OR OLD.mtime IS NOT NEW.mtime OR OLD.created_at IS NOT NEW.created_at BEGIN
      ${bump}
    END;

    CREATE TRIGGER IF NOT EXISTS catalog_media_metadata_insert AFTER INSERT ON media_metadata BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_media_metadata_delete AFTER DELETE ON media_metadata BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_media_metadata_update AFTER UPDATE OF captured_at, source, width, height ON media_metadata
    WHEN OLD.captured_at IS NOT NEW.captured_at OR OLD.source IS NOT NEW.source OR OLD.width IS NOT NEW.width OR OLD.height IS NOT NEW.height BEGIN
      ${bump}
    END;

    CREATE TRIGGER IF NOT EXISTS catalog_reviewed_insert AFTER INSERT ON reviewed_hashes BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_reviewed_delete AFTER DELETE ON reviewed_hashes BEGIN
      ${bump}
    END;

    CREATE TRIGGER IF NOT EXISTS catalog_tags_insert AFTER INSERT ON tags BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_tags_delete AFTER DELETE ON tags BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_tags_update AFTER UPDATE OF name ON tags
    WHEN OLD.name IS NOT NEW.name BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_tag_members_insert AFTER INSERT ON tag_members BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_tag_members_delete AFTER DELETE ON tag_members BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_tag_members_update AFTER UPDATE OF tag_id, object_hash, source, confidence ON tag_members
    WHEN OLD.tag_id IS NOT NEW.tag_id OR OLD.object_hash IS NOT NEW.object_hash OR OLD.source IS NOT NEW.source OR OLD.confidence IS NOT NEW.confidence BEGIN
      ${bump}
    END;

    CREATE TRIGGER IF NOT EXISTS catalog_replicas_insert AFTER INSERT ON replicas BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_replicas_delete AFTER DELETE ON replicas BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_replicas_update AFTER UPDATE OF object_id, drive_id ON replicas
    WHEN OLD.object_id IS NOT NEW.object_id OR OLD.drive_id IS NOT NEW.drive_id BEGIN
      ${bump}
    END;

    CREATE TRIGGER IF NOT EXISTS catalog_replica_verification AFTER UPDATE OF verified_at ON replicas
    WHEN (OLD.verified_at IS NULL) != (NEW.verified_at IS NULL) BEGIN
      ${bump}
    END;

    CREATE TRIGGER IF NOT EXISTS catalog_integrity_insert AFTER INSERT ON object_integrity BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_integrity_delete AFTER DELETE ON object_integrity BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_integrity_update AFTER UPDATE OF status ON object_integrity
    WHEN OLD.status IS NOT NEW.status BEGIN
      ${bump}
    END;

    CREATE TRIGGER IF NOT EXISTS catalog_thumbnails_insert AFTER INSERT ON thumbnails BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_thumbnails_update AFTER UPDATE ON thumbnails BEGIN
      ${bump}
    END;
    CREATE TRIGGER IF NOT EXISTS catalog_thumbnails_delete AFTER DELETE ON thumbnails BEGIN
      ${bump}
    END;

  `, fresh => {
    if (fresh) db.prepare('INSERT INTO catalog_identity VALUES(1,?)').run(libraryId || randomUUID());
    const identity = db.prepare('SELECT library_id FROM catalog_identity').get();
    if (!identity?.library_id || (libraryId && identity.library_id !== libraryId)) throw new Error('Wrong library catalog');
  });
  db.exec('PRAGMA optimize');
  return db;
}

export const catalogVisible = (object = 'objects') => `(${object}.state='active' OR EXISTS(
  SELECT 1 FROM pending_originals p WHERE p.object_id=${object}.id AND p.trashed=0))`;
// Catalog presence only. Verification and destructive decisions must check actual bytes.
export const originalStored = "o.state='active' AND NOT EXISTS(SELECT 1 FROM object_integrity WHERE object_id=o.id AND status!='healthy')";

export function sourceUpsert(db) {
  const folder = db.prepare('SELECT id FROM source_folders WHERE import_id=? AND prefix=?');
  const create = db.prepare('INSERT INTO source_folders(import_id,prefix) VALUES(?,?)');
  const save = db.prepare(`
    INSERT INTO source_entries(object_id,folder_id,leaf,display_name,mtime,created_at)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(folder_id,leaf) DO UPDATE SET object_id=excluded.object_id,display_name=excluded.display_name,mtime=excluded.mtime
    WHERE (object_id,display_name,mtime) IS NOT (excluded.object_id,excluded.display_name,excluded.mtime)
  `);
  return { run(objectId, importId, path, name, mtime, stamp) {
    const split = path.lastIndexOf('/') + 1;
    const prefix = path.slice(0,split), leaf = path.slice(split);
    const id = folder.get(importId,prefix)?.id ?? create.run(importId,prefix).lastInsertRowid;
    return save.run(objectId,id,leaf,name === leaf ? null : name,mtime,stamp);
  } };
}

export async function backupCatalog(db, destination) {
  await backup(db, destination, { rate:64 });
}
