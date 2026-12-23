import { api, json, pathKey, readJson, settings } from './agent-context.js';
import { folderFor, queueFolderSync } from './agent-sync.js';
import { browseFolderFor, browseRootKey, queueBrowseFolder } from './browse-folders.js';
import { invalidateClientProviders } from './client-providers.js';
import { addSourceExclusion, ignoredFolderAffectsSource, ignoredFoldersForSource, purgeExcludedIndex, removeSourceExclusion, setIgnoredFolder, sourceExclusions } from './source-exclusions.js';
import { publishLocalCatalogReset } from './local-catalog-events.js';

function configuredSource(path) {
  const protectedFolder = path ? folderFor(path) : null;
  if (protectedFolder) return { root:protectedFolder.path, protected:true };
  const browseFolder = path ? browseFolderFor(path) : null;
  if (browseFolder) return { root:browseFolder, protected:false };
  return null;
}

function refreshSource(source) {
  const indexRoot = source.protected ? pathKey(source.root) : browseRootKey(source.root);
  purgeExcludedIndex(source.root, indexRoot);
  invalidateClientProviders();
  publishLocalCatalogReset();
  if (source.protected) queueFolderSync(source.root, null, 0, folderFor(source.root)?.backupSchedule !== 'daily', 'Ignored paths changed');
  else queueBrowseFolder(source.root, 0, true);
}

async function trashMatchingBackups(root, matches) {
  const importId = folderFor(root)?.importId;
  if (!importId) return;
  let after = 0;
  do {
    const page = await api(`/api/imports/${importId}/sources?paths=1&after=${after}`);
    const hashes = page.sources.filter(row => matches(row.path)).map(row => row.hash);
    if (hashes.length) await api('/api/protection/trash', { method:'POST', body:{ hashes } });
    after = page.nextAfter;
  } while (after);
}

export async function handleSourceExclusions(req, res, url) {
  const global = url.pathname === '/api/ignored-folders';
  if (!global && url.pathname !== '/api/source-exclusions') return false;

  if (req.method === 'GET') {
    if (global) {
      json(res, 200, { exclusions:settings.ignoredFolders });
      return true;
    }
    const path = url.searchParams.get('path');
    if (!path && url.searchParams.get('all') === '1') {
      const roots = new Set([...settings.folders.map(folder => folder.path), ...settings.browseFolders]);
      const sources = [...roots].map(root => ({ root, exclusions:sourceExclusions(root) })).filter(source => source.exclusions.length);
      json(res, 200, { folders:settings.ignoredFolders, sources });
      return true;
    }
    const source = configuredSource(path);
    if (!source) json(res, 404, { error:'Source folder not found' });
    else json(res, 200, {
      path:source.root, protected:source.protected,
      exclusions:sourceExclusions(source.root), ignoredFolders:ignoredFoldersForSource(source.root)
    });
    return true;
  }

  if (req.method === 'POST') {
    const body = await readJson(req);
    if (global) {
      const added = body.exclude !== undefined;
      const folder = await setIgnoredFolder(added ? body.exclude : body.include, added, trashMatchingBackups);
      if (folder) {
        const sources = [
          ...settings.folders.map(({ path }) => ({ root:path, protected:true })),
          ...settings.browseFolders.map(path => ({ root:path, protected:false }))
        ];
        for (const source of sources) {
          if (ignoredFolderAffectsSource(source.root, folder)) refreshSource(source);
        }
      }
      json(res, 200, { exclusions:settings.ignoredFolders });
      return true;
    }
    const source = configuredSource(body.path);
    if (!source) {
      json(res, 404, { error:'Source folder not found' });
      return true;
    }

    let result;
    if (body.exclude !== undefined) result = await addSourceExclusion(source.root, body.exclude, trashMatchingBackups);
    else if (body.include !== undefined) result = await removeSourceExclusion(source.root, body.include);
    else {
      json(res, 400, { error:'Choose a file, folder, or pattern to exclude' });
      return true;
    }

    if (result.changed) refreshSource(source);
    json(res, 200, {
      ok:true,
      path:source.root,
      protected:source.protected,
      exclusions:sourceExclusions(source.root)
    });
    return true;
  }

  json(res, 405, { error:'Method not allowed' });
  return true;
}
