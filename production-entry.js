import http from 'node:http';
import { mkdir, chmod, statfs, lstat, readFile, writeFile } from 'node:fs/promises';
import { syncDirectory } from './lib/durable-file.js';
import { join, resolve } from 'node:path';
import { openAccounts, browserCookie } from './production-accounts.js';
import { libraryWorkers } from './production-libraries.js';
import { buffer } from 'node:stream/consumers';
import { json, readJson } from './lib/server-http.js';
import { serveWeb } from './lib/server-web.js';

process.umask(0o077);
const configuredOrigin = process.env.MOCHIMONO_ORIGIN;
if (!configuredOrigin) throw new Error('MOCHIMONO_ORIGIN is required');
const origin = new URL(configuredOrigin);
if (origin.protocol !== 'https:' || origin.origin !== configuredOrigin) throw new Error('Set MOCHIMONO_ORIGIN to the HTTPS public origin, without a trailing slash');
if (!process.env.MOCHIMONO_DATA) throw new Error('MOCHIMONO_DATA is required');
const root = resolve(process.env.MOCHIMONO_DATA);
const port = Number(process.env.PORT || 8642);
const maxWorkers = Number(process.env.MOCHIMONO_LIBRARY_WORKERS || 2);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || !Number.isSafeInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 16) throw new Error('Invalid port or library worker limit');
await mkdir(root, { recursive:true });
await chmod(root, 0o700);
const libraryRoot = join(root,'libraries-v5');
const marker = join(libraryRoot,'.format');
const exists = path=>lstat(path).catch(error=>{ if (error.code !== 'ENOENT') throw error; });
if (!await exists(libraryRoot)) {
  if (await exists(join(root,'libraries')) || await exists(join(root,'accounts.sqlite'))) throw Error('Verified pack migration required');
  await mkdir(libraryRoot,{mode:0o700});
  await writeFile(marker,'pack5',{flag:'wx',mode:0o600,flush:true});
  await syncDirectory(libraryRoot); await syncDirectory(root);
}
if (await readFile(marker,'utf8') !== 'pack5') throw Error('Invalid library generation');
const accounts = await openAccounts(root);
const libraries = await libraryWorkers(root, maxWorkers);
// Resume interrupted transfers without waiting for the next browser visit.
if (process.env.MOCHIMONO_S3_BUCKET) {
  let slots = maxWorkers;
  for (const account of accounts.list()) {
    if (!account.enabled || !await exists(join(libraryRoot,account.id,'catalog.sqlite'))) continue;
    libraries.acquire(()=>account,{}).then(worker=>worker.release(),()=>console.warn('S3 library startup deferred'));
    if (!--slots) break;
  }
}
const handleFriendSignaling = process.env.MOCHIMONO_FRIEND_SIGNALING === '1'
  ? (await import('./friend-signaling-server.js')).handleFriendSignaling
  : null;

const unsafe = req => !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
const body = req => readJson(req, 8192);
const hopHeaders = ['connection','keep-alive','proxy-connection','proxy-authenticate','proxy-authorization','upgrade','trailer','transfer-encoding','te'];
const watchLatency = new Set(['/api/health', '/api/objects/check', '/api/objects/presence', '/api/sources', '/api/sources/publish', '/api/imports',
  '/api/browse', '/api/browse/folders', '/api/browse/sources', '/api/browse/file/:hash', '/api/browse/mirror',
  '/api/ingest/probe', '/api/ingest/commit', '/api/catalog', '/api/catalog/version', '/api/catalog/export', '/api/thumbs/check', '/api/thumbs/:hash', '/api/objects/:hash',
  '/api/media-metadata/missing', '/api/thumbs/missing', '/api/import-roots', '/api/folder-tree',
  '/api/protection/summary', '/api/protection/storage-map', '/api/protection/plan']);
function endToEnd(headers) {
  const copy = { ...headers };
  for (const name of [...hopHeaders, ...String(headers.connection || '').toLowerCase().split(',').map(value => value.trim())]) delete copy[name];
  return copy;
}

// Serve status from samples even if the library worker or volume is stalled.
const storageSamples = new Map();
async function sampleUsage(account) {
  const worker = await libraries.acquire(() => accounts.assertCurrent(account), {});
  try {
    const response = await new Promise((resolve, reject) => {
      http.get({ socketPath:worker.socket, path:'/api/stats', agent:false,
        headers:{ authorization:`Bearer ${worker.token}` }, signal:AbortSignal.timeout(8000) }, resolve).on('error', reject);
    });
    if (response.statusCode !== 200) { response.destroy(); throw new Error('Library usage unavailable'); }
    let body = '';
    for await (const chunk of response) body += chunk;
    return JSON.parse(body);
  } finally { worker.release(); }
}

