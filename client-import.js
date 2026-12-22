import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { backupTransfer } from './lib/backup-transfer.js';
import { preparePack } from './lib/pack-agent.js';
import { packLimits, probeRoute } from './lib/pack-wire.js';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CONFIG_DIR, api, json, readJson, settings } from './lib/agent-context.js';
import { decodeHeic } from './lib/heic.js';
import { withDriveRead } from './lib/drive-read.js';
import { localFolderTree } from './lib/local-folder-tree.js';
import { localCandidate } from './lib/local-locations.js';
import { mimeFor } from './lib/mime.js';
import { uploadSyncedPreview } from './lib/thumbnail-agent.js';
import { saveProviderThumbnail } from './lib/provider-thumbs.js';
import { extractMetadata } from './lib/media-metadata.js';
import { sourceTimeline } from './web/local-date.js';

const TMP_DIR = join(CONFIG_DIR, 'tmp');
const MAX_BROWSER_THUMB_BYTES = 8 * 1024 * 1024;
const MAX_BROWSER_HEIC_BYTES = 128 * 1024 * 1024;
const MAX_BROWSER_HEIC_VIEW_BYTES = 32 * 1024 * 1024;
const BROWSER_HEIC_EDGE = 1080;
const BROWSER_HEIC_VIEW_EDGE = 4096;
const sessions = new Map();

function cleanRelative(value) {
  const parts = String(value || '').replaceAll('\\', '/').split('/').filter(part => part && part !== '.');
  if (!parts.length || parts.some(part => part === '..')) throw Object.assign(new Error('Invalid file path'), { status: 400 });
  return parts.join('/');
}

