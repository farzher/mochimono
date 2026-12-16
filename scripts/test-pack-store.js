import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, appendFile, truncate, stat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { openPackStore } from '../lib/pack-store.js';

function group(...names) {
  const files = names.map(name => {
    const data = Buffer.from(name.repeat(700));
    return {data,hash:createHash('sha256').update(data).digest('hex')};
  });
  const sources = files.map(({data,hash},i)=>({hash,size:data.length,path:names[i],filename:names[i],mime:'image/jpeg'}));
  return {importId:7,sources,files};
}
const a = group('one','two'), b = group('three','four');
const total = g => g.files.reduce((sum,file)=>sum+file.data.length,0);
const verify = async (db,g) => {
  for (const {data,hash} of g.files) {
    assert.deepEqual(await buffer(await db.read(hash)),data);
    assert.deepEqual(await buffer(await db.read(hash,17,98)),data.subarray(17,98));
    await assert.rejects(db.read(hash,0,data.length+1),{status:416});
  }
};
if (process.argv[2] === 'child') {
  const db = await openPackStore(process.argv[3],{segmentBytes:8000,fault(stage) {
    if (stage === process.argv[4]) process.kill(process.pid,'SIGKILL');
  }});
  await db.append(b);
  throw Error('Missed fault');
}
for (const stage of ['write','data','directory','receipt','commit','tail','invalid']) {
  const root = await mkdtemp(join(tmpdir(),'pack-test-'));
  let db;
  try {
    db = await openPackStore(root,{create:true});
    const first = await db.append(a);
    const path = join(root, `${db.stats().active}.pack`);
    if (stage === 'invalid') {
      await assert.rejects(db.append(b,{quota:total(a)+1}),{status:413});
      await assert.rejects(db.append({...b,files:[]}),{status:409});
      await assert.rejects(db.append({...b,files:[b.files[0],b.files[0]]}),{status:400});
      const bad = group('bad');
      bad.files[0].data[0] ^= 1;
      await assert.rejects(db.append(bad),{status:422});
      assert.equal((await stat(path)).size,total(a));
      const jobs = await Promise.allSettled([db.append(b),db.append(b)]);
      assert.equal(jobs[0].status,'fulfilled');
      assert.equal(jobs[1].reason.status,503);
      assert.equal((await db.append(b)).growth,0);
      const duplicate = {...a.sources[0],path:'elsewhere'};
      await db.append({...a,sources:[duplicate],files:[]});
      assert.equal(db.stats().used,total(a)+total(b));
      await verify(db,a); await verify(db,b);
      assert.throws(()=>db.applied(99),{status:409});
      for (const expected of [a.sources,b.sources,b.sources,[duplicate]]) {
        const row = db.next();
        assert.deepEqual(row.sources,expected);
        db.applied(row.seq);
      }
      assert.equal(db.stats().pending,0);
      db.close(); db = null;
      await truncate(path,total(a)-1);
      await assert.rejects(openPackStore(root),{status:503});
      continue;
    }
    db.close(); db = null;
    if (stage === 'tail') await appendFile(path,'uncommitted');
    else {
      const child = spawnSync(process.execPath,[process.argv[1],'child',root,stage],{timeout:10000});
      assert.equal(child.signal,'SIGKILL',child.stderr.toString());
      assert.equal(child.error,undefined);
    }
    for (let i=0;i<2;i++) {
      db = await openPackStore(root);
      await verify(db,a);
      assert.deepEqual(db.next(),{seq:first.seq,importId:7,sources:a.sources});
      assert.equal(db.stats().used,total(a)+(stage === 'commit' ? total(b) : 0));
      if (stage === 'commit') await verify(db,b);
      else assert.equal((await db.locate(b.files.map(f=>f.hash))).size,0);
      db.close(); db = null;
    }
    db = await openPackStore(root);
    db.applied(first.seq);
    const retry = await db.append(b);
    assert.equal(retry.growth,stage === 'commit' ? 0 : total(b));
    assert.deepEqual(db.next().sources,b.sources);
    await verify(db,a); await verify(db,b);
    if (stage === 'tail') assert.equal((await readFile(path)).subarray(total(a)).toString(),'uncommitted');
    assert.ok((await readdir(root)).filter(name=>name.endsWith('.pack')).length >= 2);
  } finally { db?.close(); await rm(root,{recursive:true,force:true}); }
}
console.log('Pack crash, retry, rollover, quota, source replay and range tests passed');
