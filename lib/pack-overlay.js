// Committed but not projected. One compact buffer per receipt; only the
// 32-bit prefix is indexed in JS. Always compare the full digest on lookup.
import { createHash } from 'node:crypto';
const stride = 40;
export const maxOverlay = 98304;
export function extentList(segment, start, files) {
  const bytes = Buffer.alloc(36 + stride * files.length);
  if (files.length) bytes.write(segment,0,36,'ascii');
  let at = 36;
  for (const [hash,data] of files) {
    hash.copy(bytes,at);
    bytes.writeUInt32LE(start,at+32);
    bytes.writeUInt32LE(data.length,at+36);
    start += data.length;
    at += stride;
  }
  return bytes;
}
export function checksum(bytes) {
  return createHash('sha256').update(bytes).digest();
}
export function decodeExtents(bytes,digest) {
  if (bytes.length < 36 || (bytes.length-36)%stride || !checksum(bytes).equals(digest)) throw Error('Damaged extent receipt');
  const data = Buffer.from(bytes);
  return { segment:data.toString('ascii',0,36), data, count:(data.length-36)/stride };
}
export function* extents({segment,data}) {
  for (let at=36;at<data.length;at+=stride) {
    yield [data.subarray(at,at+32),segment,data.readUInt32LE(at+32),data.readUInt32LE(at+36)];
  }
}
export function packOverlay() {
  const buckets = new Map();
  let count = 0;
  return {
    get size() { return count; },
    add(group) {
      const {data} = group;
      for (let at=36;at<data.length;at+=stride) {
        if (++count > maxOverlay) throw Error('Extent overlay full');
        const prefix = data.readUInt32LE(at);
        buckets.set(prefix,{group,at,next:buckets.get(prefix)});
      }
    },
    remove(group) {
      for (const [hash] of extents(group)) {
        const prefix = hash.readUInt32LE();
        let prev, item = buckets.get(prefix);
        while (item && !item.group.data.subarray(item.at,item.at+32).equals(hash)) {
          prev = item;
          item = item.next;
        }
        if (!item) throw Error('Missing extent');
        if (prev) prev.next = item.next;
        else if (item.next) buckets.set(prefix,item.next);
        else buckets.delete(prefix);
        count--;
      }
    },
    find(hash) {
      for (let item=buckets.get(hash.readUInt32LE());item;item=item.next) {
        const {group:{segment,data},at} = item;
        if (data.subarray(at,at+32).equals(hash)) return {segment,pos:data.readUInt32LE(at+32),size:data.readUInt32LE(at+36),seq:item.group.seq};
      }
    }
  };
}