async function importIdentity(body) {
  const requested = Number(body.importId) || 0;
  if (requested > 0) {
    try {
      await api(`/api/imports/${requested}`, { method: 'POST', body: { sourceName: settings.device } });
      return requested;
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  const created = await api('/api/imports', { method: 'POST', body: { sourceName: settings.device } });
  return Number(created.id);
}

async function startImport(req, res) {
  const body = await readJson(req, 128 * 1024);
  const localOnly = body.browser === true && body.cloud !== true;
  const registered = body.browser === true && Number.isSafeInteger(body.importId) && body.importId > 0;
  const importId = localOnly ? 0 : registered ? body.importId : await importIdentity(body);
  const label = String(body.label || 'Drop').slice(0, 200);
  const rootPath = String(body.rootPath || label).slice(0, 2000);
  const scope = String(body.scope || '').toLowerCase() === 'all' ? 'all' : 'media';
  const id = randomUUID();
  if (!localOnly && !registered) {
    await api('/api/import-roots', {
      method: 'POST',
      body: { roots: [{ importId, deviceName: settings.device, rootPath }] }
    });
    if (body.browser === true || body.scope !== undefined) {
      await api('/api/import-scope', { method: 'POST', body: { importId, scope } });
    }
  }

  const transfer = body.browser && !localOnly ? backupTransfer() : null;
  sessions.set(id, { importId, transfer, localOnly, oneTime:body.oneTime === true, createdAt:Date.now(), label, rootPath });
  return json(res, 200, { session:id, importId, scope, localOnly });
}

async function importFile(req, res, url) {
  const session = sessions.get(String(url.searchParams.get('session') || ''));
  if (!session) return json(res, 410, { error: 'Import session expired' });
  session.createdAt = Date.now();
  const { transfer } = session;
  const relative = cleanRelative(url.searchParams.get('path'));
  const name = basename(relative);
  const mtime = String(url.searchParams.get('mtime') || '') || new Date().toISOString();
  const mime = mimeFor(relative, req.headers['x-mochimono-file-mime']);

  const digest = createHash('sha256');
  let size = 0;

  if (session.localOnly) {
    for await (const chunk of req) {
      digest.update(chunk);
      size += chunk.length;
    }
    const hash = digest.digest('hex');
    return json(res, 200, {
      hash, name, path:relative, size, mime, mtime,
      existing:false, ignored:false, previous:[], localOnly:true
    });
  }

  await mkdir(TMP_DIR, { recursive: true });
  const temp = join(TMP_DIR, `drop-${process.pid}-${Date.now()}-${randomUUID()}`);
  const record = { size:0 };
  const meter = new Transform({
    transform(chunk, encoding, callback) {
      digest.update(chunk);
      size += chunk.length;
      callback(null, chunk);
    }
  });

  try {
    await pipeline(req, meter, createWriteStream(temp, { flags: 'wx' }));
    const hash = digest.digest('hex');
    const source = { hash, path:relative, filename:name, mtime };
    let previous = [], metadata, previewReady, missing, ignored, checked;
    const packed = size <= packLimits.file;
    if (packed) {
      const send = async (route,method,body)=>{
        const res = await api(route,{method,body,signal:AbortSignal.timeout(120000)});
        const bytes = Buffer.from(await res.arrayBuffer());
        if (route === probeRoute) {
          if (bytes.length !== 1) throw Error('Invalid probe');
          ignored = bytes[0] === 2;
          missing = bytes[0] === 0;
          if (ignored) throw Object.assign(Error('Ignored'),{code:'IGNORED'});
          if (session.oneTime && !missing) {
            try { previous = (await api(`/api/files/${hash}/details`)).sources || []; } catch {}
          }
        }
        return bytes;
      };
      try {
        const commit = await preparePack(session.importId,[{...source,mime,size}],send,
          async (_,dst)=>(await readFile(temp)).copy(dst));
        if (missing && transfer) {
          record.size = size;
          transfer.plan([record], false);
        }
        await commit();
        if (missing) transfer?.finish(record, true);
      } catch (error) { if (error.code !== 'IGNORED') throw error; }
    } else {
      checked = session.oneTime
        ? await api('/api/objects/check', { method:'POST', body:{ hashes:[hash] } })
        : await api('/api/sources/publish', { method:'POST', body:{ importId:session.importId,
          sources:[{ ...source, mime, size }], hashes:[hash] } });
      missing = (checked.missing || []).includes(hash);
      ignored = (checked.ignored || []).includes(hash);
      if (session.oneTime && !missing) {
        try { previous = (await api(`/api/files/${hash}/details`)).sources || []; } catch {}
      }
    }

    if (!packed && missing && !ignored) {
      record.size = size;
      transfer?.plan([record], false);
      transfer?.start(record, name);
      async function* original() {
        let sent = 0;
        for await (const chunk of createReadStream(temp, { highWaterMark:256 * 1024 })) {
          transfer.sent(record, sent += chunk.length);
          yield chunk;
        }
      }
      await api(`/api/objects/${hash}`, {
        method: 'PUT',
        headers: { 'content-length': String(size), 'x-mochimono-mime': mime },
        body: transfer ? original() : createReadStream(temp)
      });
      transfer?.finish(record, true);
    }

    if (!ignored) {
      if (!packed && session.oneTime) await api('/api/sources', {
        method:'POST', body:{ importId:session.importId, sources:[source] }
      });
      if (missing && /^(?:image|video)\//.test(mime)) {
        metadata = await withDriveRead(temp, () => extractMetadata(temp, { mime })).catch(() => null);
        if (metadata) await api(`/api/media-metadata/${hash}`, { method:'POST', body:metadata }).catch(() => {});
      }
      if (session.oneTime) {
        if (/^(?:image|video)\//.test(mime)) {
          const ready = !missing && await api('/api/thumbs/check', { method:'POST', body:{ hashes:[hash], statusOnly:true } })
            .then(result => result.thumbnails?.length > 0).catch(() => false);
          previewReady = ready || Boolean(await uploadSyncedPreview({ hash, path:temp, filename:name, size, mime }).catch(() => false));
        }
        await api('/api/protection/lifecycle', {
          method:'POST',
          body:{ hashes:[hash], mode:'remote-only' }
        });
      }
    }

    const date = sourceTimeline({ originalPath:relative, rootPath:session.rootPath, mtime, createdAt:new Date().toISOString(), capturedAt:metadata?.capturedAt, embeddedSource:metadata?.source });
    return json(res, 200, { hash, name, path:relative, size, mime, mtime, date, upload:transfer?.snapshot().upload, existing:!missing, ignored, serverStored:!ignored && (packed || missing || session.oneTime || checked.cloudStored.includes(hash)), previous, previewReady });
  } finally {
    transfer?.abandon(record);
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function saveBrowserThumbnail(req, res, hash) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BROWSER_THUMB_BYTES) return json(res, 413, { error:'Thumbnail is too large' });
    chunks.push(chunk);
  }
  const { width, height } = await saveProviderThumbnail(hash, { data:Buffer.concat(chunks, size) });
  json(res, 201, { ok:true, hash, size, width, height });
}

function heicEdge(url) {
  const requested = Number(url.searchParams.get('edge'));
  return Math.max(1024, Math.min(BROWSER_HEIC_VIEW_EDGE, Number.isFinite(requested) && requested > 0 ? Math.round(requested) : BROWSER_HEIC_VIEW_EDGE));
}

function sendHeicView(res, hash, edge, result, etag='') {
  if (!result.data?.length) throw new Error('Could not decode HEIC preview');
  if (result.data.length > MAX_BROWSER_HEIC_VIEW_BYTES) throw Object.assign(new Error('HEIC preview is too large'), { status:413 });
  const width = Math.max(1, Math.round(Number(result.info?.width) || 1));
  const height = Math.max(1, Math.round(Number(result.info?.height) || 1));
  const sourceWidth = Math.max(0, Math.round(Number(result.info?.sourceWidth) || 0));
  const sourceHeight = Math.max(0, Math.round(Number(result.info?.sourceHeight) || 0));
  res.writeHead(200, {
    'content-type':'image/webp',
    'content-length':result.data.length,
    'cache-control':'private, max-age=31536000, immutable',
    ...(etag?{etag}:{}),
    'x-mochimono-width':width,
    'x-mochimono-height':height,
    'x-mochimono-source-width':sourceWidth,
    'x-mochimono-source-height':sourceHeight
  });
  res.end(result.data);
}

async function serveLocalHeicView(req, res, hash, url) {
  if (!/^[a-f0-9]{64}$/.test(hash)) return false;
  const candidate = localCandidate(hash);
  if (!candidate || (!/\.(?:heic|heif)$/i.test(String(candidate.filename || candidate.path || '')) && !['image/heic','image/heif'].includes(String(candidate.mime || '').toLowerCase()))) return false;
  const info = await stat(candidate.path).catch(() => null);
  if (!info?.isFile()) return false;
  const edge = heicEdge(url);
  const etag = `\"${hash}-heic-view-e${edge}-v1\"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { etag, 'cache-control':'private, max-age=31536000, immutable' });
    res.end();
    return true;
  }
  try {
    const result = await withDriveRead(candidate.path,
      () => decodeHeic(candidate.path, { edge, quality:90, effort:1, priority:true, portable:false }), { priority:true });
    sendHeicView(res, hash, edge, result, etag);
  } catch (error) {
    if (!res.headersSent) json(res, error.status || 500, { error:error.message || 'Could not decode HEIC image' });
  }
  return true;
}

async function saveBrowserHeicThumbnail(req, res, hash, url) {
  if (!/^[a-f0-9]{64}$/.test(hash)) return json(res, 400, { error:'Invalid SHA-256 hash' });
  await mkdir(TMP_DIR, { recursive:true });
  const source = join(TMP_DIR, `browser-heic-${process.pid}-${Date.now()}-${randomUUID()}`);
  const view = url.searchParams.get('view') === '1';
  const edge = view ? heicEdge(url) : BROWSER_HEIC_EDGE;
  let size = 0;
  const limit = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;
      if (size > MAX_BROWSER_HEIC_BYTES) return callback(Object.assign(new Error('HEIC image is too large'), { status:413 }));
      callback(null, chunk);
    }
  });

  try {
    await pipeline(req, limit, createWriteStream(source, { flags:'wx' }));
    if (!size) throw Object.assign(new Error('Empty HEIC image'), { status:400 });
    const result = await decodeHeic(source, {
      edge,
      quality:view ? 90 : 83,
      effort:view ? 1 : 4,
      priority:view,
      portable:!view
    });
    if (view) {
      sendHeicView(res, hash, edge, result);
      return;
    }
    if (!result.data?.length) throw new Error('Could not decode HEIC preview');
    if (result.data.length > MAX_BROWSER_THUMB_BYTES) throw Object.assign(new Error('HEIC preview is too large'), { status:413 });

    const { width, height } = await saveProviderThumbnail(hash, result);
    const sourceWidth = Math.max(0, Math.round(Number(result.info?.sourceWidth) || 0));
    const sourceHeight = Math.max(0, Math.round(Number(result.info?.sourceHeight) || 0));
    json(res, 201, { ok:true, hash, size:result.data.length, width, height, sourceWidth, sourceHeight });
  } catch (error) {
    if (!res.headersSent) json(res, error.status || 500, { error:error.message || 'Could not decode HEIC thumbnail' });
  } finally {
    await rm(source, { force:true }).catch(() => {});
  }
}

export async function handleClientImport(req, res, url) {
  if (url.pathname.startsWith('/api/video-optimize/cloud-')) {
    const { handleCloudVideoOptimizeApi } = await import('./lib/video-optimize-cloud.js');
    if (await handleCloudVideoOptimizeApi(req, res, url)) return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/client/folder-tree') {
    const { searchParams } = url;
    json(res, 200, localFolderTree(searchParams.get('path') || '', searchParams.get('recursive') === '1', searchParams.get('device')));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/import/start') {
    await startImport(req, res);
    return true;
  }
  if (req.method === 'PUT' && url.pathname === '/api/client/import/file') {
    await importFile(req, res, url);
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/client/import/progress') {
    const session = sessions.get(url.searchParams.get('session'));
    json(res, 200, { upload:session?.transfer?.snapshot().upload });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/import/finish') {
    sessions.delete(String(url.searchParams.get('session') || ''));
    json(res, 200, { ok:true });
    return true;
  }
  const browserHeicThumb = /^\/api\/client\/browser-heic-thumb\/([a-f0-9]{64})$/.exec(url.pathname);
  if (browserHeicThumb && req.method === 'GET') {
    if (!await serveLocalHeicView(req, res, browserHeicThumb[1], url)) json(res, 404, { error:'Local HEIC source is unavailable' });
    return true;
  }
  if (browserHeicThumb && req.method === 'PUT') {
    await saveBrowserHeicThumbnail(req, res, browserHeicThumb[1], url);
    return true;
  }
  const browserThumb = /^\/api\/client\/browser-thumb\/([a-f0-9]{64})$/.exec(url.pathname);
  if (browserThumb && req.method === 'PUT') {
    await saveBrowserThumbnail(req, res, browserThumb[1]);
    return true;
  }
  return false;
}

function cleanupSessions() {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [id, value] of sessions) if (value.createdAt < cutoff) sessions.delete(id);
}
const cleanupTimer = setInterval(cleanupSessions, 10 * 60 * 1000);
cleanupTimer.unref?.();