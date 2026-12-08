import { createHash, randomUUID } from 'node:crypto';
import { hashFile as readHash } from './file-hash.js';
import { directoryEntries, driveReadStream } from './drive-read.js';
import { contentForPath } from './local-content.js';
import { queueProviderThumbnail } from './provider-thumbs.js';
import { existsSync, watch } from 'node:fs';
import { stat, statfs } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { platform } from 'node:os';
import { api, beginJob, canceled, currentJob, invalidateServerState, now, pathKey, persistSettings, preemptBackgroundJob, serverState, setFolderPriority, settings, SYNC_INDEX_PATH } from './agent-context.js';
import { BULK_FOLDER_BYTES, BULK_FOLDER_FILES, settingUpFolders } from './work-demand.js';
import { backgroundWorkAllowed, waitForBackgroundWork } from './background-work.js';
import { localFileId } from './local-file-id.js';
import { publishLocalCatalogChange, publishLocalCatalogReset } from './local-catalog-events.js';
import { isMediaFile, mediaScope, mimeFor } from './mime.js';
import { isIgnoredFolderPath, isSourceExcluded, purgeExcludedIndex } from './source-exclusions.js';
import { openSyncIndex } from './sync-index.js';
import { setThumbnailIngestBusy } from './thumbnail-agent.js';

const FULL_RECONCILE_MS = 24 * 60 * 60 * 1000;
const CLOUD_RECHECK_MS = 30_000;
const LIVE_INDEX_DELAY_MS = 180;
const REMOTE_SETTLE_MS = Math.max(1_000, Number(process.env.MOCHIMONO_REMOTE_SETTLE_MS) || 10_000);
const INGEST_BATCH_FILES = 256;
const CHECK_BATCH_FILES = 1000;
const INGEST_BATCH_BYTES = 256 * 1024 * 1024;
const traceCloud = process.env.MOCHIMONO_TRACE_UPLOADS === '1';
const uploadTrace = message => console.info(`${new Date().toISOString()} Cloud backup: ${message}`);
const configuredUploadWorkers = () => Math.max(1, Math.min(4, Number(process.env.MOCHIMONO_UPLOAD_WORKERS) || Number(settings.uploadWorkers) || 2));
const syncIndex = openSyncIndex(SYNC_INDEX_PATH);
const folderWatchers = new Map();
const pendingSyncs = new Set();
const foregroundSyncs = new Set();
const syncRetries = new Map();
const startupReconciles = new Set();
const syncTimers = new Map();
const dirtyPaths = new Map();
const dirtyAll = new Set();
const localIndexTimers = new Map();
const localIndexPaths = new Map();
const localIndexRunning = new Set();
let pumpTimer = null;
let reconcileTimer = null;
let cloudTimer = null;
let cloudWasOnline = null;
let cloudNeedsLogin = false;
let cloudSyncRetryAt = 0;

const relativeKey = path => {
  const clean = String(path || '').replaceAll('\\', '/').replace(/^\/+/, '');
  return platform() === 'win32' ? clean.toLowerCase() : clean;
};

export const folderFor = path => settings.folders.find(folder => pathKey(folder.path) === pathKey(path));

function transferProgress(doneBytes, totalBytes, startedAt) {
  const elapsed = Math.max(0.1, (Date.now() - startedAt) / 1000);
  const speedBps = doneBytes / elapsed;
  return {
    doneBytes,
    totalBytes,
    speedBps:Math.round(speedBps),
    etaSeconds:speedBps > 0 && doneBytes < totalBytes ? Math.ceil((totalBytes - doneBytes) / speedBps) : 0,
    indeterminate:false
  };
}

function progressReporter(update, base) {
  let last = 0;
  return (patch, force = false) => {
    const time = Date.now();
    if (!force && time - last < 180) return;
    last = time;
    update({ ...base, ...patch });
  };
}

async function* filesUnder(directory, scope, root, onVisit) {
  await waitForBackgroundWork();
  canceled();
  if (isIgnoredFolderPath(directory)) return;
  onVisit(directory, true);
  for await (const entry of directoryEntries(directory)) {
    await waitForBackgroundWork();
    onVisit(directory, false);
    canceled();
    if (entry.name === '.mochimono' || entry.name === '.mochimono-friend') continue;
    const path = join(directory, entry.name);
    if (isSourceExcluded(root, path)) continue;
    if (entry.isDirectory()) yield* filesUnder(path, scope, root, onVisit);
    else if (entry.isFile() && (scope === 'all' || isMediaFile(path))) yield path;
  }
}

function hashFile(path, onProgress) {
  return readHash(path, { progress:onProgress, wait:waitForBackgroundWork, check:canceled });
}

async function uploadFile(record, onProgress, onStall, signal) {
  const path = `/api/objects/${record.hash}`;
  const headers = { 'content-length':String(record.size), 'x-mochimono-mime':record.mime };
  canceled();
  let sent = 0;
  let last = 0;
  let lastChunkAt = Date.now();
  let stage = record.size ? 'request' : 'response';
  const id = traceCloud ? randomUUID() : '';
  const elapsed = { source:0, idle:0, request:0, response:0 };
  let stageAt = lastChunkAt;
  function enter(next) {
    if (id) {
      const time = Date.now();
      elapsed[stage] += time - stageAt;
      stageAt = time;
    }
    stage = next;
  }
  if (id) {
    headers['x-mochimono-upload-id'] = id;
    uploadTrace(`PUT ${id} start (${record.size} bytes)`);
  }
  let outcome = 'failed';
  const stalled = new AbortController();
  // Feed the HTTP client in smaller pieces than the general-purpose drive reader.
  const source = record.size ? driveReadStream(record.path, { end:record.size - 1, chunkSize:256 * 1024 }) : null;
  async function* body() {
    enter('source');
    for await (const chunk of source) {
      enter('idle');
      await waitForBackgroundWork();
      sent += chunk.length;
      enter('request');
      const time = lastChunkAt = Date.now();
      if (time - last >= 180 || sent === record.size) {
        last = time;
        onProgress(sent);
      }
      yield chunk;
      enter('source');
    }
    enter('response');
  }
  const watchdog = setInterval(() => {
    const quietFor = Date.now() - lastChunkAt;
    if (currentJob()?.cancelRequested) {
      stalled.abort(Object.assign(new Error('Canceled'), { canceled:true }));
    } else if (source && currentJob()?.background && !backgroundWorkAllowed()) {
      if (stage === 'idle') onStall('idle');
      lastChunkAt = Date.now();
    } else if (quietFor >= 120_000) {
      stalled.abort(Object.assign(new Error(`Cloud upload stalled: ${record.relative}`, { cause:stage }), { status:504 }));
    } else if (quietFor >= 10_000) onStall(stage);
  }, 2000);
  watchdog.unref();
  try {
    await api(path, {
      method:'PUT', headers,
      body:source ? body() : Buffer.alloc(0), signal:AbortSignal.any([signal, stalled.signal])
    });
    outcome = 'acknowledged';
    canceled();
  } catch (error) {
    throw stalled.signal.reason || error;
  } finally {
    if (id) {
      enter(stage);
      uploadTrace(`PUT ${id} ${outcome} (${sent}/${record.size} bytes fed): ${Object.entries(elapsed).map(([name, ms]) => `${name} ${ms} ms`).join(', ')}`);
    }
    clearInterval(watchdog);
    source?.destroy();
  }
}

