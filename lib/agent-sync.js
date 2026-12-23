import { createHash, randomUUID } from 'node:crypto';
import { packLimits } from './pack-wire.js';
import { preparePack } from './pack-agent.js';
import { backupTransfer, batchPipeline } from './backup-transfer.js';
import { hashFile as readHash } from './file-hash.js';
import { directoryEntries, driveReadStream, withDriveRead } from './drive-read.js';
import { contentForPath, invalidateReadHash } from './local-content.js';
import { clearFolderThumbnails, queueProviderThumbnail } from './provider-thumbs.js';
import { existsSync, watch } from 'node:fs';
import { lstat, open, stat, statfs } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { platform } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { api, beginJob, canceled, cancelJob, cloudTarget, currentJob, invalidateServerState, pathKey, persistSettings, preemptBackgroundJob, serverState, setFolderPriority, settings, SYNC_INDEX_PATH } from './agent-context.js';
import { BULK_FOLDER_BYTES, BULK_FOLDER_FILES, settingUpFolders } from './work-demand.js';
import { backgroundWorkAllowed, waitForBackgroundWork } from './background-work.js';
import { localFileId } from './local-file-id.js';
import { hasLocalCatalogSubscribers, publishLocalCatalogChange, publishLocalCatalogReset } from './local-catalog-events.js';
import { isMediaFile, mediaScope, mimeFor } from './mime.js';
import { hasSourceExclusions, isIgnoredFolderPath, isSourceExcluded, purgeExcludedIndex } from './source-exclusions.js';
import { readFolderJournal, recordDirectory } from './folder-journal.js';
import { openSyncIndex } from './sync-index.js';
import { previewState } from './preview-state.js';
import { queueSyncedPreview, setThumbnailIngestBusy } from './thumbnail-agent.js';

const FULL_RECONCILE_MS = 24 * 60 * 60 * 1000;
// Daily backups still recheck stored originals, but not on every daily run.
const CLOUD_CHECK_MAX_AGE_MS = 7 * FULL_RECONCILE_MS;
const CLOUD_RECHECK_MS = 30_000;
const LIVE_INDEX_DELAY_MS = 180;
const MEDIA_SETTLE_MS = Math.max(1_000, Number(process.env.MOCHIMONO_REMOTE_SETTLE_MS) || 2_000);
const INGEST_BATCH_FILES = 256;
const CHECK_BATCH_FILES = 512;
const traceCloud = process.env.MOCHIMONO_TRACE_UPLOADS === '1';
const uploadTrace = message => console.info(`${new Date().toISOString()} Cloud backup: ${message}`);
const configuredUploadWorkers = () => Math.max(1, Math.min(4, Number(process.env.MOCHIMONO_UPLOAD_WORKERS) || settings.uploadWorkers));
const syncIndex = openSyncIndex(SYNC_INDEX_PATH);
const folderWatchers = new Map();
const pendingSyncs = new Set();
const foregroundSyncs = new Set();
const syncRetries = new Map();
const historyChecks = new Set();
const syncTimers = new Map();
const localIndexTimers = new Map();
const localIndexPaths = new Map();
const localIndexRunning = new Set();
let pumpTimer = null;
let reconcileTimer = null;
let cloudTimer = null;
let cloudWasOnline = null;
let cloudNeedsLogin = false;
let cloudSyncRetryAt = 0;
let activeSync = null;

function clearCloudRegistration(folder) {
  folder.importId = null;
  folder.cloudRegistration = '';
  folder.cloudPresenceTarget = '';
  folder.cloudPresenceAt = 0;
  folder.lastSynced = null;
  folder.nextBackupAt = null;
  folder.lastError = null;
}

export async function stopFolderSync(path) {
  if (!activeSync || !path || activeSync.folder !== folderFor(path)) return;
  activeSync.controller.abort();
  const { folder } = activeSync;
  const key = pathKey(path);
  pendingSyncs.delete(key);
  foregroundSyncs.delete(key);
  clearTimeout(syncTimers.get(key));
  syncTimers.delete(key);
  syncRetries.delete(key);
  setFolderPriority(path, false);
  if (hasDailyFiles(folder) && (folder.nextBackupAt || 0) <= Date.now()) {
    folder.nextBackupAt = Date.now() + FULL_RECONCILE_MS;
    await persistSettings();
  }
}

export function resetCloudSync() {
  if (activeSync) {
    cancelJob();
    activeSync.controller.abort();
  }
  invalidateServerState();
  cloudWasOnline = null;
  cloudNeedsLogin = false;
  cloudSyncRetryAt = 0;
  syncRetries.clear();
  settings.folders.forEach(clearCloudRegistration);
}

const relativeKey = path => {
  const clean = String(path || '').replaceAll('\\', '/').replace(/^\/+/, '');
  return platform() === 'win32' ? clean.toLowerCase() : clean;
};

export const folderFor = path => settings.folders.find(folder => pathKey(folder.path) === pathKey(path));
const isDaily = folder => folder.backupSchedule === 'daily';
const hasDailyFiles = folder => isDaily(folder) || folder.scope === 'all';
const dailyBackupDue = (folder, time) => hasDailyFiles(folder) && Boolean(settings.token) && settings.backupMode !== 'paused' &&
  time >= (folder.nextBackupAt || 0);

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

async function* filesUnder(directory, scope, root, onVisit, journal) {
  await waitForBackgroundWork();
  canceled();
  if (isIgnoredFolderPath(directory)) return;
  onVisit(directory, true);
  if (journal) await recordDirectory(journal, root, directory);
  for await (const entry of directoryEntries(directory)) {
    await waitForBackgroundWork();
    onVisit(directory, false);
    canceled();
    if (entry.name === '.mochimono' || entry.name === '.mochimono-friend') continue;
    const path = join(directory, entry.name);
    if (isSourceExcluded(root, path)) continue;
    if (entry.isDirectory()) yield* filesUnder(path, scope, root, onVisit, journal);
    else if (entry.isFile() && (scope === 'all' || isMediaFile(path))) yield path;
  }
}

async function* scanBatches(paths, root, rootKey, target) {
  async function read(batch) {
    const cached = syncIndex.getMany(rootKey, batch.map(item => item.cachePath), target);
    let cursor = 0;
    await Promise.all(Array.from({ length:Math.min(4, batch.length) }, async () => {
      while (cursor < batch.length) {
        const item = batch[cursor++];
        await waitForBackgroundWork();
        canceled();
        item.file = await stat(item.path).catch(() => null);
        item.previous = cached.get(item.cachePath);
      }
    }));
    return batch;
  }
  let batch = [];
  let limit = 3;
  for await (const path of paths) {
    const relativePath = relative(root, path).replaceAll('\\', '/');
    batch.push({ path, relativePath, cachePath:relativeKey(relativePath) });
    if (batch.length === limit) {
      yield await read(batch);
      batch = [];
      limit = 128;
    }
  }
  if (batch.length) yield await read(batch);
}

function hashFile(path, onProgress) {
  return readHash(path, { progress:onProgress, wait:waitForBackgroundWork, check:canceled });
}

// Avoid a worker round trip and a second disk read for packed originals. Bound
// the read to the scanned size even if the file grows while waiting for disk.
function readPackedOriginal(record) {
  return withDriveRead(record.path, async () => {
    const file = await open(record.path, 'r');
    try {
      const bytes = Buffer.allocUnsafe(record.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw Object.assign(Error('Source changed'), { code:'SOURCE_CHANGED' });
        offset += bytesRead;
      }
      return bytes;
    } finally { await file.close(); }
  });
}

const sameSourceFile = (record, file) => file?.isFile() && file.size === record.size && file.mtimeMs === record.mtimeExact &&
  file.ctimeMs === record.ctimeMs && file.ino === record.ino && file.dev === record.dev;

