import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { backupCatalogPath, backupObjectPath, driveDbPath, openBackup, readBackup } from './restore.js';
import { api, json, pathKey, readJson, serverState, settings } from './agent-context.js';
import { browseRootKey } from './browse-folders.js';
import { preferDate, sourceTimeline, timelineFields } from '../web/local-date.js';
import { isSourceExcluded } from './source-exclusions.js';
import { mimeFor } from './mime.js';
import { localCandidates } from './local-locations.js';
import { syncIndex, indexReader } from './sync-index.js';

const CACHE_VALID_MS = 2000;
const PROVIDER_CATALOG_VERSION = 2;
const snapshots = new Map();
const builds = new Map();
let cacheGeneration = 0;
let serverCache = null;
let serverBuildPromise = null;

const cleanPath = value => String(value || '').replaceAll('\\', '/').replace(/^\/+/, '');
const lower = value => String(value || '').trim().toLocaleLowerCase();


function pageStart(items, after, hashFor) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (hashFor(items[mid]) <= after) low = mid + 1;
    else high = mid;
  }
  return low;
}

async function fileStamp(path) {
  try {
    const info = await stat(path);
    return `${Math.trunc(info.mtimeMs)}:${info.size}`;
  } catch { return 'missing'; }
}

async function serverVersion() {
  try { return String((await api('/api/catalog/version', { signal:AbortSignal.timeout(10_000) })).version || ''); }
  catch { return 'offline'; }
}

async function providerVersion(remoteOnly) {
  const version = await serverVersion();
  const roots = [];
  const parts = [
    `provider:${PROVIDER_CATALOG_VERSION}`,
    version,
    settings.device,
    ...(!remoteOnly ? [
      `local:r${syncIndex.revision()}`,
      ...settings.folders.map(folder => `protected:${pathKey(folder.path)}`),
      ...settings.browseFolders.map(path => `browse:${pathKey(path)}`)
    ] : [])
  ];
  for (const root of settings.backups) {
    const [catalog, inventory] = await Promise.all([fileStamp(backupCatalogPath(root)), fileStamp(driveDbPath(root))]);
    if (catalog === 'missing' || inventory === 'missing') continue;
    parts.push(root, catalog, inventory);
    roots.push(root);
  }
  return { roots, version, key:parts.join('|') };
}

async function serverSnapshot(version) {
  const key = `${settings.server}\0${settings.token}\0${version}`;
  if (serverCache?.key === key) return serverCache.data;
  if (serverBuildPromise) return serverBuildPromise;
  const pending = readServerSnapshot(version);
  serverBuildPromise = pending;
  try {
    const data = await pending;
    if (data.online || version === 'offline') serverCache = { key, data };
    return data;
  } finally { if (serverBuildPromise === pending) serverBuildPromise = null; }
}

async function readServerSnapshot(version) {
  try {
    const sources = api('/api/imports', { signal:AbortSignal.timeout(5000) }).catch(() => ({ imports:[] }));
    const files = [];
    let after = '';
    do {
      const page = await api(`/api/catalog?limit=5000&after=${encodeURIComponent(after)}`, { signal:AbortSignal.timeout(15_000) });
      files.push(...(page.files || []));
      after = page.nextAfter || '';
    } while (after);

    const { imports } = await sources;
    return { online:true, version, files, imports:imports || [] };
  } catch {
    return { online:false, version:'offline', files:[], imports:[] };
  }
}

