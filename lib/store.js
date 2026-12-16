import { createHash, randomUUID } from 'node:crypto';
import { removeMedia, reserveMedia } from './server-quota.js';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { installSyncedFile, syncDirectory, syncTempFile } from './durable-file.js';
import { DATA_DIR } from './server-context.js';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export function validHash(hash) {
  return /^[a-f0-9]{64}$/.test(hash);
}

export function objectPath(root, hash) {
  if (!validHash(hash)) throw new Error('Invalid SHA-256 hash');
  return join(root, 'objects', hash.slice(0, 2), hash);
}

const objectWrites = new Map();
const storageDirectories = new Map();

export function ensureStorageDirectory(path) {
  if (path === DATA_DIR) return Promise.resolve();
  let ready = storageDirectories.get(path);
  if (!ready) {
    ready = ensureStorageDirectory(dirname(path)).then(async () => {
      if (await mkdir(path, { recursive:true })) await syncDirectory(dirname(path));
    }).catch(error => {
      storageDirectories.delete(path);
      throw error;
    });
    storageDirectories.set(path, ready);
  }
  return ready;
}
async function updateObject(path, work) {
  const previous = objectWrites.get(path) || Promise.resolve();
  const operation = previous.catch(() => {}).then(work);
  objectWrites.set(path, operation);
  try { return await operation; }
  finally { if (objectWrites.get(path) === operation) objectWrites.delete(path); }
}

export function writeVerifiedObject({ root, hash, input, timing }) {
  const destination = objectPath(root, hash);
  return updateObject(destination, () => installObject(root, hash, destination, input, timing));
}

async function installObject(root, hash, destination, input, timing) {
  if (input.destroyed && !input.complete) throw Object.assign(new Error('Upload disconnected'), { status:400 });
  const temp = join(root, 'tmp', `${hash}.${randomUUID()}`);
  await Promise.all([ensureStorageDirectory(dirname(destination)), ensureStorageDirectory(dirname(temp))]);
  const reservation = await reserveMedia(input, destination);
  if (timing) timing.readyAt = Date.now();
  const digest = createHash('sha256');
  let size = 0;
  const verifier = new Transform({
    transform(chunk, encoding, callback) {
      try { reservation.add(chunk.length); }
      catch (error) { return callback(error); }
      digest.update(chunk);
      size += chunk.length;
      callback(null, chunk);
    }
  });

  try {
    const source = input.headers ? input.iterator({ destroyOnReturn:false }) : input;
    await pipeline(source, verifier, createWriteStream(temp, { flags:'wx', highWaterMark:256 * 1024 }));
    const actual = digest.digest('hex');
    if (actual !== hash) throw Object.assign(new Error('Upload does not match its SHA-256 hash'), { status:422, code:'HASH_MISMATCH' });
    if (timing) timing.verifiedAt = Date.now();

    // The incoming digest is verified. Existing catalog state is not proof
    // that an older destination is still intact; atomically install this copy.
    await reservation.install(() => installSyncedFile(temp, destination), () => syncTempFile(temp));
    if (timing) timing.installedAt = Date.now();
    return { size, path:destination, written:true };
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  } finally {
    reservation.release();
  }
}

export function removeObject(root, hash) {
  const path = objectPath(root, hash);
  return updateObject(path, () => removeMedia(path));
}

export function readObject(root, hash, options = {}) {
  return createReadStream(objectPath(root, hash), options);
}