async function uploadFile(record, uploadLane, onProgress, onStall, onBodySent, signal) {
  const file = await stat(record.path).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  signal.throwIfAborted();
  if (!sameSourceFile(record, file)) throw Object.assign(new Error('Source file changed'), { code:'SOURCE_CHANGED' });
  const path = `/api/objects/${record.hash}`;
  const headers = { 'content-length':String(record.size), 'x-mochimono-mime':record.mime, 'x-mochimono-catalog-backup':'1' };
  canceled();
  let sent = 0;
  let lastChunkAt = Date.now();
  let stage = record.size ? 'request' : 'response';
  const id = traceCloud ? randomUUID() : '';
  const elapsed = { source:0, request:0, response:0 };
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
      signal.throwIfAborted();
      canceled();
      sent += chunk.length;
      enter('request');
      lastChunkAt = Date.now();
      onProgress(sent);
      yield chunk;
      if (sent < record.size) enter('source');
    }
    enter('response');
    lastChunkAt = Date.now();
    onStall('response');
    onBodySent();
  }
  const watchdog = setInterval(() => {
    const quietFor = Date.now() - lastChunkAt;
    if (currentJob()?.cancelRequested) {
      stalled.abort(Object.assign(new Error('Canceled'), { canceled:true }));
    } else if (quietFor >= 120_000) {
      stalled.abort(Object.assign(new Error(`Cloud upload stalled: ${record.relative}`, { cause:stage }), { status:504 }));
    } else if (quietFor >= 2000) onStall(stage);
  }, 2000);
  watchdog.unref();
  try {
    const request = api(path, {
      method:'PUT', headers, uploadLane,
      body:source ? body() : Buffer.alloc(0), signal:AbortSignal.any([signal, stalled.signal, activeSync.controller.signal])
    });
    if (!source) onBodySent();
    await request;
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
    relativePath:record.cachePath || relativeKey(record.relative),
    size:record.size,
    mtimeMs:record.mtimeMs,
    hash:record.hash,
    id:record.id,
    importId:folder.importId,
    backupIntent:true,
    contentHashReady:Boolean(record.contentHash),
    cloudConfirmedAt:record.cloudConfirmedAt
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
  if (!localIndexTimers.has(key)) scheduleLocalIndex(folder, delay);
}

function forgetWatchedPath(rootKey, relativePath) {
  const prefix = `${relativePath}/`;
  const removed = syncIndex.forget(rootKey, relativePath) +
    (syncIndex.hasPrefix(rootKey, prefix) ? syncIndex.forgetPrefix(rootKey, prefix) : 0);
  if (removed) publishLocalCatalogReset();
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
      const file = await lstat(path).catch(error => {
        if ((error.code === 'ENOENT' || error.code === 'ENOTDIR') && existsSync(root)) forgetWatchedPath(rootKey, relativePath);
        return null;
      });
      if (folderFor(root) !== folder) return;
      if (!file) continue;
      if (!file.isFile()) continue;
      if (mediaScope(folder.scope) === 'media' && !isMediaFile(path)) {
        if (syncIndex.exclude(rootKey, relativePath)) publishLocalCatalogReset();
        continue;
      }

      const rel = relative(root, path).replaceAll('\\', '/');
      const cachePath = relativeKey(rel);
      const mtimeMs = Math.trunc(file.mtimeMs);
      const previous = syncIndex.get(rootKey, cachePath);
      if (previous && Number(previous.size) === Number(file.size) && Number(previous.mtimeMs) === mtimeMs && previous.hash) continue;

      const hash = localFileId(root, cachePath, file);
      syncIndex.saveBrowse(rootKey, cachePath, file.size, mtimeMs, hash);
      publishWatchedRecord(folder, { relative:rel, size:file.size, mtimeMs, hash });
    }
  } finally {
    localIndexRunning.delete(rootKey);
    if (localIndexPaths.get(rootKey)?.size) scheduleLocalIndex(folder, 120);
  }
}

const cloudSourceRecord = record => ({ hash:record.hash, path:record.relative, filename:basename(record.path),
  mtime:record.mtime, size:record.size, mime:record.mime });

async function waitForServer(update, request) {
  update({ serverWaitSince:Date.now() });
  try { return await request(); }
  finally { update({ serverWaitSince:null }); }
}

async function requestCloudBatch(path, body, update, retryPhase) {
  const retryDelays = [1500, 5000, 15_000];
  for (let attempt = 0; ; attempt++) {
    canceled();
    try {
      return await waitForServer(update, () => api(path, {
        method:'POST', body, signal:AbortSignal.any([activeSync.controller.signal, AbortSignal.timeout(35_000)])
      }));
    } catch (error) {
      if (attempt >= retryDelays.length || ![502,503,504].includes(error.status)) throw error;
      canceled();
      update({ phase:retryPhase, indeterminate:true });
      const retryAt = Date.now() + Math.max(retryDelays[attempt], Math.min(error.retryAfter || 0, 60_000));
      while (Date.now() < retryAt) {
        await sleep(Math.min(1000, retryAt - Date.now()));
        canceled();
      }
      await waitForBackgroundWork();
    }
  }
}

// All batches share the same body slots. Hand a freed slot to the oldest
// waiting batch, keeping each worker on its own HTTP/2 lane.
function uploadSlots(workers) {
  const available = Array.from({length:workers}, (_,i)=>({lane:i % 2}));
  const waiting = [];
  return {
    take() {
      return available.length ? available.shift() : new Promise(resolve=>waiting.push(resolve));
    },
    release(slot) {
      if (waiting.length) waiting.shift()(slot);
      else available.push(slot);
    }
  };
}

async function uploadOriginals(records, slots, update, root, onStored, onRecheck, transfer) {
  const remaining = new Set(records);
  const uncertain = new Set();
  let controller;
  function finish(record, stored) {
    remaining.delete(record);
    uncertain.delete(record);
    transfer.finish(record, stored);
    if (stored) onStored(record);
  }
  function uploadProgress() {
    if (!currentJob()?.cancelRequested) update(transfer.snapshot());
  }

  async function send(record, uploadLane, onBodySent) {
    try {
      controller.signal.throwIfAborted();
      if (isSourceExcluded(root, record.relative)) finish(record, false);
      else {
        transfer.start(record, basename(record.path));
        const onStall = stage => transfer.stall(record, stage);
        // Idle mode gates new uploads, not the body of an open PUT.
        if (currentJob()?.background && !backgroundWorkAllowed()) onStall('idle');
        await waitForBackgroundWork(controller.signal);
        onStall(null);
        uncertain.add(record);
        await uploadFile(record, uploadLane, sent => transfer.sent(record, sent), onStall, onBodySent, controller.signal);
        finish(record, true);
      }
    } catch (error) {
      if (error.status === 409) finish(record, false);
      else if (error.code === 'HASH_MISMATCH' || error.code === 'SOURCE_CHANGED') {
        finish(record, false);
        onRecheck(record, error);
      } else {
        controller.abort(error);
        throw error;
      }
    } finally {
      transfer.abandon(record);
    }
  }

  async function attempt() {
    controller = new AbortController();
    const pending = new Set();
    for (const record of remaining) {
      if (controller.signal.aborted) break;
      const slot = await slots.take();
      const bodySent = Promise.withResolvers();
      const request = send(record, slot.lane, bodySent.resolve)
        .catch(error => controller.abort(error))
        .finally(() => {
          pending.delete(request);
          bodySent.resolve();
        });
      pending.add(request);
      // Start the next body without waiting for this receipt, but never have
      // more than two requests outstanding per worker, even across batches.
      const previous = slot.receipt;
      slot.receipt = request;
      Promise.all([bodySent.promise, previous]).then(() => slots.release(slot));
    }
    await Promise.all(pending);
    controller.signal.throwIfAborted();
  }
  const ticker = setInterval(uploadProgress, 500);
  ticker.unref();
  try {
    for (const delay of [1500, 5000, 15000, 0]) {
      canceled();
      update({ phase:'Uploading to Cloud', path:root, indeterminate:true, ...transfer.snapshot() });
      let wait = delay;
      try { return await attempt(); }
      catch (error) {
        if (!delay || ![502,503,504].includes(error.status)) throw error;
        wait = Math.max(delay, Math.min(error.retryAfter || 0, 60000));
      }
      // All workers have drained. An interrupted PUT may already have landed.
      // Check just this bounded remainder instead of restarting the folder.
      update({ phase:'Retrying upload', ...transfer.snapshot() });
      for (let left = wait; left > 0; left -= 500) { canceled(); await sleep(Math.min(left, 500)); }
      await waitForBackgroundWork();
      const hashes = [...uncertain].map(record => record.hash);
      const result = await requestCloudBatch('/api/objects/check', { hashes }, update, 'Retrying upload');
      const known = new Set(result.known), ignored = new Set(result.ignored);
      for (const record of uncertain) {
        if (ignored.has(record.hash)) finish(record, false);
        else if (known.has(record.hash)) finish(record, true);
      }
      uncertain.clear();
      if (!remaining.size) return;
    }
  } finally { clearInterval(ticker); uploadProgress(); }
}