function backupRows(root) {
  const db = openBackup(root, { optional:true });
  if (!db) return { files:[], details:new Map() };
  try {
    const files = db.prepare(`
      SELECT b.hash, b.size, strftime('%Y-%m-%dT%H:%M:%fZ', b.verified_at/1000.0, 'unixepoch') AS verifiedAt,
             COALESCE(o.mime, 'application/octet-stream') AS mime,
             strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(o.created_at, b.stored_at)/1000.0, 'unixepoch') AS createdAt,
             COALESCE(MIN(coalesce(s.display_name,s.leaf)), b.hash) AS filename,
             COALESCE(MIN((sf.prefix || s.leaf)), '') AS originalPath,
             CASE WHEN MIN(COALESCE(ir.root_path, '')) = MAX(COALESCE(ir.root_path, '')) THEN MIN(ir.root_path) END AS rootPath,
             MIN(s.mtime) AS mtime,
             strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(MAX(s.created_at), o.created_at, b.stored_at)/1000.0, 'unixepoch') AS addedAt,
             mm.captured_at AS capturedAt, mm.source AS embeddedSource,
             COALESCE(t.width, 0) AS width, COALESCE(t.height, 0) AS height,
             EXISTS (SELECT 1 FROM reviewed_hashes rh WHERE rh.digest=b.digest) AS reviewed
      FROM backup_inventory.objects b
      LEFT JOIN objects o ON o.digest=b.digest
      LEFT JOIN source_entries s ON s.object_id=o.id
      LEFT JOIN source_folders sf ON sf.id=s.folder_id
      LEFT JOIN import_roots ir ON ir.import_id = sf.import_id
      LEFT JOIN media_metadata mm ON mm.object_id=o.id
      LEFT JOIN thumbnails t ON t.object_id=o.id
      GROUP BY b.digest
      ORDER BY b.digest
    `).all().map(row => ({ ...row, ...sourceTimeline(row) }));
    const sources = db.prepare(`
      SELECT o.hash, s.original_path AS path, s.filename, s.mtime,
             i.source_name AS sourceName, strftime('%Y-%m-%dT%H:%M:%fZ', i.created_at/1000.0, 'unixepoch') AS importedAt,
             COALESCE(ir.device_name, i.source_name) AS deviceName, COALESCE(ir.root_path, '') AS rootPath
      FROM sources s
      JOIN imports i ON i.id = s.import_id
      JOIN objects o ON o.id=s.object_id JOIN backup_inventory.objects b ON b.digest=o.digest
      LEFT JOIN import_roots ir ON ir.import_id = i.id
      ORDER BY o.digest, i.id, s.original_path
    `).all();
    const details = new Map();
    for (const source of sources) {
      if (!details.has(source.hash)) details.set(source.hash, []);
      details.get(source.hash).push(source);
    }
    return { files, details };
  } finally { db.close(); }
}

function localRows() {
  const protectedRoots = settings.folders.map(folder => ({
    key: pathKey(folder.path), path: folder.path, protected: true, name: basename(folder.path) || folder.path
  }));
  const browseRoots = settings.browseFolders.map(path => ({
    key: browseRootKey(path), path, protected: false, name: basename(path) || path
  }));
  const roots = [...protectedRoots, ...browseRoots];
  if (!roots.length) return { rows: [], roots };
  const byKey = new Map(roots.map(root => [root.key, root]));
  const rows = indexReader.prepare(`
    SELECT root, path, size, mtime_ms AS mtimeMs, date_ms AS dateMs, date_source AS dateSource,
           id, content_hash AS contentHash,
           COALESCE(NULLIF(content_hash,''), id) AS hash
    FROM files JOIN roots USING(root_id)
    ORDER BY root,path
  `).all()
    .map(row => ({ ...row, provider: byKey.get(row.root) }))
    .filter(row => row.provider);
  return { rows, roots };
}

function cleanRelativePath(value) {
  const parts = cleanPath(value).split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..')) throw Object.assign(new Error('Invalid folder path'), { status: 400 });
  return parts.join('/');
}

function foldersForSource(sourceRows, source, path, recursive) {
  const clean = cleanRelativePath(path);
  const prefix = clean ? `${clean}/` : '';
  const folders = new Map();
  const files = [];
  for (const row of sourceRows || []) {
    const original = cleanPath(row.originalPath || row.path);
    if (!original.startsWith(prefix)) continue;
    if (recursive) {
      files.push({ hash:row.hash, originalPath:original });
      continue;
    }
    const rest = original.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash >= 0) {
      const name = rest.slice(0, slash);
      const folder = folders.get(name) || { name, files:0, preview:'' };
      folder.files++;
      if (!folder.preview && /^(image|video)\//.test(row.mime)) folder.preview = row.hash;
      folders.set(name, folder);
    } else files.push({
      hash: row.hash, size: Number(row.size) || 0, mime: row.mime || 'application/octet-stream',
      createdAt: row.createdAt, filename: row.filename || basename(original), originalPath: original,
      mtime: row.mtime, fileDate:row.fileDate, dateSource:row.dateSource, capturedAt:row.capturedAt,
      reviewed: Boolean(row.reviewed), backupCount: Number(row.backupCount) || 0,
      serverStored: Boolean(row.serverStored)
    });
  }
  return {
    source, path: clean,
    folders: [...folders.values()].sort((a, b) => a.name.localeCompare(b.name)),
    files: recursive ? files : files.sort((a, b) => String(a.filename).localeCompare(String(b.filename)))
  };
}

