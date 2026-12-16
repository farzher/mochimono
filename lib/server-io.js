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
  const state = db.prepare('PRAGMA wal_checkpoint(NOOP)').get();
  if (!state.busy && state.log >= threshold) {
    return io('checkpoint', 'checkpoint').catch(error => {
      console.warn('Catalog checkpoint worker:', error.message);
      db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    });
  }
}

// Source batches can dirty thousands of random catalog pages at once. Make
// their WAL commit durable before replying so copying those pages back to
// the main file can overlap the next PUTs. No await while changing pragmas.
export function publishCatalog(write) {
  const hosted = Boolean(process.env.MOCHIMONO_LIBRARY_ID);
  const previous = hosted && db.prepare('PRAGMA synchronous').get().synchronous;
  const strengthen = hosted && previous < 2;
  if (strengthen) db.exec('PRAGMA synchronous=FULL');
  try {
    db.exec('BEGIN IMMEDIATE');
    write();
    const checkpoint = commitUploadCatalog();
    checkpoint?.catch(error => console.error('Published catalog checkpoint failed:', error.message));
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
