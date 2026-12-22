import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('./server-entry.js', import.meta.url));
const unavailable = () => Object.assign(new Error('Cloud library is restarting or unavailable'), { status:503 });
const busy = () => Object.assign(new Error('Cloud library is busy'), { status:503 });

export async function libraryWorkers(dataDir, limit) {
  const sockets = await mkdtemp(join(tmpdir(), 'mochimono-'));
  const workers = new Map();
  let closing = false;

  function start(account) {
    const socket = join(sockets, `${account.id}.sock`);
    const token = randomBytes(32).toString('hex');
    const worker = { socket, token, quota:account.quotaBytes, active:0, streams:0, stopping:false, lastUsed:Date.now() };
    const child = fork(entry, [], { execArgv:['--max-old-space-size=128'], env:{
      PATH:process.env.PATH || '/usr/bin:/bin',
      MOCHIMONO_DATA:join(dataDir, 'libraries-v5', account.id),
      MOCHIMONO_LIBRARY_SOCKET:socket, MOCHIMONO_LIBRARY_ID:account.id,
      MOCHIMONO_LIBRARY_QUOTA:String(account.quotaBytes), MOCHIMONO_TOKEN:token,
      MOCHIMONO_SCRUB_DAYS:process.env.MOCHIMONO_SCRUB_DAYS ?? '0',
      MOCHIMONO_THUMB_FFMPEG:process.env.MOCHIMONO_THUMB_FFMPEG || '',
      ...Object.fromEntries(Object.entries(process.env).filter(([key])=>key.startsWith('MOCHIMONO_S3_')))
    } });
    worker.done = new Promise(resolve => child.once('close', async (code, signal) => {
      if (!worker.stopping) console.error(`Library ${account.id} worker exited unexpectedly (${signal || `exit ${code}`})`);
      await rm(socket, { force:true }).catch(error => console.error(error));
      if (workers.get(account.id) === worker) workers.delete(account.id);
      resolve();
    }));
    worker.stop = () => {
      if (!worker.stopping) {
        worker.stopping = true;
        child.kill();
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        worker.done.then(() => clearTimeout(timer));
      }
      return worker.done;
    };
    worker.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        console.error(`Library ${account.id} worker did not start within 120 seconds`);
        void worker.stop();
        reject(unavailable());
      }, 120_000);
      child.once('message', message => {
        if (message !== 'ready') return;
        clearTimeout(timer);
        console.info(`Library worker listening after ${Date.now() - worker.lastUsed} ms`);
        resolve();
      });
      child.once('error', error => { clearTimeout(timer); console.error(error); reject(unavailable()); });
      worker.done.then(() => { clearTimeout(timer); reject(unavailable()); });
    });
    workers.set(account.id, worker);
    return worker;
  }

  const sweep = setInterval(() => {
    const live = [...workers.values()].filter(worker => !worker.stopping);
    const warm = live.reduce((latest, worker) => !latest || worker.lastUsed > latest.lastUsed ? worker : latest, null);
    // Keep one library warm when idle. The acquire path can still evict it for
    // another library; don't repeatedly discard the write-side quota inventory.
    for (const worker of live) if (worker !== warm && !worker.active && !worker.streams && Date.now() - worker.lastUsed > 120_000) void worker.stop();
  }, 30_000);
  sweep.unref();

  return {
    async acquire(currentAccount, { events, media }) {
      while (!closing) {
        const account = currentAccount();
        const existing = workers.get(account.id);
        if (existing?.stopping) { await existing.done; continue; }
        if (existing && existing.quota !== account.quotaBytes) { await existing.stop(); continue; }
        if (!existing && workers.size >= limit) {
          const evict = [...workers.values()].filter(worker => worker.stopping || !worker.active).sort((a, b) => a.lastUsed - b.lastUsed)[0];
          if (!evict) throw unavailable();
          await evict.stop();
          continue;
        }
        const worker = existing || start(account);
        // Keep request slots for catalog reads, status and uploads even if
        // previews and long-lived downloads have filled the media budget.
        if (worker.active + worker.streams >= (events || media ? 32 : 40)) throw busy();
        const counter = events ? 'streams' : 'active';
        worker[counter]++;
        const release = () => { worker[counter]--; worker.lastUsed = Date.now(); };
        try {
          await worker.ready;
          if (worker.stopping || currentAccount().quotaBytes !== worker.quota) throw unavailable();
          return { socket:worker.socket, token:worker.token, release };
        } catch (error) { release(); throw error; }
      }
      throw unavailable();
    },
    retire: accountId => workers.get(accountId)?.stop(),
    async close() {
      closing = true;
      clearInterval(sweep);
      await Promise.all([...workers.values()].map(worker => worker.stop()));
      await rm(sockets, { recursive:true, force:true });
    }
  };
}
