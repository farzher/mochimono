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
  async function missing(query, slow = false) {
    let result, now = 0;
    const clock = globalThis.performance;
    if (slow) globalThis.performance = { now:() => now += 800 };
    try {
      await handleThumbnails({ method:'GET' }, {
        writeHead(status) { assert.equal(status, 200); },
        end(body) { result = JSON.parse(body); }
      }, new URL(`http://localhost/api/thumbs/missing?imports=1&${query}`));
      return result;
    } finally { globalThis.performance = clock; }
  }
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
  console.log('Hosted mirror snapshot, journal paging and thumbnail discovery passed');
} finally {
  rmSync(data, { recursive:true, force:true });
}
