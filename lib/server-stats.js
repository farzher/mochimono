import { statfs } from 'node:fs/promises';
import { DATA_DIR, db, yieldToBrowse } from './server-context.js';
import { quotaStats } from './server-quota.js';

const catalogInterval = 5 * 60_000;
const diskInterval = 60_000;
const activeTotals = db.prepare('SELECT objects, bytes FROM active_totals WHERE singleton=1');
const seedTotals = db.prepare(`INSERT INTO active_totals
  SELECT 1, COUNT(*), COALESCE(SUM(size),0) FROM objects WHERE state='active'`);
const damaged = db.prepare(`SELECT COUNT(*) AS count FROM object_integrity i WHERE i.status IN ('missing','corrupt')
  AND EXISTS(SELECT 1 FROM objects WHERE hash=i.hash AND state='active')`);
let catalog, disk, integrity, catalogWork, diskWork, nextCatalog = 0, nextDisk = 0;

async function sampleCatalog() {
  await yieldToBrowse();
  let totals = activeTotals.get();
  if (!totals) {
    // Seed once; subsequent changes to active originals maintain the row.
    seedTotals.run();
    totals = activeTotals.get();
  }
  catalog = { ...totals, catalogSampledAt:Date.now() };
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