function peekDirty(root) {
  const key = pathKey(root);
  return { all:dirtyAll.has(key), paths:dirtyPaths.get(key) || new Set() };
}

function consumeDirty(root) {
  const key = pathKey(root);
  const all = dirtyAll.delete(key);
  const paths = dirtyPaths.get(key) || new Set();
  dirtyPaths.delete(key);
  return { all, paths };
}

function localChangedPath(root, relativePath) {
  const base = resolve(root);
  const target = resolve(base, ...String(relativePath || '').replaceAll('\\', '/').split('/').filter(Boolean));
  const normalize = value => platform() === 'win32' ? value.toLowerCase() : value;
  const baseKey = normalize(base);
  const targetKey = normalize(target);
  const prefix = baseKey.endsWith(sep) ? baseKey : `${baseKey}${sep}`;
  if (targetKey !== baseKey && !targetKey.startsWith(prefix)) return null;
  return target;
}

function publishWatchedRecord(folder, record) {
  publishLocalCatalogChange({
    rootPath:resolve(folder.path),
    relativePath:record.relative,
    size:record.size,
    mtimeMs:record.mtimeMs,
    hash:record.hash,
    importId:folder.importId,
    backupIntent:true,
    contentHashReady:Boolean(record.contentHash)
  });
}

function scheduleLocalIndex(folder, delay = LIVE_INDEX_DELAY_MS) {
  const key = pathKey(folder.path);
  clearTimeout(localIndexTimers.get(key));
  const timer = setTimeout(() => {
    localIndexTimers.delete(key);
    indexWatchedChanges(folder).catch(error => console.warn('Live index failed:', error.message));
  }, Math.max(0, delay));
  timer.unref?.();
  localIndexTimers.set(key, timer);
}

function queueLocalIndex(folder, filename, delay = LIVE_INDEX_DELAY_MS) {
  if (filename == null) return;
  const rel = relativeKey(filename);
  if (!rel || isSourceExcluded(folder.path, rel)) return;
  const key = pathKey(folder.path);
  const pending = localIndexPaths.get(key) || new Set();
  pending.add(rel);
  localIndexPaths.set(key, pending);
  scheduleLocalIndex(folder, delay);
}

async function indexWatchedChanges(folder) {
  const root = resolve(folder.path);
  const rootKey = pathKey(root);
  if (localIndexRunning.has(rootKey)) return scheduleLocalIndex(folder, 120);
  const pending = localIndexPaths.get(rootKey);
  if (!pending?.size) return;
  if (!backgroundWorkAllowed()) return scheduleLocalIndex(folder, 1000);
  localIndexPaths.delete(rootKey);
  localIndexRunning.add(rootKey);
  try {
    for (const relativePath of pending) {
      if (isSourceExcluded(root, relativePath)) continue;
      const path = localChangedPath(root, relativePath);
      if (!path) continue;
      const file = await stat(path).catch(() => null);
      if (!file) {
        if (syncIndex.forget(rootKey, relativePath)) publishLocalCatalogReset();
        continue;
      }
      if (!file.isFile()) continue;
      if (mediaScope(folder.scope) === 'media' && !isMediaFile(path)) {
        if (syncIndex.exclude(rootKey, relativePath)) publishLocalCatalogReset();
        continue;
      }

      const rel = relative(root, path).replaceAll('\\', '/');
      const cachePath = relativeKey(rel);
      const mtimeMs = Math.trunc(file.mtimeMs);
      const previous = syncIndex.get(rootKey, cachePath);
      if (previous && Number(previous.size) === Number(file.size) && Number(previous.mtimeMs) === mtimeMs && previous.hash) {
        publishWatchedRecord(folder, { relative:rel, size:file.size, mtimeMs, hash:String(previous.hash), contentHash:previous.contentHash });
        continue;
      }

      const hash = localFileId(root, cachePath, file);
      syncIndex.saveBrowse(rootKey, cachePath, file.size, mtimeMs, hash);
      publishWatchedRecord(folder, { relative:rel, size:file.size, mtimeMs, hash });
    }
  } finally {
    localIndexRunning.delete(rootKey);
    if (localIndexPaths.get(rootKey)?.size) scheduleLocalIndex(folder, 120);
  }
}

const cloudSourceRecord = record => ({ hash:record.hash, path:record.relative, filename:basename(record.path), mtime:record.mtime });

async function waitForServer(update, request) {
  update({ serverWaitSince:Date.now() });
  try { return await request(); }
  finally { update({ serverWaitSince:null }); }
}

async function checkIngestBatch(records, importId, update, onRetry) {
  await waitForBackgroundWork();
  const unique = new Map();
  for (const record of records) if (record?.hash && !unique.has(record.hash)) unique.set(record.hash, record);
  const sources = records.map(cloudSourceRecord);

  for (let attempt = 0; ; attempt++) {
    canceled();
    try {
      const objects = await waitForServer(update, () => api('/api/objects/check', {
        method:'POST', body:{ importId, sources }, signal:AbortSignal.timeout(35_000)
      }));
      const unchanged = new Set(objects.unchangedSources.map(index => records[index].relative));
      return { unique, missing:objects.missing, ignored:new Set(objects.ignored), unchanged };
    } catch (error) {
      // The check is read-only. Retry it without restarting the folder scan.
      if (attempt || ![502,503,504].includes(error.status)) throw error;
      canceled();
      onRetry();
      await new Promise(resolve => setTimeout(resolve, 1500));
      await waitForBackgroundWork();
    }
  }
}

