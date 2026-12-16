// A negative hint over projected locations only. The recent overlay is always
// checked first. Positives (including purged keys) still need an exact lookup.
// Persist at most 1 MiB of prefix deltas between 4 MiB snapshots; never scan
// the cold table on open. Updates share the location insertion transaction.
import { checksum, extents } from './pack-overlay.js';
const bytes = 4*1024*1024, mask = bytes*8-1, limit = 1024*1024;
export function packFilter(db,create) {
  if (create) {
    const empty = Buffer.alloc(bytes);
    db.exec(`CREATE TABLE filter_base(id INTEGER PRIMARY KEY CHECK(id=1), bits BLOB NOT NULL,
      digest BLOB NOT NULL);
      CREATE TABLE filter_size(id INTEGER PRIMARY KEY CHECK(id=1), tail INTEGER NOT NULL);
      INSERT INTO filter_size VALUES(1,0);
      CREATE TABLE filter_delta(id INTEGER PRIMARY KEY, keys BLOB NOT NULL, digest BLOB NOT NULL)`);
    db.prepare('INSERT INTO filter_base VALUES(1,?,?)').run(empty,checksum(empty));
  }
  const base = db.prepare('SELECT * FROM filter_base WHERE id=1').get();
  if (!base || base.bits.length !== bytes || !checksum(base.bits).equals(base.digest)) throw Error('Invalid filter snapshot');
  const bits = base.bits;
  let tail = 0;
  function test(hash,at,add) {
    let bit = hash.readUInt32LE(at);
    const step = hash.readUInt32LE(at+4) | 1;
    for (let i=0;i<7;i++,bit+=step) {
      const index = (bit & mask) >>> 3, flag = 1 << (bit & 7);
      if (add) bits[index] |= flag;
      else if (!(bits[index] & flag)) return false;
    }
    return true;
  }
  for (const row of db.prepare('SELECT keys,digest FROM filter_delta').iterate()) {
    const data = Buffer.from(row.keys);
    tail += data.length;
    if (tail >= limit || data.length%8 || !checksum(data).equals(row.digest)) throw Error('Invalid filter delta');
    for (let at=0;at<data.length;at+=8) test(data,at,true);
  }
  if (tail !== db.prepare('SELECT tail FROM filter_size WHERE id=1').get()?.tail) throw Error('Incomplete filter');
  const delta = db.prepare('INSERT INTO filter_delta(keys,digest) VALUES(?,?)');
  const length = db.prepare('UPDATE filter_size SET tail=?');
  const snapshot = db.prepare('UPDATE filter_base SET bits=?,digest=?');
  return {
    maybe(hash) { return test(hash,0,false); },
    add(groups) {
      const n = groups.reduce((size,g)=>size+g.count,0);
      if (!n) return;
      const keys = Buffer.alloc(n*8);
      let pos = 0;
      for (const group of groups) for (const [hash] of extents(group)) {
        test(hash,0,true);
        hash.copy(keys,pos,0,8);
        pos += 8;
      }
      tail += keys.length;
      if (tail >= limit) {
        snapshot.run(bits,checksum(bits));
        db.exec('DELETE FROM filter_delta');
        tail = 0;
      } else {
        delta.run(keys,checksum(keys));
      }
      length.run(tail);
    }
  };
}
