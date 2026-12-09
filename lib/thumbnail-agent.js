import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { ensureProviderThumbnail, providerThumbnail, saveProviderThumbnail } from './provider-thumbs.js';
import { availableParallelism, platform, setPriority } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { canceled, CONFIG_DIR, invalidateServerState, settings as agentSettings } from './agent-context.js';
import { backgroundWorkAllowed, backgroundWorkStatus, waitForBackgroundWork } from './background-work.js';
import { decodeHeic } from './heic.js';
import isolatedSharp from './sharp-provider-proxy.js';
import { previewState } from './preview-state.js';
import { localCandidates } from './local-locations.js';

const TMP_DIR = join(CONFIG_DIR, 'tmp');
const THUMB_VERSION = 1;
const THUMB_EDGE = 1080;
const THUMB_QUALITY = 83;
const THUMB_EFFORT = 4;
const MAX_OUTPUT = 5 * 1024 * 1024;
const CPU_COUNT = Math.max(1, availableParallelism());
const DEFAULT_WORKERS = Math.max(1, Math.min(8, Math.ceil(CPU_COUNT / 2)));
const WORKERS = Math.max(1, Math.min(16, Number(process.env.MOCHIMONO_THUMBNAIL_WORKERS) || DEFAULT_WORKERS));
const DEFAULT_VIDEO_WORKERS = Math.max(1, Math.min(4, Math.ceil(WORKERS / 2)));
const VIDEO_WORKERS = Math.max(1, Math.min(WORKERS, Number(process.env.MOCHIMONO_THUMBNAIL_VIDEO_WORKERS) || DEFAULT_VIDEO_WORKERS));
const BACKGROUND_WORKERS = Math.max(1, Math.floor(WORKERS / 2));
const BACKGROUND_VIDEO_WORKERS = Math.max(1, Math.min(VIDEO_WORKERS, BACKGROUND_WORKERS));
const CACHED_UPLOAD_WORKERS = Math.min(4, WORKERS);
const MAX_URGENT_QUEUE = 320;
const urgentQueue = new Map();
const backgroundQueue = new Map();
const running = new Map();
const failedUntil = new Map();
const warnedFailures = new Map();
let active = 0;
let activeVideo = 0;
let activeUploads = 0;
let confirmedUploadBytes = 0;
let activeCachedUploads = 0;
let cloudOnline = false;
let cloudRetryAt = 0;
let ingestBusy = false;
let stopped = false;
let started = false;
let loopTimer = null;
let ffmpegPromise = null;
let lastDependencyError = '';
let nextBackgroundDiscovery = 0;
let discoveryAfter = '';
let discoveryKey = '';
let priorityPending = false;
let priorityAt = 0;
let discoveryFailures = 0;
let loopRunning = false;
let demandController = null;
let demandRetryAt = 0;

const IMAGE_EXTENSIONS = new Set(['.jpg','.jpeg','.png','.gif','.webp','.heic','.heif','.avif','.bmp','.tif','.tiff']);
const VIDEO_EXTENSIONS = new Set(['.mp4','.m4v','.mov','.mkv','.webm','.avi','.mpg','.mpeg','.m2v','.mts','.m2ts','.3gp']);
const HEIF_EXTENSIONS = new Set(['.heic','.heif']);
const MIME = new Map([
  ['.jpg','image/jpeg'],['.jpeg','image/jpeg'],['.png','image/png'],['.gif','image/gif'],['.webp','image/webp'],
  ['.heic','image/heic'],['.heif','image/heif'],['.avif','image/avif'],['.bmp','image/bmp'],['.tif','image/tiff'],['.tiff','image/tiff'],
  ['.mp4','video/mp4'],['.m4v','video/mp4'],['.mov','video/quicktime'],['.mkv','video/x-matroska'],['.webm','video/webm'],
  ['.avi','video/x-msvideo'],['.mpg','video/mpeg'],['.mpeg','video/mpeg'],['.m2v','video/mpeg'],['.mts','video/mp2t'],['.m2ts','video/mp2t'],['.3gp','video/3gpp']
]);

const typescriptDeclaration = name => /\.d\.(?:mts|cts|ts)$/i.test(String(name || ''));

