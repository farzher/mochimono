import { statfs } from 'node:fs/promises';
import { backing } from './storage-tier.js';
import { DATA_DIR, db, yieldToBrowse } from './server-context.js';
import { initializeQuota, quotaStats, sampleCommittedUsage } from './server-quota.js';

import { catalogRows } from './server-io.js';

const diskInterval = 60_000;
const damaged = db.prepare(`SELECT COUNT(*) AS count FROM object_integrity i WHERE i.status IN ('missing','corrupt')
  AND EXISTS(SELECT 1 FROM objects WHERE id=i.object_id AND state='active')`);
let disk, integrity, diskWork, usageWork, nextDisk = 0, nextUsage = 0;

async function sampleDisk(includeDisk) {
  await yieldToBrowse();
  try { integrity = { damagedOriginals:(await catalogRows(damaged, []))[0].count }; }
  catch (error) { console.warn('Storage integrity counts:', error.message); }
  if (!includeDisk) return;
  const started = Date.now();
  const storage = await statfs(DATA_DIR);
  const at = Date.now();
  if (at - started >= 1000) console.warn(`Storage statfs: ${at - started} ms`);
  disk = { capacity:Number(storage.blocks) * Number(storage.bsize), free:Number(storage.bavail) * Number(storage.bsize), at };
}

export function storageStats(includeDisk = true) {
  const now = Date.now();
  const quota = quotaStats();
  if (quota.storedMediaBytes == null && !quota.usagePending && !usageWork && now >= nextUsage) {
    usageWork = yieldToBrowse().then(includeDisk ? initializeQuota : sampleCommittedUsage).catch(error => {
      console.warn('Storage usage sample:', error.message);
    }).finally(() => {
      nextUsage = Date.now() + 30_000;
      usageWork = null;
    });
  }
  if (!diskWork && now >= nextDisk) {
    diskWork = sampleDisk(includeDisk).catch(error => console.warn('Storage disk sample:', error.message)).finally(() => {
      nextDisk = Date.now() + diskInterval;
      diskWork = null;
    });
  }
  const space = disk && now - disk.at <= diskInterval * 2 ? disk : null;
  const diskPending = includeDisk && !space && Boolean(diskWork);
  return {
    damagedOriginals:null, ...integrity, ...quota, s3:backing?.status(),
    usagePending:quota.usagePending || Boolean(usageWork), diskPending,
    diskSampledAt:space?.at ?? null,
    diskCapacityBytes:space?.capacity ?? null,
    diskFreeBytes:space?.free ?? null,
    capacityBytes:quota.quotaBytes ?? space?.capacity ?? null,
    freeBytes:space && (!quota.quotaBytes || quota.quotaFreeBytes != null)
      ? Math.min(quota.quotaFreeBytes ?? Infinity,space.free) : null
  };
}
