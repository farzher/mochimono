// Offline with respect to receipt writes/projection. POSIX readers already
// holding a descriptor keep the old inode across the reference switch.
import { createHash, randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { syncDirectory } from './durable-file.js';
import { packLimits } from './pack-wire.js';

function verify(data,hash) {
  if (!createHash('sha256').update(data).digest().equals(hash)) throw Error('Pack checksum mismatch');
}
async function verified(file,{pos,size,hash}) {
  if (!Number.isSafeInteger(size) || size < 0 || size > packLimits.file ||
      !Number.isSafeInteger(pos) || pos < 0) throw Error('Invalid extent');
  const bytes = Buffer.alloc(size);
  for (let at=0;at<size;) {
    const {bytesRead} = await file.read(bytes,at,size-at,pos+at);
    if (!bytesRead) throw Error('Short pack read');
    at += bytesRead;
  }
  verify(bytes,hash);
  return bytes;
}

// Must only be invoked after the durable library purge decision, never trash.
export function forgetExtent(db,hash) {
  const row = db.prepare('DELETE FROM locations WHERE hash=? RETURNING size,segment').get(hash);
  if (!row) return null;
  db.prepare('UPDATE state SET used=used-?').run(row.size);
  return row.segment;
}

// The source remains authoritative until the receipt transaction commits.
// No heuristic orphan cleanup: only explicitly retired filenames are removed.
export async function rewriteSegment(db,path,old,repair,fault) {
  const original = db.prepare('SELECT end FROM segments WHERE id=?').get(old);
  if (!original) throw Error('Missing segment');
  const src = await open(path(old),'r');
  const id = randomUUID();
  let pos = 0, repaired = false;
  try {
    if ((await src.stat()).size < original.end) throw Error('Short committed segment');
    const out = await open(path(id),'wx+',0o600);
    try {
      db.prepare('INSERT INTO segments VALUES(?,0)').run(id);
      const move = db.prepare('UPDATE locations SET segment=?,pos=? WHERE hash=? AND segment=?');
      const scan = db.prepare('SELECT hash,pos,size FROM locations WHERE segment=? ORDER BY pos,hash LIMIT 256');
      // Re-query after each chunk instead of modifying a live SQLite cursor.
      for (;;) {
        const batch = scan.all(old);
        if (!batch.length) break;
        for (const row of batch) {
          if (row.pos+row.size > original.end) throw Error('Out of bounds extent');
          let data;
          if (repair && repair.hash.equals(row.hash)) {
            data = repair.data;
            if (data.length !== row.size) throw Error('Invalid repair size');
            verify(data,row.hash);
            repaired = true;
          } else data = await verified(src,row);
          await out.writeFile(data);
          if (move.run(id,pos,row.hash,old).changes !== 1) throw Error('Extent moved');
          pos += data.length;
        }
      }
      if (repair && !repaired) throw Error('Repair target missing');
      await out.sync();
      fault('copy');
      if ((await out.stat()).size !== pos) throw Error('Replacement length mismatch');
      for (const row of db.prepare('SELECT hash,pos,size FROM locations WHERE segment=? ORDER BY pos').iterate(id)) {
        await verified(out,row);
      }
    } finally { await out.close(); }
  } finally { await src.close(); }
  db.prepare('UPDATE segments SET end=? WHERE id=?').run(pos,id);
  db.prepare('UPDATE state SET active=NULL WHERE active=?').run(old);
  db.prepare('DELETE FROM segments WHERE id=?').run(old);
  db.prepare('INSERT INTO retired VALUES(?)').run(old);
  return id;
}

export async function collectRetired(db,path,root,fault) {
  const first = db.prepare('SELECT id FROM retired LIMIT 1');
  const live = db.prepare('SELECT 1 FROM segments WHERE id=? UNION ALL SELECT 1 FROM locations WHERE segment=? LIMIT 1');
  const done = db.prepare('DELETE FROM retired WHERE id=?');
  for (let row; (row=first.get());) {
    if (live.get(row.id,row.id)) throw Error('Retired segment still referenced');
    try { await unlink(path(row.id)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    fault('unlink');
    await syncDirectory(root);
    done.run(row.id);
  }
}
