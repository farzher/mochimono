import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { checksum, decodeExtents, extentList, packOverlay } from '../lib/pack-overlay.js';
import { packFilter } from '../lib/pack-filter.js';

const db = new DatabaseSync(':memory:');
const key = i => createHash('sha256').update(String(i)).digest();
const empty = Buffer.alloc(0);
function list(hashes) {
  const bytes = extentList('0'.repeat(36),0,hashes.map(h=>[h,empty]));
  return decodeExtents(bytes,checksum(bytes));
}
try {
  let filter = packFilter(db,true);
  for (let i=0;i<257;i++) {
    const group = list(Array.from({length:512},(_,j)=>key(512*i+j)));
    db.exec('BEGIN');
    filter.add([group]);
    db.exec('COMMIT');
    if (i === 254 || i === 255) filter = packFilter(db,false);
  }
  filter = packFilter(db,false);
  for (let i=0;i<257*512;i++) assert.ok(filter.maybe(key(i)));
  const collision = key(0);
  collision[31] ^= 1;
  assert.ok(filter.maybe(collision));
  const overlay = packOverlay(), original = list([key(0)]), second = list([collision]);
  overlay.add(original);
  assert.equal(overlay.find(collision),undefined);
  overlay.add(second);
  overlay.remove(original);
  assert.ok(overlay.find(collision));
  assert.equal(overlay.find(key(0)),undefined);
  db.exec('DELETE FROM filter_delta');
  assert.throws(()=>packFilter(db,false),/Incomplete/);
  db.exec('UPDATE filter_base SET bits=zeroblob(length(bits))');
  assert.throws(()=>packFilter(db,false),/snapshot/);
} finally { db.close(); }
console.log('Filter snapshot, delta, corruption and prefix collision tests passed');