function createUploadPool(update, root) {
  const uploadWorkers = configuredUploadWorkers();
  const controller = new AbortController();
  const inFlight = new Map();
  const stalls = new Map();
  const queue = [];
  let running = 0;
  const report = progressReporter(update, { path:root });
  let plannedBytes = 0;
  let completedBytes = 0;
  let originals = 0;
  let planComplete = false;
  let lastByteAt = 0;
  let sampleAt = 0;
  let sampleBytes = 0;
  let speedBps = 0;

  function uploadProgress(force = false) {
    if (controller.signal.aborted || currentJob()?.cancelRequested || (!originals && !lastByteAt)) return;
    const sent = completedBytes + [...inFlight.values()].reduce((sum, bytes) => sum + bytes, 0);
    const time = Date.now();
    sampleAt ||= time;
    const elapsed = time - sampleAt;
    if (elapsed >= 1000) {
      const rate = Math.max(0, sent - sampleBytes) * 1000 / elapsed;
      const weight = 1 - Math.exp(-elapsed / 5000);
      speedBps = speedBps ? speedBps + weight * (rate - speedBps) : rate;
      sampleAt = time;
      sampleBytes = sent;
    }
    const totalBytes = planComplete ? plannedBytes : null;
    const stages = stalls.size && stalls.size === inFlight.size ? new Set(stalls.values()) : null;
    const stalledOn = stages?.size === 1 ? stages.values().next().value : null;
    report({ upload:{ doneBytes:sent, totalBytes, speedBps, lastByteAt, stalledOn,
      etaSeconds:speedBps > 0 && totalBytes > sent ? Math.ceil((totalBytes - sent) / speedBps) : 0,
      confirming:Boolean(originals && plannedBytes > 0 && sent >= plannedBytes), active:originals > 0 } }, force);
  }

  async function send(record) {
    try {
      controller.signal.throwIfAborted();
      if (isSourceExcluded(root, record.relative)) plannedBytes -= record.size;
      else {
        inFlight.set(record.hash, 0);
        const onStall = stage => {
          if (stalls.get(record.hash) === stage) return;
          stalls.set(record.hash, stage);
          uploadProgress(true);
        };
        if (currentJob()?.background && !backgroundWorkAllowed()) onStall('idle');
        await waitForBackgroundWork();
        controller.signal.throwIfAborted();
        if (stalls.delete(record.hash)) uploadProgress(true);
        await uploadFile(record, sent => {
          inFlight.set(record.hash, sent);
          lastByteAt = Date.now();
          uploadProgress(stalls.delete(record.hash));
        }, onStall, controller.signal);
        completedBytes += record.size;
      }
    } catch (error) {
      controller.abort(error);
      throw error;
    } finally {
      originals--;
      if (traceCloud && !originals) uploadTrace('upload queue drained');
      inFlight.delete(record.hash);
      stalls.delete(record.hash);
      uploadProgress(true);
    }
  }

  function pump() {
    while (running < uploadWorkers && queue.length) {
      const { record, resolve, reject } = queue.shift();
      running++;
      void send(record).then(resolve, reject).finally(() => {
        running--;
        pump();
      });
    }
  }

  return {
    async upload(records, byHash) {
      controller.signal.throwIfAborted();
      if (!records.length) return;
      // Start large files while other workers still have smaller files to send.
      records.sort((a, b) => b.size - a.size);
      if (!originals && Date.now() - lastByteAt > 6000) {
        sampleAt = lastByteAt = Date.now();
        sampleBytes = completedBytes;
        speedBps = 0;
      }
      originals += records.length;
      plannedBytes += records.reduce((sum, record) => sum + record.size, 0);
      const uploads = records.map(record => {
        const upload = new Promise((resolve, reject) => queue.push({ record, resolve, reject }));
        byHash.set(record.hash, upload);
        return upload;
      });
      uploadProgress(true);
      pump();
      await Promise.allSettled(uploads);
      controller.signal.throwIfAborted();
    },
    finishPlanning() { planComplete = true; uploadProgress(true); },
    uploading:() => originals > 0,
    uploadedBytes:() => completedBytes,
    stop:error => controller.abort(error)
  };
}

