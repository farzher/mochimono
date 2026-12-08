import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

const limit = Number(process.env.MOCHIMONO_LIBRARY_QUOTA || 0);
const files = new Map();
let used = 0;
let pending = 0;
const quotaError = () => Object.assign(new Error('Library storage limit reached'), { status:413 });

export async function initializeQuota(root) {
  if (!limit) return;
  async function scan(dir, thumbnails = false) {
    const entries = await readdir(dir, { withFileTypes:true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await scan(path, thumbnails);
      else if (!entry.isFile()) throw new Error('Unexpected entry in library media storage');
      else if (thumbnails && /^[a-f0-9]{64}\.webp\.tmp-[a-f0-9-]+$/.test(entry.name)) await rm(path);
      else {
        const { size } = await stat(path);
        files.set(path, size);
        used += size;
      }
    }
  }
  await rm(join(root, 'tmp'), { recursive:true, force:true });
  await rm(join(root, 'renditions', 'tmp'), { recursive:true, force:true });
  await scan(join(root, 'objects'));
  await scan(join(root, 'renditions', 'objects'));
  await scan(join(root, 'thumbs'), true);
}

export function quotaStats() {
  return limit ? { quotaBytes:limit, storedMediaBytes:used, quotaFreeBytes:Math.max(0, limit - used - pending) } : {};
}

export function forgetMedia(path) {
  used -= files.get(path) || 0;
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
      files.set(path, size);
      used += size;
    },
    release() { pending -= reserved; }
  };
}
