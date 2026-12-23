import { timingSafeEqual } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as yieldToRequests, setTimeout as delay } from 'node:timers/promises';
import { openCatalog } from './db.js';
import { cookie, json } from './server-http.js';
export { cookie, json, readJson } from './server-http.js';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const DATA_DIR = resolve(process.env.MOCHIMONO_DATA || join(ROOT, 'data'));
export const TOKEN = String(process.env.MOCHIMONO_TOKEN || '');

await mkdir(DATA_DIR, { recursive:true });
export const db = openCatalog(join(DATA_DIR, 'catalog.sqlite'), process.env.MOCHIMONO_LIBRARY_ID);
// A source batch touches more leaves than SQLite's default ~2 MiB cache.
// Keep the working set on the sole writer, not on every read connection.
if (process.env.MOCHIMONO_LIBRARY_ID) db.exec('PRAGMA cache_size=-32768');
export const now = () => new Date().toISOString();
const catalogRevision = db.prepare('SELECT revision FROM catalog_revision WHERE singleton = 1');
const libraryPrefix = process.env.MOCHIMONO_LIBRARY_ID ? `${process.env.MOCHIMONO_LIBRARY_ID}:` : '';
export const catalogVersion = () => `${libraryPrefix}r${Number(catalogRevision.get()?.revision) || 1}`;

export function sameToken(value) {
  if (!TOKEN || typeof value !== 'string') return false;
  const left = Buffer.from(value);
  const right = Buffer.from(TOKEN);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function authorized(req) {
  const auth = String(req.headers.authorization || '');
  return (auth.startsWith('Bearer ') && sameToken(auth.slice(7))) || sameToken(cookie(req, 'mochimono_session'));
}

let interactiveReads = 0, thumbnailReads = 0;
export const thumbnailReadsBusy = () => thumbnailReads > 0;
export function prioritizeBrowseRead(res, thumbnail = false) {
  interactiveReads++;
  if (thumbnail) thumbnailReads++;
  res.once('close', () => {
    interactiveReads--;
    if (thumbnail) thumbnailReads--;
  });
}

export async function yieldToBrowse(res) {
  await yieldToRequests();
  const until = Date.now() + 200;
  while (interactiveReads && !res?.destroyed && Date.now() < until) await delay(25);
}

export function requireAuth(req, res) {
  if (authorized(req)) return true;
  json(res, 401, { error:'Unauthorized' });
  return false;
}