async function ingestRecords({ root, rootKey, folder, readyRecords, hashRecords, update, onChanged, cloud }) {
  const total = readyRecords.length + hashRecords.length;
  let hashed = readyRecords.length;
  let checkedFiles = 0;
  let fastExistingCheck = false;
  let processedFiles = 0;
  let linked = 0;
  let newObjects = 0;
  const pending = [];
  let waitingForBatch;
  const hashBytes = hashRecords.reduce((sum, record) => sum + record.size, 0);
  if (!settingUpFolders.has(rootKey) && (hashRecords.length >= BULK_FOLDER_FILES || hashBytes >= BULK_FOLDER_BYTES)) setFolderPriority(root);
  const pool = createUploadPool(update, root);
  let errors = 0;
  let batch = [];
  let batchBytes = 0;
  let indexWrites = [];
  const providers = await import('./provider-thumbs.js');
  const flushIndex = () => {
    if (!indexWrites.length) return;
    const changed = indexWrites.filter(row => !isSourceExcluded(root, row.path) && syncIndex.get(rootKey, row.path)?.contentHash !== row.contentHash);
    syncIndex.saveBrowseContentHashes(rootKey, changed);
    for (const row of changed) publishLocalCatalogChange({ rootPath:root, relativePath:row.path,
      size:row.size, mtimeMs:row.mtimeMs, id:row.id, hash:row.contentHash, replacesHash:row.id, backupIntent:true, contentHashReady:true });
    indexWrites = [];
  };

  async function waitForBatch() {
    const entry = pending[0];
    update({ phase:pool.uploading() ? 'Uploading to Cloud' : 'Saving backup records', path:root, indeterminate:true,
      serverWaitSince:entry.writeAt });
    waitingForBatch = entry;
    try { await entry.done; }
    finally {
      waitingForBatch = null;
      update({ serverWaitSince:null });
    }
    pending.shift();
  }

  async function processBatch() {
    if (!batch.length) return;
    await waitForBackgroundWork();
    const current = batch;
    batch = [];
    batchBytes = 0;
    if (!cloud) {
      for (const record of current) queueProviderThumbnail({ hash:record.hash, filename:basename(record.path), mime:record.mime,
        candidate:{ path:record.path, size:record.size, mtimeMs:record.mtimeMs } }, { background:true, owner:root });
      return;
    }
    // Only wait for the matching upload, not the rest of its batch or source writes.
    const overlapping = new Set();
    for (const entry of pending) for (const { hash } of current) {
      const upload = entry.uploads.get(hash);
      if (upload) overlapping.add(upload);
    }
    if (overlapping.size) {
      if (traceCloud) uploadTrace(`waiting for ${overlapping.size} overlapping uploads`);
      await Promise.all(overlapping);
    }
    update({ phase:'Checking cloud copies', path:root, checked:checkedFiles, total, indeterminate:!total,
      backupFiles:{ done:processedFiles, total } });
    const checkStarted = Date.now();
    if (traceCloud) uploadTrace(`object check start (${current.length} records)`);
    const checked = await checkIngestBatch(current, folder.importId, update, () => {
      update({ phase:'Retrying cloud copy check', path:root, checked:checkedFiles, total, indeterminate:!total });
    });
    checkedFiles += current.length;
    const missing = checked.missing.map(hash => checked.unique.get(hash));
    if (traceCloud) uploadTrace(`object check done in ${Date.now() - checkStarted} ms (${missing.length} missing)`);
    fastExistingCheck = !missing.length && Date.now() - checkStarted < 2000;
    newObjects += missing.length;
    if (!settingUpFolders.has(rootKey) && (newObjects >= BULK_FOLDER_FILES || pool.uploadedBytes() >= BULK_FOLDER_BYTES)) setFolderPriority(root);
    // Keep at most two upload batches queued and publish them in order.
    if (pending.length >= 2) {
      if (traceCloud) uploadTrace('waiting for oldest batch to publish');
      await waitForBatch();
    }
    const previous = pending.at(-1);
    const entry = { uploads:new Map(), writeAt:null };
    entry.done = pool.upload(missing, entry.uploads).then(async () => {
      await previous?.done;
      await waitForBackgroundWork();
      canceled();
      const accepted = current.filter(record => !checked.ignored.has(record.hash) && !isSourceExcluded(root, record.relative));
      const changed = accepted.filter(record => !checked.unchanged.has(record.relative));
      if (changed.length) {
        entry.writeAt = Date.now();
        if (traceCloud) uploadTrace(`source publish start (${changed.length} records)`);
        if (waitingForBatch === entry) update({ serverWaitSince:entry.writeAt });
        try { await api('/api/sources', { method:'POST', body:{ importId:folder.importId, sources:changed.map(cloudSourceRecord) } }); }
        finally {
          if (traceCloud) uploadTrace(`source publish ended after ${Date.now() - entry.writeAt} ms`);
          entry.writeAt = null;
          if (waitingForBatch === entry) update({ serverWaitSince:null });
        }
      }
      linked += accepted.length;
      processedFiles += current.length;
      update({ linkedFiles:linked, backupFiles:{ done:processedFiles, total } });
    });
    pending.push(entry);
    // Stop other uploads on failure; the main loop observes the original rejection.
    void entry.done.catch(error => pool.stop(error));
  }

  async function addReady(record) {
    batch.push(record);
    batchBytes += record.size;
    const batchLimit = cloud && !checkedFiles ? BULK_FOLDER_FILES : fastExistingCheck ? CHECK_BATCH_FILES : INGEST_BATCH_FILES;
    if (batch.length >= batchLimit || batchBytes >= INGEST_BATCH_BYTES) await processBatch();
  }

  let finished = false;
  if (cloud) providers.setProviderBackupBusy(true);
  try {
  for (const record of readyRecords) await addReady(record);

  let hashedBytes = 0;
  const hashStarted = Date.now();
  if (traceCloud && cloud && hashRecords.length) uploadTrace(`planning source hashes (${hashRecords.length} records)`);
  const hashReport = progressReporter(update, { phase:'Hashing', path:root });
  if (hashRecords.length) hashReport({ current:hashRecords[0].relative,
    ...transferProgress(0, hashBytes, hashStarted) }, true);

  try {
    for (const record of hashRecords) {
      await waitForBackgroundWork();
      if (isSourceExcluded(root, record.relative)) continue;
      const base = hashedBytes;
      let ready = false;
      try {
        record.hash = contentForPath(record.path, record.size, record.mtimeMs) || await hashFile(record.path, read => hashReport({
          current:record.relative,
          ...transferProgress(base + read, hashBytes, hashStarted)
        }));
        const latest = await stat(record.path);
        if (latest.size !== record.size || Math.trunc(latest.mtimeMs) !== record.mtimeMs) onChanged?.(record);
        else {
          const previous = syncIndex.get(rootKey, record.cachePath);
          const id = previous?.id || record.hash;
          await providers.reuseProviderThumbnail(id, record.hash).catch(() => {});
          indexWrites.push({ path:record.cachePath, size:record.size, mtimeMs:record.mtimeMs, id, contentHash:record.hash });
          providers.queueProviderThumbnail({ hash:record.hash, filename:basename(record.path), mime:record.mime,
            candidate:{ path:record.path, size:record.size, mtimeMs:record.mtimeMs } }, { background:true, owner:root });
          if (indexWrites.length >= INGEST_BATCH_FILES) flushIndex();
          ready = true;
        }
      } catch (error) {
        if (error.canceled) throw error;
        errors++;
        onChanged?.(record, error);
      }
      if (ready) {
        hashed++;
        await addReady(record);
      }
      hashedBytes += record.size;
      hashReport({ current:record.relative, ...transferProgress(hashedBytes, hashBytes, hashStarted) }, true);
    }
  } finally { flushIndex(); }
  await processBatch();
  pool.finishPlanning();
  while (pending.length) await waitForBatch();
  update({ upload:null, backupFiles:null });
  finished = true;
  return { hashed, linked, newObjects, errors, uploadedBytes:pool.uploadedBytes() };
  } finally {
    if (!finished) {
      pool.stop();
      await Promise.allSettled(pending.map(entry => entry.done));
    }
    if (cloud) providers.setProviderBackupBusy(false);
  }
}

