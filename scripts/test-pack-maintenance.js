import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buffer } from 'node:stream/consumers';
import { openPackStore } from '../lib/pack-store.js';

if (process.argv[2] === 'child') {
  const store = await openPackStore(process.argv[3],{fault(stage) {
    if (stage === process.argv[4]) process.kill(process.pid,'SIGKILL');
  }});
  await store.compact(store.stats().active);
  throw Error('Missed fault');
}
const files = [128,32,0,19].map(kb=>{
  const data = randomBytes(kb*1024);
  return {hash:createHash('sha256').update(data).digest('hex'),data};
});
const sources = files.map(({hash,data},i)=>({hash,size:data.length,path:`p${i}`,filename:`p${i}`,mime:'image/jpeg'}));
const live = files.slice(1);
for (const stage of ['copy','switch','retire','unlink','repair']) {
  const root = await mkdtemp(join(tmpdir(),'pack-rewrite-'));
  let store;
  try {
    store = await openPackStore(root,{create:true});
    const {seq} = await store.append({files,sources,importId:1});
    assert.throws(()=>store.purge(files[0].hash),{status:503});
    // Simulate completed projection. Catalog behavior tested independently.
    store.applied(seq);
    const id = store.purge(files[0].hash);
    assert.equal(store.purge(files[0].hash),null);
    const path = join(root,`${id}.pack`);
    if (stage === 'repair') {
      const old = await store.read(files[3].hash);
      const file = await open(path,'r+');
      const bad = Buffer.from([files[1].data[0]^255]);
      await file.write(bad,0,1,files[0].data.length);
      await file.sync(); await file.close();
      assert.equal(await store.verify(files[1].hash),false);
      await assert.rejects(store.compact(id),/checksum/);
      store.close(); store = await openPackStore(root);
      await store.compact(id,files[1]);
      assert.deepEqual(await buffer(old),files[3].data);
    } else {
      store.close(); store = null;
      const child = spawnSync(process.execPath,[process.argv[1],'child',root,stage],{timeout:10000});
      assert.equal(child.signal,'SIGKILL',child.stderr.toString());
      assert.equal(child.error,undefined);
      store = await openPackStore(root);
      await store.collect();
      if (['copy','switch'].includes(stage)) await store.compact(id);
    }
    await assert.rejects(stat(path),{code:'ENOENT'});
    for (let i=0;i<2;i++) {
      store.close(); store = await openPackStore(root);
      await store.collect();
      for (const {hash,data} of live) {
        assert.equal(await store.verify(hash),true);
        assert.deepEqual(await buffer(await store.read(hash)),data);
      }
      await assert.rejects(store.read(files[0].hash),{status:404});
      assert.equal(store.stats().used,51*1024);
    }
    assert.equal((await store.append({files:[],sources:sources.slice(1),importId:1})).growth,0);
  } finally { store?.close(); await rm(root,{recursive:true,force:true}); }
}
console.log('Compaction SIGKILL, repair, purge, zero-length original and pinned reader tests passed');
