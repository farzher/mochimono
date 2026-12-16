// Keep synchronous SQLite page faults off the HTTP event loop. Each library
// owns its workers; the preview queue never waits behind a catalog scan.
import { Worker } from 'node:worker_threads';
import { DATA_DIR, db } from './server-context.js';

const lanes = new Map();
function start(lane) {
  const worker = new Worker(new URL('./server-io-worker.js', import.meta.url), {
    workerData:{ dir:DATA_DIR, lane }, resourceLimits:{ maxOldGenerationSizeMb:64 }
  });
  const pending = new Map();
  let id = 0;
  const fail = error => {
    if (lanes.get(lane) === send) {
      lanes.delete(lane);
      console.error(`Library ${lane} I/O failure:`, error.message);
    }
    for (const job of pending.values()) job.reject(error);
    pending.clear();
  };
  worker.on('error', fail);
  worker.once('exit', code => fail(new Error(`Library ${lane} I/O worker exited (${code})`)));
  worker.on('message', ({ id, value, error }) => {
    const job = pending.get(id);
    pending.delete(id);
    if (!pending.size) worker.unref();
    if (error) job.reject(Object.assign(new Error(error.message), { code:error.code }));
    else job.resolve(value);
  });
  function send(op, args) {
    return new Promise((resolve, reject) => {
      worker.postMessage({ id:++id, op, args });
      pending.set(id, { resolve, reject });
      worker.ref();
    });
  }
  lanes.set(lane, send);
  return send;
}

export function io(lane, op, ...args) {
  return (lanes.get(lane) || start(lane))(op, args);
}

let checkpoint;
let publications = 0;
export const catalogFlushBusy = () => Boolean(checkpoint || publications);

export async function duringPublication(work) {
  publications++;
  try {
    // An earlier PUT may still own the PASSIVE checkpoint lock.
    if (checkpoint) await checkpoint;
    return await work();
  } finally { publications--; }
}

// Keep publication and PUT transactions on the sole catalog writer. SQLite's
// automatic PASSIVE checkpoint can spend seconds in fsync inside COMMIT.
// Defer just that operation, restoring the connection setting synchronously
// before yielding. A busy PASSIVE checkpoint already has an owner; don't
// enqueue another full disk flush for every upload that overlaps it.
export function commitUploadCatalog() {
  if (!process.env.MOCHIMONO_LIBRARY_ID) return db.exec('COMMIT');
  const threshold = db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint;
  if (!threshold) return db.exec('COMMIT');
  db.exec('PRAGMA wal_autocheckpoint=0');
  try { db.exec('COMMIT'); }
  finally { db.exec(`PRAGMA wal_autocheckpoint=${threshold}`); }
  if (checkpoint) return checkpoint;
  const state = db.prepare('PRAGMA wal_checkpoint(NOOP)').get();
  if (!state.busy && state.log >= threshold) {
    checkpoint = io('checkpoint', 'checkpoint').catch(error => {
      console.warn('Catalog checkpoint worker:', error.message);
      db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    }).finally(() => { checkpoint = null; });
    return checkpoint;
  }
}

// Only after publishCatalog has returned from FULL COMMIT: its WAL is the
// durable receipt. Allow the next bounded network body to arrive while SQLite
// copies pages back, but gate the next install (including fallback PUTs).
let ingestFlush;
export const pendingIngestFlush = () => ingestFlush;
export function deferIngestFlush(pending) {
  if (!pending || pending === ingestFlush) return;
  const started = Date.now();
  ingestFlush = pending;
  pending.then(() => {
    console.info(`Ingest checkpoint: ${Date.now() - started} ms`);
  }, () => {
    console.warn('Ingest checkpoint failed after FULL commit');
  }).finally(() => { if (ingestFlush === pending) ingestFlush = null; });
}

// Sync the WAL and return any pending checkpoint to the caller. Always
// restore the connection settings before yielding.
export function publishCatalog(write) {
  const hosted = Boolean(process.env.MOCHIMONO_LIBRARY_ID);
  const previous = hosted && db.prepare('PRAGMA synchronous').get().synchronous;
  const strengthen = hosted && previous < 2;
  if (strengthen) db.exec('PRAGMA synchronous=FULL');
  try {
    db.exec('BEGIN IMMEDIATE');
    write();
    return commitUploadCatalog();
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    if (strengthen) db.exec(`PRAGMA synchronous=${previous}`);
  }
}

// Only server-defined prepared statements cross this boundary, never SQL
// supplied by a request. Local/Agent databases retain their existing path.
export function catalogRows(statement, args, lane = 'catalog') {
  return process.env.MOCHIMONO_LIBRARY_ID ? io(lane, 'rows', statement.sourceSQL, args) : statement.all(...args);
}
