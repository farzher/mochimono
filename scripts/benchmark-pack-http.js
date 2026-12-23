// Exercises the built protocol components, not the production router or scanner.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, request, Agent } from 'node:http';
import { once } from 'node:events';
import { buffer } from 'node:stream/consumers';
import { preparePack } from '../dist/agent/lib/pack-agent.js';
import { openPackStore } from '../dist/server/lib/pack-store.js';
import { packHandler } from '../dist/server/lib/pack-http.js';
import { packProjector } from '../dist/server/lib/pack-catalog.js';
import { probeRoute, commitRoute, frameHeader } from '../dist/agent/lib/pack-wire.js';

const root = await mkdtemp(join(tmpdir(),'mochi-http-'));
const token = randomBytes(32).toString('hex'), socketPath = join(root,'worker.sock');
const agent = new Agent({keepAlive:true,maxSockets:2});
let store, db, http;
try {
  Object.assign(process.env,{MOCHIMONO_DATA:root,MOCHIMONO_LIBRARY_ID:'test',MOCHIMONO_TOKEN:token});
  const context = await import('../dist/server/lib/server-context.js');
  db = context.db;
  db.exec(`CREATE TABLE protection_trash(object_id INTEGER PRIMARY KEY);
    CREATE TABLE source_deletions(object_id INTEGER PRIMARY KEY);
    INSERT INTO imports VALUES(1,'test',1767225600000)`);
  store = await openPackStore(root,{create:true});
  const handle = packHandler(store,({importId},commit)=>{
    if (importId !== 1) throw Object.assign(Error('Invalid import'),{status:400});
    return commit({quota:1024**3});
  });
  http = createServer(async (req,res)=>{
    try {
      if (!context.requireAuth(req,res)) return;
      if (!await handle(req,res)) res.writeHead(404).end();
    } catch { res.writeHead(500).end(); }
  });
  http.listen(socketPath);
  await once(http,'listening');
  const send = (path,method,body,signal,credential=token) => new Promise((resolve,reject)=>{
    const req = request({socketPath,path,method,signal,agent,headers:{authorization:`Bearer ${credential}`,
      'content-length':body.length}},res=>{
      buffer(res).then(data=>res.statusCode === 200 ? resolve(data) : reject(Object.assign(Error('HTTP error'),{status:res.statusCode})),reject);
    });
    req.on('error',reject);
    req.end(body);
  });
  await assert.rejects(send(probeRoute,'POST',Buffer.alloc(32),undefined,'wrong'),{status:401});
  await assert.rejects(send(probeRoute,'POST',Buffer.alloc(31)),{status:400});
  for (const bad of [Buffer.from([1]),Buffer.alloc(4,255),Buffer.from([0,0,0,1,123])]) {
    await assert.rejects(send(commitRoute,'PUT',bad),{status:400});
  }
  const n=192, groups=32, size=34*1024;
  const pool = randomBytes(n*size), waits=[];
  let wire=0, logical=0, sample, last;
  const digest = data => createHash('sha256').update(data).digest('hex');
  const prepare = async g => {
    const sources = [];
    for (let i=0;i<n;i++) {
      const data = pool.subarray(i*size,(i+1)*size);
      data.writeUInt32LE(g);
      const filename=`photo-${g}-${i}.jpg`;
      sources.push({hash:digest(data),path:`test/${filename}`,filename,size,mime:'image/jpeg'});
    }
    last = sources;
    sample ??= {hash:sources[0].hash,data:Buffer.from(pool.subarray(0,size))};
    return preparePack(1,sources,send,(i,dst)=>pool.copy(dst,0,i*size,(i+1)*size));
  };
  const start = performance.now();
  let next = prepare(0);
  for (let i=0;i<groups;i++) {
    const commit = await next, t = performance.now();
    const response = commit();
    if (i+1 < groups) next = prepare(i+1);
    const ack = await response;
    assert.equal(ack.seq,BigInt(i+1));
    waits.push(performance.now()-t);
    wire += ack.wire;
    logical += ack.sent;
  }
  const ms=performance.now()-start;
  assert.equal(logical,n*groups*size);
  assert.deepEqual(await buffer(await store.read(sample.hash)),sample.data);
  const duplicate = await preparePack(1,last,send,()=>assert.fail('Already stored'));
  assert.equal((await duplicate()).sent,0);
  const header = frameHeader(1,[last[0]]);
  await assert.rejects(send(commitRoute,'PUT',Buffer.concat([header,Buffer.alloc(3)])),{status:400});
  await assert.rejects(send(commitRoute,'PUT',Buffer.concat([header,Buffer.alloc(size+2)])),{status:422});
  assert.equal(store.stats().used,logical);
  waits.sort((a,b)=>a-b);
  console.log(JSON.stringify({files:n*groups,ms:Math.round(ms),fps:Math.round(n*groups*1000/ms),
    MiBs:+(logical/1048576*1000/ms).toFixed(2),wireBodyMiBs:+(wire/1048576*1000/ms).toFixed(2),
    commitMs:[.5,.95,1].map(p=>Math.round(waits[Math.ceil(p*groups)-1]))}));
  const project = packProjector(store,db), t=performance.now();
  while (project()) {}
  assert.equal(db.prepare('SELECT count(*) n FROM sources').get().n,n*groups);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  store.close(); store = null;
  console.log(JSON.stringify({projectionMs:Math.round(performance.now()-t)}));
} finally {
  agent.destroy();
  if (http?.listening) await new Promise(resolve=>http.close(resolve));
  store?.close(); db?.close();
  await rm(root,{recursive:true,force:true});
}
