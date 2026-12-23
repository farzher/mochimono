import { join } from 'node:path';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DATA_DIR, db } from './server-context.js';
import { syncDirectory } from './durable-file.js';
import { chargePack, packedUsage } from './server-quota.js';
import { openPackStore } from './pack-store.js';
import { packProjector } from './pack-catalog.js';
import { packHandler } from './pack-http.js';
import { packLimits } from './pack-wire.js';

const fail = (status,message) => { throw Object.assign(Error(message),{status}); };
export let packs;
let project, handle, timer, waiting = 0;
let tail = Promise.resolve();
// Catalog writes, pack receipts and reclamation share a library mutation fence.
// HTTP status and unrelated reads do not queue behind an open upload body.
export async function libraryMutation(work,materialize=false) {
  if (waiting >= 32) fail(503,'Library busy');
  waiting++;
  const previous = tail;
  let release;
  tail = new Promise(resolve=>{ release = resolve; });
  await previous;
  try {
    if (materialize && pending) drain();
    return await work();
  }
  finally { waiting--; release(); }
}
let pending = false;
function drain() {
  while (project()) {}
  pending = false;
}
export async function visibleReceipts() {
  if (pending) await libraryMutation(drain);
}
function schedule() {
  pending = true;
  clearTimeout(timer);
  timer = setTimeout(()=>libraryMutation(drain).catch(()=>console.error('Pack projection blocked')),4000);
  timer.unref();
}
export async function initializePacks(thumbVersion) {
  const root = join(DATA_DIR,'packs');
  const exists = await stat(root).catch(error=>{ if (error.code !== 'ENOENT') throw error; });
  if (!exists) {
    const loose = await readdir(join(DATA_DIR,'objects')).catch(error=>{ if (error.code !== 'ENOENT') throw error; return []; });
    if (loose.length || db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pack_projection'").get()) throw Error('Library requires verified pack migration');
    await mkdir(root,{mode:0o700});
    await syncDirectory(DATA_DIR);
  }
  packs = await openPackStore(root,{create:!exists});
  // Imports, deletion decisions and undo state precede receipts that refer
  // to them. Never acknowledge these catalog dependencies at NORMAL.
  db.exec(`PRAGMA synchronous=FULL;
    CREATE INDEX IF NOT EXISTS pack_inactive ON objects(digest) WHERE state='deleted'`);
  project = packProjector(packs,db);
  const saved = db.prepare('SELECT generation FROM pack_projection').get();
  if (saved && saved.generation !== packs.stats().generation) throw Error('Library generation mismatch');
  if (!saved) db.prepare('INSERT INTO pack_projection VALUES(1,?,0)').run(packs.stats().generation);
  drain();
  await packs.collect();
  packedUsage(packs.stats().used);
  const validImport = db.prepare('SELECT 1 FROM imports WHERE id=?');
  const blocked = db.prepare(`SELECT 1 FROM ignored_content WHERE digest=unhex(?)
    UNION ALL SELECT 1 FROM source_deletions WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))
    UNION ALL SELECT 1 FROM objects INDEXED BY pack_inactive WHERE digest=unhex(?) AND state='deleted'
      AND NOT EXISTS(SELECT 1 FROM pending_originals WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?)) AND trashed=0) LIMIT 1`);
  const suppressed = hash=>Boolean(blocked.get(hash,hash,hash,hash));
  const preview = db.prepare('SELECT 1 FROM thumbnails WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?)) AND version=?');
  handle = packHandler(packs,async ({sources,files,importId},commit)=>{
    if (!validImport.get(importId)) fail(400,'Unknown import');
    if (sources.some(s=>typeof s.path !== 'string' || !s.path || s.path.includes('\0') ||
      /^(?:[\\/]|[A-Za-z]:)/.test(s.path) || s.path.split(/[\\/]/).includes('..'))) fail(400,'Invalid relative path');
    const validate = ()=>{
      if (!validImport.get(importId) || sources.some(s=>suppressed(s.hash))) fail(409,'Source suppressed');
    };
    validate();
    const state = packs.stats();
    if (state.hot >= 32000 || state.pending >= 8*1048576 || state.pendingCount >= 512) drain();
    const known = await packs.locate(files.map(f=>f.hash));
    const bytes = files.reduce((n,f)=>n+(known.has(f.hash)?0:f.data.length),0);
    const result = await chargePack(bytes,()=>commit({validate}));
    schedule();
    return result;
  }, { mutate:libraryMutation, suppressed, previewReady:hash=>Boolean(preview.get(hash,thumbVersion)) });
}
export async function ingest(req,res) { return handle(req,res); }
export async function packedLocation(hash) {
  return packs && (await packs.locate([hash])).get(hash);
}
// Existing raw import/repair API and the binary Agent share the same packed
// backend. A raw receipt has no source side effects; the route owns those.
export async function saveSmall(hash,input,size,timing) {
  if (timing) timing.readyAt = Date.now();
  const data = Buffer.alloc(size);
  let at = 0;
  for await (const chunk of input) {
    if (at+chunk.length > size) fail(400,'Invalid original size');
    at += chunk.copy(data,at);
  }
  if (at !== size || input.complete === false) fail(400,'Incomplete original');
  if (createHash('sha256').update(data).digest('hex') !== hash) throw Object.assign(Error('Digest mismatch'),{status:422,code:'HASH_MISMATCH'});
  if (timing) timing.verifiedAt = Date.now();
  const row = await packedLocation(hash);
  if (row) {
    if (!await packs.verify(hash)) await packs.compact(row.segment,{hash,data});
  } else {
    await chargePack(size,()=>packs.archive([{hash,data}]));
    drain();
  }
  if (timing) timing.installedAt = Date.now();
  return {size,written:true};
}
export function removePacked(hash) {
  const segment = packs.purge(hash);
  packedUsage(packs.stats().used);
  return segment;
}
export const smallLimit = packLimits.file;
