import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

// Publish the completed file before recording a durable receipt. Never unlink
// the previous good copy first: interruption must leave one complete version.
export async function installFile(temp, destination) {
  await syncTempFile(temp);
  await installSyncedFile(temp, destination);
}

export async function syncTempFile(temp) {
  const file = await open(temp, 'r+');
  try { await file.sync(); }
  finally { await file.close(); }
}

// Only for a completed, fsynced temp file under the caller's exclusive control.
export async function installSyncedFile(temp, destination) {
  await rename(temp, destination);
  await syncDirectory(dirname(destination));
}

export async function syncDirectory(path) {
  if (process.platform === 'win32') return;
  const directory = await open(path, 'r');
  try { await directory.sync(); }
  finally { await directory.close(); }
}

const writes = new Map();
export function writeJsonFile(path, value, options = {}) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  const pending = (writes.get(path) || Promise.resolve()).catch(() => {}).then(async () => {
    await mkdir(dirname(path), { recursive:true });
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, text, { ...options, flag:'wx' });
      await installFile(temp, path);
    } finally { await rm(temp, { force:true }).catch(() => {}); }
  });
  writes.set(path, pending);
  const cleanup = () => { if (writes.get(path) === pending) writes.delete(path); };
  pending.then(cleanup, cleanup);
  return pending;
}
