import { opendir, rm, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';

const limit = Number(process.env.MOCHIMONO_LIBRARY_QUOTA || 0);
let ready, loaded = false, retryAt = 0;
const removals = new Set();
let files = new Map();
let used = 0;
let pending = 0;
let previewPrefix, renditionPrefix;
let stored = { originalBytes:0, previewBytes:0, renditionBytes:0 };
const mediaKind = path => path.startsWith(previewPrefix) ? 'previewBytes' : path.startsWith(renditionPrefix) ? 'renditionBytes' : 'originalBytes';

function addMedia(path, size) {
  files.set(path, size);
  used += size;
  stored[mediaKind(path)] += size;
}
const quotaError = () => Object.assign(new Error('Library storage limit reached'), { status:413 });

const unavailable = () => Object.assign(new Error('Could not check server storage. Try again shortly.'), { status:503, code:'QUOTA_INVENTORY' });

export async function initializeQuota(root) {
  if (!limit) return;
  if (Date.now() < retryAt) throw unavailable();
  const started = Date.now();
  return ready ||= (async () => {
    await Promise.allSettled(removals);
    await scanQuota(root);
    loaded = true;
    if (process.env.MOCHIMONO_LIBRARY_SOCKET) console.info(`Library quota initialization: ${Date.now() - started} ms`);
  })().catch(error => {
    console.error(`Library quota initialization failed after ${Date.now() - started} ms:`, error);
    ready = null;
    retryAt = Date.now() + 30_000;
    throw unavailable();
  });
}

async function scanQuota(root) {
  previewPrefix = join(root, 'thumbs') + sep;
  renditionPrefix = join(root, 'renditions', 'objects') + sep;
  const inventory = new Map();
  const totals = { originalBytes:0, previewBytes:0, renditionBytes:0 };
  let bytes = 0;
  async function scan(dir, thumbnails = false) {
    const entries = await opendir(dir).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!entries) return;
    const batch = [];
    const flush = async () => {
      const entries = await Promise.all(batch.splice(0).map(async path => [path, (await stat(path)).size]));
      for (const [path, size] of entries) {
        inventory.set(path, size);
        totals[mediaKind(path)] += size;
        bytes += size;
      }
    };
    for await (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (batch.length) await flush();
        await scan(path, thumbnails);
      } else if (!entry.isFile()) throw new Error('Unexpected entry in library media storage');
      else if (thumbnails && /^[a-f0-9]{64}\.webp\.tmp-[a-f0-9-]+$/.test(entry.name)) await rm(path);
      else {
        batch.push(path);
        // Shared with foreground opens and reads in libuv's filesystem pool.
        // Leave slots free even when individual metadata reads stall.
        if (batch.length === 2) await flush();
      }
    }
    if (batch.length) await flush();
  }
  await rm(join(root, 'tmp'), { recursive:true, force:true });
  await rm(join(root, 'renditions', 'tmp'), { recursive:true, force:true });
  await scan(join(root, 'objects'));
  await scan(join(root, 'renditions', 'objects'));
  await scan(join(root, 'thumbs'), true);
  files = inventory;
  stored = totals;
  used = bytes;
}

export function quotaStats() {
  return limit ? { quotaBytes:limit, ...(loaded ? { storedMediaBytes:used, ...stored, quotaFreeBytes:Math.max(0, limit - used - pending) } : {}) } : {};
}

export async function removeMedia(path) {
  // A cold deletion does not need inventory. If one is running, let it finish
  // before removing the file and debiting the recorded size.
  if (ready && !loaded) await ready.catch(() => {});
  const removal = rm(path, { force:true });
  removals.add(removal);
  try {
    await removal;
    forgetMedia(path);
  } finally { removals.delete(removal); }
}

function forgetMedia(path) {
  const size = files.get(path);
  if (size === undefined) return;
  used -= size;
  stored[mediaKind(path)] -= size;
  files.delete(path);
}

export function reserveMedia(input) {
  if (!limit) return { add() {}, install() {}, release() {} };
  if (!loaded) throw unavailable();
  const header = Buffer.isBuffer(input) ? input.length : input.headers?.['content-length'];
  const length = header === undefined ? null : Number(header);
  if (length !== null && (!Number.isSafeInteger(length) || length < 0 || length > limit - used - pending)) throw quotaError();
  let reserved = length ?? 0;
  pending += reserved;
  let size = 0;
  return {
    add(bytes) {
      if (length === null) {
        if (bytes > limit - used - pending) throw quotaError();
        reserved += bytes;
        pending += bytes;
      } else if (size + bytes > length) throw quotaError();
      size += bytes;
    },
    install(path) {
      forgetMedia(path);
      addMedia(path, size);
    },
    release() { pending -= reserved; }
  };
}
