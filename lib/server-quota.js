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
  if (failed) throw unavailable();
  try { return await io('ledger', op, ...args); }
  catch (error) {
    // Never silently restart a lost writer with reservations in flight.
    failed = true;
    console.error(`Library storage ${op} failed:`, error);
    throw unavailable();
  }
}

// Share FULL commits across independent destinations. Backpressure comes
// from the previous fsync: collect arrivals while it runs, but never wait
// for a batch to fill. No caller can pass either barrier before COMMIT.
const waiting = [];
let flushing = false;
function persist(entry) {
  return new Promise((resolve, reject) => {
    waiting.push({ entry, resolve, reject });
    if (!flushing) {
      flushing = true;
      setImmediate(flush);
    }
  });
}
async function flush() {
  while (waiting.length) {
    const group = waiting.splice(0, 32);
    try {
      media = await ledger('commit', group.map(job => job.entry));
      for (const job of group) job.resolve();
    } catch (error) {
      for (const job of group) job.reject(error);
    }
  }
  flushing = false;
}

// Callers serialize changes to the same destination. Persist the intent before
// changing the directory, so a crash only requires statting interrupted paths.
async function changeMedia(path, size, work, syncTemp) {
  // The private temp is not installed media. Its fsync and the FULL intent
  // can share a disk flush. Drain both before rename OR caller cleanup.
  const [intent, temp] = await Promise.allSettled([
    persist({ path, begin:true }), syncTemp && Promise.resolve().then(syncTemp)
  ]);
  if (intent.status === 'rejected') throw intent.reason;
  try {
    if (temp.status === 'rejected') throw temp.reason;
    await work();
  }
  catch (error) {
    media = await ledger('reconcile', path);
    throw error;
  }
  await persist({ path, size });
}

// Caller holds all destination locks. Drain all siblings even on error: no
// reservation may outlive cleanup and no rename may race reconciliation.
export async function drainMedia(tasks) {
  const results = await Promise.allSettled(tasks);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
}

export async function installMediaGroup(files, prepare, publish) {
  const reservations = [];
  try {
    await drainMedia(files.map(async ({ path, data }) => {
      const reservation = await reserveMedia(data, path);
      reservations.push(reservation);
      reservation.add(data.length);
    }));
    // As for single PUTs, private temps can be flushed concurrently with
    // the FULL intent. Only one ledger transaction per side of the group.
    const [intent, temps] = await Promise.allSettled([
      ledger('commit', files.map(({ path }) => ({ path, begin:true }))),
      Promise.resolve().then(prepare)
    ]);
    if (intent.status === 'rejected') throw intent.reason;
    try {
      if (temps.status === 'rejected') throw temps.reason;
      await publish();
    } catch (error) {
      // Some renames may have succeeded. Recover actual sizes under lock;
      // a lost ledger fails closed and leaves intents for startup recovery.
      for (const { path } of files) media = await ledger('reconcile', path);
      throw error;
    }
    media = await ledger('commit', files.map(({ path, data }) => ({ path, size:data.length })));
  } finally {
    for (const reservation of reservations) reservation.release();
  }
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
    install(work, syncTemp) { return changeMedia(path, size, work, syncTemp); },
    release() { pending -= reserved; }
  };
}
