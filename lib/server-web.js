import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const web = fileURLToPath(new URL('../web/', import.meta.url));
const types = { html:'text/html; charset=utf-8', js:'text/javascript; charset=utf-8', css:'text/css; charset=utf-8', ico:'image/x-icon' };

export async function serveWeb(req, res, pathname, { production = false } = {}) {
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  const route = pathname === '/' ? '/index.html' : pathname === '/admin' ? '/admin.html' : pathname;
  const asset = /^\/([\w.-]+\.(html|js|css|ico))$/.exec(route);
  if (!asset) return false;
  const [, name, ext] = asset;
  const path = join(web, name);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return false;
  const etag = `W/"${info.size}-${info.mtimeMs}"`;
  const compressible = production && ext !== 'ico' && info.size >= 1024;
  const gzip = compressible && /(?:^|,)\s*gzip\s*(?:,|$)/i.test(req.headers['accept-encoding'] || '');
  const headers = { etag, 'cache-control':production && ext === 'html' ? 'no-store' : 'no-cache',
    ...(compressible ? { vary:'Accept-Encoding' } : {}) }; 
  if (headers['cache-control'] !== 'no-store' && req.headers['if-none-match'] === etag) res.writeHead(304, headers).end();
  else {
    res.writeHead(200, { ...headers, 'content-type':types[ext], ...(gzip ? { 'content-encoding':'gzip' } : { 'content-length':info.size }) });
    if (req.method === 'HEAD') res.end();
    else if (gzip) await pipeline(createReadStream(path), createGzip({ level:1 }), res);
    else await pipeline(createReadStream(path), res);
  }
  return true;
}
