import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR } from './agent-context.js';
import { initializeSchema, openFormatted } from './sqlite-format.js';

export function openWorkDatabase() {
  mkdirSync(CONFIG_DIR, { recursive:true });
  const db = openFormatted(join(CONFIG_DIR, 'work.sqlite'), 206);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
  initializeSchema(db, 206, `
    CREATE TABLE IF NOT EXISTS compression_presets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK(media_type IN ('image','video')),
      options_json TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(media_type, name)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS work_items (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'compress',
      original_digest BLOB NOT NULL CHECK(length(original_digest)=32),
      original_hash TEXT AS (lower(hex(original_digest))),
      filename TEXT NOT NULL DEFAULT '',
      media_type TEXT NOT NULL CHECK(media_type IN ('image','video')),
      preset_id TEXT,
      preset_name TEXT NOT NULL DEFAULT '',
      options_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','running','done','error','canceled')),
      progress REAL NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',
      result_json TEXT,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS work_status_created ON work_items(status, created_at);
    CREATE INDEX IF NOT EXISTS work_original ON work_items(original_digest, created_at);
    CREATE TABLE IF NOT EXISTS renditions (
      original_digest BLOB PRIMARY KEY CHECK(length(original_digest)=32),
      original_hash TEXT AS (lower(hex(original_digest))),
      rendition_digest BLOB NOT NULL CHECK(length(rendition_digest)=32),
      rendition_hash TEXT AS (lower(hex(rendition_digest))),
      media_type TEXT NOT NULL CHECK(media_type IN ('image','video')),
      preset_id TEXT,
      preset_name TEXT NOT NULL DEFAULT '',
      options_json TEXT NOT NULL,
      path TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      source_size INTEGER NOT NULL,
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      duration REAL,
      created_at INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS compression_server_sync (
      original_digest BLOB PRIMARY KEY CHECK(length(original_digest)=32),
      original_hash TEXT AS (lower(hex(original_digest))),
      rendition_digest BLOB NOT NULL CHECK(length(rendition_digest)=32),
      rendition_hash TEXT AS (lower(hex(rendition_digest))),
      synced_at INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID;
  `);
  return db;
}
