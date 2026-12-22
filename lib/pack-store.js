// One private directory per library. Only the library writer may mutate it.
// The FULL receipt transaction, not the physical EOF, publishes bytes.
import { DatabaseSync, backup } from 'node:sqlite';
import { backing } from './storage-tier.js';
import { createHash, randomUUID } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { syncDirectory } from './durable-file.js';
import { checksum, decodeExtents, extentList, extents, maxOverlay, packOverlay } from './pack-overlay.js';

import { packLimits } from './pack-wire.js';
import { packFilter } from './pack-filter.js';
import { collectRetired, forgetExtent, rewriteSegment } from './pack-maintenance.js';
const MiB = 1048576;
const sha = data => createHash('sha256').update(data).digest();
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
function key(hash) {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) fail(400, 'Invalid digest');
  return Buffer.from(hash, 'hex');
}
function manifest(importId, sources) {
  if (!Number.isSafeInteger(importId) || importId < 1 || !Array.isArray(sources) ||
      !sources.length || sources.length > packLimits.files) fail(400, 'Invalid source group');
  const sizes = new Map();
  const rows = sources.map(({ hash, size, path, filename, mime, mtime }) => {
    key(hash);
    if (!Number.isSafeInteger(size) || size < 0 || size > packLimits.file ||
        (sizes.has(hash) && sizes.get(hash) !== size) || typeof path !== 'string' || !path ||
        typeof filename !== 'string' || typeof mime !== 'string' || mime.length > 200 ||
        (mtime != null && typeof mtime !== 'string')) fail(400, 'Invalid source');
    sizes.set(hash, size);
    return { hash, size, path, filename, mime, mtime };
  });
  const body = Buffer.from(JSON.stringify({ importId, sources:rows }));
  if (body.length > packLimits.metadata) fail(413, 'Too much metadata');
  return { sizes, body };
}