function kindFor(file) {
  const filename = String(file?.filename || '');
  if (typescriptDeclaration(filename)) return '';
  const mime = String(file?.mime || '').trim().toLowerCase();
  const base = mime.split('/')[0];
  if (base === 'image' || base === 'video') return base;
  if (mime && mime !== 'application/octet-stream') return '';
  const extension = extname(filename).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (VIDEO_EXTENSIONS.has(extension)) return 'video';
  return '';
}

function mimeFor(file) {
  if (typescriptDeclaration(file?.filename)) return 'text/typescript';
  if (file.mime && file.mime !== 'application/octet-stream') return file.mime;
  return MIME.get(extname(file.filename || '').toLowerCase()) || 'application/octet-stream';
}

function isHeic(file, path = '') {
  const mime = String(file?.mime || '').toLowerCase();
  return mime === 'image/heic' || mime === 'image/heif' || HEIF_EXTENSIONS.has(extname(file?.filename || path || '').toLowerCase());
}

const auth = settings => ({ authorization:`Bearer ${settings.token}` });

async function api(settings, path, options = {}) {
  const response = await fetch(`${settings.server}${path}`, {
    signal:AbortSignal.timeout(10_000),
    ...options,
    headers:{ ...auth(settings), ...(options.headers || {}) }
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try { message = (await response.json()).error || message; } catch {}
    throw new Error(message);
  }
  return (response.headers.get('content-type') || '').includes('application/json') ? response.json() : response;
}

async function validLocalCandidate(candidate) {
  if (!candidate?.path) return null;
  const info = await stat(candidate.path).catch(() => null);
  if (!info?.isFile() || info.size !== candidate.size) return null;
  const mtimeMs = Math.trunc(info.mtimeMs);
  if (Number.isFinite(candidate.mtimeMs) && mtimeMs !== candidate.mtimeMs) return null;
  return { ...candidate, mtimeMs };
}

function safeLocalPath(root, relativePath) {
  const base = resolve(root);
  const target = resolve(base, ...String(relativePath || '').replaceAll('\\', '/').split('/').filter(Boolean));
  const normalize = value => platform() === 'win32' ? value.toLowerCase() : value;
  const baseKey = normalize(base);
  const targetKey = normalize(target);
  return targetKey === baseKey || targetKey.startsWith(`${baseKey}${sep}`) ? target : null;
}

async function localSource(settings, file) {
  const size = Number(file.size);
  if (file.localPath) {
    const candidate = await validLocalCandidate({ path:file.localPath, size, mtimeMs:Date.parse(file.mtime) });
    if (candidate) return candidate;
  }
  for (const source of file.sources?.length ? file.sources : [file]) {
    const folder = settings.folders.find(item => item.importId === Number(source.importId));
    if (!folder || !source.originalPath) continue;
    const candidate = await validLocalCandidate({ path:safeLocalPath(folder.path, source.originalPath), size, mtimeMs:Date.parse(source.mtime) });
    if (candidate) return candidate;
  }
  // A renamed file or another indexed copy can still satisfy this hash locally.
  return validLocalCandidate(localCandidates([file.hash]).get(file.hash));
}

const sharpLibrary = async () => isolatedSharp;

async function sharpPreview(path) {
  const sharp = await sharpLibrary();
  const { data, info } = await sharp(path)
    .rotate()
    .resize({ width:THUMB_EDGE, height:THUMB_EDGE, fit:'inside', withoutEnlargement:true })
    .webp({ quality:THUMB_QUALITY, effort:THUMB_EFFORT, smartSubsample:true })
    .toBuffer({ resolveWithObject:true });
  if (!data.length) throw new Error('Preview is empty');
  if (data.length > MAX_OUTPUT) throw new Error('Preview is too large');
  return { blob:data, width:info.width || 0, height:info.height || 0, duration:null };
}

async function heicPreview(path) {
  const result = await decodeHeic(path, { edge:THUMB_EDGE, quality:THUMB_QUALITY, effort:THUMB_EFFORT });
  if (!result.data.length) throw new Error('HEIC preview is empty');
  if (result.data.length > MAX_OUTPUT) throw new Error('HEIC preview is too large');
  return { blob:result.data, width:result.info.width || 0, height:result.info.height || 0, duration:null };
}

async function encodeFrame(frame) {
  const sharp = await sharpLibrary();
  const { data, info } = await sharp(frame.blob)
    .webp({ quality:THUMB_QUALITY, effort:THUMB_EFFORT, smartSubsample:true })
    .toBuffer({ resolveWithObject:true });
  if (!data.length) throw new Error('Preview is empty');
  if (data.length > MAX_OUTPUT) throw new Error('Preview is too large');
  return { blob:data, width:info.width || 0, height:info.height || 0, duration:frame.duration ?? null };
}

async function previewIsBlank(blob) {
  try {
    const stats = await (await sharpLibrary())(blob).stats();
    return stats.channels.slice(0, 3).every(channel => channel.mean < 6);
  } catch { return false; }
}

async function ffmpegBinary() {
  if (!ffmpegPromise) ffmpegPromise = (async () => {
    if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
    try { return (await import('ffmpeg-static')).default || 'ffmpeg'; }
    catch { return 'ffmpeg'; }
  })();
  return ffmpegPromise;
}

function parseDuration(stderr) {
  const match = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(stderr);
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
}

function ffmpegError(stderr, code) {
  const lines = String(stderr || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const useful = [...lines].reverse().find(line => /invalid|error|failed|unsupported|could not|not found|no such file|moov|decoder|corrupt|damaged/i.test(line));
  return new Error(useful || lines.at(-1) || `FFmpeg exited with ${code}`);
}

async function ffmpegFrame(input, kind, seekSeconds = 0, token = '') {
  const binary = await ffmpegBinary();
  return new Promise((resolvePromise, reject) => {
    const args = [
      '-nostdin','-hide_banner','-loglevel','info','-threads','1','-filter_threads','1',
      ...(token ? ['-headers', `Authorization: Bearer ${token}\r\n`] : []),
      ...(kind === 'video' && seekSeconds > 0 ? ['-ss', String(seekSeconds)] : []),
      '-i', input,
      '-an','-sn','-dn',
      '-vf', `scale=w='min(${THUMB_EDGE},iw)':h='min(${THUMB_EDGE},ih)':force_original_aspect_ratio=decrease`,
      '-frames:v','1','-c:v','mjpeg','-q:v','3','-f','image2pipe','pipe:1'
    ];
    const child = spawn(binary, args, { windowsHide:true, stdio:['ignore','pipe','pipe'] });
    try { setPriority(child.pid, 10); } catch {}
    const chunks = [];
    let bytes = 0;
    let stderr = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? reject(error) : resolvePromise(value);
    };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Preview generation timed out')); }, kind === 'video' ? 20_000 : 15_000);
    child.stdout.on('data', chunk => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) { child.kill(); finish(new Error('Generated preview frame is too large')); }
      else chunks.push(chunk);
    });
    child.stderr.on('data', chunk => { if (stderr.length < 128 * 1024) stderr += chunk.toString(); });
    child.on('error', error => finish(error));
    child.on('close', code => finish(code !== 0 || !bytes ? ffmpegError(stderr, code) : null, { blob:Buffer.concat(chunks), duration:parseDuration(stderr) }));
  });
}

