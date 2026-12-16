import { createHash, randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { DATA_DIR } from './server-context.js';

// Streaming merge: remove every changed hash (including deletions and newly
// sensitive files), then insert only its current projected card in date order.
// Keep one frame plus the small delta in memory, never the full library.
const time = row => Date.parse(row[9]) || 0;
const compare = (a, b) => time(b) - time(a) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
async function* mergeFrames(source, { changed, cards }) {
  cards.sort(compare);
  let pending = '', done = false, i = 0, batch = [];
  const decoder = new TextDecoder();
  for await (const chunk of source) {
    const lines = (pending + decoder.decode(chunk, { stream:true })).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (done) throw new Error('Unexpected data after grid completion');
      const frame = JSON.parse(line);
      for (const row of frame.rows) {
        if (changed.has(row[0])) continue;
        while (i < cards.length && compare(cards[i], row) < 0) batch.push(cards[i++]);
        batch.push(row);
        if (batch.length >= 768) {
          yield JSON.stringify({ rows:batch }) + '\n';
          batch = [];
        }
      }
      done = frame.done === true;
    }
  }
  if (!done || pending || decoder.decode()) throw new Error('Incomplete grid cache');
  yield JSON.stringify({ rows:batch.concat(cards.slice(i)), done:true }) + '\n';
}

// A fixed number of private per-library files, never one file per query or
// revision. Each file starts with the exact snapshot/filter fingerprint.
const writing = new Set();
export function outlineCache(type, show, epoch, seq, sql, args, delta) {
  if (type && type !== 'media') return null;
  const path = join(DATA_DIR, `grid-${type || 'all'}-${show ? 'show' : 'hide'}.gzcache`);
  const fingerprint = revision => createHash('sha256').update(JSON.stringify([1, epoch, revision, sql, args])).digest();
  const key = Buffer.alloc(40);
  key.writeDoubleLE(seq);
  fingerprint(seq).copy(key, 8);
  async function lookup(allowMerge = true) {
    let file;
    try {
      file = await open(path, 'r');
      const header = Buffer.alloc(key.length);
      const { bytesRead } = await file.read(header);
      if (bytesRead === key.length && header.equals(key)) {
        const size = (await file.stat()).size - key.length;
        if (size > 0) return { file, size, start:key.length };
      } else if (allowMerge && bytesRead === key.length && !writing.has(path)) {
        const previous = header.readDoubleLE();
        if (Number.isSafeInteger(previous) && previous >= 0 && previous < seq && seq - previous <= 128 &&
            header.subarray(8).equals(fingerprint(previous))) {
          const changes = await delta(previous);
          if (changes && !writing.has(path)) {
            await pipeline(file.createReadStream({ start:key.length }), createGunzip(),
              source => mergeFrames(source, changes), createGzip({ level:1 }), capture,
              async chunks => { for await (const _ of chunks) { /* cache only */ } });
            await file.close();
            return lookup(false);
          }
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Grid cache read:', error.message);
    }
    await file?.close();
    return null;
  }
  // A disconnected client, failed scan or disk-full condition must never
  // publish a partial gzip. Cache failure does not fail the HTTP transfer.
  async function* capture(source) {
    if (writing.has(path)) { yield* source; return; }
    writing.add(path);
    const tmp = `${path}.${randomUUID()}.part`;
    let file, complete = false;
    try {
      try {
        file = await open(tmp, 'wx', 0o600);
        await file.writeFile(key);
      } catch (error) {
        console.warn('Grid cache open:', error.message);
        yield* source;
        return;
      }
      for await (const chunk of source) {
        if (file) {
          try { await file.writeFile(chunk); }
          catch (error) {
            console.warn('Grid cache write:', error.message);
            await file.close().catch(() => {});
            file = null;
          }
        }
        yield chunk;
      }
      if (file) {
        try {
          await file.close();
          file = null;
          await rename(tmp, path);
          complete = true;
        } catch (error) { console.warn('Grid cache publish:', error.message); }
      }
    } finally {
      writing.delete(path);
      await file?.close().catch(() => {});
      if (!complete) await rm(tmp, { force:true }).catch(() => {});
    }
  }
  return { lookup, capture, busy:() => writing.has(path) };
}
