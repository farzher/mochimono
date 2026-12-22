import { createHash, randomUUID } from 'node:crypto';
import { removeMedia, reserveMedia } from './server-quota.js';
import { packs, packedLocation, removePacked, saveSmall, smallLimit } from './pack-library.js';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { installSyncedFile, syncDirectory, syncTempFile } from './durable-file.js';
import { DATA_DIR } from './server-context.js';
import { backing } from './storage-tier.js';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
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

export async function originalInfo(hash) {
  const row = await packedLocation(hash);
  if (row) return {size:row.size,packed:true,isFile:()=>true};
  const path = objectPath(DATA_DIR,hash);
  return backing ? backing.info(path) : stat(path);
}

export async function originalStream(hash,{start=0,end}={}) {
  if (await packedLocation(hash)) return packs.read(hash,start,end == null ? undefined : end+1);
  const path = objectPath(DATA_DIR,hash);
  return backing ? backing.stream(path,{start,end}) : createReadStream(path,{start,end});
}

export function writeVerifiedObject({ root, hash, input, timing }) {
  const destination = objectPath(root, hash);
  return updateObjects([destination], () => installObject(root, hash, destination, input, timing));
}

async function installObject(root, hash, destination, input, timing) {
  if (input.destroyed && !input.complete) throw Object.assign(new Error('Upload disconnected'), { status:400 });
  if (root === DATA_DIR && packs) {
    const length = Number(input.headers?.['content-length']);
    if (Number.isSafeInteger(length) && length >= 0 && length <= smallLimit) return saveSmall(hash,input,length,timing);
    if (!Number.isSafeInteger(length) || length < 0) {
      // Chunked imports: classify a bounded prefix, never buffer a video.
      const iterator = input.iterator({destroyOnReturn:false});
      const chunks = [];
      let bytes = 0;
      while (bytes <= smallLimit) {
        const {value,done} = await iterator.next();
        if (done) return saveSmall(hash,Readable.from(chunks),bytes,timing);
        chunks.push(value); bytes += value.length;
      }
      input = Readable.from((async function*(){ yield* chunks; yield* iterator; })());
    }
  }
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
    if (root === DATA_DIR) backing?.installed(destination,size);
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
  return updateObjects([path], async () => {
    if (root === DATA_DIR && packs && await packedLocation(hash)) return removePacked(hash);
    await removeMedia(path);
    if (root === DATA_DIR) backing?.forget(path);
  });
}

export function readObject(root, hash, options = {}) {
  return createReadStream(objectPath(root, hash), options);
}