async function videoPreview(input, token = '') {
  let first;
  try { first = await encodeFrame(await ffmpegFrame(input, 'video', .5, token)); }
  catch { first = await encodeFrame(await ffmpegFrame(input, 'video', 0, token)); }
  if (!await previewIsBlank(first.blob)) return first;
  for (const seek of [2, 8]) {
    try {
      const later = await encodeFrame(await ffmpegFrame(input, 'video', seek, token));
      if (!await previewIsBlank(later.blob)) return { ...later, duration:first.duration ?? later.duration };
    } catch {}
  }
  return first;
}

async function imagePreview(path, file = {}) {
  try { return await sharpPreview(path); }
  catch (error) {
    if (/cannot find package|module not found|ERR_MODULE_NOT_FOUND/i.test(`${error.code || ''} ${error.message}`)) throw error;
    if (isHeic(file, path)) {
      try { return await heicPreview(path); }
      catch {}
    }
    return encodeFrame(await ffmpegFrame(path, 'image'));
  }
}

async function remoteImage(settings, file) {
  await mkdir(TMP_DIR, { recursive:true });
  const path = join(TMP_DIR, `preview-${process.pid}-${file.hash}`);
  try {
    const response = await fetch(`${settings.server}/api/objects/${file.hash}`, { headers:auth(settings) });
    if (!response.ok || !response.body) throw new Error(`Object unavailable (${response.status})`);
    const source = Readable.fromWeb(response.body);
    source.on('error', () => {});
    await pipeline(source, createWriteStream(path));
    return await imagePreview(path, file);
  } finally {
    await rm(path, { force:true }).catch(() => {});
  }
}