// Create explicitly; never implicitly recreate a missing receipt database.
export async function openPackStore(root, { create=false, segmentBytes=128*MiB, fault=()=>{} } = {}) {
  const path = id => {
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) fail(503,'Invalid segment identifier');
    return join(root, `${id}.pack`);
  };
  const filename = join(root, 'receipts.sqlite');
  if (create) await (await open(filename, 'wx', 0o600)).close();
  else await stat(filename);
  const db = new DatabaseSync(filename);
  try {
    if (!Number.isSafeInteger(segmentBytes) || segmentBytes < 1 || segmentBytes > 0xffffffff) fail(400,'Invalid segment size');
    db.exec('PRAGMA locking_mode=EXCLUSIVE');
    if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') fail(503,'WAL required');
    db.exec('PRAGMA synchronous=FULL; PRAGMA cache_size=-8192; PRAGMA trusted_schema=OFF');
    if (create) db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE state(id INTEGER PRIMARY KEY CHECK(id=1), active TEXT, used INTEGER NOT NULL,
        pending INTEGER NOT NULL, version INTEGER NOT NULL, generation TEXT NOT NULL);
      INSERT INTO state VALUES(1,NULL,0,0,5,lower(hex(randomblob(16))));
      CREATE TABLE retired(id TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE segments(id TEXT PRIMARY KEY, end INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE locations(hash BLOB PRIMARY KEY, segment TEXT NOT NULL REFERENCES segments(id),
        pos INTEGER NOT NULL, size INTEGER NOT NULL) WITHOUT ROWID;
      CREATE INDEX by_segment ON locations(segment,pos);
      CREATE TABLE queue(seq INTEGER PRIMARY KEY AUTOINCREMENT, body BLOB NOT NULL, digest BLOB NOT NULL);
      CREATE TABLE overlay(seq INTEGER PRIMARY KEY REFERENCES queue(seq), bytes BLOB NOT NULL, digest BLOB NOT NULL);`);
    const state = db.prepare('SELECT * FROM state WHERE id=1');
    if (!create) db.exec('BEGIN EXCLUSIVE');
    if (state.get()?.version !== 5) fail(503,'Unknown receipt format');
    const filter = packFilter(db,create);
    db.exec('COMMIT');
    const overlay = packOverlay();
    let pendingCount = 0;
    let queued = 0;
    const recovery = db.prepare(`SELECT q.seq,length(q.body) AS n,o.bytes,o.digest
      FROM queue q LEFT JOIN overlay o USING(seq) ORDER BY q.seq`);
    for (const {seq,n,bytes,digest} of recovery.iterate()) {
      if (!bytes || !digest || (queued+=n) > 64*MiB) fail(503,'Invalid pending receipt');
      overlay.add({...decodeExtents(bytes,digest),seq});
      pendingCount++;
    }
    if (queued !== state.get().pending) fail(503,'Incomplete pending receipts');
    const save = db.prepare('INSERT INTO overlay VALUES(?,?,?)');
    const load = db.prepare('SELECT bytes,digest FROM overlay WHERE seq=?');
    const drop = db.prepare('DELETE FROM overlay WHERE seq=?');
    await syncDirectory(root);
    const find = db.prepare('SELECT segment,pos,size FROM locations WHERE hash=?');
    const insert = db.prepare('INSERT INTO locations VALUES(?,?,?,?)');
    const head = db.prepare('SELECT active,end FROM state LEFT JOIN segments ON active=segments.id');
    const advance = db.prepare(`INSERT INTO segments VALUES(?,?) ON CONFLICT(id) DO UPDATE SET end=excluded.end`);
    const publish = db.prepare('UPDATE state SET active=?,used=used+?,pending=pending+?');
    const enqueue = db.prepare('INSERT INTO queue(body,digest) VALUES(?,?)');
    const sourceReceipt = db.prepare('SELECT body,digest FROM queue WHERE seq=?');
    const first = db.prepare('SELECT * FROM queue ORDER BY seq LIMIT ?');
    const window = db.prepare('SELECT seq,length(body) AS n FROM queue ORDER BY seq LIMIT ?');
    const dequeue = db.prepare('DELETE FROM queue WHERE seq=?');
    const consume = db.prepare('UPDATE state SET pending=pending-?');
    let busy = false, appending = false, poisoned = false, opening = 0;
    function available() {
      if (poisoned || busy) fail(503, 'Pack writer unavailable');
    }
    const boundary = db.prepare('SELECT end FROM segments WHERE id=?');
    async function check(id, end) {
      const limit = boundary.get(id)?.end;
      if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(end) || end < 0 || end > limit) fail(503,'Invalid committed extent');
      const file = backing ? await backing.info(path(id)) : await stat(path(id));
      if (!file.isFile() || file.size < limit) fail(503, 'Committed segment is short');
      return file.size;
    }
    let lastWrite = Date.now();
    const current = head.get();
    if (current.active) await check(current.active, current.end);

    // Check all requested extents with one stat per distinct segment. Never
    // use this as a substitute for a digest scrub or explicit repair.
    async function locate(hashes) {
      const found = new Map(), ends = new Map();
      for (const hash of hashes) {
        const digest = key(hash);
        const row = overlay.find(digest) ?? (filter.maybe(digest) && find.get(digest));
        if (!row) continue;
        if (!Number.isSafeInteger(row.pos) || !Number.isSafeInteger(row.size) || row.pos < 0 || row.size < 0 || row.size > packLimits.file) fail(503,'Invalid location');
        found.set(hash, row);
        ends.set(row.segment, Math.max(ends.get(row.segment) || 0, row.pos + row.size));
      }
      for (const [id,end] of ends) await check(id,end);
      return found;
    }

    // Caller transfers exclusive ownership of buffers until completion. Acquire
    // BEGIN IMMEDIATE before inspecting locations, including across processes.
    async function append({ importId, sources, files }, { quota=0, validate=()=>{} } = {}, inventory=false) {
      available();
      // A storage-only receipt preserves the catalog's existing source/visibility
      // decisions during migration, raw object restore or repair. Not a wire flag.
      const { body, sizes } = inventory ? { body:Buffer.from('{"sources":[]}'),
        sizes:new Map(files.map(({hash,data})=>[hash,data.length])) } : manifest(importId, sources);
      if (!sizes.size || sizes.size > packLimits.files) fail(400,'Invalid group');
      if (!Array.isArray(files) || files.length > sizes.size) fail(400,'Invalid file count');
      const supplied = new Map();
      let wire = 0;
      for (const { hash, data } of files) {
        if (!Buffer.isBuffer(data) || data.length > packLimits.file || sizes.get(hash) !== data.length || supplied.has(hash)) fail(400,'Unexpected original');
        if ((wire += data.length) > packLimits.bytes) fail(413,'Group too large');
        if (!sha(data).equals(key(hash))) fail(422,'Digest mismatch');
        supplied.set(hash, data);
      }
      busy = appending = true;
      let writing = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        const { used, pending } = state.get();
        if (pending + body.length > 64*MiB) fail(503,'Projection backlog full');
        const known = await locate(sizes.keys());
        const fresh = [];
        let growth = 0;
        for (const [hash,size] of sizes) {
          if (known.has(hash)) {
            if (known.get(hash).size !== size) fail(409,'Size conflict');
          } else {
            if (!supplied.has(hash)) fail(409,'Missing original');
            fresh.push([key(hash),supplied.get(hash)]);
            growth += size;
          }
        }
        if (!Number.isSafeInteger(quota) || quota < 0 || (quota && used + growth > quota)) fail(413,'Pack quota exceeded');
        if (overlay.size + fresh.length > maxOverlay) fail(503,'Projection backlog full');
        const previous = head.get();
        let { active, end } = previous;
        if (fresh.length) {
          writing = true;
          // Never overwrite or truncate an ambiguous tail, even on retry.
          const aligned = Math.ceil(end / 4096) * 4096;
          const rotate = !active || aligned + growth > segmentBytes || await check(active,end) !== end;
          if (rotate) { active = randomUUID(); end = 0; }
          const file = await open(path(active), rotate ? 'wx' : 'r+', 0o600);
          try {
            // Do not dirty a sector containing a prior committed suffix.
            if (!rotate && growth) end = aligned;
            const parts = fresh.map(([,data]) => data).filter(data => data.length);
            for (let i = 0; i < parts.length;) {
              const { bytesWritten } = await file.writev(parts.slice(i), end);
              if (!bytesWritten) fail(503,'Short pack write');
              end += bytesWritten;
              let n = bytesWritten;
              while (i < parts.length && n >= parts[i].length) n -= parts[i++].length;
              if (n) parts[i] = parts[i].subarray(n);
              fault('write');
            }
            await file.datasync();
            fault('data');
          } finally { await file.close(); }
          if (rotate) await syncDirectory(root);
          fault('directory');
          advance.run(active,end);
          // Locations are published by the same receipt as sources and usage.
        }
        // Synchronous revalidation under the library mutation fence.
        if (validate() !== undefined) fail(503,'Expected synchronous validation');
        publish.run(active,growth,body.length);
        const seq = enqueue.run(body,sha(body)).lastInsertRowid;
        const bytes = extentList(active,end-growth,fresh);
        const digest = checksum(bytes);
        save.run(seq,bytes,digest);
        fault('receipt');
        db.exec('COMMIT');
        overlay.add({...decodeExtents(bytes,digest),seq});
        pendingCount++;
        if (fresh.length) lastWrite = Date.now();
        if (previous.active && previous.active !== active) backing?.enqueue(path(previous.active),previous.end);
        fault('commit');
        return { seq, growth, inserted:fresh.length };
      } catch (error) {
        if (writing || !error.status) poisoned = true;
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      } finally { busy = appending = false; }
    }

    function pendingSource(hash) {
      if (!appending) available();
      const row = overlay.find(key(hash));
      if (!row) return;
      const receipt = sourceReceipt.get(row.seq);
      if (!receipt || !sha(receipt.body).equals(receipt.digest)) fail(503,'Corrupt source receipt');
      return JSON.parse(Buffer.from(receipt.body).toString()).sources.find(s=>s.hash===hash);
    }

    function pendingGroups(limit=1) {
      available();
      if (!Number.isInteger(limit) || limit < 1 || limit > 512) fail(400,'Invalid projection window');
      let size = 0, count = 0;
      for (const {n} of window.iterate(limit)) {
        if ((size += n) > 5*MiB) break;
        count++;
      }
      return first.all(count).map(row => {
        if (!sha(row.body).equals(row.digest)) fail(503,'Corrupt source receipt');
        return { seq:row.seq, ...JSON.parse(Buffer.from(row.body).toString()) };
      });
    }
    const next = () => pendingGroups()[0] ?? null;
    // Only after a durable catalog transaction including its own replay cursor.
    function applied(seq, count=1) {
      available();
      if (!Number.isInteger(count) || count < 1 || count > 512) fail(400,'Invalid projection count');
      const rows = window.all(count);
      if (rows.length !== count || rows.at(-1).seq !== seq || rows.reduce((n,r)=>n+r.n,0) > 5*MiB) fail(409,'Out of order projection');
      const groups = rows.map(({seq}) => {
        const {bytes,digest} = load.get(seq);
        return decodeExtents(bytes,digest);
      });
      db.exec('BEGIN IMMEDIATE');
      try {
        filter.add(groups);
        for (const group of groups) for (const args of extents(group)) insert.run(...args);
        for (const row of rows) {
          drop.run(row.seq);
          dequeue.run(row.seq);
          consume.run(row.n);
        }
        fault('index');
        db.exec('COMMIT');
        for (const group of groups) overlay.remove(group);
        pendingCount -= groups.length;
      } catch (error) {
        poisoned = true;
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    }
    async function openRange(hash, start, end) {
      const row = (await locate([hash])).get(hash);
      if (!row) fail(404,'Unknown original');
      end ??= row.size;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || end > row.size) fail(416,'Invalid range');
      if (start === end) return Readable.from([]);
      if (backing) return backing.stream(path(row.segment),{start:row.pos+start,end:row.pos+end-1});
      const file = await open(path(row.segment),'r');
      return file.createReadStream({ start:row.pos+start, end:row.pos+end-1 });
    }
    async function pin(work) {
      // No uncommitted locations enter either lookup structure across an await.
      // Appends never modify an old extent. Compaction still excludes opens.
      if (!appending) available();
      opening++;
      try { return await work(); }
      finally { opening--; }
    }
    const read = (hash,start=0,end) => pin(()=>openRange(hash,start,end));
    async function verify(hash) {
      const digest = createHash('sha256');
      for await (const chunk of await read(hash)) digest.update(chunk);
      return digest.digest().equals(key(hash));
    }
    function idle() {
      available();
      if (opening || state.get().pending || overlay.size) fail(503,'Pack maintenance requires drained receipts');
    }
    function purge(hash) {
      idle();
      const digest = key(hash);
      db.exec('BEGIN IMMEDIATE');
      try {
        const segment = forgetExtent(db,digest);
        db.exec('COMMIT');
        return segment;
      } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
    }
    async function compact(segment,repair) {
      idle();
      if (backing) await backing.materialize(path(segment));
      idle();
      const replacement = repair && {hash:key(repair.hash),data:repair.data};
      busy = true;
      try {
        db.exec('BEGIN IMMEDIATE');
        const id = await rewriteSegment(db,path,segment,replacement,fault);
        await syncDirectory(root);
        fault('switch');
        db.exec('COMMIT');
        backing?.enqueue(path(id),boundary.get(id).end);
        backing?.forget(path(segment));
        fault('retire');
        await collectRetired(db,path,root,fault);
        return id;
      } catch (error) {
        poisoned = true;
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      } finally { busy = false; }
    }
    async function collect() {
      idle();
      busy = true;
      try { await collectRetired(db,path,root,fault); }
      finally { busy = false; }
    }
    // Verify the committed prefix against individual receipt hashes, not just
    // against an S3 echo of potentially damaged local bytes. The extra MiB
    // covers the largest extent crossing a window boundary.
    const windowRows = db.prepare('SELECT hash,pos,size FROM locations WHERE segment=? AND pos>=? AND pos<?');
    async function segmentDigest(id,size) {
      available();
      if (pendingCount || boundary.get(id)?.end !== size || head.get().active === id) fail(503,'Segment not sealed');
      const file = await open(path(id),'r');
      try {
        const digest = createHash('sha256');
        const step = 4*MiB;
        const bytes = Buffer.allocUnsafe(Math.min(size,step+packLimits.file));
        for (let pos=0;pos<size;pos+=step) {
          const length = Math.min(bytes.length,size-pos);
          for (let at=0;at<length;) {
            const {bytesRead} = await file.read(bytes,at,length-at,pos+at);
            if (!bytesRead) fail(503,'Short committed segment');
            at += bytesRead;
          }
          digest.update(bytes.subarray(0,Math.min(step,length)));
          for (const row of windowRows.iterate(id,pos,pos+step)) {
            const offset = row.pos-pos;
            if (offset+row.size > length || !sha(bytes.subarray(offset,offset+row.size)).equals(row.hash)) fail(503,'Pack checksum mismatch');
          }
        }
        return digest.digest('hex');
      } finally { await file.close(); }
    }
    const revision = db.prepare('SELECT total_changes() AS n');
    const sealed = db.prepare(`SELECT id,end AS size FROM segments WHERE id>? AND id IS NOT (SELECT active FROM state) ORDER BY id LIMIT 256`);
    return {
      segmentDigest,
      hasSegment:id=>Boolean(boundary.get(id)),
      segmentPath(hash) {
        const row = find.get(key(hash));
        return row && path(row.segment);
      },
      revision:()=>revision.get().n,
      snapshot:dest=>backup(db,dest),
      settled:()=>!busy && !poisoned && !pendingCount && !head.get().active,
      sealed:after=>sealed.all(after).map(row=>({...row,path:path(row.id)})),
      sealIdle() {
        if (busy || poisoned || pendingCount || Date.now()-lastWrite < 60000) return;
        const {active,end} = head.get();
        if (!active) return;
        db.exec('UPDATE state SET active=NULL');
        backing.enqueue(path(active),end);
      },
      append, archive:(files,options)=>append({files},options,true), next, pendingGroups, pendingSource, applied, read, verify, purge, compact, collect,
      stats:()=>{ available(); return {...state.get(),pendingCount,hot:overlay.size}; }, locate:hashes=>pin(()=>locate(hashes)),
      close() { if (busy || opening) fail(503,'Busy'); db.close(); } };
  } catch (error) { db.close(); throw error; }
}
