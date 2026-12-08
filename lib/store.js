import { createHash, randomUUID } from 'node:crypto';
import { forgetMedia, reserveMedia } from './server-quota.js';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { installFile } from './durable-file.js';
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
async function updateObject(path, work) {
  const previous = objectWrites.get(path) || Promise.resolve();
  const operation = previous.catch(() => {}).then(work);
  objectWrites.set(path, operation);
  try { return await operation; }
  finally { if (objectWrites.get(path) === operation) objectWrites.delete(path); }
}

export function writeVerifiedObject({ root, hash, input }) {
  const destination = objectPath(root, hash);
  return updateObject(destination, () => installObject(root, hash, destination, input));
}

async function installObject(root, hash, destination, input) {
  const temp = join(root, 'tmp', `${hash}.${randomUUID()}`);
  await mkdir(dirname(destination), { recursive: true });
  await mkdir(dirname(temp), { recursive: true });

  const reservation = reserveMedia(input);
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
    await pipeline(source, verifier, createWriteStream(temp, { flags: 'wx' }));
    const actual = digest.digest('hex');
    if (actual !== hash) throw new Error(`Hash mismatch: expected ${hash}, got ${actual}`);

    // The incoming digest is verified. Existing catalog state is not proof
    // that an older destination is still intact; atomically install this copy.
    await installFile(temp, destination, () => reservation.install(destination));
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
  return updateObject(path, async () => {
    await rm(path, { force:true });
    forgetMedia(path);
  });
}

export function readObject(root, hash, options = {}) {
  return createReadStream(objectPath(root, hash), options);
}
