import { execFile } from 'node:child_process';
import { stat, realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const helper = fileURLToPath(new URL('./ntfs-journal.cs', import.meta.url));
const command = `$ErrorActionPreference='Stop'; Add-Type -Path $env:MOCHI_HELPER; [NtfsJournal]::Read($env:MOCHI_DRIVE,$env:MOCHI_ID,[long]$env:MOCHI_USN)`;

// A checkpoint describes the tree at the START of a successful pass. Changes
// racing that pass are replayed, never skipped. null paths means walk the tree.
export async function readFolderJournal(root, previous) {
  if (process.platform !== 'win32' || !/^[a-z]:\\/i.test(root)) return null;
  try {
    const volume = root.slice(0, 2);
    const info = await stat(root, { bigint:true });
    if ((await realpath(root)).slice(0, 2).toLowerCase() !== volume.toLowerCase() ||
        info.dev !== (await stat(volume + '\\', { bigint:true })).dev) return null;
    const identity = `${info.dev}:${info.ino}`;
    if (previous?.identity !== identity) previous = null;
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide:true, encoding:'buffer', timeout:20000, maxBuffer:64 * 1024 * 1024,
      env:{ ...process.env, MOCHI_HELPER:helper, MOCHI_DRIVE:volume, MOCHI_ID:previous?.id || '', MOCHI_USN:previous?.next || '0' }
    });
    if (stdout.length < 17) return null;
    const checkpoint = { identity, id:String(stdout.readBigUInt64LE()), next:String(stdout.readBigInt64LE(8)), directories:{} };
    const paths = previous && stdout[16] === 1 ? changedPaths(stdout, previous.directories) : null;
    if (paths) checkpoint.directories = previous.directories;
    return { checkpoint, paths };
  } catch {
    // Unsupported volume, access denied, or a journal gap: never assume clean.
    return null;
  }
}

function changedPaths(data, directories) {
  const paths = new Set();
  const moved = new Set();
  for (let offset = 17; offset < data.length;) {
    const length = data.readUInt32LE(offset);
    if (length < 60 || offset + length > data.length || data.readUInt16LE(offset + 4) !== 2) return null;
    const record = data.subarray(offset, offset + length);
    offset += length;
    const parent = directories[record.readBigUInt64LE(16)];
    if (parent == null) continue;
    const reason = record.readUInt32LE(40);
    const directory = record.readUInt32LE(52) & 0x10;
    // Child writes also touch directory metadata. Only structural events
    // require walking an entire subtree (create, delete, rename, reparse).
    if (directory && !(reason & 0x103300)) continue;
    const size = record.readUInt16LE(56), start = record.readUInt16LE(58);
    if (!size || size % 2 || start < 60 || start + size > length) return null;
    const name = record.toString('utf16le', start, start + size);
    if (/[\\/:\0]/.test(name) || name === '.' || name === '..') return null;
    const path = parent ? `${parent}/${name}` : name;
    if (directory) moved.add(path.toLowerCase());
    paths.add(path);
  }
  // Rebuild moved subtrees at their current names. Ignore old child events:
  // their parent may no longer be in the source at all.
  if (moved.size) {
    const underMove = path => {
      for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
        if (moved.has(path.slice(0, end).toLowerCase())) return true;
      }
      return false;
    };
    for (const path of paths) if (underMove(path)) paths.delete(path);
    for (const [id, path] of Object.entries(directories)) {
      if (moved.has(path.toLowerCase()) || underMove(path)) delete directories[id];
    }
  }
  return paths;
}

export async function recordDirectory(journal, root, directory) {
  if (!journal) return;
  const info = await stat(directory, { bigint:true });
  journal.checkpoint.directories[info.ino] = relative(root, directory).replaceAll('\\', '/');
}
