import { settings } from './agent-context.js';
import { backupObjectPath, openBackup } from './restore.js';

export function backupThumbnailCandidates(hashes) {
  const wanted = [...new Set((hashes || []).map(String).filter(hash => /^[a-f0-9]{64}$/.test(hash)))];
  const result = new Map();
  if (!wanted.length) return result;

  for (const root of settings.backups) {
    const unresolved = wanted.filter(hash => !result.has(hash));
    if (!unresolved.length) break;
    let db;
    try {
      db = openBackup(root, { optional:true, timeout:1000 });
      if (!db) continue;
      const rows = db.prepare(`
        SELECT b.hash, b.size,
               COALESCE(o.mime, 'application/octet-stream') AS mime,
               COALESCE(MIN(s.filename), b.hash) AS filename
        FROM backup_inventory.objects b
        LEFT JOIN objects o ON o.hash = b.hash
        LEFT JOIN sources s ON s.object_hash = b.hash
        WHERE b.hash IN (SELECT value FROM json_each(?))
        GROUP BY b.hash, b.size, o.mime
      `).iterate(JSON.stringify(unresolved));
      for (const row of rows) {
        result.set(row.hash, {
          hash: row.hash,
          filename: row.filename || row.hash,
          mime: row.mime || 'application/octet-stream',
          candidate: {
            kind: 'backup', path: backupObjectPath(root, row.hash), size: Number(row.size) || 0,
            mime: row.mime || 'application/octet-stream', root
          }
        });
      }
    } catch {
      // An unavailable/corrupt backup must not interrupt visible thumbnail work.
    } finally {
      db?.close();
    }
  }
  return result;
}
