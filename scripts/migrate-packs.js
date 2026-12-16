// Two-phase migration. Stage is safe against a live source (never writes it).
// Finalization requires a stopped service and an unchanged inventory. No source
// cleanup, in-place conversion, or automatic activation. Private Linux roots only.
import { createHash } from 'node:crypto';
import { readdir, mkdir, open, stat, lstat, readFile, copyFile, link } from 'node:fs/promises';
import { createReadStream, constants } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openPackStore } from '../lib/pack-store.js';
import { packLimits } from '../lib/pack-wire.js';
import { syncDirectory } from '../lib/durable-file.js';

const [mode,input,output] = process.argv.slice(2);
const check = (ok,why) => { if (!ok) throw Error(why); };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const isHash = value => /^[a-f0-9]{64}$/.test(value);
async function dir(path) {
  try { await mkdir(path,{mode:0o700}); await syncDirectory(dirname(path)); return true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  check((await lstat(path)).isDirectory(),'Invalid directory');
  return false;
}
async function* originals(src) {
  const objects = join(src,'objects');
  for (const bucket of (await readdir(objects)).sort()) {
    const parent = join(objects,bucket);
    check(/^[a-f0-9]{2}$/.test(bucket) && (await lstat(parent)).isDirectory(),'Unexpected object bucket');
    const names = (await readdir(parent)).sort();
    for (let at=0;at<names.length;at+=64) {
      const rows = await Promise.all(names.slice(at,at+64).map(async hash=>{
        check(isHash(hash) && hash.startsWith(bucket),'Unexpected object name');
        const path = join(parent,hash), info = await lstat(path);
        check(info.isFile(),'Not a regular original');
        return {path,hash,size:info.size,bucket};
      }));
      yield* rows;
    }
  }
}
async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
function drain(store) {
  while (store.stats().pending) {
    const rows = store.pendingGroups(256);
    check(rows.length && rows.every(row=>!row.sources.length),'Not a migration queue');
    store.applied(rows.at(-1).seq,rows.length);
  }
}
async function stage(src,target) {
  const root = join(target,'packs');
  const store = await openPackStore(root,{create:await dir(root)});
  let group = [], bytes = 0, count = 0, logical = 0, large = 0, next = 2048;
  try {
    drain(store);
    async function flush() {
      if (!group.length) return;
      const present = await store.locate(group.map(row=>row.hash));
      const files = [];
      for (let i=0;i<group.length;i+=32) {
        const part = await Promise.all(group.slice(i,i+32).map(async ({path,hash,size})=>{
          if (present.has(hash)) {
            check(present.get(hash).size === size,'Changed source size');
            return;
          }
          const data = await readFile(path);
          check(data.length === size && digest(data) === hash,'Source digest mismatch');
          return {hash,data};
        }));
        files.push(...part.filter(Boolean));
      }
      if (files.length) await store.archive(files);
      count += group.length; logical += bytes;
      if (store.stats().hot >= 20000) drain(store);
      if (count >= next) { console.log(JSON.stringify({count,logical,large})); next+=2048; }
      group = []; bytes = 0;
    }
    for await (const row of originals(src)) {
      if (row.size > packLimits.file) { large++; continue; }
      if (bytes+row.size > packLimits.bytes || group.length === packLimits.files) await flush();
      group.push(row); bytes += row.size;
    }
    await flush(); drain(store);
    check(store.stats().used === logical,'Staged usage mismatch');
    console.log(JSON.stringify({staged:count,logical,large}));
  } finally { store.close(); }
}
async function main() {
  check(input && output && mode === 'stage','Expected stage <libraries> <private-staging>');
  const src = resolve(input), dest = resolve(output);
  check(dirname(src) === dirname(dest) && src !== dest && (await lstat(src)).isDirectory(),'Expected sibling directories');
  if (await dir(dest)) {
    const marker = await open(join(dest,'.migration'),'wx',0o600);
    try { await marker.writeFile('pack5-stage'); await marker.sync(); } finally { await marker.close(); }
    await syncDirectory(dest);
  }
  check(await readFile(join(dest,'.migration'),'utf8') === 'pack5-stage','Not a migration target');
  for (const entry of await readdir(src,{withFileTypes:true})) {
    check(entry.isDirectory(),'Unexpected library entry');
    const target = join(dest,entry.name);
    await dir(target);
    await stage(join(src,entry.name),target);
  }
}
main().catch(error=>{ console.error('Migration halted:',error.code ?? (error.message.includes('/')?'unexpected failure':error.message)); process.exitCode=1; });
