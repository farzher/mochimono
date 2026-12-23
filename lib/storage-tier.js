import { initializeSchema, openFormatted } from './sqlite-format.js';
// One owner per hosted library. The usage ledger still counts evicted bytes:
// cache residency is independent of logical quota and catalog membership.
import { DatabaseSync, backup } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { createWriteStream, existsSync, linkSync, statfsSync, unlinkSync } from 'node:fs';
import { mkdir, open, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate as yieldIO } from 'node:timers/promises';
import { installFile } from './durable-file.js';

const MiB = 1024*1024;
const unavailable = () => Object.assign(Error('Original storage temporarily unavailable'),{status:503});
export let backing;

export async function initializeTier(root, catalog, packs, mutate) {
  const env = process.env;
  const filename = join(root,'storage-tier.sqlite');
  const bucket = env.MOCHIMONO_S3_BUCKET;
  if (!bucket) {
    if (existsSync(filename)) throw Error('S3 configuration required for tiered library');
    return;
  }
  const endpoint = env.MOCHIMONO_S3_ENDPOINT;
  const region = env.MOCHIMONO_S3_REGION || 'us-east-1';
  const accessKeyId = env.MOCHIMONO_S3_ACCESS_KEY;
  const secretAccessKey = env.MOCHIMONO_S3_SECRET_KEY;
  const reserve = Number(env.MOCHIMONO_S3_RESERVE_GIB || 10)*1024*MiB;
  const prefix = `mochimono/${packs.stats().generation}`;
  if (!accessKeyId || !secretAccessKey || !Number.isSafeInteger(reserve) || reserve < 256*MiB ||
      (endpoint && new URL(endpoint).protocol !== 'https:')) throw Error('Invalid S3 configuration; use HTTPS');
  const {connect} = await import('./s3/client.js');
  const s3 = connect({endpoint,region,bucket,prefix,accessKeyId,secretAccessKey});
  const db = openFormatted(filename, 207);
  const target = JSON.stringify([endpoint,region,bucket,prefix]);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  initializeSchema(db, 207, `
    CREATE TABLE IF NOT EXISTS target(id INTEGER PRIMARY KEY CHECK(id=1), name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS copies(path TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, size INTEGER NOT NULL,
      etag TEXT, digest BLOB CHECK(length(digest)=32), hash TEXT AS (lower(hex(digest))),
      cached INTEGER NOT NULL, touched INTEGER NOT NULL, retry INTEGER NOT NULL DEFAULT 0,
      CHECK(etag IS NULL OR digest IS NOT NULL));
    CREATE INDEX IF NOT EXISTS pending ON copies(retry,touched) WHERE etag IS NULL;
    CREATE INDEX IF NOT EXISTS cold ON copies(touched) WHERE cached=1 AND etag IS NOT NULL;
    CREATE TABLE IF NOT EXISTS garbage(key TEXT PRIMARY KEY, path TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS checkpoints(id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL);`, fresh => {
    if (fresh) db.prepare('INSERT INTO target VALUES(1,?)').run(target);
    if (db.prepare('SELECT name FROM target').get()?.name !== target) throw Error('S3 target changed');
  });
  await mkdir(join(root,'tmp'),{recursive:true});
  const ledger = new DatabaseSync(join(root,'media-usage.sqlite'),{readOnly:true});
  const lookup = db.prepare('SELECT * FROM copies WHERE path=?');
  const get = path => lookup.get(relative(root,path));
  const add = db.prepare('INSERT OR IGNORE INTO copies(path,key,size,cached,touched) VALUES(?,?,?,1,?)');
  const next = db.prepare('SELECT * FROM copies WHERE etag IS NULL AND retry<=? ORDER BY retry,touched LIMIT 1');
  const cold = db.prepare('SELECT * FROM copies WHERE cached=1 AND etag IS NOT NULL ORDER BY touched LIMIT 1');
  const touch = db.prepare('UPDATE copies SET touched=? WHERE key=?');
  const pending = db.prepare('SELECT 1 FROM copies WHERE etag IS NULL LIMIT 1');
  // A compacted pack has a different path. Keep retired keys until all
  // replacement uploads have passed read-back verification.
  const discarded = db.prepare('SELECT key FROM garbage LIMIT 1');
  const hits = new Set();
  let epoch = 0, lastError = null, lastUpload = null;
  let checkpoint = db.prepare('SELECT at FROM checkpoints').get()?.at || 0;
  function enqueue(path,size) {
    const name = relative(root,path);
    if (add.run(name,`${name}/${randomUUID()}`,size,Date.now()).changes) epoch++;
  }
  function forget(path) {
    const name = relative(root,path);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO garbage SELECT key,path FROM copies WHERE path=?').run(name);
      db.prepare('DELETE FROM copies WHERE path=?').run(name);
      db.exec('COMMIT');
      epoch++;
    } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
  }
  function installed(path,size) {
    // A re-upload may be an explicit repair. Verify a fresh key before reuse.
    if (get(path)) forget(path);
    enqueue(path,size);
  }
  function flushHits() {
    if (!hits.size) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      for (const key of hits) touch.run(now,key);
      db.exec('COMMIT');
      hits.clear();
    } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
  }
  const free = disk => disk.bavail*disk.bsize;
  const high = reserve + Math.max(256*MiB,Math.round(reserve/4));
  let reserved = 0, requested = 0, requestUntil = 0;
  function claim(bytes) {
    if (bytes && free(statfsSync(root))-reserved-bytes < reserve) {
      requested = Math.max(requested,bytes);
      requestUntil = Date.now()+120000;
      throw Object.assign(Error('Local ingestion buffer full'),{status:507});
    }
    reserved += bytes;
    return () => { reserved -= bytes; };
  }
  async function info(path) {
    try { return await stat(path); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const row = get(path);
      if (!row?.etag) throw error;
      return {size:row.size,remote:true,isFile:()=>true};
    }
  }
  const filling = new Set();
  async function* cache(body,path,row) {
    const temp = join(root,'tmp',`cache-${randomUUID()}`);
    const hash = createHash('sha256');
    let file;
    try {
      file = await open(temp,'wx',0o600).catch(()=>null);
      for await (const chunk of body) {
        hash.update(chunk);
        if (file) try { await file.writeFile(chunk); }
        catch { await file.close().catch(()=>{}); file = null; }
        yield chunk;
      }
      if (hash.digest('hex') !== row.hash) throw unavailable();
      if (file) {
        await file.close(); file = null;
        // Publish only if the source generation survived the download.
        if (get(path)?.key === row.key) {
          try {
            linkSync(temp,path);
            db.prepare('UPDATE copies SET cached=1,touched=? WHERE key=?').run(Date.now(),row.key);
          } catch (error) { if (error.code !== 'EEXIST') console.warn('Cache fill skipped:',error.code); }
        }
      }
    } finally {
      await file?.close().catch(()=>{});
      await rm(temp,{force:true}).catch(()=>{});
    }
  }
  async function stream(path,{start=0,end}={}) {
    const row = get(path);
    if (row?.etag) hits.add(row.key);
    try { return (await open(path,'r')).createReadStream({start,end}); }
    catch (error) { if (error.code !== 'ENOENT' || !row?.etag) throw error; }
    let body;
    try { body = await s3.read(row,start,end); } catch { throw unavailable(); }
    if (!start && (end == null || end === row.size-1) && row.size <= 128*MiB && !filling.has(row.key) &&
        free(statfsSync(root))-reserved-row.size > high) {
      filling.add(row.key);
      reserved += row.size;
      return Readable.from(cache(body,path,row),{objectMode:false}).once('close',()=>{
        filling.delete(row.key);
        reserved -= row.size;
        body.destroy();
      });
    }
    return body;
  }
  // Pack rewriting requires random access to the whole old segment.
  async function materialize(path) {
    if (!(await info(path)).remote) return;
    const row = get(path);
    const release = claim(row.size);
    const temp = `${path}.restore`;
    try {
      const digest = createHash('sha256');
      const body = await s3.read(row);
      body.on('data',chunk=>digest.update(chunk));
      await pipeline(body,createWriteStream(temp,{mode:0o600}));
      if (digest.digest('hex') !== row.hash) throw unavailable();
      await installFile(temp,path);
      db.prepare('UPDATE copies SET cached=1,touched=? WHERE key=?').run(Date.now(),row.key);
    } finally { release(); await rm(temp,{force:true}); }
  }
  async function evict() {
    flushHits();
    let available = free(await statfs(root))-reserved;
    if (Date.now() >= requestUntil) requested = 0;
    const goal = Math.max(high,reserve+requested);
    if (available >= goal) { requested = 0; return; }
    if (!requested && available > reserve + Math.floor((high-reserve)/2)) return;
    for (let n=0;n<32 && available < goal;n++) {
      const row = cold.get();
      if (!row) break;
      const path = join(root,row.path);
      try { await s3.confirm(row); }
      catch (error) { touch.run(Date.now(),row.key); throw error; }
      // Serialize with pack materialization and compaction. Open readers retain the inode.
      const removed = await mutate(()=>{
        if (get(path)?.key !== row.key || hits.has(row.key)) return false;
        try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        db.prepare('UPDATE copies SET cached=0 WHERE key=?').run(row.key);
        return true;
      });
      if (!removed) break;
      available = free(await statfs(root))-reserved;
    }
  }
  async function transfer(row) {
    try {
      const expected = row.path.startsWith('objects/') ? basename(row.path) :
        await mutate(()=>packs.segmentDigest(basename(row.path,'.pack'),row.size),true);
      const {etag,hash} = await s3.upload(join(root,row.path),row.key,row.size,expected);
      db.prepare('UPDATE copies SET etag=?,digest=unhex(?) WHERE key=?').run(etag,hash,row.key);
      lastUpload = Date.now();
      epoch++;
    } catch (error) {
      db.prepare('UPDATE copies SET retry=? WHERE key=?').run(Date.now()+60000,row.key);
      throw error;
    }
  }
  // Reconcile crash windows between the storage commit and the transfer queue.
  async function discover() {
    const files = ledger.prepare("SELECT path,size FROM files WHERE path>? AND path<'objects0' ORDER BY path LIMIT 256");
    let cursor = 'objects/';
    for (;;) {
      const rows = files.all(cursor);
      if (!rows.length) break;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const {path,size} of rows) { enqueue(join(root,path),size); cursor = path; }
        db.exec('COMMIT');
      } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
      await yieldIO();
    }
    let after = '';
    for (;;) {
      const rows = await mutate(()=>packs.sealed(after));
      if (!rows.length) break;
      for (const {path,size,id} of rows) { enqueue(path,size); after = id; }
      await yieldIO();
    }
    // Only retire obsolete pack IDs. A missing loose ledger entry is not
    // sufficient evidence to delete the last remote copy after recovery.
    const known = db.prepare("SELECT path FROM copies WHERE path>? AND path<'packs0' ORDER BY path LIMIT 256");
    cursor = 'packs/';
    for (;;) {
      const rows = known.all(cursor);
      if (!rows.length) break;
      await mutate(()=>{
        for (const {path} of rows) {
          if (!packs.hasSegment(basename(path,'.pack'))) forget(join(root,path));
          cursor = path;
        }
      });
      await yieldIO();
    }
  }
  const changes = catalog.prepare('SELECT total_changes() AS n');
  const version = ledger.prepare('PRAGMA data_version');
  const stamp = () => [epoch,changes.get().n,version.get().data_version,packs.revision()].join(':');
  async function snapshot() {
    if (pending.get() || !packs.settled()) return;
    const before = stamp();
    const dir = `metadata/${new Date().toISOString().slice(0,10)}/${randomUUID()}`;
    const manifest = {};
    const temp = join(root,'tier-snapshot.tmp');
    try {
      for (const [name,source] of [['catalog.sqlite',catalog],['packs/receipts.sqlite',null],['media-usage.sqlite',ledger],['storage-tier.sqlite',db]]) {
        await rm(temp,{force:true});
        if (source) await backup(source,temp);
        else await packs.snapshot(temp);
        if (before !== stamp() || !packs.settled()) return;
        const key = `${dir}/${name}`;
        const {size} = await stat(temp);
        manifest[name] = {key,size,...await s3.upload(temp,key,size)};
      }
      await writeFile(temp,JSON.stringify(manifest),{mode:0o600});
      await s3.upload(temp,`${dir}/complete.json`,(await stat(temp)).size);
      checkpoint = Date.now();
      db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(1,?)').run(checkpoint);
    } finally { await rm(temp,{force:true}); }
  }
  let discovered = false, snapshotAt = Math.max(Date.now()+120000,checkpoint+86400000);
  async function step() {
    let delay = 5000;
    try {
      if (!discovered) { await discover(); discovered = true; }
      await mutate(()=>packs.sealIdle());
      let deferred;
      try { await evict(); } catch (error) { deferred = error; }
      const trash = !pending.get() && discarded.get();
      if (trash) {
        try {
          await s3.remove(trash.key);
          db.prepare('DELETE FROM garbage WHERE key=?').run(trash.key);
          delay = 10;
        } catch (error) { deferred = error; }
      }
      const row = next.get(Date.now());
      if (row) { await transfer(row); delay = 10; }
      else if (Date.now() >= snapshotAt) {
        snapshotAt = Date.now()+300000;
        await snapshot();
        if (checkpoint) snapshotAt = Math.max(snapshotAt,checkpoint+86400000);
      }
      if (deferred) throw deferred;
      lastError = null;
    } catch (error) {
      lastError = Date.now();
      console.warn('S3 tier deferred:',error.name,error.code || error.$metadata?.httpStatusCode || 'storage');
      delay = 15000;
    } finally { setTimeout(step,delay).unref(); }
  }
  backing = {info,stream,installed,enqueue,forget,materialize,claim,
    verified:path=>Boolean(get(path)?.etag),
    status:()=>({pending:!discovered || !!pending.get() || !packs.settled(),lastUpload,lastError,checkpoint})};
  setTimeout(step,1000).unref();
}