async function prepareCloudImport(folder, root, update) {
  await waitForBackgroundWork();
  update({ phase:'Preparing Cloud backup', path:root, indeterminate:true });
  const request = (path, body) => waitForServer(update, () => api(path, { method:'POST', body }));
  if (!folder.importId) {
    const { id } = await request('/api/imports', { sourceName:settings.device });
    folder.importId = id;
    await persistSettings();
  } else {
    await request(`/api/imports/${folder.importId}`, { sourceName:settings.device });
  }
  const importId = folder.importId;
  await request('/api/import-roots', { roots:[{ importId, deviceName:settings.device, rootPath:root }] });
  await request('/api/import-scope', { importId, scope:mediaScope(folder.scope) });
  if (folder.protectionLevel) await request(`/api/protection/rules/import/${importId}`, { level:folder.protectionLevel });
}

async function syncFiles(folder, update, cloud, previousSnapshot = '') {
  const root = resolve(folder.path);
  const rootKey = pathKey(root);
  const { importId } = folder;
  const selectedScope = mediaScope(folder.scope);
  await waitForBackgroundWork();
  const info = await stat(root);
  if (!info.isDirectory()) throw new Error(`${root} is not a directory`);

  purgeExcludedIndex(root, rootKey);
  consumeDirty(root);
  const records = [];
  const readyRecords = [];
  const hashRecords = [];
  let scanErrors = 0;
  let reusedHashes = 0;
  let bytesToHash = 0;
  let indexWrites = [];
  let earlyPreviews = 0;
  const providers = await import('./provider-thumbs.js');
  const flushIndex = () => {
    if (!indexWrites.length) return;
    const rows = indexWrites.filter(row => !isSourceExcluded(root, row.path));
    syncIndex.saveBrowseMany(rootKey, rows);
    for (const row of rows) publishLocalCatalogChange({ rootPath:root, relativePath:row.path,
      size:row.size, mtimeMs:row.mtimeMs, hash:row.id, backupIntent:true, contentHashReady:false });
    indexWrites = [];
  };
  const scanReport = progressReporter(update, { phase:'Scanning', path:root, indeterminate:true });
  let examined = 0;
  let currentDirectory = root;
  scanReport({ scanned:0, examined, current:root }, true);

  for await (const path of filesUnder(root, selectedScope, root, (directory, opening) => {
    if (opening) currentDirectory = relative(root, directory) || root;
    else examined++;
    scanReport({ scanned:records.length, examined, current:currentDirectory });
  })) {
    try {
      await waitForBackgroundWork();
      const file = await stat(path);
      const relativePath = relative(root, path).replaceAll('\\', '/');
      const cachePath = relativeKey(relativePath);
      const record = {
        path,
        relative:relativePath,
        cachePath,
        size:file.size,
        mtime:file.mtime.toISOString(),
        mtimeMs:Math.trunc(file.mtimeMs),
        mime:mimeFor(path)
      };
      records.push(record);
      const previous = syncIndex.get(rootKey, cachePath);
      if (previous && Number(previous.size) === file.size && Number(previous.mtimeMs) === record.mtimeMs && previous.contentHash) {
        record.hash = String(previous.contentHash);
        readyRecords.push(record);
        reusedHashes++;
      } else {
        hashRecords.push(record);
        bytesToHash += record.size;
        if (!settingUpFolders.has(rootKey) && (hashRecords.length >= BULK_FOLDER_FILES || bytesToHash >= BULK_FOLDER_BYTES)) setFolderPriority(root);
        const id = localFileId(root, cachePath, file);
        indexWrites.push({ path:cachePath, size:file.size, mtimeMs:record.mtimeMs, id });
        if (indexWrites.length >= 128 || records.length <= 3) flushIndex();
        if (earlyPreviews < 3 && isMediaFile(path)) {
          earlyPreviews++;
          providers.queueProviderThumbnail({ hash:id, filename:basename(path), mime:record.mime,
            candidate:{ path, size:file.size, mtimeMs:record.mtimeMs } }, { owner:root });
        }
      }
      scanReport({ scanned:records.length, examined, current:relativePath, reusedHashes });
    } catch (error) {
      if (error.canceled) throw error;
      scanErrors++;
    }
  }
  if (!await stat(root).then(info => info.isDirectory()).catch(() => false)) throw new Error('Source disconnected during indexing');
  flushIndex();
  scanReport({ phase:'Finalizing index', checked:0, total:records.length, indeterminate:false }, true);
  const seen = new Set(records.map(record => record.cachePath));
  const removed = await syncIndex.prune(rootKey, seen, canceled,
    checked => scanReport({ phase:'Finalizing index', checked, total:Math.max(checked, records.length), indeterminate:false }),
    // A stale casing alias still resolves on Windows, so an existence check won't prune it.
    path => seen.has(relativeKey(path)) || (selectedScope === 'media' && !isMediaFile(path)));
  if (removed) publishLocalCatalogReset();
  let cloudSnapshot = '';
  if (cloud && !scanErrors) {
    update({ phase:'Checking for changes', path:root, indeterminate:true });
    const manifest = records.map(record => JSON.stringify([record.relative, record.size, record.mtimeMs])).sort();
    cloudSnapshot = createHash('sha256').update(JSON.stringify([settings.server, selectedScope])).update(manifest.join('\n')).digest('hex');
    if (importId && cloudSnapshot === previousSnapshot && !hashRecords.length) {
      return { importId, scanned:records.length, reusedHashes, errors:0, uploadedBytes:0, unchanged:true };
    }
  }

  if (cloud) await prepareCloudImport(folder, root, update);
  const ingested = await ingestRecords({
    root, rootKey, folder, readyRecords, hashRecords, update, cloud,
    onChanged:record => queueFolderSync(root, record.relative, 500)
  });
  return {
    importId:folder.importId,
    source:settings.device,
    scanned:records.length,
    hashed:ingested.hashed - readyRecords.length,
    reusedHashes,
    new:ingested.newObjects,
    duplicates:Math.max(0, ingested.linked - ingested.newObjects),
    ignored:cloud ? ingested.hashed - ingested.linked : 0,
    cloudSnapshot:ingested.hashed === records.length ? cloudSnapshot : '',
    errors:scanErrors + ingested.errors,
    uploadedBytes:ingested.uploadedBytes,
    localOnly:!cloud
  };
}

