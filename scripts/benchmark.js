import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await mkdtemp(join(tmpdir(), 'mochimono-bench-'));
try {
  // Wait for process exit to release all Agent SQLite handles before deleting the temp data.
  const runner = fileURLToPath(new URL('./benchmark-run.js', import.meta.url));
  const child = spawn(process.execPath, [runner, root, ...process.argv.slice(2)], { stdio:'inherit' });
  const [code] = await once(child, 'close');
  process.exitCode = code ?? 1;
} finally {
  await rm(root, { recursive:true, force:true, maxRetries:5 });
}