function mergeFolderResponses(primary, extra, recursive) {
  if (!primary) return extra;
  const folders = new Map();
  for (const folder of [...(primary.folders || []), ...(extra.folders || [])]) {
    const previous = folders.get(folder.name);
    folders.set(folder.name, { ...folder, files:(previous?.files || 0) + Number(folder.files || 0), preview:previous?.preview || folder.preview });
  }
  const files = new Map();
  for (const file of [...(primary.files || []), ...(extra.files || [])]) files.set(`${file.hash}:${file.originalPath || file.filename}`, file);
  return {
    source: primary.source || extra.source, path: primary.path || extra.path || '',
    folders: [...folders.values()].sort((a, b) => a.name.localeCompare(b.name)),
    files: recursive ? [...files.values()] : [...files.values()].sort((a, b) => String(a.filename).localeCompare(String(b.filename)))
  };
}

async function buildSnapshot(roots, remoteOnly, version) {
  const server = await serverSnapshot(version);
  const files = new Map();
  const importRows = new Map();
  const sourceRows = new Map();
  const backups = new Map();
  const localCounts = new Map();
  let synthetic = -1;

  const serverImportByName = new Map(server.imports.map(item => [lower(item.sourceName), Number(item.id)]));
  for (const item of server.imports) importRows.set(Number(item.id), { ...item, id: Number(item.id) });

  const syntheticImport = (key, name, createdAt = '') => {
    if (importRows.has(key)) return importRows.get(key).id;
    const id = synthetic--;
    const item = { id, sourceName: String(name || 'Source'), createdAt: createdAt || new Date(0).toISOString(), files: 0, referencedBytes: 0, providerKey: key };
    importRows.set(key, item);
    return id;
  };

  const addSourceRow = (importId, row) => {
    if (!sourceRows.has(importId)) sourceRows.set(importId, []);
    sourceRows.get(importId).push(row);
  };

  const ensureFile = raw => {
    const existing = files.get(raw.hash);
    if (existing) {
      if (preferDate(existing, raw)) {
        existing.fileDate = raw.fileDate;
        existing.dateSource = raw.dateSource;
        existing.capturedAt = raw.capturedAt || null;
      }
      return existing;
    }
    const file = {
      hash: String(raw.hash), size: Number(raw.size) || 0, mime: raw.mime || 'application/octet-stream',
      createdAt: raw.createdAt || raw.fileDate || new Date(0).toISOString(), filename: raw.filename || raw.hash,
      originalPath: raw.originalPath || '', fileDate: raw.fileDate || raw.createdAt || new Date(0).toISOString(),
      addedAt: raw.addedAt || raw.createdAt || raw.fileDate || new Date(0).toISOString(), dateSource: raw.dateSource || 'imported',
      capturedAt: raw.capturedAt || null, width: Number(raw.width) || 0, height: Number(raw.height) || 0,
      importIds: [], exactImportIds: [], searchText: String(raw.searchText || ''), reviewed: Boolean(raw.reviewed),
      backupCount: Number(raw.backupCount) || 0, serverStored: Boolean(raw.serverStored)
    };
    if (file.dateSource === 'filesystem.unknown') file.createdAt = file.fileDate = file.addedAt = null;
    files.set(file.hash, file);
    return file;
  };

  for (const raw of server.files) {
    const file = ensureFile(raw);
    file.previewReady = raw.previewReady === true;
    file.previewRevision = raw.previewRevision || null;
    file.compactHash = raw.compactHash;
    file.lifecycle = raw.lifecycle;
    file.protectionState = raw.protectionState;
    file.protected = raw.protected;
    file.importIds = Array.isArray(raw.importIds) ? raw.importIds.map(Number) : String(raw.importIds || '').split(',').map(Number).filter(Boolean);
    file.exactImportIds = Array.isArray(raw.exactImportIds) ? raw.exactImportIds.map(Number) : String(raw.exactImportIds || '').split(',').map(Number).filter(Boolean);
  }

  for (const root of roots) {
    const meta = await readBackup(root).catch(() => ({}));
    const data = backupRows(root);
    const id = String(meta.id || root);
    const replicas = [];
    const previous = backups.get(id);
    const seen = previous && new Set(previous.replicas.map(row => row.hash));
    backups.set(id, { id, name:meta.name || basename(root), lastSeen:meta.lastBackupAt || null, replicas });
    for (const raw of data.files) {
      replicas.push({ hash:raw.hash, verifiedAt:raw.verifiedAt || meta.lastVerifiedAt || null });
      if (!seen?.has(raw.hash)) localCounts.set(raw.hash, (localCounts.get(raw.hash) || 0) + 1);
      const file = ensureFile({ ...raw, serverStored: false });
      if (raw.verifiedAt) file.localBackup = true;
      if (!file.width && raw.width) { file.width = Number(raw.width); file.height = Number(raw.height); }
      const backupSources = data.details.get(raw.hash) || [];
      if (backupSources.length) {
        file.searchText = `${file.searchText} ${backupSources.map(source => `${source.filename} ${source.path} ${source.sourceName} ${source.rootPath}`).join(' ')}`.trim();
        for (const source of backupSources) {
          const matched = serverImportByName.get(lower(source.sourceName));
          const importId = matched || syntheticImport(`backup-source:${lower(source.sourceName)}`, source.sourceName, source.importedAt);
          if (!file.importIds.includes(importId)) file.importIds.push(importId);
          addSourceRow(importId, { ...source, hash: raw.hash, size: raw.size, mime: raw.mime, createdAt: raw.createdAt, fileDate: raw.fileDate, reviewed: raw.reviewed, backupCount: file.backupCount, serverStored: file.serverStored, originalPath: source.path });
        }
      }
    }
  }

  const local = remoteOnly ? { rows:[], roots:[] } : localRows();
  for (const row of local.rows) {
    const provider = row.provider;
    if (isSourceExcluded(provider.path, row.path)) continue;
    const dates = timelineFields(row.dateMs, row.dateSource);
    const date = dates.fileDate;
    const modified = row.mtimeMs ? new Date(Number(row.mtimeMs)).toISOString() : null;
    const file = ensureFile({
      hash: row.hash, size: row.size, mime: mimeFor(row.path), filename: basename(row.path), originalPath: row.path,
      ...dates, createdAt: date, addedAt: date, serverStored: false
    });
    const shouldAddSource = !provider.protected || !file.serverStored;
    if (shouldAddSource) {
      const sourceName = String(settings.device || 'This device');
      const importId = serverImportByName.get(lower(sourceName)) || syntheticImport(`local-device:${lower(sourceName)}`, sourceName, date);
      if (!file.importIds.includes(importId)) file.importIds.push(importId);
      const source = {
        hash: row.hash, path: row.path, originalPath: row.path, filename: basename(row.path), mtime: modified,
        sourceName, importedAt: null, deviceName: sourceName, rootPath: provider.path,
        ...dates, size: row.size, mime: file.mime, createdAt: date, reviewed: file.reviewed,
        backupCount: file.backupCount, serverStored: file.serverStored
      };
      addSourceRow(importId, source);
    }
    file.searchText = `${file.searchText} ${provider.name} ${provider.path} ${row.path}`.trim();
  }

  for (const [key, item] of importRows) {
    if (typeof key === 'number') continue;
    const rows = sourceRows.get(item.id) || [];
    const sizes = new Map(rows.map(row => [row.hash, Number(row.size) || 0]));
    item.files = sizes.size;
    item.referencedBytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  }

  for (const [hash, count] of localCounts) {
    const file = files.get(hash);
    file.backupCount = Math.max(file.backupCount, count);
  }
  const ordered = [...files.values()].sort((a, b) => a.hash.localeCompare(b.hash));
  return {
    serverOnline: server.online,
    files:ordered, byHash:files,
    imports: [...importRows.values()].filter(item => Number(item.files) > 0).sort((a, b) => Number(b.id) - Number(a.id)),
    sourceRows, backups
  };
}

