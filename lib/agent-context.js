import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { connect } from 'node:http2';
import { homedir, hostname, platform } from 'node:os';
import { Readable } from 'node:stream';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { writeJsonFile } from './durable-file.js';
import { workMode, noteWorkRequested, settingUpFolders } from './work-demand.js';

export const CONFIG_DIR = resolve(process.env.MOCHIMONO_CONFIG_DIR || join(homedir(), '.mochimono'));
export const CONFIG_PATH = join(CONFIG_DIR, 'agent.json');
export const SYNC_INDEX_PATH = join(CONFIG_DIR, 'index.sqlite');
const ACTIVITY_PATH = join(CONFIG_DIR, 'activity.json');
export const DEVICE = hostname();
export const DEFAULT_SERVER_URL = (process.env.MOCHIMONO_URL || 'https://mochimono.farzher.com').replace(/\/$/, '');
export const now = () => new Date().toISOString();
export const pathKey = path => platform() === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const TIMED_CLOUD_REQUESTS = /^\/api\/(?:imports(?:\/|$)|sources(?:\/publish)?$|import-roots$|import-scope$|objects\/(?:check|presence)$|thumbs\/check$|protection\/(?:summary$|locations(?:\/|$)|intents\/|source-replicas\/|source-coverage\/))/;
const SERVER_STATE_TTL_MS = 30_000;
const HEALTH_REQUEST_MS = 35_000;
const ACTIVITY_HISTORY_LIMIT = 80;

let saved = {};
try { saved = JSON.parse(await readFile(CONFIG_PATH, 'utf8')); } catch {}
const savedUploadWorkers = [1, 2, 4].includes(Number(saved.uploadWorkers)) ? Number(saved.uploadWorkers) : 4;
const savedBrowseScopes = saved.browseFolderScopes && typeof saved.browseFolderScopes === 'object' ? saved.browseFolderScopes : {};
const savedSourceExclusions = saved.sourceExclusions && typeof saved.sourceExclusions === 'object' ? saved.sourceExclusions : {};
const browseFolders = Array.isArray(saved.browseFolders) ? [...new Set(saved.browseFolders.map(path => resolve(String(path))))] : [];
const sourceExclusions = Object.fromEntries(Object.entries(savedSourceExclusions).map(([root, values]) => {
  const clean = [...new Set((Array.isArray(values) ? values : []).map(value => String(value || '')
    .replaceAll('\\', '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean)
    .join('/')).filter(value => value && value !== '.' && value !== '..' && !value.startsWith('../')))];
  return [pathKey(root), clean];
}).filter(([, values]) => values.length));

export const settings = {
  server: String(process.env.MOCHIMONO_URL || saved.server || DEFAULT_SERVER_URL).replace(/\/$/, ''),
  token: String(process.env.MOCHIMONO_TOKEN || saved.token || ''),
  device: String(saved.device || DEVICE),
  deviceAliases: Array.isArray(saved.deviceAliases) ? [...new Set(saved.deviceAliases.map(String).filter(Boolean))] : [],
  uploadWorkers: savedUploadWorkers,
  idleOnly: saved.idleOnly === true,
  lanAccess: saved.lanAccess === true,
  folders: Array.isArray(saved.folders) ? saved.folders.map(item => ({
    path: resolve(String(item.path || item)),
    importId: Number(item.importId) || null,
    lastSynced: item.lastSynced ? String(item.lastSynced) : null,
    cloudRegistration:String(item.cloudRegistration || ''),
    cloudPresenceTarget:String(item.cloudPresenceTarget || ''),
    cloudPresenceAt:Number(item.cloudPresenceAt) || 0,
    destinations:item.destinations ?? ['primary'],
    backupSchedule: item.backupSchedule === 'daily' ? 'daily' : 'on-change',
    nextBackupAt: Number(item.nextBackupAt) || null,
    lastError:item.lastError ? String(item.lastError) : null,
    scope: String(item.scope || '').toLowerCase() === 'all' ? 'all' : 'media'
  })) : [],
  browseFolders,
  browseFolderScopes: Object.fromEntries(browseFolders.map(path => [
    pathKey(path),
    String(savedBrowseScopes[pathKey(path)] || '').toLowerCase() === 'all' ? 'all' : 'media'
  ])),
  sourceExclusions,
  ignoredFolders: Array.isArray(saved.ignoredFolders) ? saved.ignoredFolders : [],
  backups: Array.isArray(saved.backups) ? [...new Set(saved.backups.map(path => resolve(String(path))))] : [],
  disconnectedBackups: Array.isArray(saved.disconnectedBackups) ? [...new Set(saved.disconnectedBackups.map(String).filter(Boolean))] : []
};

export const cloudTarget = folder => createHash('sha256').update(JSON.stringify([
  settings.server, settings.token, settings.device, folder.importId
])).digest('hex');

// Runtime mirror of protection.json's background mode, not a second setting.
// Automatic uploads wait for the protection configuration to finish loading.
Object.defineProperty(settings,'backupMode',{value:'paused',writable:true});
Object.defineProperty(settings,'workMode',{get:workMode});

export async function persistSettings() {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeJsonFile(CONFIG_PATH, { ...settings, priorityFolders:[...settingUpFolders] });
}

const savedPriorityFolders = new Set(Array.isArray(saved.priorityFolders) ? saved.priorityFolders : []);
for (const path of [...settings.browseFolders, ...settings.folders.map(folder => folder.path)]) {
  const key = pathKey(path);
  if (savedPriorityFolders.has(key)) settingUpFolders.add(key);
}

export function setFolderPriority(path, enabled = true) {
  const key = pathKey(path);
  if (enabled) {
    if (job?.status === 'running' && job.progress?.path && pathKey(job.progress.path) === key) job.background = false;
    if (settingUpFolders.has(key)) return;
    settingUpFolders.add(key);
  } else if (!settingUpFolders.delete(key)) return;
  persistSettings().catch(error => console.warn('Could not save folder priority:', error.message));
}

export async function rememberBackup(path, id = '') {
  const root = resolve(path);
  let changed = false;
  if (!settings.backups.some(item => pathKey(item) === pathKey(root))) {
    settings.backups.push(root);
    changed = true;
  }
  if (id && settings.disconnectedBackups.includes(String(id))) {
    settings.disconnectedBackups = settings.disconnectedBackups.filter(item => item !== String(id));
    changed = true;
  }
  if (changed) await persistSettings();
}

export async function forgetBackup(path, id = '') {
  const key = pathKey(resolve(path));
  const next = settings.backups.filter(item => pathKey(item) !== key);
  let changed = next.length !== settings.backups.length;
  settings.backups = next;
  if (id && !settings.disconnectedBackups.includes(String(id))) {
    settings.disconnectedBackups.push(String(id));
    changed = true;
  }
  if (changed) await persistSettings();
  return changed;
}

export async function forgetBackupId(id) {
  id = String(id || '');
  if (!id || settings.disconnectedBackups.includes(id)) return false;
  settings.disconnectedBackups.push(id);
  await persistSettings();
  return true;
}

export function json(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...headers
  });
  res.end(body);
}