async function syncChangedFiles(folder, update, cloud = true) {
  const root = resolve(folder.path);
  const rootKey = pathKey(root);
  const selectedScope = mediaScope(folder.scope);
  const dirty = consumeDirty(root);
  if (dirty.all) return syncFiles(folder, update, cloud);

  const records = [];
  const readyRecords = [];
  const hashRecords = [];
  let needsFullScan = false;
  let scanErrors = 0;
  for (const relativePath of dirty.paths) {
    await waitForBackgroundWork();
    if (isSourceExcluded(root, relativePath)) continue;
    const path = localChangedPath(root, relativePath);
    if (!path) continue;
    try {
      const file = await stat(path);
      if (file.isDirectory()) { needsFullScan = true; break; }
      if (!file.isFile()) continue;
      const rel = relative(root, path).replaceAll('\\', '/');
      if (selectedScope === 'media' && !isMediaFile(path)) {
        if (syncIndex.exclude(rootKey, relativeKey(rel))) publishLocalCatalogReset();
        continue;
      }
      if (cloud) {
        const age = Math.max(0, Date.now() - Number(file.mtimeMs || 0));
        if (age < REMOTE_SETTLE_MS) {
          queueFolderSync(root, rel, REMOTE_SETTLE_MS - age + 250);
          continue;
        }
      }
      const record = {
        path,
        relative:rel,
        cachePath:relativeKey(rel),
        size:file.size,
        mtime:file.mtime.toISOString(),
        mtimeMs:Math.trunc(file.mtimeMs),
        mime:mimeFor(path)
      };
      records.push(record);
      const previous = syncIndex.get(rootKey, record.cachePath);
      if (previous?.contentHash && Number(previous.size) === Number(record.size) && Number(previous.mtimeMs) === Number(record.mtimeMs)) {
        record.hash = String(previous.contentHash);
        readyRecords.push(record);
      } else {
        const id = localFileId(root, record.cachePath, file);
        syncIndex.saveBrowse(rootKey, record.cachePath, record.size, record.mtimeMs, id);
        publishWatchedRecord(folder, { ...record, hash:id });
        hashRecords.push(record);
      }
    } catch (error) {
      if (error.code === 'ENOENT' && existsSync(root)) syncIndex.forget(rootKey,relativeKey(relativePath));
      else scanErrors++;
    }
  }
  if (needsFullScan) return syncFiles(folder, update, cloud);
  if (!records.length) return { importId:folder.importId, source:settings.device, changed:0, new:0, errors:scanErrors, uploadedBytes:0, localOnly:!cloud };

  const ingested = await ingestRecords({
    root, rootKey, folder, readyRecords, hashRecords, update, cloud,
    onChanged:record => queueFolderSync(root, record.relative, 700)
  });
  return {
    importId:folder.importId,
    source:settings.device,
    changed:records.length,
    new:ingested.newObjects,
    errors:scanErrors + ingested.errors,
    uploadedBytes:ingested.uploadedBytes,
    localOnly:!cloud
  };
}

async function cloudAvailable() {
  if (!settings.token) return { online:false };
  const state = await serverState({ timeout:35_000 });
  cloudNeedsLogin = state.status === 401 || state.status === 403;
  return state;
}

function retrySync(folder, cloudFailure = false) {
  const key = pathKey(folder.path);
  const attempts = (syncRetries.get(key)?.attempts || 0) + 1;
  const delay = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(attempts - 1, 5));
  const at = Date.now() + delay;
  syncRetries.set(key, { attempts, at });
  if (cloudFailure) cloudSyncRetryAt = Math.max(cloudSyncRetryAt, at);
  queueFolderSync(folder.path);
}

function cloudBackupBlock(paused = settings.backupMode === 'paused') {
  if (!settings.token) return 'Cloud not connected';
  if (paused) return 'Cloud backups paused';
  return cloudWasOnline === false ? (cloudNeedsLogin ? 'Reconnect to Cloud' : 'Cloud unavailable') : '';
}

async function syncFolder(folder, publish, forceUpload=false) {
  // Job patches merge; counters belong to a single phase, not the whole job.
  const update = patch => publish(patch.phase ? {
    scanned:null, examined:0, checked:null, total:0, totalBytes:0, doneBytes:0, speedBps:0, etaSeconds:0, current:'', ...patch
  } : patch);
  update({ phase:'Preparing folder', path:folder.path, upload:null, backupFiles:null, backupBlock:null, serverWaitSince:null, linkedFiles:0, indeterminate:true });
  setThumbnailIngestBusy(true);
  const key = pathKey(folder.path);
  let dirty;
  try {
    await waitForBackgroundWork();
    const wantsCloud = settings.backupMode !== 'paused' || forceUpload;
    let state;
    if (wantsCloud && settings.token) {
      update({ phase:'Checking cloud connection', path:folder.path, indeterminate:true });
      state = await waitForServer(update, cloudAvailable);
    }
    const cloud = Boolean(state?.online);
    if (wantsCloud && settings.token) cloudWasOnline = cloud;
    const block = cloudBackupBlock(!wantsCloud);
    update({ backupBlock:block });
    if (!cloud && settings.token && forceUpload) {
      throw Object.assign(new Error(state.error || block), { status:state.status });
    }
    const recentlySynced = Date.now() - Date.parse(folder.lastSynced) < FULL_RECONCILE_MS;
    dirty = peekDirty(folder.path);
    const startup = startupReconciles.has(key);
    const incremental = Boolean(!startup && !forceUpload && !dirty.all && dirty.paths.size && (!cloud || (folder.importId && folder.lastSynced && !folder.lastError)));
    const result = incremental
      ? await syncChangedFiles(folder, update, cloud)
      : await syncFiles(folder, update, cloud,
        !forceUpload && !folder.lastError && recentlySynced ? folder.cloudSnapshot : '');

    const hadError = folder.lastError;
    folder.lastError = result.errors ? `${result.errors} files could not be checked` : null;
    if (!result.errors) {
      startupReconciles.delete(key);
      if (cloud && !result.unchanged) cloudSyncRetryAt = 0;
      syncRetries.delete(key);
      syncIndex.markIndexed(key);
    }
    if (cloud && !result.errors && !result.unchanged && (!incremental || result.changed)) {
      folder.lastSynced = now();
      folder.cloudSnapshot = result.cloudSnapshot || '';
      await persistSettings();
    } else if (result.errors || hadError) await persistSettings();
    if (result.errors || (wantsCloud && settings.token && !cloud)) {
      markDirty(folder.path, null);
      retrySync(folder, !cloud && Boolean(settings.token) && wantsCloud);
    } else if ((!wantsCloud || !settings.token || cloud) && (dirtyPaths.get(key)?.size || 0) < BULK_FOLDER_FILES) {
      setFolderPriority(folder.path, false);
    }
    return result;
  } catch (error) {
    if (dirty?.all) markDirty(folder.path, null);
    else for (const filename of dirty?.paths || []) markDirty(folder.path, filename);
    if (error.canceled) throw error;
    const needsLogin = error.status === 401 || error.status === 403;
    if (needsLogin) {
      invalidateServerState();
      cloudWasOnline = false;
      cloudNeedsLogin = true;
    }
    folder.lastError = error.message;
    await persistSettings();
    retrySync(folder, cloudWasOnline === false);
    throw error;
  } finally {
    setThumbnailIngestBusy(false);
  }
}

