import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buffer } from 'node:stream/consumers';
import { openCatalog } from '../lib/db.js';
import { openPackStore } from '../lib/pack-store.js';
import { packProjector } from '../lib/pack-catalog.js';

const data = Buffer.from('contents');
const hash = createHash('sha256').update(data).digest('hex');
const source = path => ({ hash, path, filename:path, size:data.length, mime:'image/jpeg' });
const catalog = root => openCatalog(join(root,'catalog.sqlite'));
if (process.argv[2] === 'child') {
  const fault = stage => { if (stage === process.argv[4]) process.kill(process.pid,'SIGKILL'); };
  const store = await openPackStore(process.argv[3],{fault});
  packProjector(store,catalog(process.argv[3]),fault)();
  throw Error('Fault not reached');
}
for (const stage of ['catalog','projected','index']) {
  const root = await mkdtemp(join(tmpdir(),'pack-catalog-'));
  let db, store;
  try {
    db = catalog(root);
    db.exec(`CREATE TABLE protection_trash(object_id INTEGER PRIMARY KEY);
      CREATE TABLE source_deletions(object_id INTEGER PRIMARY KEY);
      INSERT INTO imports VALUES(1,'test',1767225600000)`);
    store = await openPackStore(root,{create:true});
    await store.append({importId:1,sources:[source('a')],files:[{hash,data}]});
    await store.append({importId:1,sources:[source('b')],files:[]});
    db.close(); db=null; store.close(); store=null;
    const child = spawnSync(process.execPath,[process.argv[1],'child',root,stage],{timeout:10000});
    assert.equal(child.signal,'SIGKILL',child.stderr.toString());
    assert.equal(child.error,undefined);
    db = catalog(root);
    const paths = () => db.prepare('SELECT original_path FROM sources ORDER BY original_path').all().map(r=>r.original_path);
    assert.deepEqual(paths(),stage === 'catalog' ? [] : ['a','b']);
    if (stage !== 'catalog') db.exec(`DELETE FROM source_entries WHERE leaf='a'; UPDATE objects SET state='deleted'`);
    store = await openPackStore(root);
    const project = packProjector(store,db);
    assert.equal(project(),2);
    assert.equal(project(),0);
    assert.deepEqual(paths(),stage === 'catalog' ? ['a','b'] : ['b']);
    assert.equal(db.prepare('SELECT state FROM objects').get().state,stage === 'catalog' ? 'active' : 'deleted');
    store.close(); store = await openPackStore(root);
    assert.equal(store.stats().pending,0);
    assert.equal(store.stats().used,data.length);
    assert.deepEqual(await buffer(await store.read(hash)),data);
    assert.equal((await store.append({importId:1,sources:[source('c')],files:[]})).growth,0);
    db.prepare('INSERT INTO ignored_hashes VALUES(unhex(?),?)').run(hash,Date.now());
    assert.throws(packProjector(store,db),/Suppressed/);
    assert.equal(store.next().seq,3);
    assert.ok(!paths().includes('c'));
  } finally { db?.close(); store?.close(); await rm(root,{recursive:true,force:true}); }
}
console.log('Catalog cursor SIGKILL, suppression, duplicate and post-commit deletion tests passed');