export function invalidateClientProviders() {
  cacheGeneration++;
  snapshots.clear();
}

async function buildProviders(remoteOnly) {
  const generation = cacheGeneration;
  const { roots, version, key } = await providerVersion(remoteOnly);
  const cache = snapshots.get(remoteOnly);
  if (cache?.generation === generation && cache.key === key) {
    cache.checkedAt = Date.now();
    return cache.data;
  }
  const data = await buildSnapshot(roots, remoteOnly, version);
  data.version = data.serverOnline || version === 'offline' ? key : '';
  if (data.version && generation === cacheGeneration) snapshots.set(remoteOnly, { generation, key, data, checkedAt:Date.now() });
  return data;
}

export async function clientProviders(remoteOnly = false) {
  const cache = snapshots.get(remoteOnly);
  if (cache && Date.now() - cache.checkedAt < CACHE_VALID_MS) return cache.data;
  if (builds.has(remoteOnly)) return builds.get(remoteOnly);
  const pending = buildProviders(remoteOnly);
  builds.set(remoteOnly, pending);
  try { return await pending; }
  finally { if (builds.get(remoteOnly) === pending) builds.delete(remoteOnly); }
}

export async function clientProviderVersion(remoteOnly = false) {
  const cache = snapshots.get(remoteOnly);
  if (cache && Date.now() - cache.checkedAt < CACHE_VALID_MS) return cache.data.version;
  return (await providerVersion(remoteOnly)).key;
}