async function ingestRecords({ root, rootKey, folder, readyRecords, hashRecords, update, onChanged, cloud, transfer, finalFolder }) {
  const total = readyRecords.length + hashRecords.length;
  const target = cloud ? cloudTarget(folder) : '';
  let hashed = readyRecords.length;
  let filesHashed = 0;
  let checkedFiles = 0;
  let savedPaths = 0;
  let fastExistingCheck = false;
  
  let linked = 0;
  let newObjects = 0;
  let uploadedBytes = 0;
  let largestUpload;
  function recordUpload(record) {
    newObjects++;
    uploadedBytes += record.size;
    if (!largestUpload || record.size > largestUpload.size) {
      largestUpload = { path:record.relative, size:record.size };
    }
  }
  const byHash = new Map();
  const ignored = new Set();

  const hashBytes = hashRecords.reduce((sum, record) => sum + record.size, 0);
  if (cloud) transfer.folder(total, finalFolder);
  if (!settingUpFolders.has(rootKey) && (hashRecords.length >= BULK_FOLDER_FILES || hashBytes >= BULK_FOLDER_BYTES)) setFolderPriority(root);
  let errors = 0;
  let uploadProblem;
  let batch = [];
  let batchBytes = 0;
  let indexWrites = [];
  const providers = await import('./provider-thumbs.js');
  const flushIndex = () => {
    if (!indexWrites.length) return;
    const cached = syncIndex.getMany(rootKey, indexWrites.map(row => row.path));
    const changed = indexWrites.filter(row => !isSourceExcluded(root, row.path) && cached.get(row.path)?.contentHash !== row.contentHash);
    syncIndex.saveBrowseContentHashes(rootKey, changed);
    for (const row of changed) publishLocalCatalogChange({ rootPath:root, relativePath:row.path,
      size:row.size, mtimeMs:row.mtimeMs, id:row.id, hash:row.contentHash, replacesHash:row.id, backupIntent:true, contentHashReady:true });
    indexWrites = [];
  };

  // Two extra frames can probe and fill while all HTTP workers are busy.
  const workers = configuredUploadWorkers();
  const slots = uploadSlots(workers);
  const packedBodies = new Map();
  const pipeline = batchPipeline(async (records, packed) => {
    try { await processBatch(records, packed); }
    finally { for (const record of records) packedBodies.delete(record); }
  }, workers);
  async function submitBatch() {
    if (!batch.length) return;
    flushIndex();
    const records = batch;
    batch = [];
    batchBytes = 0;
    await pipeline.submit(records, records[0].size <= packLimits.file);
  }
  async function sendPacked(rows) {
    const planned = new Map(), previews = new Set(), queued = new Set();
    const controller = new AbortController();
    const tick = setInterval(()=>{
      if (currentJob()?.cancelRequested) controller.abort(Object.assign(Error('Canceled'),{canceled:true}));
      else update(transfer.snapshot());
    },500);
    const signal = AbortSignal.any([controller.signal, activeSync.controller.signal]);
    const changed = record => Object.assign(Error('Source changed'),{record,code:'SOURCE_CHANGED'});
    let remaining = rows;
    let startedAt, probedAt, preparedAt, sendingAt, sentAt, serverTiming;
    // Count only original bytes as HTTP consumes the frame, never metadata or indexes.
    async function* streamPack(body, ranges) {
      let cursor = 0;
      for (let start = 0; start < body.length; start += 128 * 1024) {
        signal.throwIfAborted();
        const end = Math.min(body.length, start + 128 * 1024);
        while (cursor < ranges.length && ranges[cursor].start < end) {
          const range = ranges[cursor];
          transfer.sent(planned.get(remaining[range.i].hash), Math.min(range.end, end) - range.start);
          if (range.end > end) break;
          cursor++;
        }
        yield body.subarray(start, end);
      }
      if (traceCloud) sentAt = performance.now();
    }
    const request = async (path,method,body,_signal,ranges) => {
      canceled();
      await waitForBackgroundWork(signal);
      canceled();
      const slot = ranges ? await slots.take() : null;
      try {
        if (ranges) {
          pipeline.check();
          canceled();
          const excluded = remaining.find(record=>isSourceExcluded(root,record.relative));
          if (excluded) throw changed(excluded);
          update({phase:'Uploading to Cloud',...transfer.snapshot()});
          if (traceCloud) sendingAt = performance.now();
        }
        const response = await api(path,{method,uploadLane:slot?.lane,body:ranges ? streamPack(body, ranges) : body,
          headers:{'content-length':String(body.length)},
          signal:AbortSignal.any([signal,AbortSignal.timeout(120000)])});
        const reply = Buffer.from(await response.arrayBuffer());
        if (ranges) {
          if (traceCloud) serverTiming = response.headers.get('server-timing');
        } else {
          if (traceCloud) probedAt = performance.now();
          const ready = Buffer.from(response.headers.get('x-mochimono-previews') || '', 'base64');
          const hashes = [...new Set(remaining.map(record=>record.hash))];
          if (hashes.length !== reply.length) throw Error('Invalid presence response');
          previews.clear();
          hashes.forEach((hash,i)=>{
            if (ready[i]) previews.add(hash);
            if (reply[i] === 2) ignored.add(hash);
          });
          if (reply.includes(2)) throw Object.assign(Error('Suppressed originals'),{code:'SUPPRESSED'});
        }
        return reply;
      } finally {
        if (slot) slots.release(slot);
      }
    };
    const readInto = async (i,dst) => {
      const record = remaining[i];
      const check = async ()=>{
        signal.throwIfAborted();
        const file = await stat(record.path).catch(error=>{
          if (['ENOENT','ENOTDIR'].includes(error.code)) throw changed(record);
          throw error;
        });
        if (!sameSourceFile(record,file) || isSourceExcluded(root,record.relative)) throw changed(record);
      };
      await check();
      const bytes = packedBodies.get(record);
      let at = 0;
      if (bytes) at = bytes.copy(dst);
      else if (record.size) for await (const chunk of driveReadStream(record.path,{end:record.size-1,chunkSize:packLimits.file})) {
        signal.throwIfAborted();
        at += chunk.copy(dst,at);
      }
      if (at !== dst.length) throw changed(record);
      await check();
      if (!planned.has(record.hash)) {
        planned.set(record.hash,record);
        transfer.plan([record],false);
        transfer.start(record,basename(record.path));
      }
      return at;
    };
    try {
      let attempt = 0;
      while (remaining.length) {
        try {
          if (traceCloud) startedAt = performance.now();
          const commit = await preparePack(folder.importId,remaining.map(cloudSourceRecord),request,readInto,signal);
          // Thumbnail PUTs require a published object. Stage only missing
          // previews, then let their uploads overlap the original frame.
          const media = new Map();
          for (const record of remaining) {
            if (!record.size || !isMediaFile(record.path) || queued.has(record.hash)) continue;
            if (previews.has(record.hash)) previewState.finishUpload(record.hash);
            else if (!isSourceExcluded(root, record.relative)) media.set(record.hash, record);
          }
          if (media.size) {
            const result = await requestCloudBatch('/api/sources/publish', {
              importId:folder.importId, sources:[...media.values()].map(cloudSourceRecord), hashes:[]
            }, update, 'Retrying Cloud changes');
            for (const hash of result.ignored) ignored.add(hash);
            for (const hash of result.previewReady) {
              media.delete(hash);
              previewState.finishUpload(hash);
            }
            for (const [hash, record] of media) {
              if (ignored.has(hash) || isSourceExcluded(root, record.relative)) continue;
              queueSyncedPreview(record);
              queued.add(hash);
            }
            if (result.ignored.length) throw Object.assign(Error('Suppressed originals'), { code:'SUPPRESSED' });
          }
          if (traceCloud) preparedAt = performance.now();
          const receipt = await commit();
          if (traceCloud) uploadTrace(`Pack (${remaining.length} paths, ${receipt.sent} bytes): probe ${Math.round(probedAt-startedAt)} ms, prepare ${Math.round(preparedAt-probedAt)} ms, wait ${Math.round(sendingAt-preparedAt)} ms, feed HTTP ${Math.round(sentAt-sendingAt)} ms, receipt ${Math.round(performance.now()-sentAt)} ms; ${serverTiming}`);
          break;
        } catch (error) {
          if (error.code === 'SUPPRESSED' || error.record) {
            if (error.record && !isSourceExcluded(root,error.record.relative)) {
              invalidateReadHash(syncIndex,error.record.path,error.record.hash);
              onChanged?.(error.record); errors++; uploadProblem ||= 'Source changed during backup';
            }
            remaining = remaining.filter(r=>r !== error.record && !ignored.has(r.hash));
            continue;
          }
          if (error.status === 422) {
            for (const r of remaining) { invalidateReadHash(syncIndex,r.path,r.hash); onChanged?.(r); }
            throw Error('Original digest mismatch; sources scheduled for recheck');
          }
          if (![409,502,503,504].includes(error.status) || attempt >= 3) throw error;
          update({phase:'Retrying upload',...transfer.snapshot()});
          const until = Date.now()+Math.max([1500,5000,15000][attempt++],Math.min(error.retryAfter||0,60000));
          while (Date.now() < until) { canceled(); await sleep(Math.min(500,until-Date.now())); }
        }
      }
      const confirmed = new Set(remaining.map(r=>r.hash));
      for (const [hash,record] of planned) {
        const stored = confirmed.has(hash);
        transfer.finish(record,stored);
        if (stored) recordUpload(record);
      }
      checkedFiles += rows.length;
      transfer.plan([],finalFolder && checkedFiles === total);
      transfer.stored(remaining.length);
      linked += remaining.length;
      savedPaths += remaining.length;
      const fresh = remaining.filter(r=>!isSourceExcluded(root,r.relative));
      const cloudConfirmedAt = Date.now();
      syncIndex.saveCloudChecks(rootKey,target,fresh,cloudConfirmedAt);
      const cached = hasLocalCatalogSubscribers() && target === cloudTarget(folder)
        ? syncIndex.getMany(rootKey, fresh.map(record => record.cachePath)) : null;
      if (cached) for (const record of fresh) {
        const indexed = cached.get(record.cachePath);
        if (indexed?.contentHash === record.hash && Number(indexed.mtimeMs) === record.mtimeMs) {
          publishWatchedRecord(folder,{...record,id:indexed.id,contentHash:record.hash,cloudConfirmedAt});
        }
      }
      update({checked:checkedFiles,...transfer.snapshot()});
    } finally {
      clearInterval(tick);
      for (const record of planned.values()) transfer.abandon(record);
    }
  }
  async function processBatch(records, packed) {
    await waitForBackgroundWork();
    const allowed = records.filter(record => !isSourceExcluded(root, record.relative));
    if (allowed.length !== records.length) {
      checkedFiles += records.length - allowed.length;
      transfer.plan([], finalFolder && checkedFiles === total);
    }
    if (!allowed.length) return;
    if (packed) return sendPacked(allowed);
    const current = allowed;
    const media = current.filter(record => record.size > 0 && isMediaFile(record.path) && !ignored.has(record.hash));
    const firstCopies = new Map();
    for (const record of current) {
      if (ignored.has(record.hash)) continue;
      if (!byHash.has(record.hash) && !firstCopies.has(record.hash)) firstCopies.set(record.hash, record);
    }
    const report = phase => update({ phase, path:root, checked:checkedFiles, total, indeterminate:!total,
      ...transfer.snapshot() });
    const started = Date.now();
    const hashes = [...firstCopies.keys()];
    // A known path doesn't need another write to check or repair its original.
    const sources = new Set(media);
    for (const record of current) {
      if (!ignored.has(record.hash) && (!record.cloudCheckedAt || byHash.get(record.hash)?.repairPaths)) sources.add(record);
    }
    const publish = async (sources, hashes) => {
      report('Saving Cloud changes');
      const result = await requestCloudBatch('/api/sources/publish', { sources, hashes, importId:folder.importId }, update, 'Retrying Cloud changes');
      if (traceCloud) uploadTrace(`Published ${sources.length} paths in ${Date.now() - started} ms`);
      for (const hash of result.previewReady) previewState.finishUpload(hash);
      savedPaths += result.savedPaths;
      return result;
    };
    let result;
    if (sources.size) result = await publish([...sources].map(cloudSourceRecord), hashes);
    else if (hashes.length) {
      report('Checking Cloud copies');
      result = await requestCloudBatch('/api/objects/presence', { hashes }, update, 'Retrying Cloud check');
    }
    const missing = new Set(result?.missing);
    const unpublished = new Set(result?.unpublished);
    for (const hash of result?.ignored || []) ignored.add(hash);
    if (unpublished.size) {
      const repairs = current.filter(record => unpublished.has(record.hash)).map(cloudSourceRecord);
      const repaired = await publish(repairs, [...unpublished]);
      for (const hash of unpublished) missing.delete(hash);
      for (const hash of repaired.missing) missing.add(hash);
      for (const hash of repaired.ignored) ignored.add(hash);
    }
    // Start thumbnails first for each published batch. Never wait for them before sending originals.
    const ready = new Set(result?.previewReady);
    for (const record of media) {
      if (ignored.has(record.hash)) continue;
      if (!ready.has(record.hash)) queueSyncedPreview(record);
    }

    checkedFiles += current.length;
    for (const [hash, record] of firstCopies) {
      if (ignored.has(hash)) continue;
      record.needsOriginal = missing.has(hash);
      record.repairPaths = unpublished.has(hash);
      record.cloudFiles = 0;
      byHash.set(hash, record);
    }
    for (const record of current) {
      if (ignored.has(record.hash)) continue;
      linked++;
      const copy = byHash.get(record.hash);
      copy.cloudFiles++;
      if (!copy.needsOriginal) transfer.stored(1);
    }
    fastExistingCheck = !missing.size && Date.now() - started < 2000;
    if (traceCloud) uploadTrace(`Cloud batch (${current.length} paths, ${sources.size} catalog rows, ${missing.size} originals missing) in ${Date.now() - started} ms`);
    // Start long bodies early so a single large file doesn't leave other workers idle at the batch boundary.
    const originals = [...firstCopies.values()].filter(record => record.needsOriginal).sort((a, b) => b.size - a.size);
    transfer.plan(originals, finalFolder && checkedFiles === total);
    update({ checked:checkedFiles, ...transfer.snapshot() });
    try {
      if (originals.length) {
        await uploadOriginals(originals, slots, update, root, record => {
          recordUpload(record);
          record.needsOriginal = false;
          transfer.stored(record.cloudFiles);
        }, (record, error) => {
          invalidateReadHash(syncIndex, record.path, record.hash);
          byHash.delete(record.hash);
          errors++;
          uploadProblem ||= error.code === 'SOURCE_CHANGED' ? `Source changed: ${record.relative}` : `Upload didn’t match the local hash: ${record.relative}`;
          onChanged?.(record);
        }, transfer);
      }
    } finally {
      // Keep confirmed originals even if a later upload in this batch fails.
      const confirmed = current.filter(record => (!record.cloudCheckedAt || missing.has(record.hash) || unpublished.has(record.hash)) &&
        !ignored.has(record.hash) && !isSourceExcluded(root, record.relative) && byHash.get(record.hash)?.needsOriginal === false);
      if (confirmed.length) {
        const cloudConfirmedAt = Date.now();
        syncIndex.saveCloudChecks(rootKey, target, confirmed, cloudConfirmedAt);
        const cached = hasLocalCatalogSubscribers() && target === cloudTarget(folder)
          ? syncIndex.getMany(rootKey, confirmed.map(record => record.cachePath)) : null;
        if (cached) for (const record of confirmed) {
          const indexed = cached.get(record.cachePath);
          if (indexed?.contentHash === record.hash && Number(indexed.mtimeMs) === record.mtimeMs) {
            publishWatchedRecord(folder, { ...record, id:indexed.id, contentHash:record.hash, cloudConfirmedAt });
          }
        }
      }
    }
  }

  async function addToBatch(record, newlyHashed = false) {
    const packed = record.size <= packLimits.file;
    if (batch.length && (packed !== (batch[0].size <= packLimits.file) ||
        (packed && batchBytes + record.size > packLimits.bytes))) await submitBatch();
    batch.push(record);
    batchBytes += record.size;
    const limit = !checkedFiles && !pipeline.busy ? 16
      : packed ? packLimits.files
      : !newlyHashed && fastExistingCheck ? CHECK_BATCH_FILES : INGEST_BATCH_FILES;
    if (batch.length >= limit || (newlyHashed && batchBytes >= BULK_FOLDER_BYTES)) await submitBatch();
  }

  const queueLocalPreview = record => queueProviderThumbnail({ hash:record.hash, filename:basename(record.path), mime:record.mime,
    candidate:{ path:record.path, size:record.size, mtimeMs:record.mtimeMs } }, { background:true, owner:root });
  if (cloud) providers.setProviderBackupBusy(true);
  try {
  if (cloud) {
    // Keep standalone batches together even when the scan interleaves sizes.
    for (const record of readyRecords) if (record.size <= packLimits.file) await addToBatch(record);
    for (const record of readyRecords) if (record.size > packLimits.file) await addToBatch(record);
    await submitBatch();
  } else for (const record of readyRecords) if (!isSourceExcluded(root, record.relative)) queueLocalPreview(record);

  let hashedBytes = 0;
  let hashStarted = Date.now();
  if (traceCloud && cloud && hashRecords.length) uploadTrace(`planning source hashes (${hashRecords.length} records)`);
  const hashReport = progressReporter(patch => {
    if (!pipeline.busy) update(cloud ? { ...patch, ...transfer.snapshot() } : patch);
  }, { phase:'Hashing', path:root });
  async function hashGroup(records) {
    if (cloud) records.sort((a, b) => a.size - b.size);
    if (records.length) hashReport({ current:records[0].relative,
      ...transferProgress(hashedBytes, hashBytes, hashStarted) }, true);
    for (const record of records) {
      pipeline.check();
      await waitForBackgroundWork();
      if (isSourceExcluded(root, record.relative)) continue;
      const base = hashedBytes;
      let ready = false;
      try {
        let bytes;
        record.hash = contentForPath(record.path, record.size, record.mtimeMs);
        if (!record.hash) {
          filesHashed++;
          if (cloud && record.size <= packLimits.file) {
            bytes = await readPackedOriginal(record);
            canceled();
            record.hash = createHash('sha256').update(bytes).digest('hex');
          } else record.hash = await hashFile(record.path, read => {
            pipeline.check();
            hashReport({ current:record.relative, ...transferProgress(base + read, hashBytes, hashStarted) });
          });
        }
        const latest = await stat(record.path);
        if (!sameSourceFile(record, latest)) {
          errors++;
          onChanged?.(record);
        } else {
          const previous = syncIndex.get(rootKey, record.cachePath);
          const id = previous?.id || record.hash;
          if (id !== record.hash && previewState.get(id)) await providers.reuseProviderThumbnail(id, record.hash).catch(() => {});
          indexWrites.push({ path:record.cachePath, size:record.size, mtimeMs:record.mtimeMs, id, contentHash:record.hash });
          if (!cloud) queueLocalPreview(record);
          if (indexWrites.length >= INGEST_BATCH_FILES) flushIndex();
          if (bytes) packedBodies.set(record, bytes);
          ready = true;
        }
      } catch (error) {
        pipeline.check();
        if (error.canceled) throw error;
        errors++;
        onChanged?.(record, error);
      }
      if (ready) hashed++;
      else delete record.hash;
      hashedBytes += record.size;
      hashReport({ current:record.relative, ...transferProgress(hashedBytes, hashBytes, hashStarted) }, record === records.at(-1));
      if (cloud && ready) {
        const pausedAt = Date.now();
        await addToBatch(record, true);
        hashStarted += Date.now() - pausedAt;
      }
    }
  }
  try {
    await hashGroup(hashRecords);
  } finally { flushIndex(); }
  if (cloud) {
    await submitBatch();
    await pipeline.drain();
    update(transfer.snapshot());
  }
  return { hashed, filesHashed, savedPaths, linked, newObjects, errors, uploadProblem, uploadedBytes, largestUpload };
  } finally {
    if (cloud) {
      try { await pipeline.drain(); }
      finally { providers.setProviderBackupBusy(false); }
    }
  }
}