export async function readJson(req, max = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

const uploadSessions = [];

async function putOriginal(url, lane, headers, body, signal) {
  signal.throwIfAborted();
  let { session, origin } = uploadSessions[lane] || {};
  if (origin !== url.origin || session.destroyed || session.closed) {
    session?.close();
    session = connect(url.origin);
    uploadSessions[lane] = { origin:url.origin, session };
    // Stream errors reach the upload retry loop; retire the failed connection too.
    session.on('error', () => session.destroy());
    session.setTimeout(60_000, () => session.close());
  }
  const stream = session.request({ ':method':'PUT', ':path':url.pathname + url.search, ...headers }, { signal });
  let response, source, sourceError, streamError;
  // Abort can emit an error after pipe and the response iterator detach.
  // Keep the handler for the stream's entire lifetime, including teardown.
  stream.on('error', error => { streamError = error; });
  const chunks = [];
  stream.once('response', headers => { response = headers; });
  try {
    if (Buffer.isBuffer(body)) stream.end(body);
    else {
      source = Readable.from(body, { objectMode:false });
      source.once('error', error => {
        sourceError = error;
        stream.destroy(error);
      });
      source.pipe(stream);
    }
    for await (const chunk of stream) chunks.push(chunk);
    signal.throwIfAborted();
    if (streamError) throw streamError;
    if (!response || stream.rstCode) throw new Error(stream.rstCode ? `HTTP/2 reset ${stream.rstCode}` : 'Missing upload receipt');
  } catch (error) {
    throw signal.reason || sourceError || Object.assign(new Error(`Cloud upload interrupted: ${error.message}`, { cause:error }), { status:503 });
  } finally {
    source?.destroy();
    stream.destroy();
  }
  // HTTP/2 headers include symbol metadata and pseudo-headers that Fetch can't accept.
  const responseHeaders = Object.entries(response).filter(([name]) => !name.startsWith(':'));
  return new Response(chunks.length ? Buffer.concat(chunks) : null, {
    status:response[':status'], headers:responseHeaders
  });
}

export async function api(path, options = {}) {
  if (!settings.token) throw Object.assign(new Error('Connect to the Mochimono server first'), { status: 401 });
  const headers = { authorization: `Bearer ${settings.token}`, ...(options.headers || {}) };
  let body = options.body;
  if (body && typeof body !== 'string' && !Buffer.isBuffer(body) && !body.pipe && !body[Symbol.asyncIterator]) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const streaming = body?.pipe || body?.[Symbol.asyncIterator];
  const timeout = TIMED_CLOUD_REQUESTS.test(path) ? 30_000 : 0;
  const signal = options.signal || (timeout ? AbortSignal.timeout(timeout) : undefined);
  try {
    const url = `${settings.server}${path}`;
    const response = options.uploadLane != null && url.startsWith('https:')
      ? await putOriginal(new URL(url), options.uploadLane, headers, body, signal)
      : await fetch(url, { ...options, headers, body, signal, duplex: streaming ? 'half' : undefined });
    if (!response.ok) {
      let detail;
      try { detail = await response.json(); } catch {}
      const hint = response.headers.get('retry-after');
      const retryAfter = hint && /^\d+$/.test(hint) ? Number(hint) * 1000 : hint ? Date.parse(hint) - Date.now() : 0;
      throw Object.assign(new Error(detail?.error || `${response.status} ${response.statusText}`), {
        status:response.status, code:detail?.code, retryAfter:Number.isFinite(retryAfter) ? Math.max(0, retryAfter) : 0
      });
    }
    return (response.headers.get('content-type') || '').includes('application/json') ? await response.json() : response;
  } catch (error) {
    const route = path.split('?')[0];
    if (error.name === 'TimeoutError') {
      throw Object.assign(new Error(`Cloud request timed out (${route})`, { cause:error }), { name:'TimeoutError', status:504 });
    }
    if (error.message === 'fetch failed' || ['ECONNRESET','UND_ERR_SOCKET'].includes(error.cause?.code)) {
      throw Object.assign(new Error(`Cloud connection interrupted (${route})`, { cause:error }), { status:503 });
    }
    throw error;
  }
}

export async function requestBackupPlan(destination) {
  const body = {id:randomUUID(),destination};
  const server = settings.server, token = settings.token;
  for (;;) {
    canceled();
    if (server !== settings.server || token !== settings.token) throw new Error('Cloud connection changed during backup planning');
    const result = await api('/api/protection/plan',{method:'POST',body});
    if (!result.pending) return result;
    await delay(1000);
  }
}

const serverChecks = new Map();
let serverStateKey = '';
let lastServerStats;

export function invalidateServerState() {
  serverChecks.clear();
}

async function waitForHealth(entry, timeout) {
  if (entry.expires !== Infinity || timeout >= HEALTH_REQUEST_MS) return entry.result;
  let timer;
  try {
    return await Promise.race([entry.result, new Promise(resolve => {
      timer = setTimeout(() => resolve({ online:false, status:504, error:'Cloud request timed out (/api/health)' }), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

export async function serverState({ stats = false, timeout = 10_000 } = {}) {
  const key = `${settings.server}\n${settings.token}`;
  if (serverStateKey !== key) {
    invalidateServerState();
    lastServerStats = undefined;
    serverStateKey = key;
  }
  if (!settings.token) return { online:false, error:'Not connected' };
  const path = stats ? '/api/stats' : '/api/health';
  const cached = serverChecks.get(path);
  if (cached && Date.now() < cached.expires) return stats ? cached.result : waitForHealth(cached, timeout);

  const entry = { expires:Infinity };
  let ttl = SERVER_STATE_TTL_MS;
  const current = () => key === `${settings.server}\n${settings.token}` && serverChecks.get(path) === entry;
  entry.result = (async () => {
    try {
      const data = await api(path, { signal:AbortSignal.timeout(stats ? timeout : HEALTH_REQUEST_MS) });
      if (!stats) return { online:true };
      if (current()) lastServerStats = data;
      ttl = 2000;
      return { online:true, stats:data };
    } catch (error) {
      const offline = { online:false, status:error.status, error:error.message };
      if (!stats || !current()) return offline;
      if ([401,403].includes(error.status)) {
        lastServerStats = undefined;
        serverChecks.delete('/api/health');
        return offline;
      }
      const health = await serverState();
      if (!current()) return offline;
      if ([401,403].includes(health.status)) {
        lastServerStats = undefined;
        return health;
      }
      return { ...health, stats:lastServerStats, statsStale:Boolean(lastServerStats), statsStatus:error.status, statsError:error.message };
    } finally {
      entry.expires = Date.now() + ttl;
    }
  })();
  serverChecks.set(path, entry);
  return stats ? entry.result : waitForHealth(entry, timeout);
}

let job = null;
let backgroundJobGate = () => true;
const suspendedBackgroundJobs = [];
const foregroundJobs = [];
let suspendedTimer = null;
let suspendedNotBefore = 0;
let activityHistory = [];
let activitySavePromise = Promise.resolve();
try {
  const savedActivity = JSON.parse(await readFile(ACTIVITY_PATH, 'utf8'));
  activityHistory = Array.isArray(savedActivity) ? savedActivity.slice(0, ACTIVITY_HISTORY_LIMIT) : [];
} catch {}

function publicJob(value) {
  if (!value) return null;
  return {
    id: value.id,
    type: value.type,
    label: value.label,
    status: value.status,
    cancelRequested: Boolean(value.cancelRequested),
    background: Boolean(value.background),
    queuedAt: value.queuedAt || null,
    startedAt: value.startedAt || null,
    finishedAt: value.finishedAt || null,
    progress: value.progress || {},
    result: value.result,
    error: value.error || ''
  };
}

export const currentJob = () => {
  if (!job) return null;
  job.queue = foregroundJobs.map(item => publicJob(item.job));
  job.recent = activityHistory.slice(0, ACTIVITY_HISTORY_LIMIT);
  return job;
};

function persistActivity() {
  const snapshot = `${JSON.stringify(activityHistory.slice(0, ACTIVITY_HISTORY_LIMIT), null, 2)}\n`;
  activitySavePromise = activitySavePromise.then(async () => {
    await mkdir(CONFIG_DIR, { recursive: true });
    await writeFile(ACTIVITY_PATH, snapshot);
  }).catch(() => {});
}

function rememberFinished(value) {
  const item = publicJob(value);
  if (!item?.id) return;
  activityHistory = [item, ...activityHistory.filter(existing => existing.id !== item.id)].slice(0, ACTIVITY_HISTORY_LIMIT);
  persistActivity();
}

export function activityState() {
  return {
    current: job?.status === 'running' ? publicJob(job) : null,
    queued: foregroundJobs.map(item => publicJob(item.job)),
    recent: activityHistory.slice(0, ACTIVITY_HISTORY_LIMIT)
  };
}

function configuredPath(path) {
  if (!path) return true;
  const key = pathKey(path);
  return settings.folders.some(folder => pathKey(folder.path) === key) || settings.browseFolders.some(folder => pathKey(folder) === key);
}

function scheduleSuspended(delay = 0) {
  if (!suspendedBackgroundJobs.length) return;
  if (suspendedTimer) clearTimeout(suspendedTimer);
  suspendedTimer = setTimeout(pumpSuspended, Math.max(0, delay));
  suspendedTimer.unref?.();
}

function pumpForeground() {
  if (job?.status === 'running' || !foregroundJobs.length) return;
  const next = foregroundJobs.shift();
  if (!next) return;
  runJob(next.job, next.work, next.options);
}

function pumpSuspended() {
  suspendedTimer = null;
  if (!suspendedBackgroundJobs.length) return;
  if (foregroundJobs.length) return scheduleSuspended(1000);
  const wait = suspendedNotBefore - Date.now();
  if (wait > 0) return scheduleSuspended(wait);
  if (job?.status === 'running' || !backgroundJobGate(suspendedBackgroundJobs[0])) return scheduleSuspended(1000);

  while (suspendedBackgroundJobs.length) {
    const next = suspendedBackgroundJobs.shift();
    if (next.path && !configuredPath(next.path)) continue;
    if (beginJob(next.type, next.label, next.work, next.options)) return;
    suspendedBackgroundJobs.unshift(next);
    return scheduleSuspended(500);
  }
}

export function setBackgroundJobGate(gate) {
  backgroundJobGate = typeof gate === 'function' ? gate : () => true;
  scheduleSuspended(0);
}

export function canceled() {
  if (job?.cancelRequested) throw Object.assign(new Error('Canceled'), { canceled: true });
}

export function cancelJob(id = '') {
  const wanted = String(id || '');
  if (job?.status === 'running' && (!wanted || job.id === wanted)) {
    if (process.env.MOCHIMONO_TRAY === '1') console.error('[job] Stop requested:', job.type, job.progress?.phase);
    job.cancelRequested = true;
    return true;
  }
  const index = foregroundJobs.findIndex(item => !wanted || item.job.id === wanted);
  if (index < 0) return false;
  const [queued] = foregroundJobs.splice(index, 1);
  queued.job.status = 'canceled';
  queued.job.cancelRequested = false;
  queued.job.finishedAt = now();
  queued.job.error = '';
  rememberFinished(queued.job);
  return true;
}

export function preemptBackgroundJob() {
  if (job?.status !== 'running' || !job.background || job.cancelRequested) return false;
  const descriptor = job.backgroundDescriptor;
  if (descriptor) {
    suspendedBackgroundJobs.push({
      ...descriptor,
      path: descriptor.path || String(job.progress?.path || '')
    });
    suspendedNotBefore = Math.max(suspendedNotBefore, Date.now() + 2000);
  }
  job.cancelRequested = true;
  scheduleSuspended(2000);
  return true;
}

function runJob(value, work, options = {}) {
  value.status = 'running';
  value.queuedAt ||= value.startedAt || now();
  value.startedAt = now();
  value.finishedAt = null;
  value.cancelRequested = false;
  value.progress ||= {};
  value.background = options.background === true;
  const descriptor = value.background ? {
    type:value.type,
    label:value.label,
    work,
    options:{ ...options, background:true },
    path:String(options.path || '')
  } : null;
  if (descriptor) Object.defineProperty(value, 'backgroundDescriptor', { value:descriptor, enumerable:false, configurable:true });
  job = value;
  const id = value.id;
  setImmediate(async () => {
    try {
      const update = patch => {
        canceled();
        if (job?.id === id && job.status === 'running') {
          job.progress = { ...job.progress, ...patch, updatedAt:Date.now() };
          if (descriptor && patch?.path) descriptor.path = String(patch.path);
        }
      };
      const result = await work(update);
      canceled();
      if (job?.id === id) job = { ...job, status:'done', cancelRequested:false, finishedAt:now(), result };
    } catch (error) {
      if (error.canceled && process.env.MOCHIMONO_TRAY === '1') console.error('[job] Canceled:', value.type);
      if (error.status === 503 || error.status === 504) console.warn(error.message);
      else if (!error.canceled) console.error(error);
      if (job?.id === id) job = {
        ...job,
        status:error.canceled ? 'canceled' : 'error',
        cancelRequested:false,
        finishedAt:now(),
        error:error.message
      };
    } finally {
      if (job?.id === id && job.status !== 'running') rememberFinished(job);
      pumpForeground();
      scheduleSuspended(0);
    }
  });
  return value;
}

export function beginJob(type, label, work, options = {}) {
  if (job?.status === 'running') return null;
  if (options.background === true && foregroundJobs.length) return null;
  const value = {
    id:randomUUID(), type, label, status:'running', cancelRequested:false,
    background:options.background === true, queuedAt:now(), startedAt:now(), progress:{}
  };
  return runJob(value, work, options);
}

export function queueJob(type, label, work, options = {}) {
  noteWorkRequested();
  if (!job || job.status !== 'running') return beginJob(type, label, work, { ...options, background:false });
  const value = {
    id:randomUUID(), type, label, status:'queued', cancelRequested:false,
    background:false, queuedAt:now(), startedAt:null, finishedAt:null, progress:{}
  };
  foregroundJobs.push({ job:value, work, options:{ ...options, background:false } });
  if (job.background) preemptBackgroundJob();
  return value;
}

export function startJob(res, type, label, work, options = {}) {
  const started = options.background ? beginJob(type,label,work,options) : queueJob(type,label,work,options);
  return json(res, 202, { job: publicJob(started) });
}