export async function providerCandidate(hash) {
  const local = localCandidates([hash]).get(hash);
  if (local) {
    const info = await stat(local.path).catch(() => null);
    if (info?.isFile() && info.size === local.size && (!Number.isFinite(local.mtimeMs) || Math.trunc(info.mtimeMs) === local.mtimeMs)) return local;
  }
  for await (const { root, path, size, mime } of backupCopies(hash)) {
    return { kind:'backup', path, size, mime:mime || 'application/octet-stream', root };
  }
  return null;
}

async function* backupCopies(hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) return;
  for (const root of settings.backups) {
    const db = openBackup(root, { optional:true });
    if (!db) continue;
    let row;
    try {
      row = db.prepare(`SELECT b.size,strftime('%Y-%m-%dT%H:%M:%fZ', b.verified_at/1000.0, 'unixepoch') AS verifiedAt,o.mime,strftime('%Y-%m-%dT%H:%M:%fZ', o.created_at/1000.0, 'unixepoch') AS createdAt
        FROM backup_inventory.objects b LEFT JOIN objects o ON o.digest=b.digest WHERE b.digest=unhex(?)`).get(hash);
    } finally { db.close(); }
    if (!row) continue;
    const path = backupObjectPath(root, hash);
    const info = await stat(path).catch(() => null);
    if (info?.isFile() && info.size === row.size) yield { ...row, root, path };
  }
}

