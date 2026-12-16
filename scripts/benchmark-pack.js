import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { openPackStore } from '../lib/pack-store.js';
import { openCatalog } from '../lib/db.js';
import { packProjector } from '../lib/pack-catalog.js';

const disk = async () => Number((await readFile('/proc/self/io','utf8')).match(/^write_bytes: (\d+)/m)[1]);
const digest = data => createHash('sha256').update(data).digest('hex');
const root = await mkdtemp(join(tmpdir(),'mochi-pack-'));
let store;
try {
  store = await openPackStore(root,{create:true});
  for (const [kb,count,groups] of [[34,192,96],[6,512,80],[64,128,64],[1024,8,32]]) {
    const pool = randomBytes(kb*1024*count);
    const waits = [], lag = monitorEventLoopDelay({resolution:10});
    const diskStart = await disk(), cpu = process.cpuUsage(), start = performance.now();
    lag.enable();
    let bytes = 0, sample;
    for (let g=0;g<groups;g++) {
      const sources = [], files = [];
      for (let i=0;i<count;i++) {
        const data = pool.subarray(i*kb*1024,(i+1)*kb*1024);
        data.writeUInt32LE(g);
        const hash = digest(data), filename = `photo-${kb}-${g}-${i}.jpg`;
        sources.push({hash,size:data.length,path:`photos/${filename}`,filename,mime:'image/jpeg'});
        files.push({hash,data});
      }
      const t = performance.now();
      const {growth} = await store.append({importId:1,sources,files});
      if (growth !== pool.length) throw Error('Incorrect growth');
      waits.push(performance.now()-t);
      bytes += growth;
      sample = files[0];
    }
    const ms = performance.now()-start, used = process.cpuUsage(cpu), written = await disk()-diskStart;
    lag.disable();
    const {pending} = store.stats();
    waits.sort((a,b)=>a-b);
    const restart = performance.now();
    store.close();
    store = await openPackStore(root);
    const reopenMs = performance.now()-restart;
    const hash = createHash('sha256');
    for await (const chunk of await store.read(sample.hash)) hash.update(chunk);
    if (hash.digest('hex') !== sample.hash) throw Error('Bad sample');
    console.log(JSON.stringify({kb,files:count*groups,groups,ms:Math.round(ms),MiBs:+(bytes/1048576*1000/ms).toFixed(2),
      fps:Math.round(count*groups*1000/ms),appendMs:[.5,.95,.99,1].map(p=>+waits[Math.ceil(p*groups)-1].toFixed(1)),
      maxLagMs:Math.round(lag.max/1e6),cpuMs:Math.round((used.user+used.system)/1000),amp:+(written/bytes).toFixed(2),
      rssMiB:Math.round(process.memoryUsage().rss/1048576),pending,reopenMs:Math.round(reopenMs)}));
  }
  const db = openCatalog(join(root,'catalog.sqlite'));
  try {
    db.exec(`CREATE TABLE protection_trash(object_hash TEXT PRIMARY KEY);
      CREATE TABLE source_deletions(object_hash TEXT PRIMARY KEY);
      INSERT INTO imports VALUES(1,'test','2026-01-01')`);
    const project = packProjector(store,db);
    const before = await disk(), start = performance.now();
    let windows = 0;
    while (project()) windows++;
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    store.close(); store = null;
    const ms = Math.round(performance.now()-start);
    console.log(JSON.stringify({windows,projectionMs:ms,writeMiB:Math.round((await disk()-before)/1048576),
      sources:db.prepare('SELECT count(*) n FROM sources').get().n}));
  } finally { db.close(); }
} finally { store?.close(); await rm(root,{recursive:true,force:true}); }
