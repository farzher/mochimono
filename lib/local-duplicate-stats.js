import { indexReader as db } from './sync-index.js';
import { localFolders } from './local-locations.js';

export function localDuplicateStats() {
  const empty = { sourceBytes:0, sourceFiles:0, duplicateBytes:0, duplicateFiles:0, groups:0, hashes:[] };
  const roots = localFolders(false).map(folder => folder.rootKey);
  if (!roots.length) return empty;
  const placeholders = roots.map(() => '?').join(',');
  const totals = db.prepare(`
    SELECT COUNT(*) AS files, COALESCE(SUM(size),0) AS bytes
    FROM files
    WHERE root_id IN (SELECT root_id FROM roots WHERE root IN (${placeholders}))
  `).get(...roots);
  const rows = db.prepare(`
    SELECT content_hash AS hash, MAX(size) AS size, COUNT(*) AS copies
    FROM files
    WHERE root_id IN (SELECT root_id FROM roots WHERE root IN (${placeholders})) AND digest <> X''
    GROUP BY digest HAVING COUNT(*) > 1
  `).iterate(...roots);

  let duplicateBytes = 0;
  let duplicateFiles = 0;
  const hashes = [];
  for (const row of rows) {
    const size = Math.max(0, Number(row.size) || 0);
    const copies = Math.max(0, Number(row.copies) || 0);
    hashes.push(String(row.hash));
    duplicateFiles += copies - 1;
    duplicateBytes += (copies - 1) * size;
  }

  return {
    sourceBytes:Number(totals?.bytes) || 0,
    sourceFiles:Number(totals?.files) || 0,
    duplicateBytes,
    duplicateFiles,
    groups:hashes.length,
    hashes
  };
}
