import { createHash, randomUUID } from 'node:crypto';
import { hashFile as readHash } from './file-hash.js';
import { driveReadStream } from './drive-read.js';
import { installFile, writeJsonFile } from './durable-file.js';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, statfs } from 'node:fs/promises';
import { userInfo, platform } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { api, canceled, forgetBackup, now, rememberBackup, settings } from './agent-context.js';
import { inspectBackup, restoreBackup } from './restore.js';

const controlPath = root => join(root, '.mochimono');
const driveMetaPath = root => join(controlPath(root), 'drive.json');
const driveDbPath = root => join(controlPath(root), 'inventory.sqlite');
const backupCatalogPath = root => join(controlPath(root), 'catalog.sqlite');
const backupObjectPath = (root, hash) => join(controlPath(root), 'objects', hash.slice(0, 2), hash);

function quickCheck(db) {
  try {
    const rows = db.prepare('PRAGMA quick_check').all();
    const messages = rows.map(row => String(Object.values(row)[0] ?? '')).filter(Boolean);
    return { healthy:messages.length === 1 && messages[0] === 'ok', messages };
  } catch (error) {
    return { healthy:false, messages:[error.message] };
  }
}

function quickCheckFile(path) {
  if (!existsSync(path)) return { healthy:false, messages:['Database is missing'] };
  let db;
  try {
    db = new DatabaseSync(path, { readOnly:true, timeout:5000 });
    return quickCheck(db);
  } catch (error) {
    return { healthy:false, messages:[error.message] };
  } finally {
    try { db?.close(); } catch {}
  }
}