async function prepareCloudImport(folder, root, update) {
  const registration = () => JSON.stringify([cloudTarget(folder), root, mediaScope(folder.scope)]);
  if (folder.cloudRegistration === registration()) return;
  await waitForBackgroundWork();
  update({ phase:'Preparing Cloud backup', path:root, indeterminate:true });
  const request = async (path, body) => {
    canceled();
    const result = await waitForServer(update, () => api(path, { method:'POST', body,
      signal:AbortSignal.any([activeSync.controller.signal, AbortSignal.timeout(30_000)]) }));
    canceled();
    return result;
  };
  // Import IDs are local to a library. Resolve the folder on the connected server.
  const { id:importId } = await request('/api/imports', { sourceName:settings.device, rootPath:root });
  await request('/api/import-roots', { roots:[{ importId, deviceName:settings.device, rootPath:root }] });
  await request('/api/import-scope', { importId, scope:mediaScope(folder.scope) });
  folder.importId = importId;
  folder.cloudRegistration = registration();
  await persistSettings();
}

async function syncFiles(folder, update, cloud, scanReason, recheck, transfer, finalFolder, journal, deferred) {
  const root = resolve(folder.path);
  const rootKey = pathKey(root);
  const { importId } = folder;
  const selectedScope = mediaScope(folder.scope);
  await waitForBackgroundWork();
  const info = await stat(root);
  if (!info.isDirectory()) throw new Error(`${root} is not a directory`);

  syncIndex.saveJournal(rootKey, null);
  const seen = new Set();
  const readyRecords = [];
  const hashRecords = [];
  const target = importId ? cloudTarget(folder) : '';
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
  const scanReport = progressReporter(update, { phase:'Scanning', path:root, scanReason, indeterminate:true });
  let examined = 0;
  let currentDirectory = root;
  scanReport({ scanned:0, examined, current:root }, true);

  const paths = filesUnder(root, selectedScope, root, (directory, opening) => {
    if (opening) currentDirectory = relative(root, directory) || root;
    else examined++;
    scanReport({ scanned:seen.size, examined, current:currentDirectory });
  }, journal);
  for await (const batch of scanBatches(paths, root, rootKey, target)) {
    for (const { path, file, previous, relativePath, cachePath } of batch) {
      if (!file?.isFile()) { scanErrors++; continue; }
      seen.add(cachePath);
      const mtimeMs = Math.trunc(file.mtimeMs);
      const same = previous?.contentHash && Number(previous.size) === file.size && Number(previous.mtimeMs) === mtimeMs;
      const cloudCheckedAt = same && previous.cloudPath === relativePath ? previous.cloudCheckedAt : 0;
      if (same) reusedHashes++;
      if (cloudCheckedAt && !recheck) {
        scanReport({ scanned:seen.size, examined, current:relativePath, reusedHashes });
        continue;
      }
      if (deferred && !isMediaFile(path)) {
        deferred.push(relativePath);
        if (!previous || previous.size !== file.size || previous.mtimeMs !== mtimeMs) {
          indexWrites.push({ path:cachePath, size:file.size, mtimeMs, id:localFileId(root, cachePath, file) });
          if (indexWrites.length >= 128) flushIndex();
        }
        continue;
      }
      const record = {
        path, relative:relativePath, cachePath, cloudCheckedAt,
        size:file.size, mtime:file.mtime.toISOString(), mtimeMs,
        mtimeExact:file.mtimeMs, ctimeMs:file.ctimeMs, ino:file.ino, dev:file.dev,
        mime:mimeFor(path)
      };
      if (same) {
        record.hash = String(previous.contentHash);
        readyRecords.push(record);
      } else {
        hashRecords.push(record);
        bytesToHash += record.size;
        if (!settingUpFolders.has(rootKey) && (hashRecords.length >= BULK_FOLDER_FILES || bytesToHash >= BULK_FOLDER_BYTES)) setFolderPriority(root);
        const id = localFileId(root, cachePath, file);
        indexWrites.push({ path:cachePath, size:file.size, mtimeMs:record.mtimeMs, id });
        if (indexWrites.length >= 128 || seen.size <= 3) flushIndex();
        if (earlyPreviews < 3 && isMediaFile(path)) {
          earlyPreviews++;
          providers.queueProviderThumbnail({ hash:id, filename:basename(path), mime:record.mime,
            candidate:{ path, size:file.size, mtimeMs:record.mtimeMs } }, { owner:root });
        }
      }
      scanReport({ scanned:seen.size, examined, current:relativePath, reusedHashes });
    }
  }
  if (!await stat(root).then(info => info.isDirectory()).catch(() => false)) throw new Error('Source disconnected during indexing');
  flushIndex();
  scanReport({ phase:'Finalizing index', checked:0, total:seen.size, indeterminate:false }, true);
  const removed = await syncIndex.prune(rootKey, seen, canceled,
    checked => scanReport({ phase:'Finalizing index', checked, total:Math.max(checked, seen.size), indeterminate:false }),
    // A stale casing alias still resolves on Windows, so an existence check won't prune it.
    path => seen.has(relativeKey(path)) || isSourceExcluded(root, path) || (selectedScope === 'media' && !isMediaFile(path)));
  if (removed) publishLocalCatalogReset();
  if (removed) syncIndex.pruneCloudChecks(rootKey);
  if (!cloud && settings.token && importId) {
    syncIndex.queuePaths(rootKey, [...readyRecords, ...hashRecords].map(row => row.relative));
  }
  if (cloud) await prepareCloudImport(folder, root, update);
  if (cloud && !recheck && !scanErrors && importId && folder.lastSynced && !readyRecords.length && !hashRecords.length) {
    return { importId, scanned:seen.size, hashed:0, reusedHashes, catalogPaths:0, errors:0, uploadedBytes:0, unchanged:!removed };
  }

  const ingested = await ingestRecords({
    root, rootKey, folder, readyRecords, hashRecords, update, cloud, transfer, finalFolder,
    onChanged:record => queueFolderSync(root, record.relative, 500)
  });
  return {
    importId:folder.importId,
    source:settings.device,
    scanned:seen.size,
    hashed:ingested.filesHashed,
    reusedHashes,
    new:ingested.newObjects,
    duplicates:Math.max(0, ingested.linked - ingested.newObjects),
    ignored:cloud ? ingested.hashed - ingested.linked : 0,
    catalogPaths:ingested.savedPaths,
    unchanged:!removed && !scanErrors && !ingested.errors && !ingested.savedPaths && !ingested.newObjects && !hashRecords.length,
    errors:scanErrors + ingested.errors,
    uploadProblem:ingested.uploadProblem,
    uploadedBytes:ingested.uploadedBytes,
    largestUpload:ingested.largestUpload,
    localOnly:!cloud,
    rechecked:recheck
  };
}

