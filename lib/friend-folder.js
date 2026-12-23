import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canceled } from './agent-context.js';
import { installFile, writeJsonFile } from './durable-file.js';

const SHARE_DIR = '.mochimono-friend';
export const isShareId = id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
export const isObjectId = id => /^[a-f0-9]{64}$/.test(id);
export const objectPathIn = (directory, id) => join(directory, 'objects', id.slice(0, 2), id);

export async function availableFolder(path) {
  const value = String(path || '').trim();
  if (!value || !(await stat(value).catch(() => null))?.isDirectory()) {
    throw Object.assign(new Error('Choose an available folder or drive'), { status:400 });
  }
  return realpath(value);
}

export async function findShareFolders(path) {
  const root = await availableFolder(path);
  if ((await stat(join(root, 'objects')).catch(() => null))?.isDirectory()) return [root];
  const container = basename(root) === SHARE_DIR ? root : join(root, SHARE_DIR);
  const entries = await readdir(container, { withFileTypes:true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const result = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isShareId(entry.name)) continue;
    const directory = join(container, entry.name);
    if ((await stat(join(directory, 'objects')).catch(() => null))?.isDirectory()) result.push(await realpath(directory));
  }
  return result.sort();
}

export async function storedBytes(directory) {
  const objects = join(directory, 'objects');
  let total = 0;
  for (const shard of await readdir(objects, { withFileTypes:true })) {
    if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue;
    const entries = await readdir(join(objects, shard.name), { withFileTypes:true });
    const files = entries.filter(entry => entry.isFile() && isObjectId(entry.name) && entry.name.startsWith(shard.name));
    for (let offset = 0; offset < files.length; offset += 64) {
      const sizes = await Promise.all(files.slice(offset, offset + 64).map(async entry => (await stat(objectPathIn(directory, entry.name))).size));
      for (const size of sizes) total += size;
    }
  }
  return total;
}

function safePart(value) {
  const part = String(value || '').normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120).replace(/[. ]+$/, '');
  if (!part) return '_';
  return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) ? `_${part}` : part;
}

// A fresh output folder plus a case-insensitive path ledger prevents duplicate
// names or file/directory collisions from overwriting any recovered file.
function outputPaths(root) {
  const directories = new Map();
  const used = new Set();
  function reserve(parent, name, extension = '') {
    const stem = name.slice(0, name.length - extension.length);
    let path = join(parent, name), n = 2;
    while (used.has(path.toLowerCase())) path = join(parent, `${stem} (${n++})${extension}`);
    used.add(path.toLowerCase());
    return path;
  }
  return (parts, name) => {
    let parent = root;
    for (const part of parts) {
      const key = JSON.stringify([parent, part]);
      if (!directories.has(key)) directories.set(key, reserve(parent, safePart(part)));
      parent = directories.get(key);
    }
    name = safePart(name);
    return reserve(parent, name, extname(name));
  };
}

function sourcePaths(db, destination) {
  const reserve = outputPaths(join(destination, 'Files'));
  const rows = db?.prepare(`
    SELECT s.original_path AS path, s.filename, i.source_name AS sourceName
    FROM sources s JOIN imports i ON i.id=s.import_id
    WHERE s.object_id=(SELECT id FROM objects WHERE digest=unhex(?)) ORDER BY i.source_name,s.original_path
  `);
  const unfiled = outputPaths(join(destination, 'Unfiled'));
  return hash => {
    const paths = [];
    for (const row of rows?.iterate(hash) || []) {
      const parts = row.path.split(/[\\/]+/).filter(part => part && part !== '.');
      const filename = parts.pop();
      paths.push(reserve([row.sourceName, ...parts], row.filename || filename || hash));
    }
    return paths.length ? paths : [unfiled([], hash)];
  };
}

export async function exportFriendFiles({ directory, destination, manifest, decryptCatalog, writeObject, update }) {
  const output = await availableFolder(destination);
  const inside = relative(await realpath(directory), output);
  if (!inside || (!isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`))) {
    throw new Error('Choose a destination outside the encrypted share');
  }
  const folder = await mkdtemp(join(output, 'Mochimono recovery-'));
  const temp = join(folder, '.recovering');
  const catalogPath = join(temp, 'catalog.sqlite');
  await mkdir(temp);
  let db, getPaths, catalogError = '', restored = 0, restoredBytes = 0;
  const unavailable = [];
  const pathErrors = [];
  const total = manifest.objects.length;
  const totalBytes = manifest.objects.reduce((sum, item) => sum + item.size, 0);
  try {
    update({ phase:'Reading backup catalog', path:folder, total, totalBytes });
    try {
      await decryptCatalog(catalogPath);
      db = new DatabaseSync(catalogPath, { readOnly:true });
      getPaths = sourcePaths(db, folder);
    } catch (error) {
      if (error.canceled) throw error;
      catalogError = error.message;
      getPaths = sourcePaths(null, folder);
    }
    for (const [index, item] of manifest.objects.entries()) {
      canceled();
      let paths;
      try {
        paths = getPaths(item.hash);
      } catch (error) {
        catalogError = error.message;
        getPaths = sourcePaths(null, folder);
        paths = getPaths(item.hash);
      }
      const pending = join(temp, randomUUID());
      try {
        await writeObject(item, pending);
        const [primary, ...duplicates] = paths;
        await mkdir(dirname(primary), { recursive:true });
        await installFile(pending, primary);
        restored++;
        restoredBytes += item.size;
        for (const path of duplicates) {
          canceled();
          try {
            await mkdir(dirname(path), { recursive:true });
            await copyFile(primary, path, constants.COPYFILE_EXCL);
          } catch (error) {
            if (error.code === 'ENOSPC') throw error;
            pathErrors.push({ hash:item.hash, path:relative(folder, path), error:error.message });
          }
        }
      } catch (error) {
        if (error.canceled || error.code === 'ENOSPC') throw error;
        unavailable.push({ hash:item.hash, paths:paths.map(path => relative(folder, path)), error:error.message });
      } finally {
        await rm(pending, { force:true });
      }
      update({ phase:'Recovering files', checked:index + 1, total, restored, doneBytes:restoredBytes, totalBytes, current:basename(paths[0]) });
    }
  } finally {
    db?.close();
    if (db && !catalogError) {
      try { await installFile(catalogPath, join(folder, 'catalog.sqlite')); }
      catch (error) { catalogError = error.message; }
    }
    await rm(temp, { recursive:true, force:true });
    await writeJsonFile(join(folder, 'recovery-report.json'), {
      backupAt:manifest.updatedAt, total, restored, restoredBytes, notProcessed:total - restored - unavailable.length, catalogError, unavailable, pathErrors
    });
  }
  return { destination:folder, restored, total, missing:unavailable.length, pathErrors:pathErrors.length, catalogError, restoredBytes };
}
