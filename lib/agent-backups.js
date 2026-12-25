import { createHash, randomUUID } from 'node:crypto';
import { hashFile as readHash } from './file-hash.js';
import { driveReadStream } from './drive-read.js';
import { installFile, writeJsonFile } from './durable-file.js';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, rm, stat, statfs } from 'node:fs/promises';
import { userInfo, platform } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { checkFormat, initializeInventory, inventoryIdentity, matchesFormat, openFormatted } from './sqlite-format.js';
import { syncIndex } from './sync-index.js';
import { api, canceled, cloudTarget, forgetBackup, now, pathKey, rememberBackup, settings } from './agent-context.js';
import { backupCatalogPath, backupObjectPath, controlPath, driveDbPath, driveMetaPath, inspectBackup, readBackup, restoreBackup } from './restore.js';

export { backupCatalogPath, backupObjectPath, readBackup };

function quickCheck(db) {
  try {
    const rows = db.prepare('PRAGMA quick_check').all();
    const messages = rows.map(row => String(Object.values(row)[0] ?? '')).filter(Boolean);
    return { healthy:messages.length === 1 && messages[0] === 'ok', messages };
  } catch (error) {
    return { healthy:false, messages:[error.message] };
  }
}

export function quickCheckFile(path) {
  if (!existsSync(path)) return { healthy:false, messages:['Database is missing'] };
  let db;
  try {
    db = new DatabaseSync(path, { readOnly:true, timeout:5000 });
    if (!matchesFormat(db, 201)) {
      return { healthy:false, incompatible:true, messages:['Incompatible backup catalog.'] };
    }
    return quickCheck(db);
  } catch (error) {
    return { healthy:false, messages:[error.message] };
  } finally {
    try { db?.close(); } catch {}
  }
}

