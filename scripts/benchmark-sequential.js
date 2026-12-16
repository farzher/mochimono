// Disposable Linux filesystem baseline. Never opens an existing file for writing.
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'mochi-sequential-'));
const block = randomBytes(256 * 1024);
const mib = 256;
const io = async () => Number((await readFile('/proc/self/io','utf8')).match(/^write_bytes: (\d+)/m)[1]);
try {
  for (const [interval, hash] of [[256,false],[4,false],[4,true]]) {
    const file = await open(join(root, `${interval}-${hash}`), 'wx', 0o600);
    const waits = [], before = await io(), cpu = process.cpuUsage(), start = performance.now();
    try {
      for (let i = 1; i <= mib * 4; i++) {
        block.writeUInt32LE(i);
        if (hash) createHash('sha256').update(block).digest();
        await file.writeFile(block);
        if (!(i % (interval * 4))) {
          const t = performance.now();
          await file.datasync();
          waits.push(performance.now() - t);
        }
      }
    } finally { await file.close(); }
    const ms = performance.now() - start, used = process.cpuUsage(cpu);
    waits.sort((a,b) => a-b);
    console.log({mib, interval, hash, ms: Math.round(ms), MiBs: +(1000*mib/ms).toFixed(2),
      cpuMs: (used.user+used.system)/1000, writtenMiB: ((await io())-before)/1048576,
      syncMs: [.5,.95,1].map(p=>+waits[Math.ceil(p*waits.length)-1].toFixed(2))});
  }
} finally { await rm(root, {recursive:true,force:true}); }
