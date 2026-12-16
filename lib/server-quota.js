import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { io } from './server-io.js';
import { syncDirectory } from './durable-file.js';

const limit = Number(process.env.MOCHIMONO_LIBRARY_QUOTA || 0);
const quotaError = () => Object.assign(new Error('Library storage limit reached'), { status:413 });
const unavailable = () => Object.assign(new Error('Library storage accounting is unavailable'), { status:503, code:'QUOTA_INVENTORY' });
let ready, media, committedSample, failed = false, retryAt = 0, pending = 0;

// The worker owns SQLite and its FULL durability barriers. This thread owns
// concurrent reservations; no await is permitted between checking and charging.
export async function initializeQuota() {
  if (failed || Date.now() < retryAt) throw unavailable();
  if (!ready) {
    committedSample = null;
    ready = io('ledger', 'initialize').then(totals => { media = totals; }).catch(error => {
      console.error('Library storage accounting initialization failed:', error);
      ready = null;
      retryAt = Date.now() + 30_000;
      throw unavailable();
    });
  }
  return ready;
}

export async function sampleCommittedUsage() {
  if (ready || failed) return;
  const totals = await io('ledger', 'sample');
  if (!ready && !failed) committedSample = totals;
}

export function quotaStats() {
  const stats = limit ? { quotaBytes:limit } : {};
  const totals = failed ? null : media ?? committedSample;
  if (!totals) return { ...stats, usagePending:Boolean(ready && !failed) };
  return { ...stats, ...totals, ...(limit ? { quotaFreeBytes:Math.max(0, limit - totals.storedMediaBytes - pending) } : {}) };
}

async function ledger(op, ...args) {
  if (failed && op !== 'finish' && op !== 'reconcile') throw unavailable();
  try { return await io('ledger', op, ...args); }
  catch (error) {
    // Never silently restart a lost writer with reservations in flight.
    failed = true;
    console.error(`Library storage ${op} failed:`, error);
    throw unavailable();
  }
}

// Callers serialize changes to the same destination. Persist the intent before
// changing the directory, so a crash only requires statting interrupted paths.
async function changeMedia(path, size, work) {
  const previous = await ledger('begin', path);
  try { await work(); }
  catch (error) {
    media = await ledger('reconcile', path, previous);
    throw error;
  }
  media = await ledger('finish', path, size, previous);
}

export async function removeMedia(path) {
  await initializeQuota();
  return changeMedia(path, null, async () => {
    await rm(path, { force:true });
    await syncDirectory(dirname(path)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  });
}

export async function reserveMedia(input, path) {
  if (!media || failed) throw unavailable();
  const header = Buffer.isBuffer(input) ? input.length : input.headers?.['content-length'];
  const length = header === undefined ? null : Number(header);
  if (length !== null && (!Number.isSafeInteger(length) || length < 0)) throw quotaError();
  const oldSize = limit ? await ledger('size', path) : 0;
  let reserved = 0;
  let size = 0;
  function reserve(bytes) {
    if (failed) throw unavailable();
    if (!limit) return;
    const growth = Math.max(0, bytes - oldSize);
    const extra = growth - reserved;
    if (extra <= 0) return;
    if (extra > limit - media.storedMediaBytes - pending) throw quotaError();
    pending += extra;
    reserved = growth;
  }
  if (length !== null) reserve(length);
  return {
    add(bytes) {
      if (length !== null && size + bytes > length) throw quotaError();
      if (length === null) reserve(size + bytes);
      size += bytes;
    },
    install(work) { return changeMedia(path, size, work); },
    release() { pending -= reserved; }
  };
}