async function generateRemotePreview(settings, file) {
  if (!file.requestedAt || file.serverStored === 0) throw new Error('Local source unavailable');
  if (kindFor(file) === 'video') return videoPreview(`${settings.server}/api/objects/${file.hash}`, settings.token);
  return remoteImage(settings, file);
}

async function uploadThumbnail(settings, file, result) {
  const response = await fetch(`${settings.server}/api/thumbs/${file.hash}`, {
    method:'PUT',
    headers:{
      ...auth(settings),
      'content-type':'image/webp',
      'content-length':String(result.blob.length),
      'x-mochimono-thumb-version':String(THUMB_VERSION),
      'x-mochimono-width':String(result.width || 0),
      'x-mochimono-height':String(result.height || 0),
      ...(result.duration == null ? {} : { 'x-mochimono-duration':String(result.duration) }),
      'x-mochimono-source-mime':mimeFor(file)
    },
    body:result.blob,
    signal:AbortSignal.timeout(15_000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Could not save preview (${response.status})`);
  }
  await response.json();
  confirmedUploadBytes += result.blob.length;
  cloudOnline = true;
}

function queueFile(file, start = true) {
  if (!file?.hash || running.has(file.hash) || (!file.requestedAt && Number(file.size) <= 0) || !kindFor(file)) return false;
  if ((failedUntil.get(file.hash) || 0) > Date.now()) return false;
  if (file.requestedAt) {
    backgroundQueue.delete(file.hash);
    const existing = urgentQueue.delete(file.hash);
    if (!existing && urgentQueue.size >= MAX_URGENT_QUEUE) {
      const stale = urgentQueue.keys().next().value;
      if (stale) urgentQueue.delete(stale);
    }
    urgentQueue.set(file.hash, file);
  } else if (!urgentQueue.has(file.hash) && !backgroundQueue.has(file.hash)) {
    if (backgroundQueue.size >= 256) return false;
    backgroundQueue.set(file.hash, file);
  }
  if (start) pump();
  return true;
}

function nextFrom(queue, { videoLimit = VIDEO_WORKERS, newest = false } = {}) {
  let selected = null;
  for (const [hash, file] of queue) {
    const cached = Boolean(previewState.get(hash)?.size);
    if (cached ? activeCachedUploads >= CACHED_UPLOAD_WORKERS : kindFor(file) === 'video' && activeVideo >= videoLimit) continue;
    selected = [hash, cached ? { ...file, cachedUpload:true } : file];
    if (!newest) break;
  }
  if (!selected) return null;
  queue.delete(selected[0]);
  return selected[1];
}

function nextFile() {
  if (cloudRetryAt > Date.now()) return null;
  const urgent = nextFrom(urgentQueue, { newest:true });
  if (urgent) return urgent;
  if (!ingestBusy && agentSettings.token && activeCachedUploads < CACHED_UPLOAD_WORKERS) {
    const cached = previewState.uploads(WORKERS + 1).find(file => !running.has(file.hash));
    if (cached) {
      urgentQueue.delete(cached.hash);
      backgroundQueue.delete(cached.hash);
      return { ...cached, filename:cached.hash, cachedUpload:true };
    }
  }
  if (ingestBusy || !backgroundQueue.size || active >= BACKGROUND_WORKERS || !backgroundWorkAllowed()) return null;
  return nextFrom(backgroundQueue, { videoLimit:BACKGROUND_VIDEO_WORKERS });
}

async function processFile(file) {
  const settings = agentSettings;
  if (!settings.token) return;
  let local = null;
  try {
    let cached = await providerThumbnail(file.hash);
    if (!cached && file.cachedUpload && !file.sources) {
      previewState.finishUpload(file.hash);
      return;
    }
    if (!cached) local = await localSource(settings, file);
    if (!cached && !local && file.localPath) return;
    if (!cached && local) {
      cached = await ensureProviderThumbnail({ hash:file.hash, filename:file.filename, mime:file.mime, candidate:local });
      if (!cached) throw new Error('Local preview is not ready');
    }
    const result = cached ? { blob:await readFile(cached.path), width:cached.width, height:cached.height, duration:cached.duration ?? null }
      : await generateRemotePreview(settings, file);
    if (local && !await validLocalCandidate(local)) return;
    if (!cached) await saveProviderThumbnail(file.hash, { data:result.blob,
      info:{ width:result.width, height:result.height }, duration:result.duration ?? null });
    previewState.queueUpload(file.hash, mimeFor(file));
    activeUploads++;
    try {
      await uploadThumbnail(settings, file, result);
      previewState.finishUpload(file.hash);
    } finally { activeUploads--; }
    failedUntil.delete(file.hash);
    warnedFailures.delete(file.hash);
    lastDependencyError = '';
    return true;
  } catch (error) {
    const message = String(error?.message || error);
    const dependency = error?.code === 'ENOENT' || /(?:ffmpeg|sharp).*(?:not found|enoent|cannot find package)/i.test(message);
    if (dependency) {
      if (lastDependencyError !== message) {
        lastDependencyError = message;
        console.warn('Mochimono previews: Sharp/FFmpeg is unavailable. Run npm install or set FFMPEG_PATH.');
      }
      failedUntil.set(file.hash, Date.now() + 60_000);
      return;
    }
    if (local && !await validLocalCandidate(local)) return;
    const terminal = /object unavailable \(404\)|invalid data found|moov atom not found|could not find codec parameters|unsupported codec|invalid nal|corrupt|damaged/i.test(message);
    const warning = `${terminal}:${message}`;
    if (warnedFailures.get(file.hash) !== warning) {
      warnedFailures.set(file.hash, warning);
      console.warn(`Mochimono preview ${terminal ? 'unavailable' : 'failed'} for ${file.filename || file.hash.slice(0, 12)} [${file.hash.slice(0, 12)}]: ${message}`);
    }
    const unavailable = error.name === 'TimeoutError' || /fetch failed|timeout|timed out|could not save preview \(5\d\d\)/i.test(message);
    if (unavailable) {
      cloudOnline = false;
      cloudRetryAt = Date.now() + 30_000;
      invalidateServerState();
    }
    const until = terminal ? Infinity : Date.now() + (unavailable ? 30_000 : 5 * 60_000);
    failedUntil.set(file.hash, until);
    previewState.deferUpload(file.hash, Number.isFinite(until) ? until : Number.MAX_SAFE_INTEGER, message);
  }
}

function startFile(file) {
  const video = !file.cachedUpload && kindFor(file) === 'video';
  if (file.cachedUpload) activeCachedUploads++;
  active++;
  if (video) activeVideo++;
  const work = processFile(file).finally(() => {
    running.delete(file.hash);
    active--;
    if (video) activeVideo--;
    if (file.cachedUpload) activeCachedUploads--;
    pump();
  });
  running.set(file.hash, work);
  return work;
}

function pump() {
  while (!stopped && active < WORKERS) {
    const file = nextFile();
    if (!file) return;
    void startFile(file);
  }
}

async function discover(settings, imports) {
  if (priorityPending && priorityAt <= Date.now()) {
    priorityPending = false;
    try {
      const urgent = await api(settings, `/api/thumbs/missing?priority=1&imports=${imports}&limit=100`);
      cloudOnline = true;
      for (const file of (urgent.files || []).reverse()) queueFile(file, false);
      pump();
    } catch (error) {
      priorityPending = true;
      throw error;
    } finally {
      priorityAt = Date.now() + 500;
    }
  }
  const queued = urgentQueue.size + backgroundQueue.size;
  if (ingestBusy || queued >= Math.max(8, WORKERS * 6) || Date.now() < nextBackgroundDiscovery) return;
  nextBackgroundDiscovery = Date.now() + 5000;
  const limit = Math.max(32, WORKERS * 8);
  const background = await api(settings, `/api/thumbs/missing?imports=${imports}&after=${encodeURIComponent(discoveryAfter)}&limit=${limit}`);
  cloudOnline = true;
  discoveryAfter = background.nextAfter || '';
  if (!discoveryAfter) nextBackgroundDiscovery = Date.now() + 15 * 60_000;
  else if (!background.files?.length) nextBackgroundDiscovery = Date.now() + 1000;
  const missing = [];
  for (const file of background.files || []) {
    if (running.has(file.hash) || urgentQueue.has(file.hash) || !kindFor(file)) continue;
    if (previewState.get(file.hash)?.size) previewState.queueUpload(file.hash, mimeFor(file));
    else missing.push(file);
  }
  pump();
  for (const file of missing) queueFile(file);
}

function wakeLoop(delay = 0) {
  if (stopped || loopRunning) return;
  clearTimeout(loopTimer);
  loopTimer = setTimeout(loop, Math.max(delay, cloudRetryAt - Date.now()));
  loopTimer.unref();
}

async function watchDemand(settings) {
  const controller = demandController = new AbortController();
  const connectTimeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(`${settings.server}/api/thumbs/events?demand=1`, {
      headers:auth(settings), signal:controller.signal
    });
    clearTimeout(connectTimeout);
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    cloudOnline = true;
    priorityPending = true; // Catch requests made while disconnected.
    wakeLoop(500);
    let buffered = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffered += chunk;
      let boundary;
      while ((boundary = buffered.indexOf('\n\n')) >= 0) {
        const event = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);
        if (!event.startsWith('event: demand\n')) continue;
        if (!priorityPending) {
          priorityPending = true;
          wakeLoop(500);
        }
      }
      if (buffered.length > 16_384) break;
    }
  } catch {
    // A reconnect reads any still-pending demand from the server.
  } finally {
    clearTimeout(connectTimeout);
    if (demandController === controller) {
      demandController = null;
      demandRetryAt = Date.now() + 60_000;
    }
  }
}

async function loop() {
  if (stopped) return;
  loopRunning = true;
  const settings = { server:agentSettings.server, token:agentSettings.token };
  const imports = settings.token ? [...new Set(agentSettings.folders.map(item => item.importId).filter(Boolean))].sort((a, b) => a - b).join(',') : '';
  const key = `${settings.server}\n${settings.token}\n${imports}`;
  if (key !== discoveryKey) {
    discoveryKey = key;
    discoveryAfter = '';
    nextBackgroundDiscovery = Date.now() + 30_000;
    priorityAt = demandRetryAt = cloudRetryAt = discoveryFailures = 0;
    priorityPending = cloudOnline = false;
    const previous = demandController;
    demandController = null;
    previous?.abort();
  }
  try {
    if (!settings.token || cloudRetryAt > Date.now()) return;
    pump();
    if (imports) {
      if (!demandController && Date.now() >= demandRetryAt) void watchDemand(settings);
      await discover(settings, encodeURIComponent(imports));
      discoveryFailures = 0;
    }
  } catch (error) {
    cloudOnline = false;
    const delay = Math.min(5 * 60_000, 30_000 * 2 ** Math.min(++discoveryFailures - 1, 4));
    cloudRetryAt = Date.now() + delay;
    console.warn(`Mochimono preview discovery: ${error.message} (retry in ${delay / 1000}s)`);
  } finally {
    loopRunning = false;
    const interval = urgentQueue.size || backgroundQueue.size || active ? 2000 : 30_000;
    const now = Date.now();
    const priorityDelay = priorityPending && imports ? Math.max(0, priorityAt - now) : Infinity;
    const queued = urgentQueue.size + backgroundQueue.size;
    const backgroundDelay = imports && !ingestBusy && queued < Math.max(8, WORKERS * 6) ? Math.max(0, nextBackgroundDiscovery - now) : Infinity;
    wakeLoop(Math.min(interval, priorityDelay, backgroundDelay));
  }
}

export async function uploadCatalogPreviews(records, { previewReady, requested }, onProgress) {
  for (const hash of previewReady) previewState.finishUpload(hash);
  const previews = records.filter(file => !previewReady.has(file.hash) && kindFor(file));
  if (!previews.length) return;
  let uploaded = 0, deferred = 0;
  let sampledAt = 0, sampledBytes = 0;
  function report(active) {
    const time = performance.now();
    // Measure accepted payload bytes, not bytes merely queued in fetch.
    const speedBps = active && sampledAt ? Math.round((confirmedUploadBytes - sampledBytes) * 1000 / Math.max(1, time - sampledAt)) : 0;
    sampledAt = time;
    sampledBytes = confirmedUploadBytes;
    onProgress({ active, uploaded, deferred, total:previews.length, speedBps });
  }
  async function take(file) {
    const { hash } = file;
    let stored = false;
    try {
      await waitForBackgroundWork();
      while (true) {
        canceled();
        const cachedUpload = Boolean(previewState.get(hash)?.size);
        if (cloudRetryAt > Date.now() || previewState.uploadRetryAt(hash) > Date.now() || (failedUntil.get(hash) || 0) > Date.now()) {
          if (cachedUpload) previewState.queueUpload(hash, mimeFor(file));
          return;
        }
        const existing = running.get(hash);
        if (existing) {
          stored = await existing;
          return;
        }
        const slotAvailable = cachedUpload ? activeCachedUploads < CACHED_UPLOAD_WORKERS
          : kindFor(file) !== 'video' || activeVideo < VIDEO_WORKERS;
        if (active < WORKERS && slotAvailable) {
          urgentQueue.delete(hash);
          backgroundQueue.delete(hash);
          stored = await startFile({ ...file, cachedUpload });
          return;
        }
        await Promise.race(running.values());
      }
    } finally {
      if (stored) uploaded++;
      else deferred++;
    }
  }
  // Requested previews first; otherwise keep the catalog's smallest-first order.
  const ordered = [...previews.filter(file => requested.has(file.hash)), ...previews.filter(file => !requested.has(file.hash))];
  let next = 0;
  report(true);
  const ticker = setInterval(() => report(true), 1000);
  ticker.unref();
  try {
    const results = await Promise.allSettled(Array.from({ length:Math.min(CACHED_UPLOAD_WORKERS, ordered.length) }, async () => {
      while (next < ordered.length) await take(ordered[next++]);
    }));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  } finally {
    clearInterval(ticker);
    report(false);
  }
}

export async function uploadSyncedPreview(record) {
  if (!agentSettings.token || !record?.hash || !record?.path) return false;
  const file = {
    hash:String(record.hash),
    size:Number(record.size) || 0,
    mime:String(record.mime || ''),
    filename:String(record.filename || record.path),
    mtime:record.mtime ? String(record.mtime) : null,
    localPath:resolve(String(record.path))
  };
  if (!kindFor(file) || !file.size || (failedUntil.get(file.hash) || 0) > Date.now()) return;
  if (running.has(file.hash)) return running.get(file.hash);
  urgentQueue.delete(file.hash);
  backgroundQueue.delete(file.hash);
  return startFile(file);
}

export function queueRemoteThumbnail(record) {
  if (!record?.hash) return false;
  return queueFile({
    hash:String(record.hash),
    size:Number(record.size) || 0,
    mime:String(record.mime || ''),
    filename:String(record.filename || record.hash),
    requestedAt:new Date().toISOString()
  });
}

export function thumbnailFailure(hash) {
  hash = String(hash || '');
  const until = failedUntil.get(hash) || 0;
  const now = Date.now();
  if (!until || until <= now) {
    if (until && until !== Infinity) failedUntil.delete(hash);
    return null;
  }
  return {
    hash,
    terminal:until === Infinity,
    retryAfterMs:until === Infinity ? null : Math.max(1, until - now)
  };
}

export function setThumbnailIngestBusy(value) {
  ingestBusy = Boolean(value);
  pump();
  if (started && !ingestBusy) wakeLoop();
}

export function startThumbnailAgent() {
  if (started || stopped) return;
  started = true;
  loop();
}

export function stopThumbnailAgent() {
  stopped = true;
  demandController?.abort();
  if (loopTimer) clearTimeout(loopTimer);
  loopTimer = null;
}

export function thumbnailAgentStatus() {
  const policy = backgroundWorkStatus();
  return {
    workers:WORKERS,
    videoWorkers:VIDEO_WORKERS,
    ingestBusy,
    urgent:urgentQueue.size,
    queued:backgroundQueue.size,
    active,
    activeVideo,
    activeUploads,
    pendingUploads:Number(previewState.uploadStats().pending) || 0,
    cloudWaiting:!cloudOnline,
    waitingForIdle:Boolean(backgroundQueue.size && !policy.allowed),
    failed:[...failedUntil.values()].filter(time => time > Date.now()).length
  };
}