async function syncChangedFiles(folder, update, cloud, transfer, finalFolder, paths, journal, deferred) {
  const root = resolve(folder.path);
  const rootKey = pathKey(root);
  const scope = mediaScope(folder.scope);

  const readyRecords = [];
  const hashRecords = [];
  const target = folder.importId ? cloudTarget(folder) : '';
  const visited = new Set();
  let reusedHashes = 0;
  let scanErrors = 0;
  let settleDelay = 0;

  function collect(path, file, rel, cachePath) {
    if (!file.isFile() || (scope === 'media' && !isMediaFile(path))) return;
    const mtimeMs = Math.trunc(file.mtimeMs);
    const previous = syncIndex.get(rootKey, cachePath, target);
    const same = previous && Number(previous.size) === file.size && Number(previous.mtimeMs) === mtimeMs;
    if (same && previous.contentHash && previous.cloudPath === rel && previous.cloudCheckedAt) return;
    if (deferred && !isMediaFile(path)) {
      deferred.push(rel);
      if (!same) {
        const id = localFileId(root, cachePath, file);
        syncIndex.saveBrowse(rootKey, cachePath, file.size, mtimeMs, id);
        publishWatchedRecord(folder, { relative:rel, size:file.size, mtimeMs, hash:id });
      }
      return;
    }
    if (cloud && !isDaily(folder) && isMediaFile(path)) {
      const now = Date.now();
      const age = now - Math.max(file.ctimeMs <= now ? file.ctimeMs : 0, file.mtimeMs <= now ? file.mtimeMs : 0);
      if (age < MEDIA_SETTLE_MS) {
        markDirty(root, rel);
        settleDelay = Math.max(settleDelay, MEDIA_SETTLE_MS - age);
        return;
      }
    }
    const record = {
      path, relative:rel, cachePath, size:file.size, mtime:file.mtime.toISOString(), mtimeMs,
      mtimeExact:file.mtimeMs, ctimeMs:file.ctimeMs, ino:file.ino, dev:file.dev, mime:mimeFor(path)
    };
    if (same && previous.contentHash) {
      readyRecords.push({ ...record, hash:String(previous.contentHash) });
      reusedHashes++;
    } else {
      if (!same) {
        const id = localFileId(root, cachePath, file);
        syncIndex.saveBrowse(rootKey, cachePath, record.size, mtimeMs, id);
        publishWatchedRecord(folder, { ...record, hash:id });
      }
      hashRecords.push(record);
    }
  }

  async function inspect(path, includeDirectory = false) {
    await waitForBackgroundWork();
    const rel = relative(root, path).replaceAll('\\', '/');
    const cachePath = relativeKey(rel);
    if (!cachePath || visited.has(cachePath) || isSourceExcluded(root, rel)) return;
    visited.add(cachePath);
    const file = await lstat(path).catch(error => {
      if ((error.code === 'ENOENT' || error.code === 'ENOTDIR') && existsSync(root)) forgetWatchedPath(rootKey, cachePath);
      else scanErrors++;
      return null;
    });
    if (!file) return;
    if (includeDirectory && file.isDirectory()) {
      try {
        for await (const child of filesUnder(path, scope, root, (directory, opening) => {
          if (opening) visited.add(relativeKey(relative(root, directory)));
        }, journal)) await inspect(child);
      } catch (error) {
        if (error.canceled) throw error;
        scanErrors++;
      }
    } else collect(path, file, rel, cachePath);
  }

  // A directory move may produce only one event, so scan that subtree, not the whole source.
  for (const relativePath of [...paths].sort((a, b) => a.length - b.length)) {
    const path = localChangedPath(root, relativePath);
    if (path) await inspect(path, true);
  }
  if (settleDelay) queueFolderSync(root, undefined, settleDelay + 100);
  const changed = readyRecords.length + hashRecords.length;
  if (!cloud && settings.token && changed) {
    syncIndex.queuePaths(rootKey, [...readyRecords, ...hashRecords].map(row => row.relative));
  }
  if (!changed) return {
    importId:folder.importId, source:settings.device, changed, hashed:0, reusedHashes,
    catalogPaths:0, new:0, errors:scanErrors, uploadedBytes:0, unchanged:!scanErrors, localOnly:!cloud
  };

  const ingested = await ingestRecords({
    root, rootKey, folder, readyRecords, hashRecords, update, cloud, transfer, finalFolder,
    onChanged:record => queueFolderSync(root, record.relative, 700)
  });
  return {
    importId:folder.importId,
    source:settings.device,
    changed,
    catalogPaths:ingested.savedPaths,
    hashed:ingested.filesHashed,
    reusedHashes,
    new:ingested.newObjects,
    errors:scanErrors + ingested.errors,
    uploadProblem:ingested.uploadProblem,
    uploadedBytes:ingested.uploadedBytes,
    largestUpload:ingested.largestUpload,
    localOnly:!cloud
  };
}

