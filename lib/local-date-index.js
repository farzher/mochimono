import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathKey, settings, SYNC_INDEX_PATH } from './agent-context.js';
import { backgroundWorkAllowed } from './background-work.js';
import { withDriveRead } from './drive-read.js';
import { publishLocalCatalogChange } from './local-catalog-events.js';
import { localDisplayDate } from '../web/local-date.js';
import { extractMetadata } from './media-metadata.js';
import { isMediaFile } from './mime.js';
import { isSourceExcluded } from './source-exclusions.js';
import { openSyncIndex } from './sync-index.js';

export async function readIndexedDate(root, row) {
  const path = resolve(root, row.path);
  const base = pathKey(root);
  if (!pathKey(path).startsWith(base.endsWith(sep) ? base : base + sep)) return null;
  return withDriveRead(path, async () => {
    const info = await stat(path);
    if (!info.isFile() || info.size !== row.size || Math.trunc(info.mtimeMs) !== row.mtimeMs) return null;
    let metadata;
    if (isMediaFile(path)) {
      metadata = await extractMetadata(path).catch(() => null);
      const latest = await stat(path);
      if (latest.size !== info.size || latest.mtimeMs !== info.mtimeMs || latest.ino !== info.ino) return null;
    }
    return { row, timeline:localDisplayDate(row.path, row.mtimeMs, info.birthtimeMs, metadata, root) };
  }).catch(() => null);
}

export function startLocalDateIndex() {
  const cursors = new Map();
  async function cycle() {
    let delay = 5000;
    try {
      if (!existsSync(SYNC_INDEX_PATH) || !backgroundWorkAllowed()) return;
      delay = 30_000;
      const folders = [
        ...settings.folders.map(folder => ({ path:folder.path, key:pathKey(folder.path), importId:folder.importId, protected:true })),
        ...settings.browseFolders.map(path => ({ path, key:`browse:${pathKey(path)}` }))
      ];
      const index = openSyncIndex(SYNC_INDEX_PATH);
      try {
        for (const folder of folders) {
          if (!existsSync(folder.path) || !backgroundWorkAllowed()) continue;
          const after = cursors.get(folder.key) || '';
          const rows = index.pendingDates(folder.key, after, 96);
          const results = [];
          let last = after;
          for (const row of rows) {
            if (!backgroundWorkAllowed()) break;
            last = row.path;
            if (isSourceExcluded(folder.path, row.path)) continue;
            const result = await readIndexedDate(folder.path, row);
            if (result) results.push(result);
          }
          const more = last !== after && (rows.length === 96 || last !== rows.at(-1).path);
          cursors.set(folder.key, more ? last : '');
          if (more) delay = 500;
          for (const row of index.saveDates(folder.key, results)) {
            publishLocalCatalogChange({ ...row, rootPath:folder.path, relativePath:row.path, importId:folder.importId, backupIntent:folder.protected });
          }
        }
      } finally { index.close(); }
    } catch (error) {
      console.warn(`Mochimono timeline dates: ${error.message}`);
    } finally {
      setTimeout(cycle, delay).unref();
    }
  }
  setTimeout(cycle, 2000).unref();
}
