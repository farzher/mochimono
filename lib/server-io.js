// Keep synchronous SQLite page faults off the HTTP event loop. Each library
// owns its workers; the preview queue never waits behind a catalog scan.
import { Worker } from 'node:worker_threads';
import { DATA_DIR } from './server-context.js';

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

// Only server-defined prepared statements cross this boundary, never SQL
// supplied by a request. Local/Agent databases retain their existing path.
export function catalogRows(statement, args, lane = 'catalog') {
  return process.env.MOCHIMONO_LIBRARY_ID ? io(lane, 'rows', statement.sourceSQL, args) : statement.all(...args);
}