async function cloudAvailable(signal) {
  if (!settings.token) return { online:false };
  const health = serverState({ timeout:35_000 });
  // The health probe is shared. Cancel this folder's wait, not the probe.
  const state = signal ? await Promise.race([health, new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once:true });
  })]) : await health;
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

async function syncFolder(folder, publish, forceUpload=false, transfer=backupTransfer(), finalFolder=true) {
  // A suspended job can outlive its folder's backup setting.
  if (folderFor(folder.path) !== folder) throw Object.assign(new Error('Canceled'), { canceled:true });
  // Reset phase-local counters, but preserve job-wide transfer totals.
  const update = patch => publish(patch.phase ? {
    scanned:null, examined:0, checked:null, total:0, totalBytes:0, doneBytes:0, speedBps:0, etaSeconds:0, current:'', scanReason:null, ...patch
  } : patch);
  update({ phase:'Preparing folder', path:folder.path, ...transfer.snapshot(), backupBlock:null, serverWaitSince:null, indeterminate:true });
  const done = Promise.withResolvers();
  activeSync = { folder, controller:new AbortController(), done:done.promise };
  const key = pathKey(folder.path);
  let fullPass = false;
  let historyPending = false;
  let ingestBusy = false;
  try {
    await waitForBackgroundWork();
    const wantsCloud = settings.backupMode !== 'paused' || forceUpload;
    const indexed = syncIndex.lastIndexed(key);
    const due = dailyBackupDue(folder, Date.now());
    const includeDaily = forceUpload || isDaily(folder) || !settings.token || !folder.lastSynced || due;
    // A watcher may reattach while we await the reader. Keep that newer request.
    historyPending = historyChecks.delete(key);
    const checkHistory = historyPending || due || !folderWatchers.has(key);
    const indexedChildren = prefix => syncIndex.directChildren(key, relativeKey(prefix));
    // Never certify a whole-folder verification from a media-only pass.
    const verificationDue = forceUpload || !folder.importId || !folder.lastSynced ||
      ((includeDaily || !hasDailyFiles(folder)) && (folder.cloudPresenceTarget !== cloudTarget(folder) ||
        Date.now() - (folder.cloudPresenceAt || 0) >= CLOUD_CHECK_MAX_AGE_MS));
    let journal;
    let historyReason = 'Change history unavailable';
    const reportHistory = message => { historyReason = message; };
    // Resolve routine startup and daily history probes locally before touching the upload pipeline.
    if (indexed && checkHistory && !forceUpload && !due && !isDaily(folder) && !folder.lastError &&
        !syncRetries.has(key) && !syncIndex.hasPending(key) && !(wantsCloud && settings.token && verificationDue)) {
      journal = await readFolderJournal(folder.path, syncIndex.journal(key), reportHistory, indexedChildren);
      canceled();
      if (journal?.paths?.size === 0 && !syncIndex.hasPending(key)) {
        syncIndex.saveJournal(key, journal);
        historyPending = false;
        setFolderPriority(folder.path, false);
        return { scanned:0, hashed:0, uploadedBytes:0, unchanged:true };
      }
    }
    setThumbnailIngestBusy(true);
    ingestBusy = true;
    let state;
    if (wantsCloud && settings.token) {
      update({ phase:'Checking cloud connection', path:folder.path, indeterminate:true });
      state = await waitForServer(update, () => cloudAvailable(activeSync.controller.signal));
    }
    const cloud = Boolean(state?.online);
    if (wantsCloud && settings.token) cloudWasOnline = cloud;
    const block = cloudBackupBlock(!wantsCloud);
    update({ backupBlock:block });
    if (!cloud && settings.token && forceUpload) {
      throw Object.assign(new Error(state.error || block), { status:state.status });
    }
    if (!cloud && isDaily(folder) && !forceUpload) {
      if (wantsCloud && settings.token) retrySync(folder, true);
      return { scanned:0, hashed:0, uploadedBytes:0, localOnly:true };
    }
    const recheck = cloud && verificationDue;
    const dirty = syncIndex.pendingChanges(key, includeDaily);
    let reason = dirty.all || (!indexed ? 'Initial folder check' : forceUpload ? 'Manual check' :
      recheck ? 'Cloud verification' : null);
    if (reason || checkHistory) {
      if (journal === undefined || reason) journal = await readFolderJournal(folder.path, reason ? null : syncIndex.journal(key), reportHistory, indexedChildren);
      canceled();
      if (!reason && !journal?.paths) reason = historyReason;
      if (journal?.paths) {
        // Leave the old checkpoint in place until deferred and offline
        // originals are durably queued. Don't write every sibling to SQLite.
        for (const path of journal.paths) dirty.paths.add(path);
      }
    }
    fullPass = Boolean(reason);
    const deferred = includeDaily ? null : [];
    const result = fullPass
      ? await syncFiles(folder, update, cloud, reason, recheck, transfer, finalFolder, journal, deferred)
      : await syncChangedFiles(folder, update, cloud, transfer, finalFolder, dirty.paths, journal, deferred);

    canceled();
    const hadError = folder.lastError;
    folder.lastError = result.uploadProblem || (result.errors ? `${result.errors} files could not be checked` : null);
    if (!result.errors) {
      if (!result.uploadProblem) {
        syncIndex.finishChanges(key, dirty.through, deferred, journal);
        historyPending = false;
      }
      if (cloud && !result.unchanged) cloudSyncRetryAt = 0;
      syncRetries.delete(key);
      if (!result.unchanged || !syncIndex.lastIndexed(key)) syncIndex.markIndexed(key);
    }
    let save = Boolean(result.errors || hadError);
    if (cloud && !result.errors && !result.uploadProblem) {
      const completedAt = Date.now();
      if (result.rechecked) {
        folder.cloudPresenceTarget = cloudTarget(folder);
        folder.cloudPresenceAt = completedAt;
        save = true;
      }
      if (!folder.lastSynced || !result.unchanged || result.rechecked || due || forceUpload) {
        folder.lastSynced = new Date(completedAt).toISOString();
        if (hasDailyFiles(folder) && includeDaily) folder.nextBackupAt = completedAt + FULL_RECONCILE_MS;
        save = true;
      }
    }
    if (save) await persistSettings();
    if (result.errors || result.uploadProblem || (wantsCloud && settings.token && !cloud)) {
      if (fullPass && (result.errors || result.uploadProblem)) markDirty(folder.path, null, 'Retrying an incomplete check');
      retrySync(folder, !cloud && Boolean(settings.token) && wantsCloud);
    } else if (!syncIndex.hasPending(key) || !wantsCloud) {
      setFolderPriority(folder.path, false);
    }
    return result;
  } catch (error) {
    if (fullPass) markDirty(folder.path, null, 'Retrying an incomplete check');
    canceled();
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
    if (historyPending && folderFor(folder.path) === folder) historyChecks.add(key);
    if (activeSync.controller.signal.aborted) clearFolderThumbnails(folder.path);
    activeSync = null;
    done.resolve();
    if (ingestBusy) setThumbnailIngestBusy(false);
  }
}