function hostedStorage(account) {
  const now = Date.now();
  let sample = storageSamples.get(account.id);
  if (!sample) sample = {};
  storageSamples.delete(account.id);
  storageSamples.set(account.id, sample);
  if (storageSamples.size > 32) storageSamples.delete(storageSamples.keys().next().value);
  if (!sample.usageWork && now >= (sample.nextUsage || 0)) {
    sample.usageWork = sampleUsage(account).then(data => {
      sample.usage = { ...sample.usage, ...data };
      if (data.storedMediaBytes != null) sample.usageAt = Date.now();
      sample.nextUsage = Date.now() + (data.usagePending ? 1500 : 15_000);
    }).catch(error => {
      sample.nextUsage = Date.now() + 5000;
      console.warn('Hosted storage sample:', error.message);
    }).finally(() => { sample.usageWork = null; });
  }
  if (!sample.diskWork && now >= (sample.nextDisk || 0)) {
    sample.diskWork = statfs(join(libraryRoot, account.id)).then(disk => {
      sample.disk = { diskCapacityBytes:Number(disk.blocks) * Number(disk.bsize),
        diskFreeBytes:Number(disk.bavail) * Number(disk.bsize), diskSampledAt:Date.now() };
      sample.nextDisk = Date.now() + 30_000;
    }).catch(() => { sample.nextDisk = Date.now() + 5000; }).finally(() => { sample.diskWork = null; });
  }
  const quotaBytes = account.quotaBytes || undefined;
  const { storedMediaBytes, originalBytes, previewBytes, renditionBytes, damagedOriginals } = sample.usage || {};
  const disk = sample.disk || {};
  const usageStale = storedMediaBytes != null && now - sample.usageAt > 30_000;
  const diskStale = disk.diskSampledAt != null && now - disk.diskSampledAt > 60_000;
  const sampledHeadroom = sample.usage?.quotaBytes === quotaBytes ? sample.usage?.quotaFreeBytes : undefined;
  const quotaFreeBytes = quotaBytes && storedMediaBytes != null ? Math.max(0, Math.min(quotaBytes - storedMediaBytes, sampledHeadroom ?? Infinity)) : undefined;
  return { ...disk, quotaBytes, storedMediaBytes, originalBytes, previewBytes, renditionBytes, damagedOriginals, s3:sample.usage?.s3,
    usagePending:storedMediaBytes == null && (Boolean(sample.usageWork) || Boolean(sample.usage?.usagePending)),
    diskPending:disk.diskFreeBytes == null && Boolean(sample.diskWork), usageStale, diskStale, quotaFreeBytes,
    capacityBytes:quotaBytes ?? disk.diskCapacityBytes,
    freeBytes:disk.diskFreeBytes == null || (quotaBytes && quotaFreeBytes == null) ? null : Math.min(disk.diskFreeBytes, quotaFreeBytes ?? Infinity) };
}

function proxy(req, res, url, worker, confirmedPurge, timing, privateRevalidation, metadata) {
  const headers = endToEnd(req.headers);
  // Preserve message framing independently of Connection's hop-by-hop list.
  if (req.headers['content-length'] !== undefined) headers['content-length'] = req.headers['content-length'];
  for (const name of ['cookie','expect','x-mochimono-delete-password','if-modified-since','if-range']) delete headers[name];
  if (!privateRevalidation) delete headers['if-none-match'];
  if (!timing?.uploadId) delete headers['x-mochimono-upload-id'];
  headers.host = 'localhost';
  headers.authorization = `Bearer ${worker.token}`;
  if (confirmedPurge) headers['x-mochimono-delete-password'] = worker.token;
  const route = url.pathname.replace(/[a-f0-9]{64}(?=\/|$)/g, ':hash');
  const started = Date.now();
  const logFailure = reason => console.warn(`Library proxy ${req.method} ${route}: ${reason} after ${Date.now() - started} ms`);
  // The worker is on a local Unix socket. Don't reuse a socket that could
  // expire between requests or replay an upload after a reset.
  const upstream = http.request({ socketPath:worker.socket, agent:false, method:req.method, path:url.pathname + url.search, headers }, response => {
    if (timing) timing.headersAt = Date.now();
    if (response.statusCode >= 500 && !res.destroyed) logFailure(`worker returned HTTP ${response.statusCode}`);
    const reply = endToEnd(response.headers);
    delete reply['set-cookie'];
    if (privateRevalidation && reply.etag && [200, 304].includes(response.statusCode)) {
      // Never reuse a private response without rechecking the current session.
      reply['cache-control'] = 'private, no-cache';
      reply.vary = 'Cookie';
    } else {
      delete reply.etag;
      reply['cache-control'] = 'no-store';
    }
    if (timing) {
      reply['server-timing'] = [`acquire;dur=${timing.acquiredAt - timing.receivedAt}`,
        `upstream;dur=${timing.headersAt - timing.acquiredAt}`, reply['server-timing']].filter(Boolean).join(', ');
    }
    reply['content-security-policy'] = "sandbox; default-src 'none'; frame-ancestors 'none'";
    res.writeHead(response.statusCode, reply);
    if (req.method === 'GET' && [200, 206].includes(response.statusCode) &&
        (url.pathname === '/api/browse' || /^\/api\/(?:thumbs|objects)\/[a-f0-9]{64}$/.test(url.pathname))) {
      res.flushHeaders();
      if (timing) {
        timing.measureBody = true;
        response.once('data', () => { timing.firstBodyAt = Date.now(); });
      }
    }
    response.on('error', error => {
      if (!res.destroyed) logFailure(`worker response interrupted (${error.code || error.name})`);
      res.destroy();
    });
    response.pipe(res);
  });
  upstream.on('error', error => {
    req.unpipe(upstream);
    if (!res.destroyed) logFailure(`worker connection failed (${error.code || error.name})`);
    if (res.headersSent) res.destroy();
    else if (!res.destroyed) json(res, 503, { error:'Cloud library connection interrupted' });
  });
  req.on('error', () => upstream.destroy());
  res.once('close', () => { upstream.destroy(); worker.release(); });
  if (metadata) upstream.end(metadata);
  else req.pipe(upstream);
}

