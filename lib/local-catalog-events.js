import { basename } from 'node:path';
import { settings } from './agent-context.js';
import { localDisplayDate, timelineFields } from '../web/local-date.js';
import { isSourceExcluded } from './source-exclusions.js';
import { mimeFor } from './mime.js';
import { previewState } from './preview-state.js';

const listeners = new Set();
const pending = new Map();
const pendingPreviews = new Map();
let resetPending = false;
let flushTimer = null;

function catalogFile(change) {
  const rootPath = String(change.rootPath || '');
  const originalPath = String(change.relativePath || '').replaceAll('\\', '/');
  const hash = String(change.hash || '');
  if (!rootPath || !originalPath || !/^[a-f0-9]{64}$/.test(hash) || isSourceExcluded(rootPath, originalPath)) return null;
  const mtimeMs = Math.trunc(Number(change.mtimeMs) || 0);
  const timeline = change.dateSource ? { ms:change.dateMs, source:change.dateSource } : localDisplayDate(originalPath, mtimeMs, 0, null, rootPath);
  const dates = timelineFields(timeline.ms, timeline.source);
  const importId = Number(change.importId) || 0;
  const importIds = importId ? [importId] : [];
  const localId = String(change.id || change.replacesHash || hash);
  const contentHashReady = Boolean(change.contentHashReady);
  const preview = previewState.readyFor(hash, localId);
  return {
    hash,
    localId,
    width:preview?.width || 0,
    height:preview?.height || 0,
    ...(preview ? { previewReady:true, localPreviewReady:true } : {}),
    replacesHash:String(change.replacesHash || ''),
    ...(change.cloudConfirmedAt ? { cloudConfirmedAt:change.cloudConfirmedAt } : {}),
    size:Math.max(0, Number(change.size) || 0),
    mime:mimeFor(originalPath),
    ...dates,
    createdAt:dates.fileDate,
    filename:basename(originalPath),
    originalPath,
    addedAt:dates.fileDate,
    searchText:`${rootPath} ${originalPath}`,
    deviceName:settings.device,
    rootPath,
    localAvailable:true,
    localManaged:true,
    backupIntent:change.backupIntent === true,
    contentHashReady,
    lifecycle:change.backupIntent === true ? 'current' : 'local',
    protectionState:change.backupIntent === true ? (contentHashReady ? 'pending' : 'preparing') : '',
    importIds,
    exactImportIds:importIds
  };
}

function flush() {
  flushTimer = null;
  if (!listeners.size) {
    pending.clear();
    pendingPreviews.clear();
    resetPending = false;
    return;
  }
  const files = [...pending.values()];
  pending.clear();
  const reset = resetPending;
  resetPending = false;
  const previews = [...pendingPreviews.values()];
  pendingPreviews.clear();
  const payload = { files, reset, previews };
  for (const listener of [...listeners]) {
    try { listener(payload); } catch {}
  }
}

function scheduleFlush() {
  if (flushTimer || !listeners.size) return;
  flushTimer = setTimeout(flush, 35);
  flushTimer.unref?.();
}

process.on('mochimono:provider-preview-ready', ({ hash, width, height }) => {
  if (!listeners.size) return;
  pendingPreviews.set(hash, { hash, width, height, local:true });
  scheduleFlush();
});

export const hasLocalCatalogSubscribers = () => listeners.size > 0;

export function publishLocalCatalogChange(change) {
  if (!listeners.size) return;
  const file = catalogFile(change);
  if (!file) return;
  const key = `${String(change.rootPath || '')}\0${file.originalPath}`;
  const previous = pending.get(key);
  if (previous?.hash === file.hash && previous.cloudConfirmedAt && !file.cloudConfirmedAt) {
    file.cloudConfirmedAt = previous.cloudConfirmedAt;
  }
  pending.set(key, file);
  scheduleFlush();
}

export function publishLocalCatalogReset() {
  if (!listeners.size) return;
  resetPending = true;
  scheduleFlush();
}

export function subscribeLocalCatalogStream(send) {
  return subscribeLocalCatalogChanges(({ files, reset, previews }) => {
    if (files.length || reset) send(`event: catalog\ndata: ${JSON.stringify({ files, reset })}\n\n`);
    if (previews.length) send(`event: previews\ndata: ${JSON.stringify(previews)}\n\n`);
  });
}

export function subscribeLocalCatalogChanges(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      pending.clear();
      pendingPreviews.clear();
      resetPending = false;
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = null;
    }
  };
}
