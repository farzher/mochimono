// Real Agent scan, hash, streaming bodies, sync index and job updates. The
// synthetic remote drops an acknowledgement after accepting one original.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { folderUploadProgress } from '../agent-web/folder-status.js';
import { backupTransfer } from '../lib/backup-transfer.js';

let time = 0;
const meter = backupTransfer(() => time);
const a = { size:100 }, b = { size:300 };
meter.folder(2, true);
meter.plan([a], false);
meter.start(a, 'a');
meter.sent(a, 100);
assert.equal(meter.snapshot().upload.doneBytes, 0);
assert.equal(meter.snapshot().upload.totalBytes, null);
meter.abandon(a);
assert.equal(meter.snapshot().upload.sentBytes, 0);
meter.start(a, 'a');
meter.finish(a, true);
meter.stored(1);
time = 10000;
meter.plan([b], true);
assert.equal(meter.snapshot().upload.speedBps, 10);
assert.equal(meter.snapshot().upload.etaSeconds, 30);
meter.start(b, 'b');
meter.sent(b, 300);
meter.stall(b, 'response');
const snapshot = meter.snapshot();
assert.equal(snapshot.upload.speedBps, 40);
assert.equal(snapshot.upload.etaSeconds, 0);
assert.equal(snapshot.upload.doneBytes, 100);
assert.equal(snapshot.upload.sentBytes, 400);
const ui = folderUploadProgress(snapshot);
assert.equal(ui.fraction, 1);
assert.equal(ui.label, 'Uploading originals');
time = 11000;
meter.snapshot();
time = 40000;
assert.equal(meter.snapshot().upload.speedBps, 0);

const { commitRoute, decodeFrame, decodeProbe, probeRoute } = await import('../lib/pack-wire.js');
const root = await mkdtemp(join(tmpdir(), 'mochi-agent-'));
try {
  Object.assign(process.env, { MOCHIMONO_CONFIG_DIR:root, MOCHIMONO_URL:'http://127.0.0.1:1', MOCHIMONO_TOKEN:'test', MOCHIMONO_UPLOAD_WORKERS:'2' });
  const folders = ['one','two'].map(name => ({ path:join(root, name), scope:'all' }));
  const digest = body => createHash('sha256').update(body).digest('hex');
  const stored = new Set([digest('existing')]);
  let lost = false, checks = 0, batches = 0, expected = 0, inflight = 0, peak = 0, groups = 0;
  for (const folder of folders) {
    await mkdir(folder.path);
    await writeFile(join(folder.path, 'existing.bin'), 'existing');
    for (let i=0;i<4;i++) {
      const data = Buffer.alloc(1048577,i);
      if (folder === folders[0]) expected += data.length;
      await writeFile(join(folder.path,`video-${i}.mp4`),data);
    }
    for (let i = 0; i < 330; i++) {
      const body = `file-${i}`;
      if (folder === folders[0]) expected += body.length;
      await writeFile(join(folder.path, `${i}.bin`), body);
    }
  }
  globalThis.fetch = async (url, options) => {
    const { pathname } = new URL(url);
    if (pathname === probeRoute) {
      batches++;
      const hashes = decodeProbe(options.body);
      return new Response(Buffer.from(hashes.map(hash=>Number(stored.has(hash)))));
    }
    if (pathname === commitRoute) {
      assert.equal(inflight, 0);
      const {files,sources} = decodeFrame(await buffer(options.body));
      assert.ok(sources.length > 0 && sources.length <= 512);
      for (const { hash,data } of files) {
        assert.equal(digest(data),hash);
        assert.ok(!stored.has(hash));
        stored.add(hash);
      }
      assert.ok(sources.every(s=>stored.has(s.hash)));
      if (++groups === 1) throw new TypeError('fetch failed');
      return new Response(Buffer.alloc(8,1));
    }
    if (options.method === 'PUT') {
      peak = Math.max(peak, ++inflight);
      try {
        const parts = [];
        for await (const chunk of options.body) parts.push(chunk);
        const hash = digest(Buffer.concat(parts));
        assert.equal(pathname, `/api/objects/${hash}`);
        assert.ok(!stored.has(hash));
        stored.add(hash);
        await delay(5);
        if (!lost && stored.size > 10) {
          lost = true;
          throw new TypeError('fetch failed');
        }
        return Response.json({ hash });
      } finally { inflight--; }
    }
    if (['/api/sources/publish','/api/objects/presence','/api/objects/check'].includes(pathname)) {
      if (pathname.endsWith('/check')) checks++;
      else batches++;
      const { hashes } = JSON.parse(options.body);
      if (pathname.endsWith('/check')) assert.ok(hashes.length <= 4);
      return Response.json({ missing:hashes.filter(h => !stored.has(h)), known:hashes.filter(h => stored.has(h)),
        savedPaths:0, previewReady:[], ignored:[], unpublished:[] });
    }
    return Response.json({ ok:true, id:1 });
  };
  const { settings } = await import('../lib/agent-context.js');
  settings.folders = folders;
  const { syncProtectedFolders } = await import('../lib/agent-sync.js');
  let previous = 0, last, updates = 0, retry = false;
  const result = await syncProtectedFolders(patch => {
    if (patch.phase === 'Retrying upload') retry = true;
    if (!patch.upload) return;
    updates++;
    assert.ok(patch.upload.doneBytes >= previous);
    assert.ok(patch.upload.sentBytes >= patch.upload.doneBytes);
    if (patch.folder === 1) assert.equal(patch.upload.totalBytes, null);
    previous = patch.upload.doneBytes;
    last = patch;
  });
  assert.ok(retry && lost && checks === 1 && groups >= 2 && batches >= 4);
  assert.ok(peak <= 4 && peak > 1);
  assert.equal(stored.size, 335);
  assert.equal(result[0].uploadedBytes, expected);
  assert.equal(result[1].uploadedBytes, 0);
  assert.equal(last.upload.doneBytes, expected);
  assert.equal(last.upload.totalBytes, expected);
  assert.equal(last.backupFiles.done, 670);
  assert.ok(updates < 100);
  console.log(`Agent backup passed: ${batches} batches, ${checks} recovery check, peak ${peak} PUTs, ${updates} transfer updates`);
} finally { await rm(root, { recursive:true, force:true, maxRetries:3 }); }