export async function providerDetails(hash) {
  const remoteRequest = settings.token ? api(`/api/provenance/${hash}`, { signal:AbortSignal.timeout(6000) })
    .catch(error => error.status === 404 ? { serverStored:false } : null) : null;
  const sources = [];
  const backups = [];
  let object = null;
  let date = null;
  const roots = new Map([
    ...settings.folders.map(folder => [pathKey(folder.path), folder.path]),
    ...settings.browseFolders.map(path => [browseRootKey(path), path])
  ]);
  const rows = indexReader.prepare(`SELECT root,path,size,mtime_ms AS mtimeMs,date_ms AS dateMs,date_source AS dateSource FROM files JOIN roots USING(root_id)
    WHERE local_digest=unhex(?) OR (digest<>X'' AND digest=unhex(?)) LIMIT 200`).all(hash,hash);
  for (const row of rows) {
    const rootPath = roots.get(row.root);
    if (!rootPath || isSourceExcluded(rootPath,row.path)) continue;
    const dates = timelineFields(row.dateMs, row.dateSource);
    object ||= { hash,size:row.size,mime:mimeFor(row.path),filename:basename(row.path),createdAt:dates.fileDate };
    if (!date || preferDate(date, dates)) date = { hash, ...dates };
    if (!sources.some(source => source.rootPath === rootPath && (source.path || source.originalPath) === row.path)) {
      sources.push({ hash,path:row.path,originalPath:row.path,filename:basename(row.path),
        mtime:new Date(row.mtimeMs).toISOString(),sourceName:settings.device,deviceName:settings.device,rootPath });
    }
  }
  for await (const row of backupCopies(hash)) {
    const meta = await readBackup(row.root).catch(() => ({}));
    object ||= { hash,size:row.size,mime:row.mime || 'application/octet-stream',createdAt:row.createdAt,filename:hash };
    if (!backups.some(backup => backup.id === meta.id)) backups.push({ id:meta.id,name:meta.name || basename(row.root),verifiedAt:row.verifiedAt });
  }
  const remote = await remoteRequest;
  object = remote?.object || object;
  if (!preferDate(remote?.date, date)) date = remote?.date || date;
  const remoteSources = remote?.sources || [];
  const remoteBackups = remote?.backups || [];
  return object ? { ...remote, object, date,
    sources:[...remoteSources, ...sources.filter(source => !remoteSources.some(item =>
      (item.deviceName || item.sourceName) === source.deviceName && item.rootPath === source.rootPath && (item.path || item.originalPath) === source.path))],
    backups:[...remoteBackups, ...backups.filter(backup => !remoteBackups.some(item => item.id === backup.id))]
  } : null;
}

