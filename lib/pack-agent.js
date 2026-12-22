import { commitRoute, frameHeader, packLimits, probeBody, probeRoute } from './pack-wire.js';

// One bounded plan per request. Network lookahead can prepare a second plan
// during commit. Always re-probe on uncertain delivery, not just on 409.
export async function preparePack(importId,sources,request,readInto,signal) {
  signal?.throwIfAborted();
  const header = frameHeader(importId,sources);
  const indexes = new Map();
  let total = 0;
  for (const [i,{hash,size}] of sources.entries()) {
    if (!Number.isSafeInteger(size) || size < 0 || size > packLimits.file) throw Error('Invalid pack size');
    if (indexes.has(hash)) continue;
    indexes.set(hash,i);
    if ((total+=size) > packLimits.bytes) throw Error('Pack exceeds window');
  }
  const hashes = [...indexes.keys()];
  const result = await request(probeRoute,'POST',probeBody(hashes),signal);
  if (!Buffer.isBuffer(result) || result.length !== hashes.length || result.some(code=>code>1)) throw Error('Invalid probe response');
  const missing = hashes.filter((_,i)=>!result[i]).map(hash=>indexes.get(hash));
  const body = Buffer.alloc(missing.reduce((n,i)=>n+2+sources[i].size,header.length));
  header.copy(body);
  let at = header.length;
  const ranges = missing.map(i => {
    body.writeUInt16BE(i,at);
    const start = at + 2;
    at = start + sources[i].size;
    return { i, start, end:at };
  });
  // Fill disjoint slices, draining outstanding reads before a retry can change the source list.
  let cursor = 0, failure;
  await Promise.all(Array.from({ length:Math.min(4, ranges.length) }, async () => {
    while (!failure && cursor < ranges.length) {
      const { i, start, end } = ranges[cursor++];
      try {
        signal?.throwIfAborted();
        if (await readInto(i,body.subarray(start,end),signal) !== end-start) {
          throw Object.assign(Error('Source changed'),{code:'SOURCE_CHANGED'});
        }
      } catch (error) { failure ||= error; }
    }
  }));
  if (failure) throw failure;
  return async () => {
    signal?.throwIfAborted();
    const ack = await request(commitRoute,'PUT',body,signal,ranges);
    if (!Buffer.isBuffer(ack) || ack.length !== 8 || !ack.readBigUInt64BE()) throw Error('Missing durable receipt');
    return {seq:ack.readBigUInt64BE(),sent:body.length-header.length-2*missing.length,wire:body.length+32*hashes.length};
  };
}