export async function syncProtectedFolders(update) {
  const folders=(settings.folders||[]).filter(folder=>folder.protected!==false&&existsSync(folder.path));
  const results=[];
  for(let index=0;index<folders.length;index++){
    canceled();
    const folder=folders[index];
    const key=pathKey(folder.path);
    clearTimeout(syncTimers.get(key));
    syncTimers.delete(key);
    pendingSyncs.delete(key);
    foregroundSyncs.delete(key);
    update({phase:'Backing up files',path:folder.path,current:basename(folder.path)||folder.path,folder:index+1,folders:folders.length,indeterminate:true});
    results.push(await syncFolder(folder,patch=>update({...patch,folder:index+1,folders:folders.length}),true));
  }
  return results;
}

function markDirty(path, filename) {
  const key = pathKey(path);
  if (filename == null) return void dirtyAll.add(key);
  const relativePath = relativeKey(filename);
  if (!relativePath || isSourceExcluded(path, relativePath)) return;
  if (!dirtyPaths.has(key)) dirtyPaths.set(key, new Set());
  const pending = dirtyPaths.get(key);
  pending.add(relativePath);
  if (pending.size >= BULK_FOLDER_FILES && !settingUpFolders.has(key)) setFolderPriority(path);
}

export function queueFolderSync(path, filename = undefined, delay = 500, foreground = false) {
  const folder = folderFor(path);
  if (!folder) return;
  const key = pathKey(folder.path);
  if (filename !== undefined && filename !== null && isSourceExcluded(folder.path, relativeKey(filename))) return;
  if (filename !== undefined) markDirty(folder.path, filename);
  if (foreground) foregroundSyncs.add(key);
  clearTimeout(syncTimers.get(key));
  const queue = () => {
    syncTimers.delete(key);
    pendingSyncs.add(key);
    pumpSyncs();
  };
  if (delay > 0) {
    const timer = setTimeout(queue, delay);
    timer.unref?.();
    syncTimers.set(key, timer);
  } else queue();
}

export function watchFolder(folder) {
  const key = pathKey(folder.path);
  if (folderWatchers.has(key) || !existsSync(folder.path)) return;
  try {
    const watcher = watch(folder.path, { recursive:true }, (_event, filename) => {
      const name = filename == null ? null : String(filename);
      if (name && isSourceExcluded(folder.path, name)) return;
      queueLocalIndex(folder, name);
      queueFolderSync(folder.path, name, 700);
    });
    watcher.on('error', () => {
      watcher.close();
      folderWatchers.delete(key);
      queueFolderSync(folder.path, null, 0);
    });
    folderWatchers.set(key, watcher);
  } catch {
    queueFolderSync(folder.path, undefined, 30_000);
  }
}

export function unwatchFolder(path) {
  const key = pathKey(path);
  folderWatchers.get(key)?.close();
  folderWatchers.delete(key);
  pendingSyncs.delete(key);
  foregroundSyncs.delete(key);
  syncRetries.delete(key);
  startupReconciles.delete(key);
  clearTimeout(syncTimers.get(key));
  syncTimers.delete(key);
  clearTimeout(localIndexTimers.get(key));
  localIndexTimers.delete(key);
  localIndexPaths.delete(key);
  localIndexRunning.delete(key);
  dirtyPaths.delete(key);
  dirtyAll.delete(key);
}

export function pumpSyncs() {
  if (!pendingSyncs.size) return;
  const timestamp = Date.now();
  const requested = [...pendingSyncs].find(key => foregroundSyncs.has(key));
  const eligible = !requested && settings.backupMode !== 'paused' && timestamp < cloudSyncRetryAt ? []
    : [...pendingSyncs].filter(key => (syncRetries.get(key)?.at || 0) <= timestamp);
  const priority = requested || eligible.find(key => settingUpFolders.has(key));
  if (currentJob()?.status === 'running') {
    if (priority) preemptBackgroundJob();
    return;
  }
  const key = priority || eligible[0];
  if (!key || (!priority && !backgroundWorkAllowed())) return;
  const folder = settings.folders.find(item => pathKey(item.path) === key);
  pendingSyncs.delete(key);
  foregroundSyncs.delete(key);
  if (!folder) return;
  if (!existsSync(folder.path)) return queueFolderSync(folder.path, undefined, 30_000);
  watchFolder(folder);
  if (!beginJob('sync', `${settings.token ? 'Sync' : 'Index'} ${basename(folder.path) || folder.path}`, update => syncFolder(folder, update, key === requested), { background:!priority })) {
    pendingSyncs.add(key);
    if (key === requested) foregroundSyncs.add(key);
  }
}

