// Offline ONLY. Builds a new generation in a fresh sibling directory. Never
// replaces or removes the source. A partial destination is not activatable.
import { DatabaseSync } from 'node:sqlite';
import { openFormatted } from '../lib/sqlite-format.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { syncDirectory } from '../lib/durable-file.js';
import { packLimits } from '../lib/pack-wire.js';

const [mode,source,staged,destination] = process.argv.slice(2);
const requireSafe = (ok,why)=>{ if (!ok) throw Error(why); };
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hashName = /^[a-f0-9]{64}$/;
const isFile = async path=>requireSafe((await lstat(path)).isFile(),'Unexpected non-file');
async function copy(from,to) {
  await isFile(from);
  await copyFile(from,to,constants.COPYFILE_EXCL);
  const file = await open(to,'r');
  try { await file.sync(); } finally { await file.close(); }
}
async function parallel(items,work,width=16) {
  let i=0;
  const jobs = Array.from({length:Math.min(width,items.length)},async()=>{
    while (i<items.length) await work(items[i++]);
  });
  const results=await Promise.allSettled(jobs);
  for (const r of results) if (r.status==='rejected') throw r.reason;
}
// Immutable derivatives and streamed objects are installed by rename, never
// edited in place. Keep independent directory entries, not symlinks. No DB is
// hard-linked. Retain the complete previous generation for rollback.
async function media(from,to) {
  await mkdir(to,{mode:0o700});
  const entries = await readdir(from,{withFileTypes:true});
  for (const e of entries) if (e.isDirectory()) await media(join(from,e.name),join(to,e.name));
  await parallel(entries.filter(e=>!e.isDirectory()),async e=>{
    requireSafe(e.isFile(),'Unexpected media entry');
    await link(join(from,e.name),join(to,e.name));
  });
  await syncDirectory(to);
}
async function metadata(src,dest,top=true) {
  await mkdir(dest,{mode:0o700});
  for (const e of await readdir(src,{withFileTypes:true})) {
    if (top && ['objects','tmp'].includes(e.name)) continue;
    if (e.name.endsWith('.sqlite-shm')) continue;
    const from=join(src,e.name),to=join(dest,e.name);
    if (e.isDirectory()) {
      if ((top && e.name==='thumbs') || (!top && e.name==='objects')) await media(from,to);
      else await metadata(from,to,false);
    } else await copy(from,to);
  }
  await syncDirectory(dest);
}
async function verifyPacks(root,db) {
  const extent = db.prepare('SELECT hash,pos,size FROM locations WHERE segment=? ORDER BY pos');
  let count=0,bytes=0;
  for (const {id,end} of db.prepare('SELECT * FROM segments').iterate()) {
    requireSafe(uuid.test(id),'Bad segment identifier');
    const file=await open(join(root,`${id}.pack`),'r');
    try {
      requireSafe((await file.stat()).size>=end,'Short segment');
      let previous=0;
      const buf=Buffer.alloc(packLimits.file);
      for (const {hash,pos,size} of extent.iterate(id)) {
        requireSafe(pos>=previous && size>=0 && size<=buf.length && pos+size<=end,'Invalid segment bounds');
        for (let at=0;at<size;) {
          const {bytesRead}=await file.read(buf,at,size-at,pos+at);
          requireSafe(bytesRead,'Short read'); at+=bytesRead;
        }
        requireSafe(createHash('sha256').update(buf.subarray(0,size)).digest().equals(hash),'Packed digest mismatch');
        count++; bytes+=size; previous=pos+size;
      }
    } finally { await file.close(); }
  }
  requireSafe(db.prepare('SELECT count(*) n FROM locations').get().n===count,'Dangling locations');
  return {count,bytes};
}
async function finalize(src,stage,dest) {
  await metadata(src,dest);
  const root=join(dest,'packs'), stagedRoot=join(stage,'packs');
  await mkdir(root,{mode:0o700});
  for (const file of await readdir(stagedRoot)) {
    if (file.endsWith('.pack')) {
      requireSafe(uuid.test(file.slice(0,-5)),'Invalid staged filename');
      await copy(join(stagedRoot,file),join(root,file));
    } else if (file==='receipts.sqlite' || file==='receipts.sqlite-wal') await copy(join(stagedRoot,file),join(root,file));
  }
  await syncDirectory(root);
  const receiptPath=join(root,'receipts.sqlite'),catalogPath=join(dest,'catalog.sqlite'),ledgerPath=join(dest,'media-usage.sqlite');
  for (const p of [receiptPath,catalogPath,ledgerPath]) await isFile(p);
  const receipts=new DatabaseSync(receiptPath);
  let inventory, generation, sequence;
  try {
    const state=receipts.prepare('SELECT * FROM state').get();
    requireSafe(state.version===5 && !state.pending && !receipts.prepare('SELECT 1 FROM queue LIMIT 1').get(),'Unfinished staging');
    generation=state.generation;
    sequence=receipts.prepare("SELECT seq FROM sqlite_sequence WHERE name='queue'").get()?.seq ?? 0;
    inventory=await verifyPacks(root,receipts);
    requireSafe(inventory.bytes===state.used,'Receipt totals mismatch');
    requireSafe(receipts.prepare('PRAGMA quick_check').get().quick_check==='ok','Receipt DB check failed');
    receipts.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { receipts.close(); }
  console.log(JSON.stringify({verifiedPacked:inventory.count,bytes:inventory.bytes}));
  const db=openFormatted(catalogPath, 201, false);
  try {
    db.prepare('ATTACH ? AS ledger').run(ledgerPath);
    db.prepare('ATTACH ? AS receipts').run(receiptPath);
    db.exec(`PRAGMA synchronous=FULL; PRAGMA ledger.synchronous=FULL; PRAGMA cache_size=-32768;
      PRAGMA temp_store=MEMORY; CREATE TEMP TABLE verified(hash TEXT PRIMARY KEY,size INTEGER,packed INTEGER) WITHOUT ROWID;
      INSERT INTO verified SELECT lower(hex(hash)),size,1 FROM receipts.locations;`);
    requireSafe(!db.prepare('SELECT 1 FROM ledger.interrupted LIMIT 1').get(),'Interrupted loose inventory');
    const large=db.prepare('INSERT INTO verified VALUES(?,?,0)');
    const lookup=db.prepare('SELECT size FROM verified WHERE hash=?');
    let count=0,bytes=0,loose=0;
    const sourceObjects=join(src,'objects'),objects=join(dest,'objects');
    await mkdir(objects,{mode:0o700});
    for (const bucket of (await readdir(sourceObjects)).sort()) {
      const parent=join(sourceObjects,bucket),out=join(objects,bucket);
      requireSafe(/^[a-f0-9]{2}$/.test(bucket) && (await lstat(parent)).isDirectory(),'Unexpected bucket');
      await mkdir(out,{mode:0o700});
      const streamed=[];
      await parallel(await readdir(parent),async hash=>{
        requireSafe(hashName.test(hash) && hash.startsWith(bucket),'Unexpected object');
        const path=join(parent,hash), info=await lstat(path);
        requireSafe(info.isFile(),'Invalid original');
        const row=lookup.get(hash);
        if (info.size<=packLimits.file) requireSafe(row?.size===info.size,'Stale packed inventory');
        else { requireSafe(!row,'Conflicting extent'); streamed.push({hash,path,size:info.size}); }
        count++; bytes+=info.size;
      });
      await parallel(streamed,async ({hash,path,size})=>{
        const sha=createHash('sha256');
        for await (const chunk of createReadStream(path,{highWaterMark:512*1024})) sha.update(chunk);
        requireSafe(sha.digest('hex')===hash,'Streamed digest mismatch');
        const target=join(out,hash);
        await link(path,target);
        const a=await stat(path),b=await stat(target);
        requireSafe(a.ino===b.ino && a.dev===b.dev && b.size===size,'Streamed inode mismatch');
        large.run(hash,size); loose+=size;
      },2);
      await syncDirectory(out);
    }
    await syncDirectory(objects);
    requireSafe(bytes===inventory.bytes+loose && count===db.prepare('SELECT count(*) n FROM verified').get().n,'Object count or usage mismatch');
    const before=db.prepare("SELECT bytes FROM ledger.totals WHERE kind='originalBytes'").get().bytes;
    requireSafe(before===bytes,'Loose quota mismatch');
    requireSafe(!db.prepare(`SELECT 1 FROM objects o LEFT JOIN verified v USING(hash)
      WHERE o.state='active' AND (v.hash IS NULL OR v.size!=o.size) LIMIT 1`).get(),'Missing active original');
    requireSafe(!db.prepare(`SELECT 1 FROM verified v LEFT JOIN ledger.files f ON f.path='objects/'||substr(v.hash,1,2)||'/'||v.hash
      WHERE f.size IS NULL OR f.size!=v.size OR f.kind!='originalBytes' LIMIT 1`).get(),'Object ledger inconsistent');
    requireSafe(db.prepare("SELECT count(*) n FROM ledger.files WHERE kind='originalBytes'").get().n===count,'Unexpected original ledger entries');
    db.exec(`BEGIN IMMEDIATE;
      CREATE INDEX IF NOT EXISTS pack_inactive ON objects(digest) WHERE state='deleted';
      CREATE TABLE pack_projection(id INTEGER PRIMARY KEY CHECK(id=1),generation TEXT NOT NULL,seq INTEGER NOT NULL) STRICT;
      DELETE FROM ledger.files WHERE kind='originalBytes' AND path IN
        (SELECT 'objects/'||substr(hash,1,2)||'/'||hash FROM verified WHERE packed=1);`);
    db.prepare('INSERT INTO pack_projection VALUES(1,?,?)').run(generation,sequence);
    requireSafe(db.prepare("SELECT bytes FROM ledger.totals WHERE kind='originalBytes'").get().bytes===loose,'Combined quota mismatch');
    db.exec('COMMIT');
    for (const schema of ['main','ledger']) {
      requireSafe(Object.values(db.prepare(`PRAGMA ${schema}.quick_check`).get())[0]==='ok','Database verification failed');
      requireSafe(!db.prepare(`PRAGMA ${schema}.wal_checkpoint(TRUNCATE)`).get().busy,'Checkpoint busy');
    }
    console.log(JSON.stringify({verifiedOriginals:count,bytes,loose,quotaMatched:true}));
  } finally { db.close(); }
  await syncDirectory(root); await syncDirectory(dest);
}
async function main() {
  requireSafe(mode==='--offline' && destination,'Expected --offline <libraries> <staged> <fresh-output>');
  const [src,stage,out]=[source,staged,destination].map(p=>resolve(p));
  requireSafe(new Set([src,stage,out]).size===3 && dirname(src)===dirname(stage) && dirname(out)===dirname(src),'Expected distinct siblings');
  if (src.startsWith('/var/lib/mochimono/')) requireSafe(execFileSync('systemctl',['show','mochimono.service','-p','ActiveState','--value'],{encoding:'utf8'}).trim()==='inactive','Stop service first');
  requireSafe(await readFile(join(stage,'.migration'),'utf8')==='pack5-stage','Not a migration stage');
  await mkdir(out,{mode:0o700});
  for (const e of await readdir(src,{withFileTypes:true})) {
    requireSafe(e.isDirectory(),'Invalid library directory');
    await finalize(join(src,e.name),join(stage,e.name),join(out,e.name));
  }
  const marker=await open(join(out,'.format'),'wx',0o600);
  try { await marker.writeFile('pack5'); await marker.sync(); } finally { await marker.close(); }
  await syncDirectory(out); await syncDirectory(dirname(out));
  console.log('Verified generation ready; not activated');
}
main().catch(error=>{ console.error('Finalization halted:',error.code ?? (error.message.includes('/')?'unexpected failure':error.message)); process.exitCode=1; });
