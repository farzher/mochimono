import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inventoryIdentity, matchesFormat } from './sqlite-format.js';

export const controlPath = root => join(root, '.mochimono');
export const driveMetaPath = root => join(controlPath(root), 'drive.json');
export const driveDbPath = root => join(controlPath(root), 'inventory.sqlite');
export const backupCatalogPath = root => join(controlPath(root), 'catalog.sqlite');
export const backupObjectPath = (root, hash) => join(controlPath(root), 'objects', hash.slice(0, 2), hash);

export function openBackup(root, { optional = false, timeout = 5000 } = {}) {
  const catalogPath = backupCatalogPath(root);
  const inventoryPath = driveDbPath(root);
  if (!existsSync(catalogPath)) {
    if (optional) return null;
    throw new Error('This backup has no catalog snapshot yet. Run Update first.');
  }
  if (!existsSync(inventoryPath)) {
    if (optional) return null;
    throw new Error('This backup has no inventory.');
  }
  const db = new DatabaseSync(catalogPath, { readOnly:true, timeout });
  try {
    db.prepare('ATTACH DATABASE ? AS backup_inventory').run(inventoryPath);
    if (!matchesFormat(db, 201) || !matchesFormat(db, 204, 'backup_inventory')) {
      throw new Error('Incompatible backup catalog or inventory.');
    }
    const { id } = JSON.parse(readFileSync(driveMetaPath(root), 'utf8'));
    const inventory = inventoryIdentity(db, id, 'backup_inventory');
    if (inventory.library_id !== db.prepare('SELECT library_id FROM catalog_identity').get().library_id) {
      throw new Error('Wrong backup catalog');
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

export async function readBackup(root) {
  return JSON.parse(await readFile(driveMetaPath(resolve(root)), 'utf8'));
}

export async function inspectBackup(backupFolder) {
  const root = resolve(backupFolder);
  const meta = await readBackup(root).catch(() => ({}));
  const db = openBackup(root);
  try {
    const summary = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM backup_inventory.objects').get();
    const sources = db.prepare(`
      SELECT i.source_name AS sourceName, COUNT(DISTINCT s.object_id) AS files
      FROM sources s JOIN imports i ON i.id = s.import_id
      JOIN objects o ON o.id=s.object_id JOIN backup_inventory.objects b ON b.digest=o.digest
      GROUP BY i.source_name ORDER BY files DESC, lower(i.source_name)
    `).all();
    const sample = db.prepare(`
      SELECT o.hash, s.filename, s.original_path AS path,
             i.source_name AS sourceName, o.size
      FROM sources s JOIN imports i ON i.id = s.import_id
      JOIN objects o ON o.id=s.object_id JOIN backup_inventory.objects b ON b.digest=o.digest
      ORDER BY i.id, s.original_path LIMIT 20
    `).all();
    return {
      path: root,
      name: meta.name || basename(root),
      count: Number(summary.count) || 0,
      bytes: Number(summary.bytes) || 0,
      sources: sources.map(item => ({ ...item, files: Number(item.files) || 0 })),
      sample,
      policy: meta.policy || { all: true },
      createdAt: meta.createdAt || null,
      lastBackupAt: meta.lastBackupAt || null,
      lastVerifiedAt: meta.lastVerifiedAt || null,
      lastRestoreAt: meta.lastRestoreAt || null
    };
  } finally { db.close(); }
}

async function uploadObject(api, root, object) {
  const path = backupObjectPath(root, object.hash);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || Number(info.size) !== Number(object.size)) throw new Error(`Backup object missing or wrong size: ${object.hash}`);
  await api(`/api/objects/${object.hash}`, {
    method: 'PUT',
    headers: { 'content-length': String(object.size), 'x-mochimono-mime': String(object.mime || 'application/octet-stream') },
    body: createReadStream(path)
  });
}

function* batches(rows, limit) {
  let batch = [];
  for (const row of rows) {
    batch.push(row);
    if (batch.length === limit) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

async function restoreInformation(api, db, ignored, canceled) {
  const { imports } = await api('/api/imports');
  const importIds = new Map(imports.map(item => [item.sourceName, item.id]));
  const sources = db.prepare(`
    SELECT i.source_name AS sourceName, COALESCE(MAX(ir.device_name),'') AS deviceName,
           COALESCE(MAX(ir.root_path),'') AS rootPath
    FROM imports i JOIN sources s ON s.import_id=i.id JOIN objects o ON o.id=s.object_id JOIN temp.restore_objects b ON b.digest=o.digest
    LEFT JOIN import_roots ir ON ir.import_id=i.id
    GROUP BY i.source_name ORDER BY lower(i.source_name)
  `).all();
  const paths = db.prepare(`
    SELECT o.hash,s.original_path AS path,s.filename,s.mtime
    FROM sources s JOIN imports i ON i.id=s.import_id JOIN objects o ON o.id=s.object_id JOIN temp.restore_objects b ON b.digest=o.digest
    WHERE i.source_name=? ORDER BY s.original_path
  `);
  const roots = [];
  for (const { sourceName, deviceName, rootPath } of sources) {
    canceled();
    let importId = importIds.get(sourceName);
    if (!importId) {
      const imported = await api('/api/imports', { method:'POST', body:{ sourceName } });
      importId = imported.id;
    }
    if (deviceName || rootPath) roots.push({ importId, deviceName, rootPath });
    for (const rows of batches(paths.iterate(sourceName), 1000)) {
      canceled();
      const sources = rows.filter(row => !ignored.has(row.hash));
      if (sources.length) await api('/api/sources', { method:'POST', body:{ importId, sources } });
    }
  }
  canceled();
  for (const batch of batches(roots, 100)) {
    canceled();
    await api('/api/import-roots', { method:'POST', body:{ roots:batch } });
  }
  const metadata = db.prepare(`
    SELECT o.hash,mm.captured_at AS capturedAt,mm.source
    FROM media_metadata mm JOIN objects o ON o.id=mm.object_id JOIN temp.restore_objects b ON b.digest=o.digest
  `);
  for (const rows of batches(metadata.iterate(), 20)) {
    canceled();
    await Promise.all(rows.map(({ hash, ...body }) => api(`/api/media-metadata/${hash}`, { method:'POST', body })));
  }
}

export async function restoreObjects({ db, api, objects, upload, phase, update, canceled, populateInventory }) {
  const total = objects.length;
  const missing = new Set(), ignored = new Set();
  for (const batch of batches(objects, 1000)) {
    canceled();
    const hashes = batch.map(item => item.hash);
    const result = await api('/api/objects/check', { method:'POST', body:{ hashes } });
    for (const hash of result.missing) missing.add(hash);
    for (const hash of result.ignored) ignored.add(hash);
  }
  const totalBytes = objects.reduce((sum, item) => sum + (missing.has(item.hash) ? item.size : 0), 0);
  const already = Math.max(0, total - missing.size - ignored.size);
  let restored = 0, restoredBytes = 0;
  const progress = { total, already, ignored:ignored.size };
  update({ ...progress, phase, checked:0, restored, doneBytes:0, totalBytes });
  for (const [index, item] of objects.entries()) {
    canceled();
    if (missing.has(item.hash)) {
      await upload(item);
      restored++;
      restoredBytes += item.size;
    }
    update({ ...progress, phase, checked:index + 1, restored, doneBytes:restoredBytes, totalBytes, current:item.hash.slice(0, 12) });
  }
  canceled();
  update({ ...progress, phase:'Restoring file information', checked:0, restored });
  if (populateInventory) populateInventory(ignored);
  await restoreInformation(api, db, ignored, canceled);
  update({ ...progress, phase:'Done', checked:total, restored, doneBytes:restoredBytes, totalBytes });
  return { destination:'Mochimono', ...progress, restored, restoredBytes };
}

export async function restoreBackup(backupFolder, api, update = () => {}, canceled = () => {}) {
  const root = resolve(backupFolder);
  const db = openBackup(root);
  try {
    const objects = db.prepare(`
      SELECT b.hash, b.size, COALESCE(o.mime, 'application/octet-stream') AS mime
      FROM backup_inventory.objects b
      LEFT JOIN objects o ON o.digest=b.digest
      ORDER BY b.digest
    `).all();
    db.exec('CREATE TEMP VIEW restore_objects AS SELECT digest FROM backup_inventory.objects');
    return await restoreObjects({ db, api, objects, update, canceled, phase:'Restoring to Mochimono',
      upload:object => uploadObject(api, root, object) });
  } finally { db.close(); }
}
