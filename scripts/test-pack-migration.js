import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm, writeFile, readFile, stat } from 'node:fs/promises';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalog, sourceUpsert } from '../lib/db.js';

const root = await mkdtemp(join(tmpdir(),'mochi-migrate-'));
const src=join(root,'libraries'), stage=join(root,'stage'), dest=join(root,'new');
const dir=join(src,'fixture'), output=join(dest,'fixture');
const socketPath=join(root,'s'), token=randomUUID();
const run=(name,...args)=>execFileSync(process.execPath,[fileURLToPath(new URL(name,import.meta.url)),...args],{stdio:'pipe'});
const stageAll=()=>run('migrate-packs.js','stage',src,stage);
const finish=target=>run('finalize-packs.js','--offline',src,stage,target);
const fixture=[];
let child;
try {
  await mkdir(dir,{recursive:true});
  const catalog=openCatalog(join(dir,'catalog.sqlite'),'test');
  catalog.exec(`INSERT INTO imports VALUES(1,'fixture',1767225600000)`);
  const ledger=new DatabaseSync(join(dir,'media-usage.sqlite'));
  ledger.exec(`CREATE TABLE files(path TEXT PRIMARY KEY,kind TEXT,size INTEGER) WITHOUT ROWID;
    CREATE TABLE initialized(id INTEGER PRIMARY KEY); INSERT INTO initialized VALUES(1);
    CREATE TABLE interrupted(path TEXT PRIMARY KEY); CREATE TABLE totals(kind TEXT PRIMARY KEY,bytes INTEGER);
    INSERT INTO totals VALUES('originalBytes',0);
    CREATE TRIGGER media_removed AFTER DELETE ON files BEGIN UPDATE totals SET bytes=bytes-OLD.size WHERE kind=OLD.kind; END;`);
  let total=0;
  for (const n of [0,64,1000,1048576,1048577]) {
    const data=randomBytes(n),hash=createHash('sha256').update(data).digest('hex');
    const key=`objects/${hash.slice(0,2)}/${hash}`;
    await mkdir(join(dir,'objects',hash.slice(0,2)),{recursive:true});
    await writeFile(join(dir,key),data);
    const { lastInsertRowid } = catalog.prepare("INSERT INTO objects(digest,size,mime,state,created_at) VALUES(unhex(?),?,'image/jpeg','active',1767225600000)").run(hash,n);
    sourceUpsert(catalog).run(lastInsertRowid,1,String(n),String(n),null,Date.now());
    ledger.prepare("INSERT INTO files VALUES(?,'originalBytes',?)").run(key,n);
    fixture.push({hash,key,data}); total+=n;
  }
  ledger.prepare('UPDATE totals SET bytes=?').run(total);
  ledger.close(); catalog.close();
  stageAll(); stageAll();
  await writeFile(join(dir,fixture[1].key),Buffer.alloc(65));
  assert.throws(()=>finish(join(root,'bad')));
  await writeFile(join(dir,fixture[1].key),fixture[1].data);
  finish(dest);
  assert.throws(()=>finish(dest));
  for (const {key,data} of fixture) assert.ok((await readFile(join(dir,key))).equals(data));
  assert.notEqual((await stat(join(dir,'catalog.sqlite'))).ino,(await stat(join(output,'catalog.sqlite'))).ino);
  child=fork(new URL('../server.js',import.meta.url),[],{env:{...process.env,MOCHIMONO_DATA:output,
    MOCHIMONO_TOKEN:token,MOCHIMONO_LIBRARY_ID:'test',MOCHIMONO_LIBRARY_SOCKET:socketPath,
    MOCHIMONO_THUMB_FFMPEG:'',MOCHIMONO_SCRUB_DAYS:'0'}});
  await once(child,'message',{signal:AbortSignal.timeout(30000)});
  async function call(path) {
    const req=request({socketPath,path,headers:{authorization:`Bearer ${token}`},agent:false});
    const response=once(req,'response'); req.end(); const [res]=await response;
    assert.equal(res.statusCode,200);
    const chunks=[];
    for await (const c of res) chunks.push(c);
    return Buffer.concat(chunks);
  }
  for (const {hash,data} of fixture) assert.ok((await call(`/api/objects/${hash}`)).equals(data));
  await call('/api/stats');
  await new Promise(r=>setTimeout(r,1000));
  assert.equal(JSON.parse(await call('/api/stats')).originalBytes,total);
  console.log('Verified resumed migration, mismatch rejection, preserved copies, worker readback and quota');
} finally {
  if (child?.connected) { const exit=once(child,'exit'); child.disconnect(); await exit; }
  await rm(root,{recursive:true,force:true});
}