async function servePath(req, res, candidate) {
  const info = await stat(candidate.path);
  const headers = { 'content-type': candidate.mime || 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600' };
  const range = String(req.headers.range || '');
  if (!range) {
    res.writeHead(200, { ...headers, 'content-length': info.size });
    if (req.method === 'HEAD') return res.end();
    createReadStream(candidate.path).pipe(res);
    return;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) { res.writeHead(416, { 'content-range': `bytes */${info.size}` }); return res.end(); }
  let start = match[1] ? Number(match[1]) : 0;
  let end = match[2] ? Number(match[2]) : info.size - 1;
  if (!match[1] && match[2]) { start = Math.max(0, info.size - Number(match[2])); end = info.size - 1; }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= info.size) {
    res.writeHead(416, { 'content-range': `bytes */${info.size}` }); return res.end();
  }
  end = Math.min(end, info.size - 1);
  res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${info.size}`, 'content-length': end - start + 1 });
  if (req.method === 'HEAD') return res.end();
  createReadStream(candidate.path, { start, end }).pipe(res);
}

export async function handleClientProviderApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/health') {
    const snapshot = await clientProviders();
    json(res, 200, { ok: true, serverOnline: snapshot.serverOnline });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/stats') {
    const server = await serverState({ stats:true });
    if (server.stats) json(res, 200, server.stats);
    else {
      const totals = indexReader.prepare('SELECT COUNT(*) AS objects, COALESCE(SUM(size),0) AS bytes FROM files').get();
      json(res, 200, { ...totals, capacityBytes:0, freeBytes:0 });
    }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/catalog/version') {
    json(res, 200, { version: await clientProviderVersion(url.searchParams.get('remote') === '1') });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/catalog') {
    const remoteOnly = url.searchParams.get('remote') === '1';
    const snapshot = await clientProviders(remoteOnly);
    if (remoteOnly && !snapshot.version) {
      json(res, 503, { error:'Cloud catalog unavailable' });
      return true;
    }
    const after = String(url.searchParams.get('after') || '');
    const limit = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit') || 5000)));
    const safeStart = after ? pageStart(snapshot.files, after, file => file.hash) : 0;
    const files = snapshot.files.slice(safeStart, safeStart + limit);
    json(res, 200, { files, nextAfter: files.length === limit ? files.at(-1).hash : null, version: snapshot.version });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/imports') {
    json(res, 200, { imports: (await clientProviders(url.searchParams.get('remote') === '1')).imports });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/client/server-hashes') {
    const snapshot = await clientProviders(true);
    json(res, 200, { hashes: snapshot.files.filter(file => file.serverStored).map(file => file.hash) });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/drives') {
    const [snapshot, remote] = await Promise.all([
      clientProviders(), api('/api/drives', { signal:AbortSignal.timeout(5000) }).catch(() => ({ drives:[] }))
    ]);
    const drives = new Map((remote.drives || []).map(drive => [String(drive.id), drive]));
    for (const { replicas, ...backup } of snapshot.backups.values()) {
      if (drives.has(backup.id)) continue;
      let storedBytes = 0, verifiedCount = 0, oldestVerifiedAt = null, lastVerifiedAt = null;
      for (const { hash, verifiedAt } of replicas) {
        storedBytes += snapshot.byHash.get(hash).size;
        if (!verifiedAt) continue;
        verifiedCount++;
        if (!oldestVerifiedAt || verifiedAt < oldestVerifiedAt) oldestVerifiedAt = verifiedAt;
        if (!lastVerifiedAt || verifiedAt > lastVerifiedAt) lastVerifiedAt = verifiedAt;
      }
      drives.set(backup.id, { ...backup, storedCount:replicas.length, storedBytes, verifiedCount, oldestVerifiedAt, lastVerifiedAt });
    }
    json(res, 200, { drives: [...drives.values()] });
    return true;
  }
  const driveFiles = /^\/api\/drives\/([^/]+)\/files$/.exec(url.pathname);
  if (driveFiles && req.method === 'GET') {
    const snapshot = await clientProviders();
    const id = decodeURIComponent(driveFiles[1]);
    const replicas = snapshot.backups.get(id)?.replicas || [];
    const after = String(url.searchParams.get('after') || '');
    const limit = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit') || 5000)));
    const start = after ? pageStart(replicas, after, row => row.hash) : 0;
    const page = replicas.slice(start, start + limit);
    json(res, 200, { files: page, nextAfter: page.length === limit ? page.at(-1).hash : null });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/file-dates') {
    const body = await readJson(req, 512 * 1024);
    const hashes = Array.isArray(body.hashes) ? body.hashes.map(String).slice(0, 5000) : [];
    const snapshot = await clientProviders();
    json(res, 200, { dates: hashes.map(hash => snapshot.byHash.get(hash)).filter(Boolean).map(file => ({
      hash: file.hash, fileDate: file.fileDate, dateSource: file.dateSource, capturedAt: file.capturedAt || null
    })) });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/folders') {
    const importId = Number(url.searchParams.get('import'));
    const snapshot = await clientProviders();
    const source = snapshot.imports.find(item => Number(item.id) === importId);
    if (!source) { json(res, 404, { error: 'Source not found' }); return true; }
    const recursive = url.searchParams.get('recursive') === '1';
    const origins = recursive ? snapshot.imports.filter(item => item.sourceName === source.sourceName) : [source];
    const serverId = origins.find(item => Number(item.id) >= 1)?.id;
    const query = new URLSearchParams({ import:String(serverId || importId), path:url.searchParams.get('path') || '' });
    if (recursive) query.set('recursive', '1');
    const rows = origins.flatMap(item => snapshot.sourceRows.get(Number(item.id)) || []);
    const provider = foldersForSource(rows, source, query.get('path'), recursive);
    if (serverId && snapshot.serverOnline) {
      let server = null;
      try { server = await api(`/api/folders?${query}`); } catch {}
      json(res, 200, mergeFolderResponses(server, provider, recursive));
    } else json(res, 200, provider);
    return true;
  }
  const provenance = /^\/api\/provenance\/([a-f0-9]{64})$/.exec(url.pathname);
  if (provenance && req.method === 'GET') {
    const data = await providerDetails(provenance[1]);
    json(res, data ? 200 : 404, data || { error: 'File not found' });
    return true;
  }
  const deleteMatch = /^\/api\/objects\/([a-f0-9]{64})\/delete$/.exec(url.pathname);
  if (deleteMatch && req.method === 'POST') {
    const snapshot = await clientProviders();
    const file = snapshot.byHash.get(deleteMatch[1]);
    if (file && !file.serverStored) {
      json(res, 409, { error: 'This file is only in a local folder or backup. Delete it from that location directly.' });
      return true;
    }
    return false;
  }
  const object = /^\/api\/objects\/([a-f0-9]{64})$/.exec(url.pathname);
  if (object && (req.method === 'GET' || req.method === 'HEAD')) {
    const candidate = await providerCandidate(object[1]);
    if (!candidate) return false;
    await servePath(req, res, candidate);
    return true;
  }
  return false;
}