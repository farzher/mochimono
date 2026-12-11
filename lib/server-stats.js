import { statfs } from 'node:fs/promises';
import { DATA_DIR, db, yieldToBrowse } from './server-context.js';
import { quotaStats } from './server-quota.js';

const catalogInterval = 5 * 60_000;
const diskInterval = 60_000;
const pageSize = 512;
const active = "SELECT hash,size FROM objects INDEXED BY objects_active_size WHERE state='active'";
const first = db.prepare(`${active} ORDER BY size DESC,hash LIMIT ?`);
const tied = db.prepare(`${active} AND size=? AND hash>? ORDER BY hash LIMIT ?`);
const smaller = db.prepare(`${active} AND size<? ORDER BY size DESC,hash LIMIT ?`);
const damaged = db.prepare(`SELECT COUNT(*) AS count FROM object_integrity i WHERE i.status IN ('missing','corrupt')
  AND EXISTS(SELECT 1 FROM objects WHERE hash=i.hash AND state='active')`);
let catalog, disk, integrity, catalogWork, diskWork, nextCatalog = 0, nextDisk = 0;

async function sampleCatalog() {
  // An estimate under concurrent uploads, not a long read transaction that
  // would retain the WAL. Walk the covering index without opening any originals.
  let objects = 0, bytes = 0, cursor;
  for (;;) {
    await yieldToBrowse();
    const rows = cursor ? tied.all(cursor.size,cursor.hash,pageSize) : first.all(pageSize);
    if (cursor && rows.length < pageSize) rows.push(...smaller.all(cursor.size,pageSize - rows.length));
    for (const row of rows) bytes += row.size;
    objects += rows.length;
    if (rows.length < pageSize) break;
    cursor = rows.at(-1);
  }
  catalog = { objects, bytes, catalogSampledAt:Date.now() };
}

async function sampleDisk() {
  await yieldToBrowse();
  try { integrity = { damagedOriginals:damaged.get().count, integritySampledAt:Date.now() }; }
  catch (error) { console.warn('Storage integrity counts:', error.message); }
  const started = Date.now();
  const storage = await statfs(DATA_DIR);
  const at = Date.now();
  if (at - started >= 1000) console.warn(`Storage statfs: ${at - started} ms`);
  disk = { capacity:Number(storage.blocks) * Number(storage.bsize), free:Number(storage.bavail) * Number(storage.bsize), at };
}

export function storageStats() {
  const now = Date.now();
  if (!catalogWork && now >= nextCatalog) {
    catalogWork = sampleCatalog().catch(error => console.warn('Storage catalog sample:', error.message)).finally(() => {
      nextCatalog = Date.now() + (catalog?.catalogSampledAt >= now ? catalogInterval : 60_000);
      catalogWork = null;
    });
  }
  if (!diskWork && now >= nextDisk) {
    diskWork = sampleDisk().catch(error => console.warn('Storage disk sample:', error.message)).finally(() => {
      nextDisk = Date.now() + diskInterval;
      diskWork = null;
    });
  }
  const quota = quotaStats();
  const space = disk && now - disk.at <= diskInterval * 2 ? disk : null;
  return {
    objects:null, bytes:null, damagedOriginals:null, ...catalog, ...integrity, ...quota,
    usageBasis:quota.storedMediaBytes != null ? 'stored-media' : catalog ? 'catalog-originals' : null,
    catalogPending:!catalog && Boolean(catalogWork),
    usagePending:(!catalog && Boolean(catalogWork)) || (!space && Boolean(diskWork)),
    diskPending:!space && Boolean(diskWork),
    usageStale:quota.storedMediaBytes == null && Boolean(catalog && now - catalog.catalogSampledAt > catalogInterval),
    diskSampledAt:space?.at ?? null,
    diskCapacityBytes:space?.capacity ?? null,
    diskFreeBytes:space?.free ?? null,
    capacityBytes:quota.quotaBytes ?? space?.capacity ?? null,
    freeBytes:space && (!quota.quotaBytes || quota.quotaFreeBytes != null)
      ? Math.min(quota.quotaFreeBytes ?? Infinity,space.free) : null
  };
}
