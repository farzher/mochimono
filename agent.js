import { createReadStream, openAsBlob } from 'node:fs';
import { opendir, stat } from 'node:fs/promises';
import { networkInterfaces, platform } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { api, cancelJob, currentJob, DEFAULT_SERVER_URL, DEVICE, json, pathKey, persistSettings, preemptBackgroundJob, readJson, serverState, settings, startJob } from './lib/agent-context.js';
import { backgroundWorkStatus, noteBackgroundActivity } from './lib/background-work.js';
import { holdWorkFocus, noteWorkRequested } from './lib/work-demand.js';
import { subscribeLocalCatalogStream } from './lib/local-catalog-events.js';
import { addFolder, destinationEstimate, folderFor, folderStats, folderSyncActivityStamp, queueFolderSync, removeFolder, resetCloudSync, startSyncService, stopFolderSync } from './lib/agent-sync.js';
import { backupContents, backupDisconnect, backupInit, backupLocations, backupRestore, backupStatus, backupVerify } from './lib/agent-backups.js';
import { invalidateClientProviders } from './lib/client-provider-cache.js';
import { pickFolder } from './lib/folder-picker.js';
import { handleSourceExclusions } from './lib/source-exclusion-routes.js';
import { ignoredFoldersForSource, isIgnoredFolderPath, isSourceExcluded, sourceExclusions } from './lib/source-exclusions.js';
import { folderFingerprint } from './web/folder-fingerprint.js';
import { startThumbnailAgent, thumbnailAgentStatus } from './lib/thumbnail-agent.js';
import { handleProtectionAgent, startProtectionAgent } from './lib/protection-agent.js';
import { prepareDriveReads } from './lib/drive-read.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const WEB_DIR = join(ROOT, 'agent-web');
const HOST_OVERRIDE = String(process.env.MOCHIMONO_AGENT_HOST || '').trim();
const PORT = Number(process.env.MOCHIMONO_AGENT_PORT || 8646);
const desiredHost = () => HOST_OVERRIDE || (settings.lanAccess ? '0.0.0.0' : '127.0.0.1');
let activeHost = desiredHost();
let deviceIdentityReconciled = false;
let connectionRevision = 0;
let providerThumbsPromise = null;
let browseFoldersPromise = null;
let clientImportPromise = null;
let clientGatewayPromise = null;
let libraryBackgroundPromise = null;
let compressionDefaultsPromise = null;
let browseServiceStarted = false;
let syncServiceStarted = false;

const providerThumbs = () => providerThumbsPromise ||= import('./lib/provider-thumbs.js');
const clientImport = () => clientImportPromise ||= import('./client-import.js');
const clientGateway = () => clientGatewayPromise ||= import('./client-gateway.js');
const libraryBackground = () => libraryBackgroundPromise ||= import('./lib/library-background.js');
const compressionDefaults = () => compressionDefaultsPromise ||= import('./lib/compression-defaults.js');

function ensureSyncService() {
  if (syncServiceStarted) return;
  syncServiceStarted = true;
  Promise.resolve(startThumbnailAgent()).catch(error => console.error('Thumbnail agent failed to start:', error));
  startSyncService();
}

async function browseFolders(startService = false) {
  const module = await (browseFoldersPromise ||= import('./lib/browse-folders.js'));
  if (startService && !browseServiceStarted) {
    browseServiceStarted = true;
    module.startBrowseService(invalidateClientProviders);
  }
  return module;
}

const browseScope = path => String(settings.browseFolderScopes?.[pathKey(path)] || '').toLowerCase() === 'all' ? 'all' : 'media';
const configuredBrowsePath = path => settings.browseFolders.find(item => pathKey(item) === pathKey(path));

async function* nativeFolderEntries(root, prefix = '') {
  const dir = await opendir(join(root, prefix));
  for await (const entry of dir) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = join(root, path);
    if (entry.name === '.mochimono' || isIgnoredFolderPath(fullPath) || isSourceExcluded(root, fullPath)) continue;
    if (entry.isDirectory()) {
      yield { path };
      yield* nativeFolderEntries(root, path);
    } else if (entry.isFile()) {
      yield { path, file:await openAsBlob(fullPath) };
    } else {
      throw Object.assign(new Error('The chosen folder contains a link or special file and can’t be matched.'), { status:400 });
    }
  }
}