function openInventory(root, create = false) {
  if (!create && !existsSync(driveDbPath(root))) throw new Error('This backup inventory is missing.');
  const db = new DatabaseSync(driveDbPath(root), { timeout:5000 });
  db.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS objects (
      hash TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      stored_at TEXT NOT NULL,
      verified_at TEXT
    ) STRICT;
    PRAGMA user_version = 1;
  `);
  return db;
}

export async function readBackup(root) {
  return JSON.parse(await readFile(driveMetaPath(resolve(root)), 'utf8'));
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

  if (existsSync(driveMetaPath(root))) {
    if (!existsSync(driveDbPath(root))) throw new Error('This backup inventory is missing.');
    const meta = await readBackup(root);
    if (configure) {
      const nextName = String(name || '').trim();
      if (nextName) meta.name = nextName;
      if (quota !== null) meta.quotaBytes = quota;
      await writeBackup(root, meta);
    }
    await rememberBackup(root, meta.id);
    let remote = null;
    try { remote = await registerBackup(meta); } catch {}
    return { path:root, meta, remote, existing:true, configured:configure };
  }

  await mkdir(controlPath(root), { recursive:true });
  const meta = {
    format:1,
    id:randomUUID(),
    name:String(name || basename(root) || root),
    quotaBytes:quota || 0,
    createdAt:now()
  };
  await writeBackup(root, meta);
  openInventory(root, true).close();
  await rememberBackup(root, meta.id);
  let remote = null;
  try { remote = await registerBackup(meta); } catch {}
  return { path:root, meta, remote, existing:false };
}

export async function backupDisconnect(path) {
  const root = resolve(path);
  let meta = null;
  try { meta = await readBackup(root); } catch {}
  await forgetBackup(root, meta?.id || '');
  if (meta?.id) {
    try { await api(`/api/drives/${encodeURIComponent(meta.id)}`, { method:'DELETE' }); } catch {}
  }
  return { path:root, id:meta?.id || '', disconnected:true };
}

async function downloadVerified(hash, expectedSize, destination) {
  canceled();
  const response = await api(`/api/objects/${hash}`);
  const temp = `${destination}.tmp-${process.pid}-${Date.now()}`;
  await mkdir(dirname(destination), { recursive:true });
  const digest = createHash('sha256');
  let size = 0;
  const verifier = new Transform({
    transform(chunk, encoding, callback) {
      digest.update(chunk);
      size += chunk.length;
      callback(null, chunk);
    }
  });
  const source = Readable.fromWeb(response.body);
  source.on('error', () => {});
  try {
    await pipeline(source, verifier, createWriteStream(temp, { flags:'wx' }));
    canceled();
    if (digest.digest('hex') !== hash || size !== expectedSize) throw new Error(`Verification failed for ${hash}`);
    await installFile(temp, destination);
  } catch (error) {
    await rm(temp, { force:true }).catch(() => {});
    throw error;
  }
}

async function reportReplicas(id, replicas) {
  if (replicas.length) await api(`/api/drives/${encodeURIComponent(id)}/replicas`, { method:'POST', body:{ replicas } });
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

async function saveCatalogSnapshot(root) {
  canceled();
  const response = await api('/api/catalog/export');
  const target = backupCatalogPath(root);
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  const source = Readable.fromWeb(response.body);
  source.on('error', () => {});
  try {
    await pipeline(source, createWriteStream(temp, { flags:'wx' }));
    canceled();
    await installFile(temp, target);
  } catch (error) {
    await rm(temp, { force:true }).catch(() => {});
    throw error;
  }
}

const hashFile = path => readHash(path, { check:canceled });

export async function backupVerify(path, update = () => {}) {
  const root = resolve(path);
  const meta = await readBackup(root);
  await rememberBackup(root, meta.id);
  const primaryBad = await serverBadHashes();
  const db = openInventory(root);
  const inventory = quickCheck(db);
  if (!inventory.healthy) {
    db.close();
    throw new Error(`Backup inventory failed SQLite integrity check: ${inventory.messages.join('; ')}`);
  }
  const total = db.prepare('SELECT COUNT(*) AS n FROM objects').get().n;
  const page = db.prepare('SELECT hash, size FROM objects WHERE hash>? ORDER BY hash LIMIT 512');
  const save = db.prepare('INSERT INTO objects(hash, size, stored_at, verified_at) VALUES(?, ?, ?, ?) ON CONFLICT(hash) DO UPDATE SET size=excluded.size, stored_at=excluded.stored_at, verified_at=excluded.verified_at');
  const mark = db.prepare('UPDATE objects SET verified_at = ? WHERE hash = ?');
  const forget = db.prepare('DELETE FROM objects WHERE hash = ?');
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
        let ok = false;
        try {
          ok = (await stat(object)).size === Number(row.size) && await hashFile(object) === row.hash;
        } catch (error) {
          if (error.canceled) throw error;
        }

        if (!ok) {
          try {
            progress('Repairing backup');
            await downloadVerified(row.hash, Number(row.size), object);
            const timestamp = now();
            writes.push(() => save.run(row.hash, Number(row.size), timestamp, timestamp));
            good.push({ hash:row.hash, verifiedAt:timestamp });
            repaired++;
          } catch (error) {
            if (error.canceled) throw error;
            writes.push(() => forget.run(row.hash));
            bad.push(row.hash);
            badCount++;
          }
          continue;
        }

        const timestamp = now();
        writes.push(() => mark.run(timestamp, row.hash));
        good.push({ hash:row.hash, verifiedAt:timestamp });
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
      try {
        if (!registered) { await registerBackup(meta); registered = true; }
        await reportReplicas(meta.id, good);
        if (bad.length) await api(`/api/drives/${encodeURIComponent(meta.id)}/replicas/remove`, { method:'POST', body:{ hashes:bad } });
      } catch {}
    }
  } finally { db.close(); }

  let catalog = quickCheckFile(backupCatalogPath(root));
  let catalogRepaired = false;
  if (!catalog.healthy) {
    try {
      update({ phase:'Repairing backup catalog', checked, total, bad:badCount, repaired, primaryRepaired });
      await saveCatalogSnapshot(root);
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
  const result = await restoreBackup(root, api, update);
  await stamp(root, 'lastRestoreAt');
  return result;
}

function inventoryStats(root) {
  const db = new DatabaseSync(driveDbPath(root), { readOnly:true, timeout:5000 });
  try {
    const local = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes, MIN(verified_at) AS oldestVerification FROM objects').get();
    return { count:Number(local.count), bytes:Number(local.bytes), oldestVerification:local.oldestVerification };
  } finally { db.close(); }
}

export async function backupStatus(path) {
  const root = resolve(path);
  return { path:root, meta:await readBackup(root), local:inventoryStats(root) };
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

async function roots() {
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
  const result = [];
  for (const path of [...new Set(candidates)]) {
    try { result.push(await pathInfo(path)); } catch {}
  }
  return result;
}

export async function backupLocations() {
  const disconnected = new Set(settings.disconnectedBackups || []);
  const discovered = new Map((await roots()).map(item => [item.path, item]));
  const result = [];
  for (const path of new Set([...settings.backups, ...discovered.keys()])) {
    try {
      const info = discovered.get(path) || await pathInfo(path);
      if (!info.managed || disconnected.has(String(info.meta?.id || ''))) continue;
      result.push({ ...info, local:inventoryStats(path) });
    } catch {}
  }
  return result;
}

export const backupContents = inspectBackup;
