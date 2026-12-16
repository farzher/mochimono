// Built Linux Agent -> local TCP bridge -> real authenticated library worker.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = await mkdtemp(join(tmpdir(),'mochi-release-'));
const data = join(root,'server'), socketPath = join(root,'s'), token = randomUUID();
const server = new URL('../dist/server/server.js',import.meta.url);
const files = new Map(), sockets = new Set();
const proxy = createServer(c=>{
  const w=connect(socketPath);
  sockets.add(c);
  c.on('close',()=>{ sockets.delete(c); w.destroy(); });
  c.on('error',()=>w.destroy()); w.on('error',()=>c.destroy());
  c.pipe(w).pipe(c);
});
let child;
async function start() {
  child=fork(server,[],{env:{...process.env,MOCHIMONO_DATA:data,MOCHIMONO_LIBRARY_SOCKET:socketPath,
    MOCHIMONO_TOKEN:token,MOCHIMONO_LIBRARY_ID:'test',MOCHIMONO_LIBRARY_QUOTA:'500000000',
    MOCHIMONO_THUMB_FFMPEG:'',MOCHIMONO_SCRUB_DAYS:'0'}});
  await once(child,'message',{signal:AbortSignal.timeout(30000)});
}
async function stop() {
  for (const c of sockets) c.destroy();
  if (!child?.connected) return;
  const exit=once(child,'exit'); child.disconnect(); await exit;
}
try {
  await start();
  proxy.listen(0,'127.0.0.1'); await once(proxy,'listening');
  const url=`http://127.0.0.1:${proxy.address().port}`;
  Object.assign(process.env,{MOCHIMONO_CONFIG_DIR:join(root,'config'),MOCHIMONO_TOKEN:token,MOCHIMONO_URL:url});
  const path=join(root,'files'); await mkdir(path);
  const mixed = process.argv.includes('--mixed');
  const count = mixed ? 192 : 1024;
  let expected=0;
  for (let i=0;i<count;i++) {
    const body=randomBytes(mixed && i<4 ? [1048576,1048577,5*1048576,32*1048576][i] : 34816);
    await writeFile(join(path,`${i}.bin`),body);
    if (i===5) await writeFile(join(path,'duplicate.bin'),body);
    files.set(createHash('sha256').update(body).digest('hex'),body);
    expected+=body.length;
  }
  const {settings}=await import('../dist/agent/lib/agent-context.js');
  settings.folders=[{path,scope:'all'}];
  const {syncProtectedFolders}=await import('../dist/agent/lib/agent-sync.js');
  const t=performance.now();
  const result=await syncProtectedFolders(()=>{});
  const ms=performance.now()-t;
  assert.equal(result[0].uploadedBytes,expected);
  const client = async path=>fetch(url+path,{headers:{authorization:`Bearer ${token}`}});
  const check = async ([hash,body])=>{
    const response=await client(`/api/objects/${hash}`);
    assert.equal(response.status,200);
    assert.ok(body.equals(Buffer.from(await response.arrayBuffer())));
  };
  const before=performance.now();
  await check(files.entries().next().value);
  const readMs=performance.now()-before;
  // The immediate range/download is served from a durable receipt, not a
  // projection barrier. Restart must materialize pending mappings before ready.
  await stop();
  await start();
  for (const entry of files) await check(entry);
  const catalog=new DatabaseSync(join(data,'catalog.sqlite'),{readOnly:true});
  assert.equal(catalog.prepare('SELECT count(*) n FROM sources').get().n,count+1);
  catalog.close();
  await (await client('/api/stats')).json();
  for (let i=0;i<100;i++) {
    const stats=await (await client('/api/stats')).json();
    if (stats.storedMediaBytes != null) { assert.equal(stats.originalBytes,expected); break; }
    assert.ok(i<99); await new Promise(r=>setTimeout(r,50));
  }
  await stop();
  const receipts=new DatabaseSync(join(data,'packs','receipts.sqlite'),{readOnly:true});
  assert.equal(receipts.prepare('SELECT count(*) n FROM locations').get().n,count-(mixed?3:0));
  receipts.close();
  assert.ok((await readdir(join(data,'packs'))).some(n=>n.endsWith('.pack')));
  console.log(JSON.stringify({mixed,count,expected,ms:Math.round(ms),MiBs:+(expected/1048576*1000/ms).toFixed(2),firstReadMs:Math.round(readMs),verified:files.size}));
} finally {
  await stop(); proxy.close();
  await rm(root,{recursive:true,force:true});
}