function clientImportRoute(pathname) {
  return pathname === '/api/client/folder-tree' ||
    pathname.startsWith('/api/client/import/') ||
    pathname.startsWith('/api/client/browser-') ||
    pathname.startsWith('/api/video-optimize/cloud-');
}

async function handleLazyClientImport(req, res, url) {
  if (!clientImportRoute(url.pathname)) return false;
  return (await clientImport()).handleClientImport(req, res, url);
}

async function handleLazyClientGateway(req, res, url) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const thumb = /^\/api\/thumbs\/([a-f0-9]{64})$/.exec(url.pathname);
    if (thumb) {
      const local = url.searchParams.get('local') === '1';
      // A revision identifies a Cloud preview. Don't inspect the local cache or
      // initialize background workers for a browser-cacheable read.
      if (!local && url.searchParams.has('rev')) {
        await (await clientGateway()).proxyApi(req, res, url);
        return true;
      }
      if (await (await providerThumbs()).serveProviderThumbnail(req, res, thumb[1])) return true;
      if (local) {
        res.setHeader('cache-control', 'no-store');
        json(res, 404, { error:'Thumbnail not cached locally' });
        return true;
      }
      await (await clientGateway()).proxyApi(req, res, url);
      return true;
    }
    const object = /^\/api\/objects\/([a-f0-9]{64})$/.exec(url.pathname);
    if (object) {
      await (await clientGateway()).serveClientObject(req, res, url, object[1]);
      return true;
    }
  }
  if ((req.method === 'POST' && url.pathname === '/api/thumbs/check') ||
      (req.method === 'GET' && ((url.pathname === '/api/client/locations' && url.searchParams.has('hash')) ||
        /^\/api\/provenance\/[a-f0-9]{64}$/.test(url.pathname)))) {
    return (await clientGateway()).handleClientGateway(req, res, url);
  }
  await compressionDefaults();
  const [gateway, background] = await Promise.all([clientGateway(), libraryBackground()]);
  background.startLibraryBackground().catch(error => console.error('Library background failed', error));
  return gateway.handleClientGateway(req, res, url);
}

function lanUrls() {
  if (activeHost === '127.0.0.1' || activeHost === 'localhost') return [];
  const urls = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      urls.push(`http://${entry.address}:${PORT}`);
    }
  }
  return [...new Set(urls)];
}

function staticType(path) {
  if (path.endsWith('.html')) return 'text/html; charset=utf-8';
  if (path.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (path.endsWith('.css')) return 'text/css; charset=utf-8';
  if (path.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

async function serveStatic(res, pathname) {
  const relativePath = pathname === '/' ? '/index.html' : pathname;
  const file = resolve(WEB_DIR, `.${relativePath}`);
  if (file !== WEB_DIR && !file.startsWith(`${WEB_DIR}${sep}`)) return false;
  try {
    const info = await stat(file);
    if (!info.isFile()) return false;
    res.writeHead(200, { 'content-type':staticType(file), 'content-length':info.size, 'cache-control':'no-cache' });
    createReadStream(file).pipe(res);
    return true;
  } catch { return false; }
}

function visibleFolders() {
  return [
    ...settings.folders.map(folder => ({ ...folder, protected:true })),
    ...settings.browseFolders.map(path => ({ path, importId:null, lastSynced:null, protected:false, scope:browseScope(path) }))
  ].map(folder => {
    const path = pathKey(folder.path);
    const parents = settings.folders.filter(parent => {
      const root = pathKey(parent.path);
      return root !== path && path.startsWith(root.endsWith(sep) ? root : root + sep) && !isSourceExcluded(parent.path,folder.path);
    }).map(({path,scope,destinations}) => ({path,scope,destinations}));
    return {...folder,parents,ignoredPathCount:sourceExclusions(folder.path).length + ignoredFoldersForSource(folder.path).length};
  });
}

function sameLocalPath(a, b) {
  if (!a || !b) return false;
  const clean = value => {
    const path = resolve(String(value));
    return platform() === 'win32' ? path.toLowerCase() : path;
  };
  return clean(a) === clean(b);
}

async function takeOverBackgroundJob(path) {
  const job = currentJob();
  if (!job || job.status !== 'running' || !job.background) return false;
  if (job.progress?.path && sameLocalPath(job.progress.path, path)) {
    job.background = false;
    return true;
  }
  if (!preemptBackgroundJob()) return false;
  for (let attempt = 0; attempt < 20 && currentJob()?.status === 'running'; attempt++) {
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
  }
  return false;
}

async function reconcileDeviceIdentity() {
  if (deviceIdentityReconciled || !settings.token) return;
  const aliases = new Set((settings.deviceAliases || []).map(String).filter(Boolean));
  if (DEVICE && DEVICE.toLowerCase() !== settings.device.toLowerCase()) aliases.add(DEVICE);
  let complete = true;
  for (const alias of aliases) {
    if (!alias || alias.toLowerCase() === settings.device.toLowerCase()) continue;
    try {
      await api('/api/device-identity/rename', { method:'POST', body:{ from:alias, to:settings.device }, signal:AbortSignal.timeout(2000) });
      settings.deviceAliases = settings.deviceAliases.filter(item => item.toLowerCase() !== alias.toLowerCase());
    } catch {
      complete = false;
    }
  }
  if (complete) {
    deviceIdentityReconciled = true;
    await persistSettings();
  }
}

async function openNativePath(path, selectFile = false) {
  const target = resolve(String(path || ''));
  const info = await stat(target).catch(() => null);
  if (selectFile ? !info?.isFile() : !info?.isDirectory()) {
    throw Object.assign(new Error(selectFile ? 'File is unavailable' : 'Folder is unavailable'), { status:404 });
  }

  let command;
  let args;
  if (platform() === 'win32') {
    command = 'explorer.exe';
    args = selectFile ? [`/select,${target}`] : [target];
  } else if (platform() === 'darwin') {
    command = 'open';
    args = selectFile ? ['-R', target] : [target];
  } else {
    command = 'xdg-open';
    args = [selectFile ? resolve(target, '..') : target];
  }

  await new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { detached:true, stdio:'ignore', windowsHide:false });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolvePromise();
    });
  });
}

