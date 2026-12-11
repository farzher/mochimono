import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [root, count] = process.argv.slice(2);
if (!root) throw new Error('Use npm run bench to start the benchmark');
const files = Number(count ?? 256);
if (!Number.isInteger(files) || files < 1 || files > 10_000) throw new Error('Usage: npm run bench -- [file count from 1 to 10000]');
const bytesPerFile = 64 * 1024;
const cwd = fileURLToPath(new URL('..', import.meta.url));
const host = '127.0.0.1';
const elapsed = start => Math.round(performance.now() - start);
const source = join(root, 'source');
let worker, closeWorker, workerLog = '', stopAgent;

async function startServer() {
  workerLog = '';
  worker = spawn(process.execPath, ['--max-old-space-size=128', 'server-entry.js'], {
    cwd, env:process.env, stdio:['ignore', 'pipe', 'pipe'], windowsHide:true
  });
  const remember = chunk => { workerLog = (workerLog + chunk).slice(-8000); };
  worker.stdout.on('data', remember);
  worker.stderr.on('data', remember);
  worker.on('error', error => remember(error.message));
  closeWorker = once(worker, 'close');
  // Observe spawn errors even if startup fails before cleanup waits for close.
  closeWorker.catch(() => {});
  await until(async () => {
    if (worker.exitCode !== null || worker.signalCode) throw new Error('Benchmark server stopped');
    const response = await fetch(`${origin}/api/health`, { headers:auth, signal:AbortSignal.timeout(1000) }).catch(() => null);
    if (!response) return;
    await response.body?.cancel();
    if (response.ok) return true;
  }, 'server startup', 30_000);
}

async function stopServer() {
  if (!worker) return;
  worker.kill();
  await closeWorker.catch(() => {});
  worker = null;
}

async function until(read, label, timeout = 180_000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await sleep(25);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

let origin, auth;
async function request(path, options = {}, status = 200) {
  const response = await fetch(`${origin}${path}`, { ...options, headers:{ ...auth, ...options.headers }, signal:AbortSignal.timeout(60_000) });
  if (response.status !== status) throw new Error(`${path}: HTTP ${response.status} (${await response.text()})`);
  return response;
}

async function outline(sort) {
  const start = performance.now();
  const response = await request(`/api/browse?sort=${sort}`);
  const headersMs = elapsed(start);
  let firstBatchMs, pending = '', rows = 0, complete = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const frame = JSON.parse(line);
      if (frame.rows.length) firstBatchMs ??= elapsed(start);
      rows += frame.rows.length;
      if (frame.done) complete = true;
    }
  }
  if (!complete || pending || !rows) throw new Error('Incomplete or empty catalog outline');
  return { headersMs, firstBatchMs, totalMs:elapsed(start), rows };
}

try {
  const listener = createServer().listen(0, host);
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  origin = `http://${host}:${port}`;
  const token = randomUUID();
  auth = { authorization:`Bearer ${token}` };
  // Never use a user's Agent settings, storage, credentials, or remote server.
  for (const key of Object.keys(process.env)) if (key.startsWith('MOCHIMONO_')) delete process.env[key];
  Object.assign(process.env, {
    HOST:host, PORT:String(port), MOCHIMONO_URL:origin, MOCHIMONO_TOKEN:token,
    MOCHIMONO_DATA:join(root, 'server'), MOCHIMONO_CONFIG_DIR:join(root, 'agent'),
    MOCHIMONO_LIBRARY_ID:'benchmark', MOCHIMONO_LIBRARY_QUOTA:String(4 * 1024 ** 3),
    MOCHIMONO_UPLOAD_WORKERS:'2'
  });

  await mkdir(source);
  const sample = Buffer.alloc(bytesPerFile, 97);
  const old = new Date('2020-01-01T00:00:00Z');
  for (let i = 0; i < files; i++) {
    sample.writeUInt32LE(i);
    const path = join(source, `${i}.txt`);
    await writeFile(path, sample);
    await utimes(path, old, old);
  }
  sample.writeUInt32LE(0);
  const changedBytes = Buffer.concat([sample, Buffer.from('changed')]);
  const previewHash = createHash('sha256').update(changedBytes).digest('hex');
  await startServer();

  // Drive the real sync jobs directly; don't start the Agent UI or its periodic workers.
  const { queueFolderSync, unwatchFolder, stopSyncService } = await import('../lib/agent-sync.js');
  const { currentJob, settings } = await import('../lib/agent-context.js');
  stopAgent = stopSyncService;
  settings.backupMode = 'auto';
  settings.folders.push({ path:source, scope:'all' });
  async function backup(filename) {
    const previous = currentJob()?.id;
    const start = performance.now();
    queueFolderSync(source, filename, 0);
    const job = await until(() => {
      const next = currentJob();
      if (next?.id && next.id !== previous && next.status !== 'running') return next;
    }, 'backup job');
    const result = job.result;
    if (job.status !== 'done' || !result || result.errors || result.localOnly) {
      throw new Error(job.error || result?.uploadProblem || `Cloud backup did not complete (${result?.errors || 0} file errors)`);
    }
    return { ms:elapsed(start), scanned:result.scanned ?? result.changed, hashed:result.hashed ?? 0,
      reusedHashes:result.reusedHashes ?? 0, stored:result.new ?? 0, uploadedBytes:result.uploadedBytes, unchanged:Boolean(result.unchanged) };
  }
  const initial = await backup();
  const unchanged = await backup();
  // Queue exactly one changed path rather than relying on OS file-watch timing.
  unwatchFolder(source);
  const changed = join(source, '0.txt');
  await writeFile(changed, changedBytes);
  await utimes(changed, old, old);
  const oneChanged = await backup('0.txt');
  stopAgent();
  stopAgent = null;

  const previewPath = `/api/thumbs/${previewHash}`;
  const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WAAAAA==', 'base64');
  await (await request(previewPath, { method:'PUT', headers:{ 'content-type':'image/webp', 'x-mochimono-width':'1', 'x-mochimono-height':'1' }, body:webp }, 201)).json();
  await stopServer();
  await startServer();
  const coldNewest = await outline('date-desc');
  const warmNewest = await outline('date-desc');
  const recentlyAdded = await outline('date-added');
  let start = performance.now();
  const preview = await request(previewPath);
  await preview.arrayBuffer();
  const previewMs = elapsed(start);
  const etag = preview.headers.get('etag');
  if (!etag) throw new Error('Expected a preview ETag');
  start = performance.now();
  await request(previewPath, { headers:{ 'if-none-match':etag } }, 304);
  const previewRevalidateMs = elapsed(start);
  console.log(JSON.stringify({ files, bytesPerFile, backup:{ initial, unchanged, oneChanged },
    browse:{ coldNewest, warmNewest, recentlyAdded, previewMs, previewRevalidateMs } }, null, 2));
} catch (error) {
  if (workerLog) console.error(workerLog.trim());
  throw error;
} finally {
  try { stopAgent?.(); }
  finally { await stopServer(); }
}