export async function syncProtectedFolders(update) {
  const folders=(settings.folders||[]).filter(folder=>folder.protected!==false&&existsSync(folder.path));
  const results=[];
  const transfer = backupTransfer();
  for(let index=0;index<folders.length;index++){
    canceled();
    const folder=folders[index];
    if (folderFor(folder.path) !== folder) continue;
    const key=pathKey(folder.path);
    clearTimeout(syncTimers.get(key));
    syncTimers.delete(key);
    pendingSyncs.delete(key);
    foregroundSyncs.delete(key);
    update({phase:'Backing up files',path:folder.path,current:basename(folder.path)||folder.path,folder:index+1,folders:folders.length,indeterminate:true});
    results.push(await syncFolder(folder,patch=>update({...patch,folder:index+1,folders:folders.length}),true,transfer,index === folders.length - 1));
  }
  return results;
}

function markDirty(path, filename, scanReason) {
  const key = pathKey(path);
  if (filename == null) {
    syncIndex.queueChange(key, '', scanReason || 'File watcher did not identify a path');
    return;
  }
  const relativePath = String(filename).replaceAll('\\','/').replace(/^\/+/, '');
  if (relativePath && !isSourceExcluded(path, relativePath)) syncIndex.queueChange(key, relativePath);
}

export function queueFolderSync(path, filename = undefined, delay = 500, foreground = false, scanReason) {
  const folder = folderFor(path);
  if (!folder) return;
  const key = pathKey(folder.path);
  if (filename !== undefined && filename !== null && isSourceExcluded(folder.path, relativeKey(filename))) return;
  if (filename !== undefined) markDirty(folder.path, filename, scanReason);
  if (isDaily(folder) && !foreground) return;
  if (foreground) foregroundSyncs.add(key);
  // Bound latency on a busy source. Individual media files still settle before upload.
  if (filename != null && delay > 0 && !foreground && (syncTimers.has(key) || pendingSyncs.has(key))) return;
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
    const watcher = watch(folder.path, { recursive:true }, (event, filename) => {
      const name = filename == null ? null : String(filename);
      if (name && isSourceExcluded(folder.path, name)) return;
      if (event === 'change' && name && !isMediaFile(name)) {
        // Windows can report directory metadata changes alongside child writes.
        if (mediaScope(folder.scope) === 'all') {
          const path = localChangedPath(folder.path, name);
          if (path) lstat(path).then(file => {
            if (file.isFile() && folderWatchers.get(key) === watcher) {
              queueLocalIndex(folder, name);
              if (settings.token) syncIndex.queueChange(key, name.replaceAll('\\', '/'), 'daily');
              else queueFolderSync(folder.path, name, 700);
            }
          }, () => {});
        }
      } else {
        queueLocalIndex(folder, name);
        queueFolderSync(folder.path, name, 700);
      }
    });
    watcher.on('error', () => {
      watcher.close();
      folderWatchers.delete(key);
      queueFolderSync(folder.path, null, 0, false, 'File watcher stopped');
    });
    folderWatchers.set(key, watcher);
  } catch {
    // The service probe retries attachment. A failed attempt isn't a restart.
    historyChecks.add(key);
  }
}

export function unwatchFolder(path) {
  const key = pathKey(path);
  folderWatchers.get(key)?.close();
  folderWatchers.delete(key);
  pendingSyncs.delete(key);
  foregroundSyncs.delete(key);
  syncRetries.delete(key);
  historyChecks.delete(key);
  clearTimeout(syncTimers.get(key));
  syncTimers.delete(key);
  clearTimeout(localIndexTimers.get(key));
  localIndexTimers.delete(key);
  localIndexPaths.delete(key);
  localIndexRunning.delete(key);
}