async function lightweightDrives() {
  if (settings.token) {
    try { return await api('/api/drives'); }
    catch {}
  }
  const backups = await backupLocations();
  return {
    drives:backups.map(item => ({
      id:item.meta?.id || item.path,
      name:item.meta?.name || item.path,
      lastSeen:item.meta?.lastBackupAt || null,
      storedCount:Number(item.local?.count) || 0,
      storedBytes:Number(item.local?.bytes) || 0,
      verifiedCount:0,
      oldestVerifiedAt:item.local?.oldestVerification || null,
      lastVerifiedAt:item.meta?.lastVerifiedAt || null
    }))
  };
}

const activityListeners = new Set();
let activityTimer = null;
let activitySampling = false;
let lastActivityStamp = '';
let lastActivityPing = 0;
let lastInventorySample = 0;
let lastProgress;

async function sampleActivity() {
  if (activitySampling || !activityListeners.size) return;
  activitySampling = true;
  try {
    const job = currentJob();
    // The job publishes immutable progress snapshots. Stream only the latest one;
    // don't rebuild settings, history and folder inventory for every byte update.
    if (job?.status === 'running' && job.progress && job.progress !== lastProgress) {
      lastProgress = job.progress;
      const data = JSON.stringify({ id:job.id, progress:job.progress });
      for (const send of activityListeners) send(`event: progress\ndata: ${data}\n\n`);
    }
    if (Date.now() - lastInventorySample < 1400) return;
    lastInventorySample = Date.now();
    const remote = thumbnailAgentStatus();
    const local = (await providerThumbs()).providerThumbnailQueueStatus();
    const browse = settings.browseFolders.length ? (await browseFolders()).browseActivityStamp() : [];
    const background = backgroundWorkStatus();
    const stamp = JSON.stringify([job?.id, job?.status, job?.cancelRequested, job?.background, job?.queue?.map(item => item.id),
      remote.active, remote.pendingUploads, remote.urgent, remote.queued, remote.cloudWaiting,
      local.active, local.urgent, local.background,
      background.mode, background.allowed, browse, folderSyncActivityStamp(), settings.server, Boolean(settings.token),
      settings.folders.map(folder => [folder.path, folder.lastError, folder.lastSynced]), settings.browseFolders]);
    if (stamp !== lastActivityStamp) {
      lastActivityStamp = stamp;
      for (const send of activityListeners) send('event: change\ndata: {}\n\n');
    }
    if (Date.now() - lastActivityPing >= 25_000) {
      lastActivityPing = Date.now();
      for (const send of activityListeners) send(': heartbeat\n\n');
    }
  } catch (error) {
    console.warn('Activity status:', error.message);
  } finally { activitySampling = false; }
}

