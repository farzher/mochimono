// Use TMPDIR on the target disk. Never use an existing library or its credentials.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCatalog } from '../lib/db.js';
import { batchCount, batchRoute, encodeOriginals } from '../lib/original-batch.js';

const root = await mkdtemp(join(tmpdir(), 'mochi-ingest-'));
const socketPath = join(root, 's'), token = randomUUID();
const digest = data => createHash('sha256').update(data).digest('hex');
const count = 192, size = 34 * 1024;
let child;
async function call(path, payload) {
  const put = Buffer.isBuffer(payload);
  const body = put ? payload : Buffer.from(JSON.stringify(payload));
  const req = request({ socketPath, path, method:put ? 'PUT' : 'POST', headers:{ authorization:`Bearer ${token}`,
    'x-mochimono-catalog-backup':'1', 'content-length':body.length, 'x-mochimono-mime':'image/jpeg' } });
  const response = once(req, 'response');
  req.end(body);
  const [res] = await response;
  let text = '';
  for await (const chunk of res) text += chunk;
  assert.equal(res.statusCode, put ? 201 : 200);
  return JSON.parse(text);
}

try {
  const db = openCatalog(join(root, 'catalog.sqlite'));
  db.exec("INSERT INTO imports VALUES(1,'synthetic','now')");
  if (process.argv.includes('--seed')) {
    db.exec('BEGIN');
    const object = db.prepare("INSERT INTO objects VALUES(?,?,'image/jpeg','deleted','now')");
    const source = db.prepare("INSERT INTO sources VALUES(NULL,?,1,?,?,NULL,'now')");
    for (let i = 0; i < 50000; i++) {
      const hash = digest(String(i)), name = `synthetic-${i}.jpg`;
      object.run(hash, i+1);
      source.run(hash, name, name);
    }
    db.exec('COMMIT');
  }
  db.close();
  child = fork(new URL('../server.js', import.meta.url), [], { env:{ ...process.env, MOCHIMONO_DATA:root,
    MOCHIMONO_LIBRARY_SOCKET:socketPath, MOCHIMONO_TOKEN:token, MOCHIMONO_LIBRARY_ID:'test',
    MOCHIMONO_LIBRARY_QUOTA:'500000000', MOCHIMONO_THUMB_FFMPEG:'', MOCHIMONO_SCRUB_DAYS:'0' } });
  await once(child, 'message', { signal:AbortSignal.timeout(60000) });
  for (const [round, mode] of ['single','group','group','single'].entries()) {
    const files = Array.from({ length:count }, (_, i) => {
      const data = randomBytes(size), path = `${round}-${i}.jpg`;
      return { hash:digest(data), data, size, filename:path, path, mime:'image/jpeg' };
    });
    const hashes = files.map(file => file.hash);
    const start = Date.now();
    const result = await call('/api/sources/publish', { importId:1, originalBatch:mode === 'group' ? 1 : undefined, sources:files.map(({ data, ...info }) => info), hashes });
    assert.equal(result.missing.length, count);
    const upload = Date.now();
    if (mode === 'single') {
      let next = 0;
      await Promise.all(Array.from({ length:4 }, async () => {
        while (next < count) {
          const { hash, data } = files[next++];
          assert.equal((await call(`/api/objects/${hash}`, data)).hash, hash);
        }
      }));
    } else {
      assert.equal(result.originalBatch, 1);
      for (let i = 0; i < count; i += batchCount) {
        const group = files.slice(i, i+batchCount);
        const receipt = await call(batchRoute, encodeOriginals(group));
        assert.deepEqual(receipt.stored, group.map(file => file.hash));
      }
    }
    const end = Date.now();
    console.log(`${mode} ${count} originals: publish ${upload-start} ms, upload ${end-upload} ms, total ${end-start} ms`);
    assert.equal((await call('/api/objects/check', { hashes })).known.length, count);
  }
} finally {
  if (child?.connected) {
    const exit = once(child, 'exit');
    child.disconnect();
    await exit;
  }
  await rm(root, { recursive:true, force:true });
}
