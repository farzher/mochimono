// v1: [32 byte SHA-256 | uint32 BE length | raw bytes] repeated to EOF.
// No client paths, compression, or unbounded allocations. The catalog owns MIME.
import { createHash } from 'node:crypto';

export const batchRoute = '/api/objects/batch-v1';
export const batchCount = 32;
export const batchFileBytes = 128 * 1024;
export const batchBytes = 2 * 1024 * 1024;
export const frameHeader = 36;

export function encodeOriginals(records) {
  const parts = [];
  for (const { hash, data } of records) {
    const header = Buffer.alloc(frameHeader);
    header.write(hash, 0, 32, 'hex');
    header.writeUInt32BE(data.length, 32);
    parts.push(header, data);
  }
  return Buffer.concat(parts);
}

export function decodeOriginals(body) {
  const invalid = () => Object.assign(new Error('Invalid original batch'), { status:400 });
  if (!body.length || body.length > batchBytes) throw invalid();
  const seen = new Set(), files = [];
  for (let at = 0; at < body.length;) {
    if (files.length >= batchCount || body.length - at < frameHeader) throw invalid();
    const hash = body.toString('hex', at, at + 32);
    const size = body.readUInt32BE(at + 32);
    at += frameHeader;
    if (seen.has(hash) || size > batchFileBytes || size > body.length - at) throw invalid();
    seen.add(hash);
    const data = body.subarray(at, at + size);
    if (createHash('sha256').update(data).digest('hex') !== hash) {
      throw Object.assign(new Error('Original digest mismatch'), { status:422, code:'HASH_MISMATCH' });
    }
    files.push({ hash, data });
    at += size;
  }
  return files;
}