function streamActivity(res, focused) {
  const release = focused ? holdWorkFocus() : null;
  res.writeHead(200, { 'content-type':'text/event-stream', 'cache-control':'no-store', 'x-accel-buffering':'no' });
  const send = event => {
    if (res.destroyed) return;
    if (res.writableLength > 512 * 1024) res.destroy();
    else res.write(event);
  };
  const unsubscribe = subscribeLocalCatalogStream(send);
  activityListeners.add(send);
  activityTimer ||= setInterval(sampleActivity, 500);
  activityTimer.unref();
  res.once('close', () => {
    activityListeners.delete(send);
    unsubscribe();
    if (release) {
      release();
      noteBackgroundActivity();
    }
    if (!activityListeners.size) {
      clearInterval(activityTimer);
      activityTimer = null;
    }
  });
  send('event: change\ndata: {}\n\n');
}

async function handleLocalApi(req, res, url) {
  if (await handleSourceExclusions(req, res, url)) return true;

  if (req.method === 'POST' && url.pathname === '/api/thumbnail-activity') {
    (await providerThumbs()).noteProviderThumbnailActivity();
    json(res, 200, { ok:true });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/activity/events') {
    streamActivity(res, url.searchParams.get('focused') === '1');
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/state') {
    const usage = url.searchParams.get('usage') === '1';
    if (usage || url.searchParams.get('health') === '1') {
      const connection = { server:settings.server, hasToken:Boolean(settings.token), device:settings.device, connectionRevision };
      json(res, 200, { settings:connection, server:await serverState({stats:usage}) });
      return true;
    }
    const remotePreviews = thumbnailAgentStatus();
    const localPreviews = (await providerThumbs()).providerThumbnailQueueStatus();
    json(res, 200, {
      settings:{
        server:settings.server, hasToken:Boolean(settings.token), device:settings.device,
        uploadWorkers:settings.uploadWorkers, idleOnly:settings.idleOnly, folders:visibleFolders(),
        lanAccess:activeHost !== '127.0.0.1' && activeHost !== 'localhost',
        lanAccessLocked:Boolean(HOST_OVERRIDE),
        lanUrls:lanUrls()
      },
      ...(url.searchParams.get('local') === '1' ? {} : { server:await serverState({ stats:true }) }),
      background:backgroundWorkStatus(),
      previews:{ ...remotePreviews,
        active:remotePreviews.active + localPreviews.active,
        urgent:remotePreviews.urgent + localPreviews.urgent,
        queued:remotePreviews.queued + localPreviews.background,
        waitingForIdle:remotePreviews.waitingForIdle },
      job:currentJob()
    });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/drives') {
    json(res, 200, await lightweightDrives());
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/settings') {
    const body = await readJson(req);
    if (body.idleOnly !== undefined && typeof body.idleOnly !== 'boolean') return json(res, 400, { error:'idleOnly must be a boolean' });
    const previousDevice = settings.device;
    const previousServer = settings.server;
    const previousToken = settings.token;
    const previousLanAccess = settings.lanAccess;
    if (body.server !== undefined) settings.server = String(body.server || DEFAULT_SERVER_URL).trim().replace(/\/$/, '');
    if (body.token !== undefined) settings.token = String(body.token || '');
    if (body.device !== undefined) {
      const nextDevice = String(body.device || DEVICE).trim() || DEVICE;
      if (nextDevice.toLowerCase() !== previousDevice.toLowerCase()) settings.deviceAliases = [...new Set([...(settings.deviceAliases || []), previousDevice])];
      settings.device = nextDevice;
    }
    if (body.uploadWorkers !== undefined) {
      const workers = Number(body.uploadWorkers);
      if (![1, 2, 4].includes(workers)) return json(res, 400, { error:'Upload concurrency must be 1, 2, or 4' });
      settings.uploadWorkers = workers;
    }
    if (body.idleOnly !== undefined) settings.idleOnly = body.idleOnly;
    if (body.lanAccess !== undefined && !HOST_OVERRIDE) settings.lanAccess = body.lanAccess === true;
    const connectionChanged = settings.server !== previousServer || settings.token !== previousToken;
    if (connectionChanged) resetCloudSync();
    await persistSettings();

    const deviceChanged = settings.device !== previousDevice;
    const lanChanged = !HOST_OVERRIDE && settings.lanAccess !== previousLanAccess;
    if (connectionChanged || deviceChanged) {
      connectionRevision++;
      deviceIdentityReconciled = false;
      await reconcileDeviceIdentity();
    }

    if (settings.token && deviceChanged) {
      const ids = [...new Set(settings.folders.map(folder => folder.importId).filter(Boolean))];
      await Promise.allSettled(ids.map(id => api(`/api/imports/${id}`, { method:'POST', body:{ sourceName:settings.device } })));
    }
    if (settings.token && (connectionChanged || deviceChanged)) settings.folders.forEach(folder => queueFolderSync(folder.path, undefined, 0));
    if (connectionChanged || deviceChanged) invalidateClientProviders();
    json(res, 200, { ok:true, lanAccess:settings.lanAccess });
    if (lanChanged) setTimeout(() => rebindServer(desiredHost()).catch(error => console.error('Could not change LAN access:', error)), 40);
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/revoke-self') {
    if (settings.token) await api('/api/auth/revoke-self', { method:'POST', signal:AbortSignal.timeout(3000) }).catch(() => {});
    settings.token = '';
    resetCloudSync();
    connectionRevision++;
    deviceIdentityReconciled = false;
    await persistSettings();
    invalidateClientProviders();
    json(res, 200, { ok:true });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/job/cancel') {
    const { id } = await readJson(req);
    const running = currentJob();
    const browse = settings.browseFolders.length ? await browseFolders() : null;
    if (!id || (!browse?.stopBrowseJob(id) && !cancelJob(id))) {
      return json(res, 409, { error:'Task is no longer running' });
    }
    if (running?.id === id) await stopFolderSync(running.progress?.path);
    json(res, 200, { ok:true });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/pick-folder') {
    const multiple = url.searchParams.get('multiple') === '1';
    const picked = await pickFolder({ multiple, title:multiple ? 'Choose folders for Mochimono' : 'Choose a folder for Mochimono' });
    const paths = multiple ? picked : picked ? [picked] : [];
    json(res, 200, { path:paths[0] || null, paths });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/open-folder') {
    const body = await readJson(req);
    if (!body.path) json(res, 400, { error:body.select ? 'File required' : 'Folder required' });
    else {
      await openNativePath(body.path, body.select === true);
      json(res, 200, { ok:true });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/folder-stats') {
    const browseStats = settings.browseFolders.length ? await (await browseFolders()).browseFolderStats() : [];
    const protectedFolders = await folderStats();
    json(res, 200, {
      folders:[...protectedFolders.map(folder => ({ ...folder, protected:true })), ...browseStats]
    });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/browse-folders/thumbnail-failures') {
    json(res, 200, { failures:await (await browseFolders()).browseThumbnailFailures() });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/browse-folders/thumbnails/retry') {
    const body = await readJson(req);
    const retried = (await browseFolders(true)).retryBrowseThumbnail(body.root, body.path, body.hash);
    json(res, retried ? 200 : 409, retried ? { retried } : { error:'This preview is no longer eligible for retry.' });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/folders/destination-estimate') {
    const body = await readJson(req);
    const folder = body.path && folderFor(body.path);
    if (!folder || !Array.isArray(body.destinations) || !body.destinations.length ||
        body.destinations.some(id => typeof id !== 'string' || !id || id.length > 128)) {
      json(res,400,{error:'Choose a folder and destination'});
      return true;
    }
    json(res,200,await destinationEstimate(folder,body.destinations,body.scope));
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/folders') {
    const body = await readJson(req);
    if (!body.path) json(res, 400, { error:'Choose a folder' });
    else {
      const folder = await addFolder(body.path, body.scope, body.backupSchedule, body.destinations);
      ensureSyncService();
      invalidateClientProviders();
      json(res, 200, { folder });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/folders/browse') {
    const body = await readJson(req);
    if (!body.path) json(res,400,{ error:'Folder required' });
    else {
      const browse = await browseFolders(true);
      const source = folderFor(body.path);
      if (!source) return json(res,404,{ error:'Backup folder not found' });
      const folder = source.path;
      const needsCheck = await removeFolder(folder, body.scope || source.scope);
      browse.resumeBrowseFolder(folder, needsCheck);
      invalidateClientProviders();
      json(res,200,{ folder });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/folders/sync') {
    noteWorkRequested();
    const body = await readJson(req);
    const protectedFolder = body.path ? folderFor(body.path) : null;
    const browseFolder = body.path ? configuredBrowsePath(body.path) : null;
    if (protectedFolder) {
      ensureSyncService();
      const continuing = await takeOverBackgroundJob(protectedFolder.path);
      if (!continuing) queueFolderSync(protectedFolder.path, undefined, 0, true);
      json(res, 200, { ok:true });
    } else if (browseFolder) {
      const browse = await browseFolders(true);
      const continuing = await takeOverBackgroundJob(browseFolder);
      if (!continuing) await browse.addBrowseFolder(browseFolder, browseScope(browseFolder));
      json(res, 200, { ok:true });
    } else json(res, 404, { error:'Folder not found' });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/folders/remove') {
    const body = await readJson(req);
    if (!body.path) json(res, 400, { error:'Folder required' });
    else {
      const folder = folderFor(body.path);
      if (folder) {
        if (folder.importId) await api(`/api/protection/imports/${folder.importId}/keep`,{method:'POST',body:{}});
        await removeFolder(body.path);
      } else if (configuredBrowsePath(body.path)) await (await browseFolders(true)).removeBrowseFolder(body.path);
      else return json(res, 404, { error:'Folder not found' });
      invalidateClientProviders();
      json(res, 200, { ok:true });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/browse-folders') {
    const body = await readJson(req);
    if (!body.path) json(res, 400, { error:'Choose a folder' });
    else {
      const path = await (await browseFolders(true)).addBrowseFolder(body.path, body.scope);
      invalidateClientProviders();
      json(res, 200, { path });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/browse-folders/link-browser') {
    const { path, fingerprint, scope } = await readJson(req);
    if (typeof path !== 'string' || !isAbsolute(path) || !/^[a-f0-9]{64}$/.test(fingerprint) || !['all','media'].includes(scope)) {
      json(res, 400, { error:'Choose a local folder.' });
      return true;
    }
    const root = resolve(path);
    if (isIgnoredFolderPath(root)) {
      json(res, 409, { error:'The chosen folder is ignored on this device.' });
      return true;
    }
    if (await folderFingerprint(nativeFolderEntries(root)) !== fingerprint) {
      json(res, 409, { error:'The folders don’t match. The browser folder was kept. Choose another folder or add this one separately.' });
      return true;
    }
    const protectedFolder = folderFor(root);
    const existingScope = protectedFolder ? protectedFolder.scope : configuredBrowsePath(root) ? browseScope(root) : null;
    if (existingScope && existingScope !== scope) {
      json(res, 409, { error:'The chosen source has a different “Library includes” setting. Match the settings before switching.' });
      return true;
    }
    if (!existingScope) {
      await (await browseFolders(true)).addBrowseFolder(root, scope);
      invalidateClientProviders();
    }
    json(res, 200, { path:root });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/browse-folders/index') {
    noteWorkRequested();
    const body = await readJson(req);
    const path = body.path ? configuredBrowsePath(body.path) : null;
    if (!path) json(res, 404, { error:'Folder not found' });
    else {
      const continuing = await takeOverBackgroundJob(path);
      if (!continuing) await (await browseFolders(true)).addBrowseFolder(path, browseScope(path));
      json(res, 200, { ok:true });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/browse-folders/protect') {
    noteWorkRequested();
    const body = await readJson(req);
    if (!body.path) json(res, 400, { error:'Folder required' });
    else {
      const folder = await (await browseFolders(true)).protectBrowseFolder(body.path, (path,scope) => addFolder(path,scope,body.backupSchedule,body.destinations));
      ensureSyncService();
      invalidateClientProviders();
      json(res, 200, { folder });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/browse-folders/remove') {
    const body = await readJson(req);
    if (!body.path) json(res, 400, { error:'Folder required' });
    else {
      await (await browseFolders(true)).removeBrowseFolder(body.path);
      invalidateClientProviders();
      json(res, 200, { ok:true });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/backups') {
    json(res, 200, { backups:await backupLocations() });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/backup/status') {
    const path = url.searchParams.get('path');
    if (!path) json(res, 400, { error:'Backup folder required' });
    else json(res, 200, await backupStatus(path));
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/backup/contents') {
    const path = url.searchParams.get('path');
    if (!path) json(res, 400, { error:'Backup folder required' });
    else json(res, 200, await backupContents(path));
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backup/init') {
    const body = await readJson(req);
    if (!body.path) json(res, 400, { error:'Choose a backup folder' });
    else {
      const result = await backupInit(body.path, body.name, body.configure === true, body.quotaBytes);
      invalidateClientProviders();
      json(res, 200, result);
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backup/disconnect') {
    const body = await readJson(req);
    if (!body.path) json(res, 400, { error:'Choose a backup location' });
    else {
      const result = await backupDisconnect(body.path);
      invalidateClientProviders();
      json(res, 200, result);
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backup/verify') {
    const body = await readJson(req);
    if (!body.path) json(res, 400, { error:'Choose a backup location' });
    else startJob(res, 'verify', `Verify ${body.path}`, async update => {
      const result = await backupVerify(body.path, update);
      invalidateClientProviders();
      return result;
    });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backup/restore') {
    const body = await readJson(req);
    if (!body.path) json(res, 400, { error:'Choose a backup location' });
    else startJob(res, 'restore', `Restore ${body.path}`, async update => {
      const result = await backupRestore(body.path, update);
      invalidateClientProviders();
      return result;
    });
    return true;
  }

  return false;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      if (await handleProtectionAgent(req, res, url) || res.headersSent) return;
      if (await handleLocalApi(req, res, url) || res.headersSent) return;
      if (await handleLazyClientImport(req, res, url)) return;
      if (await handleLazyClientGateway(req, res, url)) return;
    } else {
      if (await serveStatic(res, decodeURIComponent(url.pathname))) return;
      if ((url.pathname === '/files' || url.pathname.startsWith('/files/')) && await handleLazyClientGateway(req, res, url)) return;
    }
    json(res, 404, { error:'Not found' });
  } catch (error) {
    if (error.status === 503 || error.status === 504) console.warn(error.message);
    else console.error(error);
    if (!res.headersSent) json(res, error.status || 500, { error:error.message || 'Internal error' });
    else if (!res.destroyed) res.destroy();
  }
});

function listenServer(host) {
  return new Promise((resolvePromise, reject) => {
    const onError = error => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolvePromise();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(PORT, host);
  });
}

async function rebindServer(host) {
  if (host === activeHost) return;
  const previousHost = activeHost;
  await new Promise((resolvePromise, reject) => server.close(error => error ? reject(error) : resolvePromise()));
  try {
    await listenServer(host);
    activeHost = host;
  } catch (error) {
    try {
      await listenServer(previousHost);
      activeHost = previousHost;
    } catch {}
    throw error;
  }
  console.log(`Mochimono Agent listening on ${activeHost}:${PORT}`);
  for (const url of lanUrls()) console.log(`LAN: ${url}`);
}

function openBrowser(url) {
  if (process.env.MOCHIMONO_NO_OPEN === '1') return;
  try {
    const child = platform() === 'win32'
      ? spawn('cmd', ['/c', 'start', '', url], { detached:true, stdio:'ignore' })
      : platform() === 'darwin'
        ? spawn('open', [url], { detached:true, stdio:'ignore' })
        : spawn('xdg-open', [url], { detached:true, stdio:'ignore' });
    child.unref();
  } catch {}
}

prepareDriveReads();
listenServer(activeHost).then(() => {
  void serverState().then(state => {
    if (state.online) return reconcileDeviceIdentity();
  }).catch(error => console.warn('Device identity update:', error.message));
  const browserHost = activeHost === '0.0.0.0' ? '127.0.0.1' : activeHost;
  const url = `http://${browserHost}:${PORT}`;
  console.log(`Mochimono Agent: ${url}`);
  for (const lanUrl of lanUrls()) console.log(`LAN: ${lanUrl}`);
  console.log(`Server: ${settings.server}`);
  openBrowser(url);
  startProtectionAgent().catch(error => console.error('Protection agent failed', error));
  if (settings.folders.length) ensureSyncService();
  if (settings.browseFolders.length) browseFolders(true).catch(error => console.error('Browse service failed', error));
}).catch(error => {
  console.error(`Could not start Mochimono Agent on ${activeHost}:${PORT}:`, error);
  if (process.env.MOCHIMONO_TRAY === '1') process.exit(1);
  process.exitCode = 1;
});
