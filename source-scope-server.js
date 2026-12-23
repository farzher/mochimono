import { db, json, readJson } from './lib/server-context.js';

// Scope describes future folder selection, not deletion. Copies outside the
// current intent stay stored and visible for review.
db.exec(`
  CREATE TABLE IF NOT EXISTS import_scopes (
    import_id INTEGER PRIMARY KEY REFERENCES imports(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('media','all'))
  ) STRICT;
`);

const setScope = db.prepare(`
  INSERT INTO import_scopes(import_id, scope) VALUES(?, ?)
  ON CONFLICT(import_id) DO UPDATE SET scope=excluded.scope WHERE import_scopes.scope != excluded.scope
`);
const setRoot = db.prepare(`
  INSERT INTO import_roots(import_id, device_name, root_path, updated_at) VALUES(?, ?, ?, ?)
  ON CONFLICT(import_id) DO UPDATE SET device_name=excluded.device_name, root_path=excluded.root_path, updated_at=excluded.updated_at
  WHERE import_roots.device_name IS NOT excluded.device_name OR import_roots.root_path IS NOT excluded.root_path
`);
const hasImport = db.prepare('SELECT 1 FROM imports WHERE id=?');
const scopeFor = value => String(value || '').toLowerCase() === 'all' ? 'all' : 'media';

function transaction(write) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function handleSourceScopeServer(req, res, url) {
  if (req.method !== 'POST') return false;
  if (url.pathname === '/api/imports') {
    const { sourceName:source, rootPath, scope } = await readJson(req);
    const sourceName = String(source || '').trim();
    if (!sourceName) {
      json(res, 400, { error:'sourceName is required' });
      return true;
    }
    // A retry after a lost response must resolve the same folder and import.
    const { id, created } = transaction(() => {
      const existing = rootPath && db.prepare(`SELECT import_id AS id FROM import_roots
        WHERE device_name=? AND root_path=? ORDER BY import_id DESC LIMIT 1`).get(sourceName, rootPath);
      const id = existing?.id ?? db.prepare('INSERT INTO imports(source_name, created_at) VALUES(?, ?)').run(sourceName, Date.now()).lastInsertRowid;
      if (rootPath && scope !== undefined) {
        if (!existing) setRoot.run(id, sourceName, rootPath, Date.now());
        setScope.run(id, scopeFor(scope));
      }
      return { id, created:!existing };
    });
    json(res, created ? 201 : 200, { id, sourceName });
    return true;
  }
  if (url.pathname === '/api/import-roots') {
    const { roots } = await readJson(req, 128 * 1024);
    if (!Array.isArray(roots) || roots.length > 100) throw Object.assign(new Error('roots must be an array of at most 100 entries'), { status:400 });
    const timestamp = Date.now();
    const count = transaction(() => {
      let changed = 0;
      for (const item of roots) {
        const id = Number(item.importId);
        if (!Number.isInteger(id) || id < 1 || !hasImport.get(id)) continue;
        changed += setRoot.run(id, String(item.deviceName || '').slice(0, 200), String(item.rootPath || '').slice(0, 2000), timestamp).changes;
      }
      return changed;
    });
    json(res, 200, { ok:true, count });
    return true;
  }
  if (url.pathname !== '/api/import-scope') return false;
  const body = await readJson(req, 64 * 1024);
  const importId = Number(body.importId);
  const scope = scopeFor(body.scope);
  if (!Number.isInteger(importId) || importId < 1 || !hasImport.get(importId)) {
    json(res, 400, { error: 'Valid importId is required' });
    return true;
  }

  try {
    setScope.run(importId, scope);
    json(res, 200, { ok: true, importId, scope });
  } catch (error) {
    json(res, 400, { error: error.message });
  }
  return true;
}
