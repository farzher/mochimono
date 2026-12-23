import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// Separate the file's role from its schema revision.
const applicationId = type => 0x4d4f0000 + type;
const schemaVersion = 1;

export function matchesFormat(db, type, schema = 'main') {
  return db.prepare(`PRAGMA ${schema}.application_id`).get().application_id === applicationId(type)
    && db.prepare(`PRAGMA ${schema}.user_version`).get().user_version === schemaVersion;
}

// Journal and synchronous settings must be applied before entering this transaction.
export function initializeSchema(db, type, sql, bind) {
  try {
    db.exec('BEGIN IMMEDIATE');
    const fresh = !matchesFormat(db, type);
    if (fresh && (db.prepare('PRAGMA application_id').get().application_id ||
        db.prepare('PRAGMA user_version').get().user_version ||
        db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())) {
      throw new Error('Cannot initialize an incompatible database');
    }
    db.exec(sql);
    bind?.(fresh);
    if (fresh) {
      db.exec(`PRAGMA application_id=${applicationId(type)}; PRAGMA user_version=${schemaVersion}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function inventoryIdentity(db, id, schema = 'main') {
  const row = db.prepare(`SELECT storage_id, library_id FROM ${schema}.inventory_identity`).get();
  if (!id || row?.storage_id !== id) throw new Error('Wrong backup inventory');
  return row;
}

export function initializeInventory(db, type, id, sql) {
  initializeSchema(db, type, `
    CREATE TABLE IF NOT EXISTS inventory_identity (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), storage_id TEXT NOT NULL, library_id TEXT
    ) STRICT;
    ${sql}
  `, fresh => {
    if (fresh) db.prepare('INSERT INTO inventory_identity(singleton,storage_id) VALUES(1,?)').run(id);
    inventoryIdentity(db, id);
  });
}

// Never open an incompatible file for writing, even to set journal mode.
// Read through SQLite so the format stamp includes committed WAL pages.
export function checkFormat(path, format) {
  // A hot rollback journal needs a writer before even a PRAGMA can run.
  // Inventory files use DELETE journaling; their immutable format stamp
  // lives in the main header. Never bypass SQLite for a WAL database.
  if (existsSync(path + '-journal')) {
    const fd = openSync(path, 'r');
    try {
      const header = Buffer.alloc(72);
      if (readSync(fd, header, 0, header.length, 0) === header.length &&
          header.toString('ascii', 0, 16) === 'SQLite format 3\0' &&
          header[18] === 1 && header[19] === 1 && header.readUInt32BE(60) === schemaVersion &&
          header.readUInt32BE(68) === applicationId(format)) return;
    } finally { closeSync(fd); }
  }
  const reader = new DatabaseSync(path, { readOnly:true, timeout:5000 });
  try {
    if (!matchesFormat(reader, format)) {
      throw new Error(`Incompatible database: ${path}. Preserve it separately and initialize a fresh database.`);
    }
  } finally {
    reader.close();
  }
}

export function openFormatted(path, format, create = true) {
  if (!create || existsSync(path)) checkFormat(path, format);
  return new DatabaseSync(path, { timeout:5000 });
}