// Outlast Caddy's default two-minute upstream keep-alive window.
const server = http.createServer({ headersTimeout:15_000, requestTimeout:30 * 60_000, keepAliveTimeout:125_000 }, async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    if (!req.url.startsWith('/') || req.url.startsWith('//')) return json(res, 400, { error:'Invalid request path' });
    const url = new URL(req.url, origin);
    if (url.origin !== origin.origin) return json(res, 400, { error:'Invalid request path' });
    const path = url.pathname;
    if (handleFriendSignaling && await handleFriendSignaling(req, res, url)) return;
    const account = accounts.authenticate(req);
    if (unsafe(req) && (req.headers.origin !== undefined || account?.kind === 'browser' || path === '/api/auth/session') && req.headers.origin !== origin.origin) {
      return json(res, 403, { error:'Invalid origin' });
    }
    if (path === '/api/auth/login' && req.method === 'POST') {
      const { token, username } = await accounts.login(await body(req), 'device');
      return json(res, 200, { token, username });
    }
    if (path === '/api/auth/session') {
      if (req.method === 'POST') {
        const { token, seconds, username, role } = await accounts.login(await body(req), 'browser', account);
        return json(res, 200, { username, role }, {
          'set-cookie':browserCookie(token, seconds), 'clear-site-data':'"cache", "storage"'
        });
      }
      if (req.method === 'GET' && account) return json(res, 200, { username:account.username, role:account.role,
        ...(account.kind === 'browser' && account.role === 'user' ? { library:account.id } : {}) });
    }
    if (req.method === 'POST' && path === '/api/auth/logout') {
      if (account?.kind === 'browser') accounts.revoke(account);
      return json(res, 200, { ok:true }, { 'set-cookie':browserCookie('', 0), 'clear-site-data':'"cache", "storage"' });
    }
    if (req.method === 'POST' && path === '/api/auth/revoke-self' && account?.kind === 'device') {
      accounts.revoke(account);
      return json(res, 200, { ok:true });
    }
    if (path.startsWith('/api/auth/')) return json(res, 401, { error:'Unauthorized' });
    if (path.startsWith('/api/admin/')) {
      if (!account || account.role !== 'admin' || account.kind !== 'browser') return json(res, account ? 403 : 401, { error:'Admin login required' });
      if (path === '/api/admin/accounts' && req.method === 'GET') return json(res, 200, { accounts:accounts.list() });
      if (path === '/api/admin/accounts' && req.method === 'POST') {
        await accounts.create(account, await body(req));
        return json(res, 201, { ok:true });
      }
      const match = /^\/api\/admin\/accounts\/([a-f0-9]{32})$/.exec(path);
      if (match && req.method === 'PATCH') {
        if (await accounts.update(account, match[1], await body(req))) await libraries.retire(match[1]);
        return json(res, 200, { ok:true });
      }
      if (path === '/api/admin/password' && req.method === 'POST') {
        await accounts.changeAdminPassword(account, await body(req));
        return json(res, 200, { ok:true }, { 'set-cookie':browserCookie('', 0) });
      }
      return json(res, 404, { error:'Not found' });
    }
    if (path.startsWith('/api/')) {
      if (!account || account.role !== 'user') return json(res, account ? 403 : 401, { error:'Library login required' });
      const cacheScope = req.headers['x-mochimono-cache-library'];
      if ((cacheScope !== undefined || path === '/api/browse/mirror') && (account.kind !== 'browser' || cacheScope !== account.id)) {
        return json(res, 403, { error:'Library session changed' });
      }
      if (req.method === 'GET' && path === '/api/stats') return json(res, 200, hostedStorage(account));
      const purge = path === '/api/protection/purge' && req.method === 'POST';
      if (purge) {
        let password;
        try { password = decodeURIComponent(req.headers['x-mochimono-delete-password'] || ''); } catch {}
        if (!await accounts.verifyPassword(account, password)) return json(res, 401, { error:'Password required for permanent deletion' });
      }
      const read = req.method === 'GET' || req.method === 'HEAD';
      const events = read && path === '/api/thumbs/events';
      const media = read && /^\/api\/(?:(?:thumbs|objects)\/[a-f0-9]{64}|renditions\/[a-f0-9]{64}\/file)$/.test(path);
      const thumb = read && /^\/api\/thumbs\/[a-f0-9]{64}$/.test(path);
      const privateRevalidation = account.kind === 'browser' && thumb && Boolean(url.searchParams.get('rev'));
      const objectPut = req.method === 'PUT' && /^\/api\/objects\/[a-f0-9]{64}$/.test(path);
      const timedPath = path.replace(/[a-f0-9]{64}(?=\/|$)/g, ':hash');
      const uploadId = req.headers['x-mochimono-upload-id'];
      const timing = watchLatency.has(timedPath) || objectPut ? { receivedAt:Date.now() } : null;
      if (objectPut && account.kind === 'device' && /^[a-f0-9-]{36}$/.test(uploadId || '')) {
        timing.uploadId = uploadId;
        console.info(`Library PUT ${timing.uploadId}: start`);
      }
      if (timing) res.once('close', () => {
        const finished = Date.now();
        const elapsed = finished - timing.receivedAt;
        const mediaWait = (timing.firstBodyAt || (timing.measureBody ? finished : timing.headersAt || finished)) - timing.receivedAt;
        if ((media ? mediaWait < 1000 : elapsed < 5000) && !timing.uploadId) return;
        const acquire = (timing.acquiredAt || finished) - timing.receivedAt;
        const upstream = timing.acquiredAt ? `, upstream headers ${timing.headersAt ? timing.headersAt - timing.acquiredAt + ' ms' : 'not received'}` : '';
        const firstBody = timing.measureBody
          ? `, first body ${timing.firstBodyAt ? timing.firstBodyAt - timing.headersAt + ' ms' : 'not received'}` : '';
        console.warn(`Library ${req.method} ${timing.uploadId || timedPath}: ${res.writableFinished ? `HTTP ${res.statusCode}` : 'client disconnected'} after ${elapsed} ms (acquire ${acquire} ms${upstream}${firstBody})`);
      });
      // Finish small fixed-length metadata bodies before opening the one-shot
      // socket. Send headers and body together; never replay a failed POST.
      const metadata = req.method === 'POST' && timedPath === '/api/media-metadata/:hash' &&
        Number(req.headers['content-length']) <= 16384 ? await buffer(req) : null;
      if (res.destroyed) return;
      const worker = await libraries.acquire(() => accounts.assertCurrent(account), { events, media });
      if (timing) timing.acquiredAt = Date.now();
      if (res.destroyed) { worker.release(); return; }
      try { proxy(req, res, url, worker, purge, timing, privateRevalidation, metadata); }
      catch (error) { worker.release(); throw error; }
      return;
    }
    if (['/','/index.html','/admin','/admin.html'].includes(path) && ['GET','HEAD'].includes(req.method)) {
      res.setHeader('Cache-Control', 'no-store');
      if (path.startsWith('/admin')) {
        if (account?.role !== 'admin') return res.writeHead(303, { location:'/' }).end();
        res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
      } else if (account?.role === 'admin') return res.writeHead(303, { location:'/admin' }).end();
    }
    if (!await serveWeb(req, res, path, { production:true })) json(res, 404, { error:'Not found' });
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    if (!error.status) console.error(error);
    json(res, error.status || 500, { error:error.status ? error.message : 'Internal server error' });
  }
});
server.maxConnections = 256;
server.listen(port, '127.0.0.1', () => console.log(`Mochimono listening on 127.0.0.1:${port} for ${origin.origin}`));
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  await libraries.close();
  process.exit();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