export function openInventory(root, id, create = false) {
  if (!create && !existsSync(driveDbPath(root))) throw new Error('This backup inventory is missing.');
  const db = openFormatted(driveDbPath(root), 204, create);
  try {
    if (!create) inventoryIdentity(db, id);
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
    if (create) initializeInventory(db, 204, id, `
      CREATE TABLE IF NOT EXISTS objects (
        digest BLOB PRIMARY KEY CHECK(length(digest)=32),
        hash TEXT AS (lower(hex(digest))),
        size INTEGER NOT NULL,
        stored_at INTEGER NOT NULL,
        verified_at INTEGER
      ) STRICT, WITHOUT ROWID;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function writeBackup(root, meta) {
  await writeJsonFile(driveMetaPath(resolve(root)), meta);
}

async function stamp(root, field, extra = {}) {
  const meta = await readBackup(root);
  meta[field] = now();
  Object.assign(meta, extra);
  await writeBackup(root, meta);
  return meta[field];
}

async function registerBackup(meta) {
  return api('/api/drives/register', { method:'POST', body:meta });
}

export async function backupInit(path, name, configure = false, quotaBytes = null) {
  const root = resolve(path);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) throw Object.assign(new Error(`${root} is not a directory`), { status:400 });
  const quota = quotaBytes == null ? null : Math.max(0, Number(quotaBytes) || 0);

  const existing = existsSync(driveMetaPath(root));
  let meta;
  if (existing) {
    if (!existsSync(driveDbPath(root))) throw new Error('This backup inventory is missing.');
    meta = await readBackup(root);
    openInventory(root, meta.id).close();
    if (configure) {
      const nextName = String(name || '').trim();
      if (nextName) meta.name = nextName;
      if (quota !== null) meta.quotaBytes = quota;
      await writeBackup(root, meta);
    }
  } else {
    await mkdir(controlPath(root), { recursive:true });
    meta = { format:1, id:randomUUID(), name:String(name || basename(root) || root), quotaBytes:quota || 0, createdAt:now() };
    if (existsSync(driveDbPath(root))) throw new Error('Backup identity is missing');
    openInventory(root, meta.id, true).close();
    await writeBackup(root, meta);
  }
  await rememberBackup(root, meta.id);
  const remote = await registerBackup(meta).catch(() => null);
  return { path:root, meta, remote, existing, ...(existing ? { configured:configure } : {}) };
}

export async function backupDisconnect(path) {
  const root = resolve(path);
  let meta = null;
  try { meta = await readBackup(root); } catch {}
  await forgetBackup(root, meta?.id || '');
  return { path:root, id:meta?.id || '', disconnected:true };
}

export async function* verifiedChunks(source, { hash, size, onBytes, onMismatch }, wait) {
  const mismatch = () => {
    onMismatch?.();
    return new Error(`Verification failed for ${hash}`);
  };
  const digest = createHash('sha256');
  const expected = Number(size);
  let bytes = 0;
  for await (const chunk of source) {
    if (wait) await wait();
    bytes += chunk.length;
    if (bytes > expected) throw mismatch();
    onBytes?.(bytes);
    digest.update(chunk);
    yield chunk;
  }
  if (bytes !== expected || digest.digest('hex') !== hash) throw mismatch();
}

async function installDownload(source, destination, check, validate) {
  const temp = `${destination}.${randomUUID()}.tmp`;
  try {
    await pipeline(source, createWriteStream(temp, { flags:'wx' }));
    validate?.(temp);
    check();
    await installFile(temp, destination);
  } catch (error) {
    await rm(temp, { force:true }).catch(() => {});
    throw error;
  }
}

export async function copyVerified(object, destination, wait, onBytes) {
  canceled();
  await mkdir(dirname(destination), { recursive:true });
  await installDownload(verifiedChunks(driveReadStream(object.path), { ...object,onBytes }, wait), destination, canceled);
}

export async function downloadVerified(hash, size, destination, wait) {
  canceled();
  await mkdir(dirname(destination), { recursive:true });
  const response = await api(`/api/objects/${hash}`);
  if (!response.body) throw new Error(`Object unavailable: ${hash}`);
  await installDownload(verifiedChunks(response.body, { hash, size }, wait), destination, canceled);
}

export async function reportReplicas(id, replicas, removed = []) {
  const path = `/api/drives/${encodeURIComponent(id)}/replicas`;
  for (let offset = 0; offset < replicas.length; offset += 1000) {
    await api(path, { method:'POST', body:{ replicas:replicas.slice(offset, offset + 1000) } });
  }
  for (let offset = 0; offset < removed.length; offset += 1000) {
    await api(`${path}/remove`, { method:'POST', body:{ hashes:removed.slice(offset, offset + 1000) } });
  }
}

async function serverBadHashes() {
  const hashes = new Set();
  let after = '';
  try {
    do {
      const page = await api(`/api/integrity/bad?limit=5000&after=${encodeURIComponent(after)}`);
      for (const object of page.objects || []) hashes.add(object.hash);
      after = page.nextAfter || '';
    } while (after);
  } catch {}
  return hashes;
}

async function repairPrimaryFromBackup(root, hash, size) {
  const path = backupObjectPath(root, hash);
  const info = await stat(path);
  if (!info.isFile() || Number(info.size) !== Number(size)) throw new Error(`Backup object unavailable for repair: ${hash}`);
  await api(`/api/integrity/repair/${hash}`, {
    method:'PUT',
    headers:{ 'content-length':String(size) },
    body:driveReadStream(path, { end:size - 1 })
  });
}

export async function saveCatalogSnapshot(root, check = canceled, repair = false) {
  check();
  if (!repair && existsSync(backupCatalogPath(root))) checkFormat(backupCatalogPath(root), 201);
  const response = await api('/api/catalog/export');
  const { id } = await readBackup(root);
  await installDownload(response.body, backupCatalogPath(root), check, path => {
    checkFormat(path, 201);
    const snapshot = new DatabaseSync(path, { readOnly:true });
    let libraryId;
    try { libraryId = snapshot.prepare('SELECT library_id FROM catalog_identity').get().library_id; }
    finally { snapshot.close(); }
    const inventory = openInventory(root, id);
    try {
      inventory.prepare('UPDATE inventory_identity SET library_id=? WHERE library_id IS NULL').run(libraryId);
      if (inventoryIdentity(inventory, id).library_id !== libraryId) throw new Error('Wrong backup catalog');
    } finally { inventory.close(); }
  });
}

export async function verifiedBackupObject(path, hash, size) {
  try {
    const info = await stat(path);
    return info.isFile() && info.size === size && await readHash(path, { check:canceled }) === hash;
  } catch (error) {
    if (error.canceled) throw error;
    return false;
  }
}

export async function backupVerify(path, update = () => {}) {
  const root = resolve(path);
  const meta = await readBackup(root);
  await rememberBackup(root, meta.id);
  const primaryBad = await serverBadHashes();
  const db = openInventory(root, meta.id);
  const inventory = quickCheck(db);
  if (!inventory.healthy) {
    db.close();
    throw new Error(`Backup inventory failed SQLite integrity check: ${inventory.messages.join('; ')}`);
  }
  const total = db.prepare('SELECT COUNT(*) AS n FROM objects').get().n;
  const page = db.prepare('SELECT hash, size FROM objects WHERE digest>unhex(?) ORDER BY digest LIMIT 512');
  const save = db.prepare('INSERT INTO objects(digest, size, stored_at, verified_at) VALUES(unhex(?), ?, ?, ?) ON CONFLICT(digest) DO UPDATE SET size=excluded.size, stored_at=excluded.stored_at, verified_at=excluded.verified_at');
  const mark = db.prepare('UPDATE objects SET verified_at = ? WHERE digest=unhex(?)');
  const forget = db.prepare('DELETE FROM objects WHERE digest=unhex(?)');
  let after = '';
  let checked = 0;
  let registered = false;
  let badCount = 0;
  let repaired = 0;
  let primaryRepaired = 0;

  try {
    for (;;) {
      const rows = page.all(after);
      if (!rows.length) break;
      after = rows.at(-1).hash;
      const good = [], bad = [], writes = [];
      for (const row of rows) {
        canceled();
        const index = checked++;
        const object = backupObjectPath(root, row.hash);
        const progress = phase => update({ phase, current:row.hash.slice(0, 12), checked:index, total, bad:badCount, repaired, primaryRepaired });
        progress('Verifying');
        if (!await verifiedBackupObject(object, row.hash, row.size)) {
          try {
            progress('Repairing backup');
            await downloadVerified(row.hash, Number(row.size), object);
            const timestamp = Date.now();
            writes.push(() => save.run(row.hash, Number(row.size), timestamp, timestamp));
            good.push({ hash:row.hash, verifiedAt:new Date(timestamp).toISOString() });
            repaired++;
          } catch (error) {
            if (error.canceled) throw error;
            writes.push(() => forget.run(row.hash));
            bad.push(row.hash);
            badCount++;
          }
          continue;
        }

        const timestamp = Date.now();
        writes.push(() => mark.run(timestamp, row.hash));
        good.push({ hash:row.hash, verifiedAt:new Date(timestamp).toISOString() });
        if (primaryBad.has(row.hash)) {
          try {
            progress('Repairing Mochimono');
            await repairPrimaryFromBackup(root, row.hash, Number(row.size));
            primaryBad.delete(row.hash);
            primaryRepaired++;
          } catch (error) {
            if (error.canceled) throw error;
          }
        }
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const write of writes) write();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      if (bad.length) {
        for (const folder of settings.folders) {
          if (folder.destinations.includes(meta.id)) {
            syncIndex.retryCopies(pathKey(folder.path),cloudTarget(folder),meta.id,bad);
          }
        }
      }
      try {
        if (!registered) { await registerBackup(meta); registered = true; }
        await reportReplicas(meta.id, good, bad);
      } catch {}
    }
  } finally { db.close(); }

  let catalog = quickCheckFile(backupCatalogPath(root));
  let catalogRepaired = false;
  if (!catalog.healthy && !catalog.incompatible) {
    try {
      update({ phase:'Repairing backup catalog', checked, total, bad:badCount, repaired, primaryRepaired });
      await saveCatalogSnapshot(root, canceled, true);
      catalog = quickCheckFile(backupCatalogPath(root));
      catalogRepaired = catalog.healthy;
    } catch {}
  }

  await stamp(root, 'lastVerifiedAt', {
    lastVerifyBad:badCount,
    lastVerifyRepaired:repaired,
    lastVerifyPrimaryRepaired:primaryRepaired,
    lastVerifyCatalogHealthy:catalog.healthy,
    lastVerifyCatalogRepaired:catalogRepaired,
    lastVerifyCatalogError:catalog.healthy ? '' : catalog.messages.join('; ').slice(0, 1000)
  });
  update({ phase:'Done', checked, total, bad:badCount, repaired, primaryRepaired, catalogHealthy:catalog.healthy, catalogRepaired });
  return {
    drive:meta.name,
    checked,
    healthy:checked - badCount,
    bad:badCount,
    repaired,
    primaryRepaired,
    catalogHealthy:catalog.healthy,
    catalogRepaired
  };
}

export async function backupRestore(path, update = () => {}) {
  const root = resolve(path);
  const result = await restoreBackup(root, api, update, canceled);
  await stamp(root, 'lastRestoreAt');
  return result;
}

function inventoryStats(root, id) {
  const db = new DatabaseSync(driveDbPath(root), { readOnly:true, timeout:5000 });
  try {
    if (!matchesFormat(db, 204)) throw new Error('Incompatible backup inventory. Initialize a fresh backup.');
    inventoryIdentity(db, id);
    const local = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes, strftime('%Y-%m-%dT%H:%M:%fZ', MIN(verified_at)/1000.0, 'unixepoch') AS oldestVerification FROM objects`).get();
    return { count:Number(local.count), bytes:Number(local.bytes), oldestVerification:local.oldestVerification };
  } finally { db.close(); }
}

