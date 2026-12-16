// Run as the service user while the gateway is stopped. Never print account
// identifiers, tokens, names or digests. The worker gets a private socket.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { request } from 'node:http';
import { buffer } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';

const check = (condition,stage)=>{ if (!condition) throw Error(stage); };
const [server,libraries] = process.argv.slice(2);
async function verify(dir,id) {
  const tmp=await mkdtemp(join(tmpdir(),'mochi-verify-'));
  const token=randomBytes(32).toString('hex'),socketPath=join(tmp,'s');
  let worker,db;
  try {
    const start=performance.now();
    worker=fork(join(resolve(server),'server-entry.js'),[],{silent:true,execArgv:['--max-old-space-size=128'],env:{
      PATH:'/usr/bin:/bin',MOCHIMONO_DATA:dir,MOCHIMONO_TOKEN:token,MOCHIMONO_LIBRARY_ID:id,
      MOCHIMONO_LIBRARY_SOCKET:socketPath,MOCHIMONO_SCRUB_DAYS:'0',MOCHIMONO_THUMB_FFMPEG:''}});
    worker.stdout.resume(); worker.stderr.resume();
    const ready = once(worker,'message',{signal:AbortSignal.timeout(120000)});
    const exited = once(worker,'exit');
    check((await Promise.race([ready,exited]))[0]==='ready','worker startup');
    const startupMs=Math.round(performance.now()-start);
    async function get(path,status=200,headers={}) {
      const req=request({socketPath,path,agent:false,headers:{authorization:`Bearer ${token}`,...headers},signal:AbortSignal.timeout(60000)});
      const response=once(req,'response'); req.end(); const [res]=await response;
      check(res.statusCode===status,'worker response');
      return buffer(res);
    }
    await get('/api/health',401,{authorization:'Bearer invalid'});
    check(JSON.parse(await get('/api/health')).ok,'authenticated health');
    db=new DatabaseSync(join(dir,'catalog.sqlite'),{readOnly:true});
    let stats;
    for (let attempt=0;attempt<120;attempt++) {
      stats=JSON.parse(await get('/api/stats'));
      if (stats.storedMediaBytes!=null) break;
      await sleep(500);
    }
    check(stats.storedMediaBytes!=null,'usage startup');
    const total=db.prepare("SELECT coalesce(sum(size),0) n FROM objects WHERE state='active'").get().n;
    check(stats.originalBytes===total,'original usage');
    const rows=db.prepare(`SELECT hash,size FROM objects WHERE state='active' AND size BETWEEN 4096 AND 1048576 LIMIT 4`).all();
    const large=db.prepare(`SELECT hash,size FROM objects WHERE state='active' AND size>1048576 ORDER BY size LIMIT 1`).get();
    if (large) rows.push(large);
    for (const {hash,size} of rows) {
      const path=`/api/objects/${hash}`;
      const part=await get(path,206,{range:'bytes=3-4095'});
      check(part.length===4093,'range size');
      if (size<=16*1048576) {
        const body=await get(path);
        check(body.length===size && part.equals(body.subarray(3,4096)) && createHash('sha256').update(body).digest('hex')===hash,'download verification');
      }
    }
    console.log(JSON.stringify({startupMs,verified:rows.length,originalBytes:total,accounting:true}));
  } finally {
    db?.close();
    if (worker?.connected) { const exit=once(worker,'exit'); worker.disconnect(); await exit; }
    await rm(tmp,{recursive:true,force:true});
  }
}
async function main() {
  check(!process.getuid || process.getuid()!==0,'run as service user');
  check(await readFile(join(libraries,'.format'),'utf8')==='pack5','format');
  for (const e of await readdir(libraries,{withFileTypes:true})) if (e.isDirectory()) await verify(join(resolve(libraries),e.name),e.name);
}
main().catch(error=>{ console.error('Worker validation failed:',error.code || (error.message.includes('/')?'unexpected failure':error.message)); process.exitCode=1; });
