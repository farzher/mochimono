// FileHandle hooks are process-local and installed only for one private append.
import assert from 'node:assert/strict';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openPackStore } from '../lib/pack-store.js';

function make(...names) {
  const files = names.map(name=>{
    const data = Buffer.from(name.repeat(1234));
    return {hash:createHash('sha256').update(data).digest('hex'),data};
  });
  const sources = files.map(({hash,data},i)=>({hash,size:data.length,filename:names[i],path:names[i],mime:'text/plain'}));
  return {importId:1,sources,files};
}
const first = make('a'), second = make('b','c','d');
for (const code of ['SHORT','ZERO','ENOSPC','EDQUOT','EIO']) {
  const root = await mkdtemp(join(tmpdir(),'pack-failure-'));
  let db;
  try {
    db = await openPackStore(root,{create:true});
    await db.append(first);
    const path = join(root,`${db.stats().active}.pack`);
    const file = await open(path,'r');
    const proto = Object.getPrototypeOf(file);
    await file.close();
    const {writev,datasync} = proto;
    let calls = 0;
    proto.writev = function(parts,position) {
      calls++;
      if (code === 'ZERO') return {bytesWritten:0};
      if (calls > 1 && ['ENOSPC','EDQUOT'].includes(code)) throw Object.assign(Error('Simulated write failure'),{code});
      // Exercise partial writes both within and across iovec boundaries.
      return writev.call(this,[Buffer.concat(parts).subarray(0,1500)],position);
    };
    if (code === 'EIO') proto.datasync = async () => { throw Object.assign(Error('Simulated sync failure'),{code}); };
    try {
      if (code === 'SHORT') await db.append(second);
      else await assert.rejects(db.append(second),code === 'ZERO' ? /Short/ : {code});
    } finally { proto.writev = writev; proto.datasync = datasync; }
    assert.ok(calls > 0);
    if (code !== 'SHORT') await assert.rejects(db.append(second),{status:503});
    db.close(); db = await openPackStore(root);
    assert.ok(await db.verify(first.files[0].hash));
    const committed = code === 'SHORT';
    assert.equal(db.stats().used,committed ? 4936 : 1234);
    assert.equal(db.pendingGroups(8).length,committed ? 2 : 1);
    const before = (await stat(path)).size;
    assert.equal((await db.append(second)).growth,committed ? 0 : 3702);
    if (before > 1234) assert.equal((await stat(path)).size,before);
    for (const {hash} of [...first.files,...second.files]) assert.ok(await db.verify(hash));
  } finally { db?.close(); await rm(root,{recursive:true,force:true}); }
}
console.log('Short/zero write, ENOSPC, EDQUOT, failed data sync and active-tail recovery passed');