export async function backupStatus(path) {
  const root = resolve(path);
  const meta = await readBackup(root);
  return { path:root, meta, local:inventoryStats(root, meta.id) };
}

async function pathInfo(path) {
  const root = resolve(path);
  const fs = await statfs(root);
  let meta = null;
  try { meta = await readBackup(root); } catch {}
  return {
    path:root,
    totalBytes:Number(fs.blocks) * Number(fs.bsize),
    freeBytes:Number(fs.bavail) * Number(fs.bsize),
    managed:Boolean(meta),
    meta
  };
}

async function backupPaths() {
  const candidates = [];
  if (platform() === 'win32') {
    for (let code = 67; code <= 90; code++) candidates.push(`${String.fromCharCode(code)}:\\`);
  } else if (platform() === 'darwin') {
    candidates.push('/');
    try { for (const entry of await readdir('/Volumes', { withFileTypes:true })) if (entry.isDirectory()) candidates.push(join('/Volumes', entry.name)); } catch {}
  } else {
    candidates.push('/');
    for (const base of ['/mnt', join('/media', userInfo().username), join('/run/media', userInfo().username)]) {
      try { for (const entry of await readdir(base, { withFileTypes:true })) if (entry.isDirectory()) candidates.push(join(base, entry.name)); } catch {}
    }
  }
  return [...new Set([...settings.backups, ...candidates])];
}

// Return each selected drive as soon as its identity is known, without
// waiting for other mount points (or reading unrelated inventories).
export async function findBackupDrives(ids) {
  const waiting = new Map(ids.map(id => [id,Promise.withResolvers()]));
  const paths = await backupPaths();
  const probes = paths.map(async path => {
    try {
      const info = await pathInfo(path);
      const id = info.meta?.id;
      if (!waiting.has(id) || settings.disconnectedBackups.includes(id)) return;
      const local = inventoryStats(path,id);
      waiting.get(id).resolve({...info,local});
    } catch {}
  });
  Promise.all(probes).then(() => {
    for (const entry of waiting.values()) entry.resolve(null);
  });
  return id => waiting.get(id).promise;
}

export async function backupLocations() {
  const locations = await Promise.all((await backupPaths()).map(async path => {
    try {
      const info = await pathInfo(path);
      if (!info.managed || settings.disconnectedBackups.includes(info.meta.id)) return;
      return {...info,local:inventoryStats(path,info.meta.id)};
    } catch {}
  }));
  return locations.filter(Boolean);
}

export const backupContents = inspectBackup;
