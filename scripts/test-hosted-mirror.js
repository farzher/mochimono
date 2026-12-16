// Run in its own process: node scripts/test-hosted-mirror.js
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const data = mkdtempSync(join(tmpdir(), 'mochimono-mirror-'));
process.env.MOCHIMONO_DATA = data;
process.env.MOCHIMONO_LIBRARY_ID = 'test';
try {
  const { handleBrowse } = await import('../browse-server.js');
  const { db } = await import('../lib/server-context.js');
  const hash = i => i.toString(16).padStart(64, '0');
  const insert = db.prepare("INSERT INTO objects(hash,size,created_at) VALUES(?,100,'2026-01-01')");
  for (let i = 1; i <= 329; i++) insert.run(hash(i));

  async function page(params, slow = false) {
    let result, now = 0;
    const clock = globalThis.performance;
    if (slow) globalThis.performance = { now:() => now += 800 };
    try {
      const url = new URL('http://localhost/api/browse/mirror');
      url.search = new URLSearchParams(params).toString();
      await handleBrowse({ method:'GET', headers:{} }, {
        writeHead(status) { assert.equal(status, 200); },
        end(body) { result = JSON.parse(body); }
      }, url);
      return result;
    } finally { globalThis.performance = clock; }
  }

  let p = await page({}, true);
  assert.equal(p.files.length, 4);
  assert.equal(p.after, hash(4));
  const { epoch, seq:since } = p;
  const hashes = p.files.map(file => file.hash);
  // Both changes are behind the cursor. Only journal replay can recover them.
  insert.run(hash(0));
  db.prepare('DELETE FROM objects WHERE hash=?').run(hash(2));
  while (p.after) {
    p = await page({ epoch, since, after:p.after });
    assert.equal(p.seq, since);
    hashes.push(...p.files.map(file => file.hash));
  }
  assert.deepEqual(hashes, Array.from({ length:329 }, (_, i) => hash(i + 1)));

  const log = db.prepare('INSERT INTO hosted_changes(hash) VALUES(?)');
  for (let i = 3; i <= 329; i++) log.run(hash(i));
  log.run('');
  p = await page({ epoch, since }, true);
  assert.equal(p.ready, false);
  assert.deepEqual(p.deleted, [hash(2)]);
  const changes = [...p.files];
  while (!p.ready) {
    p = await page({ epoch, since:p.seq });
    changes.push(...p.files);
  }
  assert.deepEqual(changes.map(file => file.hash), [hash(0), ...hashes.slice(2)]);
  assert.deepEqual(p.imports, []);
  assert.equal((await page({ epoch, since:p.seq })).files.length, 0);
  assert.equal((await page({ epoch:'wrong', since })).reset, true);
  // Empty discovery slices must advance, even when all candidates are
  // further into the hash range. Exercise priority and ordinary discovery.
  const { handleThumbnails } = await import('../thumbnail-server.js');
  db.exec("INSERT INTO imports(id,source_name,created_at) VALUES(1,'test','2026-01-01')");
  const source = db.prepare(`INSERT INTO sources(object_hash,import_id,filename,original_path,created_at)
    VALUES(?,1,?,?,'2026-01-01')`);
  for (const i of [39,40,41]) source.run(hash(i), `${i}.jpg`, `${i}.jpg`);
  db.prepare('INSERT INTO thumbnail_requests VALUES(?,?)').run(hash(41), new Date().toISOString());
  const { handleMetadata } = await import('../metadata-server.js');
  const { handleProtectionServer:handleProtection } = await import('../protection-server.js');
  async function get(handler, path, slow = false) {
    let result, now = 0;
    const clock = globalThis.performance;
    if (slow) globalThis.performance = { now:() => now += 800 };
    try {
      await handler({ method:'GET' }, {
        writeHead(status) { assert.equal(status, 200); },
        end(body) { result = JSON.parse(body); }
      }, new URL(path, 'http://localhost'));
      return result;
    } finally { globalThis.performance = clock; }
  }
  const missing = (query, slow) => get(handleThumbnails, `/api/thumbs/missing?imports=1&${query}`, slow);
  const empty = await missing('', true);
  assert.deepEqual(empty.files, []);
  assert.equal(empty.nextAfter, hash(32));
  const first = await missing(`after=${empty.nextAfter}&limit=2`);
  assert.deepEqual(first.files.map(f => f.hash), [hash(39), hash(40)]);
  assert.equal(first.nextAfter, hash(40));
  const last = await missing(`after=${first.nextAfter}`);
  assert.deepEqual(last.files.map(f => f.hash), [hash(41)]);
  assert.equal(last.nextAfter, null);
  assert.deepEqual((await missing('priority=1')).files, [{ ...last.files[0], requestedAt:db.prepare('SELECT requested_at FROM thumbnail_requests').get().requested_at }]);
  db.prepare(`INSERT INTO media_metadata(object_hash,source,geometry_checked,checked_at) VALUES(?,'test',1,'now')`).run(hash(40));
  const metadata = query => `/api/media-metadata/missing?imports=1&${query}`;
  const skip = await get(handleMetadata, metadata(''), true);
  assert.deepEqual(skip, { files:[], nextAfter:hash(32) });
  const match = await get(handleMetadata, metadata(`after=${skip.nextAfter}&limit=1`));
  assert.equal(match.nextAfter, hash(39));
  const rest = await get(handleMetadata, metadata(`after=${match.nextAfter}`));
  assert.deepEqual(rest.files.map(f => f.hash), [hash(41)]);
  assert.equal(rest.nextAfter, null);
  const catalog = await get(handleMetadata, '/api/catalog?limit=5000', true);
  assert.equal(catalog.nextAfter, hash(64));
  const tail = await get(handleMetadata, `/api/catalog?after=${catalog.nextAfter}`);
  assert.equal(tail.nextAfter, null);
  assert.deepEqual([...catalog.files, ...tail.files].map(f => f.hash), [hash(0), hash(1), ...hashes.slice(2)]);
  const intent = db.prepare(`INSERT INTO protection_intents VALUES('device','root',?,?,100,1,'scan','now')`);
  for (let i = 0; i < 250; i++) intent.run(String(i), hash(39));
  const map = await get(handleProtection, '/api/protection/storage-map');
  assert.equal(map.folders[0].indexed, 250);
  let summary;
  for (let i = 0; i < 100; i++) {
    await handleProtection({ method:'GET' }, { writeHead() {}, end(body) { summary = JSON.parse(body); } },
      new URL('http://localhost/api/protection/summary'));
    if (!summary.pending) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(summary.sources[0].files, 250);
  assert.equal(summary.files, 1);
  assert.equal(summary.protectedFiles, 1);
  const { catalogFlushBusy, commitUploadCatalog, deferIngestFlush, pendingIngestFlush, duringPublication, publishCatalog } = await import('../lib/server-io.js');
  const syncMode = () => db.prepare('PRAGMA synchronous').get().synchronous;
  const normal = syncMode();
  assert.throws(() => publishCatalog(() => {
    assert.equal(syncMode(), 2);
    insert.run(hash(997));
    throw new Error('abort publication');
  }), /abort publication/);
  assert.equal(syncMode(), normal);
  assert.equal(db.prepare('SELECT 1 FROM objects WHERE hash=?').get(hash(997)), undefined);
  await publishCatalog(() => { assert.equal(syncMode(), 2); insert.run(hash(998)); });
  assert.equal(syncMode(), normal);
  db.exec('PRAGMA wal_autocheckpoint=1; BEGIN IMMEDIATE');
  insert.run(hash(999));
  const checkpoint = commitUploadCatalog();
  assert.equal(db.isTransaction, false);
  assert.equal(db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint, 1);
  assert.ok(checkpoint instanceof Promise);
  assert.equal(catalogFlushBusy(), true);
  db.exec('BEGIN IMMEDIATE');
  assert.equal(commitUploadCatalog(), checkpoint);
  let started = false;
  const next = duringPublication(() => { started = true; assert.equal(catalogFlushBusy(), true); });
  assert.equal(started, false);
  await next;
  assert.equal(started, true);
  assert.equal(catalogFlushBusy(), false);
  const full = publishCatalog(() => { assert.equal(syncMode(), 2); insert.run(hash(1000)); });
  assert.ok(full instanceof Promise);
  deferIngestFlush(full);
  assert.equal(pendingIngestFlush(), full);
  assert.equal(db.isTransaction, false);
  assert.equal(syncMode(), normal);
  await duringPublication(() => {});
  assert.equal(pendingIngestFlush(), null);
  const wal = db.prepare('PRAGMA wal_checkpoint(NOOP)').get();
  assert.equal(wal.log, wal.checkpointed);
  console.log('Hosted mirror, discovery, Agent catalog, protection reports and WAL checkpoint passed');
} finally {
  rmSync(data, { recursive:true, force:true });
}
