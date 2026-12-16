import { createHash, randomUUID } from 'node:crypto';
import { drainMedia, installMediaGroup, removeMedia, reserveMedia } from './server-quota.js';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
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
// Enqueue all keys synchronously, never hold one key while acquiring another.
async function updateObjects(paths, work) {
  const previous = new Set(paths.map(path => objectWrites.get(path)).filter(Boolean));
  const operation = Promise.allSettled(previous).then(work);
  for (const path of paths) objectWrites.set(path, operation);
  try { return await operation; }
  finally {
    for (const path of paths) if (objectWrites.get(path) === operation) objectWrites.delete(path);
  }
}

// Only accept a fully digest-checked, duplicate-free frame set. Keep the
// existing object layout, including same-filesystem atomic replacement.
export function writeOriginalGroup(records, check, commit) {
  const tmp = join(DATA_DIR, 'tmp');
  const files = records.map(({ hash, data }) => ({ hash, data,
    path:objectPath(DATA_DIR, hash), temp:join(tmp, randomUUID()) }));
  return updateObjects(files.map(file => file.path), async () => {
    check();
    const dirs = [...new Set(files.map(file => dirname(file.path)))];
    await drainMedia([tmp, ...dirs].map(ensureStorageDirectory));
    try {
      await installMediaGroup(files,
        () => drainMedia(files.map(({ temp, data }) => writeFile(temp, data, { flag:'wx', flush:true }))),
        async () => {
          await drainMedia(files.map(({ temp, path }) => rename(temp, path)));
          await drainMedia(dirs.map(syncDirectory));
        });
    } catch (error) {
      await Promise.allSettled(files.map(({ temp }) => rm(temp, { force:true })));
      throw error;
    }
    return commit();
  });
}

export function writeVerifiedObject({ root, hash, input, timing }) {
  const destination = objectPath(root, hash);
  return updateObjects([destination], () => installObject(root, hash, destination, input, timing));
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
  return updateObjects([path], () => removeMedia(path));
}

export function readObject(root, hash, options = {}) {
  return createReadStream(objectPath(root, hash), options);
}
