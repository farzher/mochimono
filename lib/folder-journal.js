import { execFile } from 'node:child_process';
import { readdir, stat, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const helper = fileURLToPath(new URL('./ntfs-journal.cs', import.meta.url));
const command = `$ErrorActionPreference='Stop'; Add-Type -Path $env:MOCHI_HELPER; [NtfsJournal]::Read($env:MOCHI_DRIVE,$env:MOCHI_ID,[long]$env:MOCHI_USN)`;

// A checkpoint describes the tree at the START of a successful pass. Changes
// racing that pass are replayed, never skipped. null paths means walk the tree.
export async function readFolderJournal(root, previous, report = () => {}, indexedChildren) {
  if (process.platform !== 'win32' || !/^[a-z]:\\/i.test(root)) return null;
  try {
    const volume = root.slice(0, 2);
    const info = await stat(root, { bigint:true });
    if ((await realpath(root)).slice(0, 2).toLowerCase() !== volume.toLowerCase() ||
        info.dev !== (await stat(volume + '\\', { bigint:true })).dev) return null;
    const identity = `${info.dev}:${info.ino}`;
    if (previous?.identity !== identity || previous.directories[info.ino] !== '') {
      report(previous ? 'Folder identity changed' : 'No saved change history');
      previous = null;
    }
    // Send the known parent IDs so unrelated drive traffic doesn't fill stdout.
    const ids = Object.keys(previous?.directories || {});
    const input = Buffer.allocUnsafe(4 + ids.length * 8);
    input.writeUInt32LE(ids.length);
    ids.forEach((id, i) => input.writeBigUInt64LE(BigInt(id), 4 + i * 8));
    const request = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide:true, encoding:'buffer', timeout:20000, maxBuffer:64 * 1024 * 1024,
      env:{ ...process.env, MOCHI_HELPER:helper, MOCHI_DRIVE:volume, MOCHI_ID:previous?.id || '', MOCHI_USN:previous?.next || '0' }
    });
    // A helper that exits before reading stdin also rejects the request.
    request.child.stdin.on('error', () => {});
    request.child.stdin.end(input);
    const { stdout } = await request;
    if (stdout.length < 17) return null;
    const checkpoint = { identity, id:String(stdout.readBigUInt64LE()), next:String(stdout.readBigInt64LE(8)), directories:{} };
    const paths = previous && stdout[16] === 1 ? await changedPaths(stdout, previous.directories, root, indexedChildren) : null;
    if (paths) checkpoint.directories = previous.directories;
    else if (previous) report(stdout[16] === 1 ? 'Invalid change records' : 'Change history expired');
    return { checkpoint, paths };
  } catch (error) {
    const detail = error.stderr?.toString() || error.message;
    const native = detail.match(/(?:Volume open|Journal query|Journal read) error \d+/)?.[0];
    report(native || (error.killed ? 'Change history timed out' : 'Change history reader failed'));
    console.warn('Cannot read folder history:', root, detail.slice(0, 500));
    return null;
  }
}

async function changedPaths(data, directories, root, indexedChildren) {
  const unnamed = new Map();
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
    // Unprivileged NTFS reads can redact a filename but retain both file IDs.
    // Group these by parent so a busy file only costs one directory listing.
    if (!size) {
      let group = unnamed.get(parent);
      if (!group) unnamed.set(parent, group = { files:false, removed:false, directories:new Set() });
      if (directory) {
        const id = record.readBigUInt64LE(8);
        // A removal has no new name to discover. A move-in or creation
        // has its own record under the destination parent.
        if (reason & 0x102100) group.directories.add(id);
        const old = directories[id];
        if (old) { moved.add(old.toLowerCase()); paths.add(old); }
        // A live watcher may have indexed a subtree created and removed
        // between checkpoints. Its ID isn't in the saved directory map.
        else if (reason & 0x1200) group.removed = true;
      } else {
        group.files = true;
        if (reason & 0x1200) group.removed = true; // delete or rename-old
      }
      continue;
    }
    if (size % 2 || start < 60 || start + size > length) return null;
    const name = record.toString('utf16le', start, start + size);
    if (/[\\/:\0]/.test(name) || name === '.' || name === '..') return null;
    const path = parent ? `${parent}/${name}` : name;
    if (directory) moved.add(path.toLowerCase());
    paths.add(path);
  }
  const underMove = path => {
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      if (moved.has(path.slice(0, end).toLowerCase())) return true;
    }
    return false;
  };
  for (const [parent, group] of unnamed) {
    if (!group.files && !group.removed && !group.directories.size) continue;
    if (moved.has(parent.toLowerCase()) || underMove(parent)) continue;
    const prefix = parent ? parent + '/' : '';
    let entries;
    try {
      entries = await readdir(join(root, parent), { withFileTypes:true });
    } catch (error) {
      if (!parent || !['ENOENT','ENOTDIR'].includes(error.code)) throw error;
      paths.add(parent);
      moved.add(parent.toLowerCase());
      continue;
    }
    const present = group.removed ? new Set() : null;
    for (const entry of entries) {
      const path = prefix + entry.name;
      if (present && (entry.isFile() || entry.isDirectory())) present.add(path.toLowerCase());
      if (entry.isFile() && group.files) {
        paths.add(path);
      } else if (entry.isDirectory() && group.directories.size) {
        const info = await stat(join(root, path), { bigint:true }).catch(error => {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
          return null;
        });
        if (info && group.directories.delete(info.ino)) {
          paths.add(path);
          moved.add(path.toLowerCase());
        }
      }
    }
    if (group.removed) {
      for (const path of indexedChildren(prefix)) if (!present.has(path.toLowerCase())) paths.add(path);
    }
  }
  // Rebuild moved subtrees at their current names. Ignore old child events:
  // their parent may no longer be in the source at all.
  if (moved.size) {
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