export function pumpSyncs() {
  const timestamp = Date.now();
  const requested = [...pendingSyncs].find(key => foregroundSyncs.has(key));
  const eligible = requested || (settings.backupMode !== 'paused' && timestamp < cloudSyncRetryAt) ? []
    : settings.folders.filter(folder => {
      const key = pathKey(folder.path);
      return (dailyBackupDue(folder, timestamp) || (!isDaily(folder) && pendingSyncs.has(key))) &&
        (syncRetries.get(key)?.at || 0) <= timestamp;
    }).map(folder => pathKey(folder.path));
  const priority = requested || eligible.find(key => settingUpFolders.has(key));
  const running = currentJob();
  if (running?.status === 'running') {
    const backupReady = running.background && running.progress?.coverage && settings.token &&
      settings.backupMode !== 'paused' && eligible.length && backgroundWorkAllowed() && settings.folders.some(folder =>
        eligible.includes(pathKey(folder.path)) && existsSync(folder.path));
    if (priority || backupReady) preemptBackgroundJob();
    return;
  }
  const key = priority || eligible[0];
  if (!key || (!priority && !backgroundWorkAllowed())) return;
  const folder = settings.folders.find(item => pathKey(item.path) === key);
  pendingSyncs.delete(key);
  foregroundSyncs.delete(key);
  if (!folder) return;
  if (!existsSync(folder.path)) return dailyBackupDue(folder, timestamp) ? retrySync(folder) : queueFolderSync(folder.path, undefined, 30_000);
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
      if (folderWatchers.has(pathKey(folder.path))) {
        historyChecks.add(pathKey(folder.path));
        queueFolderSync(folder.path, undefined, 0);
      }
    }
  }
  if (!settings.token || settings.backupMode === 'paused' || cloudWasOnline !== false || !settings.folders.length) return;
  const { online } = await cloudAvailable();
  if (online) {
    cloudSyncRetryAt = 0;
    for (const folder of settings.folders) {
      const key = pathKey(folder.path);
      const needsWork = syncRetries.delete(key) || pendingSyncs.has(key) || !folder.lastSynced;
      if (needsWork || syncIndex.hasPending(key)) queueFolderSync(folder.path, undefined, 0);
    }
  }
  cloudWasOnline = online;
}

export async function addFolder(path, scope, schedule) {
  if (schedule !== undefined && !['on-change','daily'].includes(schedule)) throw Object.assign(new Error('Invalid backup schedule'), { status:400 });
  const root = resolve(String(path));
  let folder = folderFor(root);
  const added = !folder;
  const scheduleOnly = scope === undefined && schedule !== undefined;
  if (scheduleOnly && added) throw Object.assign(new Error('Folder not found'), { status:404 });
  if (!scheduleOnly) {
    const info = await stat(root).catch(() => null);
    if (!info?.isDirectory()) throw Object.assign(new Error('Folder not found'), { status:400 });
  }
  const selectedScope = mediaScope(scope ?? folder?.scope ?? 'all');
  const scopeChanged = !added && mediaScope(folder.scope) !== selectedScope;
  if (added) {
    folder = { path:root, importId:null, lastSynced:null, scope:selectedScope, backupSchedule:'on-change', nextBackupAt:null };
    settings.folders.push(folder);
  }
  const key = pathKey(root);
  const scheduleChanged = schedule !== undefined && schedule !== folder.backupSchedule;
  if (scheduleChanged) {
    folder.backupSchedule = schedule;
    if (!hasDailyFiles(folder)) folder.nextBackupAt = null;
    else if (!folder.nextBackupAt && folder.lastSynced) folder.nextBackupAt = Date.parse(folder.lastSynced) + FULL_RECONCILE_MS;
    if (isDaily(folder) && !foregroundSyncs.has(key)) {
      clearTimeout(syncTimers.get(key));
      syncTimers.delete(key);
      pendingSyncs.delete(key);
      setFolderPriority(root, false);
    }
  }
  if (scopeChanged) {
    folder.scope = selectedScope;
    folder.lastSynced = null;
  }
  if (added || scopeChanged || scheduleChanged) await persistSettings();
  watchFolder(folder);
  if (scheduleOnly) {
    if (scheduleChanged && !isDaily(folder)) queueFolderSync(root, undefined, 0);
  } else if (added || scopeChanged || !isDaily(folder)) {
    setFolderPriority(root);
    queueFolderSync(root, scopeChanged ? null : undefined, 0, true, 'Folder scope changed');
  }
  return folder;
}

export async function removeFolder(path, browseScope = null) {
  const key = pathKey(path);
  const folder = folderFor(path);
  if (!folder) throw Object.assign(new Error('Folder not found'), { status:404 });
  const needsCheck = folder.scope !== browseScope || activeSync?.folder === folder ||
    pendingSyncs.has(key) || syncTimers.has(key) || localIndexRunning.has(key) || localIndexPaths.has(key);
  if (activeSync?.folder === folder) {
    cancelJob();
    activeSync.controller.abort();
    await activeSync.done;
  }
  const index = settings.folders.indexOf(folder);
  if (index < 0) return;
  if (browseScope) {
    syncIndex.moveRoot(key, `browse:${key}`);
    settings.browseFolders.push(folder.path);
    settings.browseFolderScopes[key] = mediaScope(browseScope);
  } else {
    syncIndex.forgetRoot(key);
    delete settings.sourceExclusions?.[key];
  }
  settings.folders.splice(index, 1);
  clearFolderThumbnails(folder.path);
  unwatchFolder(folder.path);
  setFolderPriority(folder.path, false);
  await persistSettings();
  publishLocalCatalogReset();
  return needsCheck;
}

export function forgetTrashedOriginal(root, relativePath, protectedSource) {
  const key = pathKey(root);
  syncIndex.forget(protectedSource ? key : `browse:${key}`,relativePath);
  publishLocalCatalogReset();
}

function folderSyncQueued(folder, key) {
  return dailyBackupDue(folder, Date.now()) || pendingSyncs.has(key) ||
    (syncTimers.has(key) && (syncIndex.hasPending(key) || foregroundSyncs.has(key)));
}

export function folderSyncActivityStamp() {
  return settings.folders.map(folder => {
    const key = pathKey(folder.path);
    return [folder.backupSchedule, folder.nextBackupAt, folderSyncQueued(folder, key), foregroundSyncs.has(key), syncRetries.get(key)?.at, cloudBackupBlock()];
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
    const queued = folderSyncQueued(folder, key);
    const retryAt = Math.max(syncRetries.get(key)?.at || 0, settings.backupMode === 'paused' ? 0 : cloudSyncRetryAt);
    const runningHere = running?.status === 'running' && running?.progress?.path && pathKey(running.progress.path) === key;
    const automatic = !settingUpFolders.has(key) && ((queued && !foregroundSyncs.has(key)) || (runningHere && running.background));
    return {
      path:folder.path,
      available:existsSync(folder.path),
      lastSynced:folder.lastSynced || null,
      backupSchedule:folder.backupSchedule,
      nextBackupAt:folder.nextBackupAt,
      lastError:folder.lastError || null,
      scope:mediaScope(folder.scope),
      ...syncIndex.stats(key),
      sourceRevision:syncIndex.coverageRevision(),
      ...filesystem,
      lastIndexed:syncIndex.lastIndexed(key),
      pending:queued || runningHere,
      backupBlock:(runningHere ? running.progress.backupBlock : null) ?? cloudBackupBlock(),
      jobId:runningHere ? running.id : null,
      cancelRequested:runningHere && running.cancelRequested,
      progress:runningHere ? running.progress : null,
      startedAt:runningHere ? running.startedAt : null,
      retryAt:queued && !runningHere && retryAt > Date.now() ? retryAt : null,
      waitingForIdle:Boolean(automatic && retryAt <= Date.now() && !backgroundWorkAllowed())
    };
  }));
}

export function startSyncService() {
  for (const folder of settings.folders) {
    if (folder.importId && !folder.cloudRegistration.startsWith(`["${cloudTarget(folder)}",`)) {
      clearCloudRegistration(folder);
    }
    if (hasDailyFiles(folder) && !folder.nextBackupAt && folder.lastSynced) {
      folder.nextBackupAt = Date.parse(folder.lastSynced) + FULL_RECONCILE_MS;
    }
    if (hasSourceExclusions(folder.path)) purgeExcludedIndex(folder.path, pathKey(folder.path));
    watchFolder(folder);
    const key = pathKey(folder.path);
    const indexed = syncIndex.lastIndexed(key);
    if (!isDaily(folder) && !settingUpFolders.has(key) && (!indexed || !settings.token || !folder.lastSynced)) {
      const pending = syncIndex.pendingBrowseHashes(key, '', BULK_FOLDER_FILES);
      if (!indexed || pending.length >= BULK_FOLDER_FILES || pending.reduce((sum, row) => sum + row.size, 0) >= BULK_FOLDER_BYTES) setFolderPriority(folder.path);
    }
    if (indexed) historyChecks.add(key);
    queueFolderSync(folder.path, undefined, 0);
  }
  pumpTimer ||= setInterval(pumpSyncs, 1000);
  reconcileTimer ||= setInterval(() => {
    for (const folder of settings.folders) {
      // Connected all-file folders already replay history at their daily deadline.
      if (isDaily(folder) || (hasDailyFiles(folder) && settings.token && settings.backupMode !== 'paused')) continue;
      historyChecks.add(pathKey(folder.path));
      queueFolderSync(folder.path, undefined, 0);
    }
  }, FULL_RECONCILE_MS);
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
