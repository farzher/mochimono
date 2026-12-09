import { opendir, rm, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';

const limit = Number(process.env.MOCHIMONO_LIBRARY_QUOTA || 0);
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

export async function initializeQuota(root) {
  if (!limit) return;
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
        if (batch.length === 16) await flush();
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
  return limit ? { quotaBytes:limit, storedMediaBytes:used, ...stored, quotaFreeBytes:Math.max(0, limit - used - pending) } : {};
}

// The inventory is loaded before media writes and updated by install/remove.
export const inventoriedMediaSize = path => files.get(path);

export function forgetMedia(path) {
  const size = files.get(path);
  if (size === undefined) return;
  used -= size;
  stored[mediaKind(path)] -= size;
  files.delete(path);
}

export function reserveMedia(input) {
  if (!limit) return { add() {}, install() {}, release() {} };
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