async function probeCloud() {
  for (const folder of settings.folders) {
    if (!folderWatchers.has(pathKey(folder.path)) && existsSync(folder.path)) {
      watchFolder(folder);
      queueFolderSync(folder.path, null, 0);
    }
  }
  if (!settings.token || settings.backupMode === 'paused' || cloudWasOnline !== false || !settings.folders.length) return;
  const { online } = await cloudAvailable();
  if (online) {
    cloudSyncRetryAt = 0;
    for (const folder of settings.folders) {
      syncRetries.delete(pathKey(folder.path));
      queueFolderSync(folder.path, null, 0);
    }
  }
  cloudWasOnline = online;
}

export async function addFolder(path, scope = 'all', level) {
  if (level !== undefined && !['disposable','normal','important','critical'].includes(level)) throw Object.assign(new Error('Invalid backup goal'), { status:400 });
  const root = resolve(String(path));
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) throw Object.assign(new Error('Folder not found'), { status:400 });
  const selectedScope = mediaScope(scope);
  let folder = folderFor(root);
  let scopeChanged = false;
  if (!folder) {
    folder = { path:root, importId:null, lastSynced:null, scope:selectedScope };
    settings.folders.push(folder);
    await persistSettings();
  } else if (mediaScope(folder.scope) !== selectedScope) {
    folder.scope = selectedScope;
    folder.lastSynced = null;
    scopeChanged = true;
    await persistSettings();
  }
  if (level !== undefined) {
    folder.protectionLevel = level;
    await persistSettings();
    if (folder.importId && settings.token) await api(`/api/protection/rules/import/${folder.importId}`, { method:'POST', body:{ level } });
  }
  setFolderPriority(root);
  watchFolder(folder);
  queueFolderSync(root, scopeChanged ? null : undefined, 0, true);
  return folder;
}

export async function removeFolder(path, keepExclusions = false) {
  const key = pathKey(path);
  const index = settings.folders.findIndex(folder => pathKey(folder.path) === key);
  if (index < 0) throw Object.assign(new Error('Folder not found'), { status:404 });
  const [folder] = settings.folders.splice(index, 1);
  setFolderPriority(folder.path, false);
  unwatchFolder(folder.path);
  syncIndex.forgetRoot(key);
  if (!keepExclusions) delete settings.sourceExclusions?.[key];
  await persistSettings();
  publishLocalCatalogReset();
}

export function forgetTrashedOriginal(root, relativePath, protectedSource) {
  const key = pathKey(root);
  syncIndex.forget(protectedSource ? key : `browse:${key}`,relativePath);
  publishLocalCatalogReset();
}

function folderSyncQueued(key) {
  return pendingSyncs.has(key) || (syncTimers.has(key) && (dirtyAll.has(key) || dirtyPaths.has(key) || foregroundSyncs.has(key)));
}

export function folderSyncActivityStamp() {
  return settings.folders.map(folder => {
    const key = pathKey(folder.path);
    return [folderSyncQueued(key), foregroundSyncs.has(key), syncRetries.get(key)?.at, cloudBackupBlock()];
  });
}

export async function folderStats() {
  const running = currentJob();
  return Promise.all(settings.folders.map(async folder => {
    const key = pathKey(folder.path);
    const filesystem = await statfs(folder.path).then(fs => ({
      capacityBytes:Number(fs.blocks) * Number(fs.bsize),
      freeBytes:Number(fs.bavail) * Number(fs.bsize)
    })).catch(() => ({ capacityBytes:0, freeBytes:0 }));
    const queued = folderSyncQueued(key);
    const retryAt = Math.max(syncRetries.get(key)?.at || 0, settings.backupMode === 'paused' ? 0 : cloudSyncRetryAt);
    const runningHere = running?.status === 'running' && running?.progress?.path && pathKey(running.progress.path) === key;
    const automatic = !settingUpFolders.has(key) && ((queued && !foregroundSyncs.has(key)) || (runningHere && running.background));
    return {
      path:folder.path,
      available:existsSync(folder.path),
      lastSynced:folder.lastSynced || null,
      lastError:folder.lastError || null,
      scope:mediaScope(folder.scope),
      ...syncIndex.stats(key),
      sourceRevision:syncIndex.revision(),
      ...filesystem,
      lastIndexed:syncIndex.lastIndexed(key),
      pending:queued || runningHere,
      backupBlock:(runningHere ? running.progress.backupBlock : null) ?? cloudBackupBlock(),
      progress:runningHere ? running.progress : null,
      startedAt:runningHere ? running.startedAt : null,
      retryAt:queued && !runningHere && retryAt > Date.now() ? retryAt : null,
      waitingForIdle:Boolean(automatic && retryAt <= Date.now() && !backgroundWorkAllowed())
    };
  }));
}

export function startSyncService() {
  for (const folder of settings.folders) {
    purgeExcludedIndex(folder.path, pathKey(folder.path));
    watchFolder(folder);
    // Serve the saved index first. A watcher event can bring reconciliation forward.
    const key = pathKey(folder.path);
    const indexed = syncIndex.lastIndexed(key);
    if (!settingUpFolders.has(key)) {
      const pending = syncIndex.pendingBrowseHashes(key, '', BULK_FOLDER_FILES);
      if (!indexed || pending.length >= BULK_FOLDER_FILES || pending.reduce((sum, row) => sum + row.size, 0) >= BULK_FOLDER_BYTES) setFolderPriority(folder.path);
    }
    if (indexed) startupReconciles.add(key);
    queueFolderSync(folder.path, undefined, settingUpFolders.has(key) ? 0 : 45_000);
  }
  pumpTimer ||= setInterval(pumpSyncs, 1000);
  reconcileTimer ||= setInterval(() => settings.folders.forEach(folder => queueFolderSync(folder.path, undefined, 0)), FULL_RECONCILE_MS);
  cloudTimer ||= setInterval(() => probeCloud().catch(() => {}), CLOUD_RECHECK_MS);
  pumpTimer.unref?.();
  reconcileTimer.unref?.();
  cloudTimer.unref?.();
  void probeCloud();
}

export function stopSyncService() {
  if (pumpTimer) clearInterval(pumpTimer);
  if (reconcileTimer) clearInterval(reconcileTimer);
  if (cloudTimer) clearInterval(cloudTimer);
  pumpTimer = reconcileTimer = cloudTimer = null;
  for (const folder of settings.folders) unwatchFolder(folder.path);
  syncIndex.close();
}
