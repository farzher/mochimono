// Kill a real ledger writer on both sides of the atomic rename. Never point
// the fixture at a caller-provided library, even when run from a service env.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { installSyncedFile, syncTempFile } from '../lib/durable-file.js';

const child = process.argv[2] === 'interrupt' && process.send;
const root = child ? (await once(process, 'message'))[0] : await mkdtemp(join(tmpdir(), 'mochi-crash-'));
Object.assign(process.env, { MOCHIMONO_DATA:root, MOCHIMONO_LIBRARY_ID:'test', MOCHIMONO_LIBRARY_QUOTA:'128' });
const { initializeQuota, reserveMedia, quotaStats } = await import('../lib/server-quota.js');
const path = i => join(root, 'objects', `test${i}`);
async function put(i) {
  const data = Buffer.alloc(16, i);
  const reservation = await reserveMedia(data, path(i));
  const tmp = join(root, 'tmp', `test${i}`);
  try {
    reservation.add(data.length);
    await writeFile(tmp, data);
    await reservation.install(async () => {
      if (!child || i % 2 === 0) await installSyncedFile(tmp, path(i));
      if (child) {
        process.send('held');
        await new Promise(() => {});
      }
    }, () => syncTempFile(tmp));
  } finally { reservation.release(); }
}
const batch = () => Promise.all(Array.from({ length:8 }, (_, i) => put(i)));
if (child) {
  await initializeQuota();
  await mkdir(join(root, 'objects'));
  await mkdir(join(root, 'tmp'));
  const keepAlive = setInterval(() => {}, 1000);
  // Only streamed originals and derivatives use the loose media ledger.
  await batch();
  clearInterval(keepAlive);
} else {
  const writer = fork(new URL(import.meta.url), ['interrupt']);
  let held = 0;
  const timeout = setTimeout(() => writer.kill('SIGKILL'), 20000);
  writer.on('message', message => { if (message === 'held' && ++held === 8) writer.kill('SIGKILL'); });
  try {
    writer.send(root);
    const [, signal] = await once(writer, 'exit');
    assert.equal(signal, 'SIGKILL');
    assert.equal(held, 8);
    const db = new DatabaseSync(join(root, 'media-usage.sqlite'), { readOnly:true });
    const pending = () => db.prepare('SELECT count(*) n FROM interrupted').get().n;
    assert.equal(pending(), 8);
    await initializeQuota();
    assert.equal(quotaStats().storedMediaBytes, 64);
    assert.equal(pending(), 0);
    await mkdir(join(root, 'tmp'));
    // A failed temp barrier must not replace an existing copy or strand
    // its parallel intent. A subsequent install of the same key must work.
    const retry = await reserveMedia(Buffer.alloc(16), path(0));
    try {
      retry.add(16);
      await assert.rejects(retry.install(() => assert.fail('unexpected rename'),
        () => syncTempFile(join(root, 'tmp', 'missing'))), { code:'ENOENT' });
      assert.equal(pending(), 0);
      assert.equal(quotaStats().storedMediaBytes, 64);
    } finally { retry.release(); }
    const pair = await Promise.allSettled([1,3].map(async i=>{
      const data = Buffer.alloc(16,i);
      const reservation = await reserveMedia(data,path(i));
      try {
        reservation.add(data.length);
        await reservation.install(async()=>{
          if (i === 3) throw Error('simulated second rename failure');
          await writeFile(path(i),data,{flush:true});
        });
      } finally { reservation.release(); }
    }));
    assert.equal(pair[0].status,'fulfilled');
    assert.match(pair[1].reason.message,/second rename/);
    assert.equal(quotaStats().storedMediaBytes, 80);
    assert.equal(quotaStats().quotaFreeBytes, 48);
    assert.equal(pending(), 0);
    await batch();
    assert.equal(quotaStats().storedMediaBytes, 128);
    assert.equal(pending(), 0);
    for (let i = 0; i < 8; i++) assert.deepEqual(await readFile(path(i)), Buffer.alloc(16, i));
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    db.close();
    console.log('SIGKILL: recovered four installations, replayed eight, exact quota and zero pending');
  } finally {
    clearTimeout(timeout);
    await rm(root, { recursive:true, force:true });
  }
}
