// Private synthetic library, real HTTP handlers and worker threads, no live data.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { commitRoute, frameHeader, probeBody, probeRoute } from '../lib/pack-wire.js';

const root = mkdtempSync(join(tmpdir(), 'mochimono-io-'));
const socketPath = join(root, 's');
const token = randomUUID();
const digest = body => createHash('sha256').update(body).digest('hex');
const grid = '/api/browse?sort=date-desc&type=media&sensitive=hide';
let child;
async function start() {
  child = fork(new URL('../server.js', import.meta.url), [], { env:{ ...process.env,
    MOCHIMONO_DATA:root, MOCHIMONO_LIBRARY_SOCKET:socketPath, MOCHIMONO_TOKEN:token,
    MOCHIMONO_LIBRARY_ID:'test', MOCHIMONO_LIBRARY_QUOTA:'1024', MOCHIMONO_THUMB_FFMPEG:'', MOCHIMONO_SCRUB_DAYS:'0'
  }});
  await once(child, 'message', { signal:AbortSignal.timeout(20000) });
}
async function stop() {
  if (!child?.connected) return;
  const exit = once(child, 'exit');
  child.disconnect();
  await exit;
}
async function send(path, method = 'GET', body = null, headers = {}) {
  const req = request({ socketPath, path, method, agent:false, headers:{ authorization:`Bearer ${token}`,
    'accept-encoding':'gzip', ...(body ? { 'content-length':body.length } : {}), ...headers } });
  const response = once(req, 'response');
  req.end(body);
  const [res] = await response;
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  const data = res.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes;
  return { status:res.statusCode, headers:res.headers, data, timing:res.headers['server-timing'] || '' };
}
function rows(result) {
  assert.equal(result.status, 200);
  const lines = result.data.toString().trim().split('\n').map(JSON.parse);
  assert.equal(lines.at(-1).done, true);
  return lines.flatMap(line => line.rows);
}
const upload = body => send(`/api/objects/${digest(body)}`, 'PUT', body, { 'x-mochimono-mime':'image/jpeg' });
try {
  await start();
  const a = Buffer.alloc(256, 1), b = Buffer.alloc(256, 2);
  const hash = digest(a);
  assert.equal((await upload(a)).status, 201);
  assert.equal((await upload(a)).status, 201);
  assert.equal((await send(`/api/objects/${hash}`, 'PUT', b)).status, 422);
  const check = Buffer.from(JSON.stringify({ hashes:[hash, digest(b)] }));
  for (const path of ['presence','check']) {
    const result = JSON.parse((await send(`/api/objects/${path}`, 'POST', check)).data);
    assert.deepEqual(result.known, [hash]);
    assert.deepEqual(result.missing, [digest(b)]);
  }
  const preview = Buffer.from('RIFF0000WEBPpreview');
  const thumb = `/api/thumbs/${hash}`;
  assert.equal((await send(thumb, 'PUT', preview, { 'content-type':'image/webp', 'x-mochimono-width':1, 'x-mochimono-height':1 })).status, 201);
  const image = await send(thumb);
  assert.deepEqual(image.data, preview);
  assert.equal((await send(thumb, 'GET', null, { 'if-none-match':image.headers.etag })).status, 304);
  const burst = await Promise.all([image.headers.etag, 'stale', image.headers.etag, 'stale'].map(tag =>
    send(thumb, 'GET', null, { 'if-none-match':tag })));
  assert.deepEqual(burst.map(result => result.status), [304, 200, 304, 200]);
  for (const result of burst.filter(r => r.status === 200)) assert.deepEqual(result.data, preview);
  assert.equal((await send(`${thumb}?rev=obsolete`)).status, 404);
  const stats = async () => JSON.parse((await send('/api/stats')).data);
  assert.equal((await stats()).storedMediaBytes, a.length + preview.length);
  await delay(2300);
  const cold = await send(grid);
  assert.equal(rows(cold).length, 1);
  assert.equal(rows(cold)[0][0], hash);
  const hit = await send(grid);
  assert.match(hit.timing, /grid_cache/);
  assert.deepEqual(rows(hit), rows(cold));
  assert.equal(rows(await send(grid.replace('media', 'video'))).length, 0);
  assert.equal(rows(await send(grid + '&q=not-a-match')).length, 0);
  assert.equal(rows(await send(grid, 'GET', null, { 'accept-encoding':'identity' })).length, 1);
  assert.equal((await upload(b)).status, 201);
  const fresh = await send(grid);
  assert.match(fresh.timing, /grid_cache/);
  assert.equal(rows(fresh).length, 2);
  assert.deepEqual(rows(fresh), rows(await send(grid, 'GET', null, { 'accept-encoding':'identity' })));
  assert.deepEqual(rows(await send(grid)), rows(fresh));
  const snapshot = JSON.parse((await send('/api/browse/mirror')).data);
  assert.deepEqual(snapshot.files.map(file => file.hash), [hash, digest(b)].sort());
  assert.equal(snapshot.after, null);
  const cursor = new URLSearchParams({ epoch:snapshot.epoch, since:snapshot.seq, after:snapshot.files[0].hash });
  const resumed = JSON.parse((await send(`/api/browse/mirror?${cursor}`)).data);
  assert.deepEqual(resumed.files, snapshot.files.slice(1));
  const tags = JSON.parse((await send('/api/tags')).data).tags;
  const sensitive = tags.find(tag => tag.name.toLowerCase() === 'sensitive');
  const selection = Buffer.from(JSON.stringify({ hashes:[hash] }));
  assert.equal((await send(`/api/tags/${sensitive.id}/members`, 'POST', selection)).status, 200);
  const hidden = await send(grid);
  assert.match(hidden.timing, /grid_cache/);
  assert.deepEqual(rows(hidden).map(row => row[0]), [digest(b)]);
  assert.equal(rows(await send(grid.replace('hide', 'show'))).length, 2);
  assert.equal((await send(`/api/tags/${sensitive.id}/remove`, 'POST', selection)).status, 200);
  assert.deepEqual(rows(await send(grid)), rows(fresh));
  const concurrent = await Promise.all([3,4].map(i => upload(Buffer.alloc(400,i))));
  assert.deepEqual(concurrent.map(r => r.status).sort(), [201,413]);
  assert.equal((await stats()).storedMediaBytes, 912 + preview.length);
  await stop();
  await start();
  await stats();
  await delay(500);
  assert.equal((await stats()).storedMediaBytes, 912 + preview.length);
  assert.equal((await upload(Buffer.alloc(200))).status, 413);
  assert.equal(rows(await send(grid)).length, 3);
  assert.ok(!readdirSync(root).some(name => name.endsWith('.part')));
  // Simulate losing power after an install but before the ledger commit.
  await stop();
  const ledger = new DatabaseSync(join(root, 'media-usage.sqlite'));
  const key = ledger.prepare("SELECT path FROM files WHERE kind='previewBytes'").get().path;
  ledger.prepare('INSERT INTO interrupted VALUES(?)').run(key);
  ledger.close();
  writeFileSync(join(root, key), Buffer.alloc(64));
  await start();
  assert.equal((await upload(Buffer.alloc(60))).status, 413);
  assert.equal((await stats()).storedMediaBytes, 912 + 64);
  const post = async (path, body) => JSON.parse((await send(path, 'POST', Buffer.from(JSON.stringify(body)))).data);
  const { id:importId } = await post('/api/imports', { sourceName:'test' });
  const sources = [a, Buffer.from('pending')].map((body, i) => ({ hash:digest(body), size:body.length,
    filename:`${i}.jpg`, path:`${i}.jpg`, mime:'image/jpeg' }));
  const batch = { sources, hashes:sources.map(s => s.hash), importId };
  // Lose a connection partway through each body, then retry the same work.
  async function interrupt(path, method, body) {
    const req = request({ socketPath, path, method, agent:false, headers:{ authorization:`Bearer ${token}`,
      'content-length':body.length, 'x-mochimono-mime':'image/jpeg' } });
    req.on('error', () => {});
    await new Promise(resolve => req.write(body.subarray(0, body.length - 1), resolve));
    await delay(50);
    req.destroy();
    await delay(50);
  }
  await interrupt('/api/sources/publish', 'POST', Buffer.from(JSON.stringify(batch)));
  await interrupt(`/api/objects/${sources[1].hash}`, 'PUT', Buffer.from('pending'));
  assert.equal((await stats()).storedMediaBytes, 976);
  const published = await post('/api/sources/publish', batch);
  assert.equal(published.savedPaths, 2);
  assert.deepEqual(published.known, [hash]);
  assert.deepEqual(published.missing, [sources[1].hash]);
  assert.equal((await post('/api/sources/publish', batch)).savedPaths, 0);
  const imports = JSON.parse((await send('/api/imports')).data).imports;
  assert.equal(imports[0].files, 1);
  assert.equal(imports[0].referencedBytes, a.length);
  assert.equal((await send(`/api/media-metadata/${sources[1].hash}`, 'POST', Buffer.from('{}'))).status, 404);
  const bulk = Array.from({ length:200 }, (_, i) => ({ ...sources[1], hash:digest(`bulk-${i}`),
    filename:`bulk-${i}.jpg`, path:`bulk-${i}.jpg` }));
  const publishBulk = () => post('/api/sources/publish', { importId, sources:bulk, hashes:bulk.map(s => s.hash) });
  assert.equal((await publishBulk()).savedPaths, bulk.length);
  assert.equal((await publishBulk()).savedPaths, 0);
  // Fill the last 48 bytes concurrently. Replacements and retries after a
  // lost acknowledgement must not double-charge even with grouped commits.
  const tiny = Array.from({ length:16 }, (_, i) => Buffer.alloc(3, i));
  const group = tiny.map((data, i) => ({ data, hash:digest(data), size:data.length,
    filename:`tiny-${i}`, path:`tiny-${i}`, mime:'application/octet-stream' }));
  const frame = files=>Buffer.concat([frameHeader(importId,files.map(({data,...source})=>source)),
    ...files.flatMap(({data},i)=>[Buffer.from([0,i]),data])]);
  const packet = frame(group);
  const put = body => send(commitRoute, 'PUT', body);
  assert.equal((await send(commitRoute, 'PUT', packet, { authorization:'Bearer invalid' })).status, 401);
  assert.equal((await put(frameHeader(importId,group))).status, 409);
  const hashes = group.map(file => file.hash);
  assert.deepEqual((await send(probeRoute,'POST',probeBody(hashes))).data,Buffer.alloc(group.length));
  await interrupt(commitRoute, 'PUT', packet);
  assert.equal((await put(packet.subarray(0, -1))).status, 400);
  assert.equal((await put(Buffer.concat([packet, packet]))).status, 400);
  const corrupt = Buffer.from(packet);
  corrupt[corrupt.length - 1] ^= 1;
  assert.equal((await put(corrupt)).status, 422);
  assert.equal((await stats()).storedMediaBytes, 976);
  assert.equal((await put(frame([...group, { ...sources[1], data:Buffer.from('pending') }]))).status, 413);
  assert.equal((await stats()).storedMediaBytes, 976);
  for (let round = 0; round < 2; round++) {
    const receipt = await put(packet);
    assert.equal(receipt.status, 200);
    assert.ok(receipt.data.readBigUInt64BE() > 0n);
    assert.deepEqual((await send(probeRoute,'POST',probeBody(hashes))).data,Buffer.alloc(group.length,1));
    assert.equal((await stats()).storedMediaBytes, 1024);
    if (round === 0) {
      const immediate = await send(`/api/objects/${hashes[2]}`,'GET',null,{range:'bytes=0-1'});
      assert.equal(immediate.status,206);
      assert.deepEqual(immediate.data,tiny[2].subarray(0,2));
      const exit = once(child,'exit');
      child.kill('SIGKILL'); await exit;
      rmSync(socketPath,{force:true});
      await start();
      assert.deepEqual((await post('/api/objects/check', { hashes })).known, hashes);
      const range = await send(`/api/objects/${hashes[1]}`,'GET',null,{range:'bytes=1-2'});
      assert.equal(range.status,206);
      assert.deepEqual(range.data,tiny[1].subarray(1));
      for (const { hash, data } of group) assert.deepEqual((await send(`/api/objects/${hash}`)).data, data);
    }
    const results = await Promise.all([put(packet), ...tiny.map(upload)]);
    assert.equal(results[0].status,200);
    assert.ok(results.slice(1).every(r => r.status === 201));
    assert.equal((await stats()).storedMediaBytes, 1024);
    assert.equal((await upload(Buffer.from('x'))).status, 413);
  }
  await stop();
  const finalLedger = new DatabaseSync(join(root, 'media-usage.sqlite'), { readOnly:true });
  assert.equal(finalLedger.prepare('SELECT count(*) n FROM interrupted').get().n, 0);
  const receipts = new DatabaseSync(join(root,'packs','receipts.sqlite'),{readOnly:true});
  const packed = receipts.prepare('SELECT used FROM state').get().used;
  receipts.close();
  assert.equal(packed,960);
  assert.equal(finalLedger.prepare('SELECT sum(size) n FROM files').get().n+packed, 1024);
  finalLedger.close();
  console.log('Hosted cache, reads, quota, grouped uploads, recovery and publication passed');
} finally {
  await stop();
  rmSync(root, { recursive:true, force:true });
}
