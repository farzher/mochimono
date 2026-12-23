import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { openFormatted } from './sqlite-format.js';
import { pathKey, persistSettings, settings, SYNC_INDEX_PATH } from './agent-context.js';

const windows = platform() === 'win32';
const globCache = new Map();
const systemPath = /(?:^|[\\/])\$recycle\.bin(?:[\\/]|$)/i;

function cleanRelative(value) {
  const parts = String(value || '')
    .replaceAll('\\', '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean);
  if (!parts.length || parts.some(part => part === '.' || part === '..')) {
    throw Object.assign(new Error('Choose a file or folder inside this source'), { status:400 });
  }
  return parts.join('/');
}

const compare = value => windows ? String(value).toLowerCase() : String(value);
const contains = (rule, value) => value === rule || value.startsWith(`${rule}/`);
const hasGlob = value => /[*?]/.test(String(value));
const escapeRegex = value => value.replace(/[.+^${}()|[\]\\]/g, '\\$&');

function globRegex(rule) {
  const key = compare(rule);
  if (globCache.has(key)) return globCache.get(key);
  let source = '^';
  for (let i = 0; i < key.length;) {
    if (key[i] === '*' && key[i + 1] === '*' && key[i + 2] === '/') {
      source += '(?:[^/]+/)*';
      i += 3;
      continue;
    }
    if (key[i] === '/' && key[i + 1] === '*' && key[i + 2] === '*' && i + 3 === key.length) {
      source += '(?:/.*)?';
      i += 3;
      continue;
    }
    if (key[i] === '*' && key[i + 1] === '*') {
      source += '.*';
      i += 2;
      continue;
    }
    if (key[i] === '*') source += '[^/]*';
    else if (key[i] === '?') source += '[^/]';
    else source += escapeRegex(key[i]);
    i++;
  }
  const regex = new RegExp(`${source}$`);
  globCache.set(key, regex);
  return regex;
}

function matchesRule(rule, relativePath) {
  const pattern = compare(rule);
  const path = compare(relativePath);
  if (!hasGlob(pattern)) return contains(pattern, path);
  const regex = globRegex(pattern);
  if (regex.test(path)) return true;
  let slash = path.length;
  while ((slash = path.lastIndexOf('/', slash - 1)) >= 0) {
    if (regex.test(path.slice(0, slash))) return true;
  }
  return false;
}

export function sourceRelativePath(root, target) {
  const base = resolve(String(root || ''));
  const raw = String(target || '').trim();
  if (!raw) throw Object.assign(new Error('Choose a file, folder, or pattern to exclude'), { status:400 });
  const candidate = isAbsolute(raw)
    ? resolve(raw)
    : resolve(base, ...raw.replaceAll('\\', '/').split('/').filter(Boolean));
  const rel = relative(base, candidate).replaceAll('\\', '/');
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    throw Object.assign(new Error('Exclusions must be inside the source folder'), { status:400 });
  }
  return cleanRelative(rel);
}

export function sourceExclusions(root) {
  const values = settings.sourceExclusions?.[pathKey(root)];
  return Array.isArray(values) ? values.map(cleanRelative) : [];
}

const containsPath = (folder, path) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

export function isIgnoredFolderPath(path) {
  if (!settings.ignoredFolders.length) return false;
  const key = pathKey(path);
  return settings.ignoredFolders.some(folder => containsPath(compare(folder), key));
}

export function ignoredFolderAffectsSource(root, folder) {
  const source = pathKey(root);
  const ignored = pathKey(folder);
  return containsPath(source, ignored) || containsPath(ignored, source);
}

export function ignoredFoldersForSource(root) {
  return settings.ignoredFolders.filter(folder => ignoredFolderAffectsSource(root, folder));
}

export function indexedPathExclusions(root) {
  const rules = sourceExclusions(root);
  const ignored = ignoredFoldersForSource(root).map(compare);
  return path => {
    if (systemPath.test(path)) return true;
    if (ignored.length) {
      const key = pathKey(join(root, path));
      if (ignored.some(folder => containsPath(folder, key))) return true;
    }
    return rules.some(rule => matchesRule(rule, path));
  };
}

export function hasSourceExclusions(root) {
  return sourceExclusions(root).length > 0 || ignoredFoldersForSource(root).length > 0;
}

export async function setIgnoredFolder(target, ignored, trashMatchingBackups) {
  const raw = String(target || '').trim();
  if (!isAbsolute(raw)) throw Object.assign(new Error('Enter a full folder path'), { status:400 });
  const folder = resolve(raw);
  const remaining = settings.ignoredFolders.filter(path => compare(path) !== compare(folder));
  const exists = remaining.length !== settings.ignoredFolders.length;
  if (exists === ignored) return null;
  if (ignored) {
    const key = pathKey(folder);
    for (const { path:root } of settings.folders) {
      if (!ignoredFolderAffectsSource(root, folder)) continue;
      await trashMatchingBackups(root, path => containsPath(key, pathKey(join(root, path))));
    }
  }
  settings.ignoredFolders = ignored ? [...remaining, folder].sort((a, b) => a.localeCompare(b)) : remaining;
  await persistSettings();
  return folder;
}

export function isSourceExcluded(root, target) {
  const raw = String(target || '');
  try {
    return exclusionMatchesRelative(root, isAbsolute(raw) ? sourceRelativePath(root, raw) : raw);
  } catch {
    return false;
  }
}

export async function addSourceExclusion(root, target, trashMatchingBackups) {
  const key = pathKey(root);
  const rel = sourceRelativePath(root, target);
  const current = sourceExclusions(root);
  const wanted = compare(rel);
  const existing = current.find(rule => compare(rule) === wanted || matchesRule(rule, rel));
  if (existing) return { changed:false, path:existing, exclusions:current };

  await trashMatchingBackups(root, path => matchesRule(rel, path));
  const next = current
    .filter(rule => hasGlob(rel) || hasGlob(rule) || !contains(wanted, compare(rule)))
    .concat(rel)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity:windows ? 'base' : 'variant' }));
  settings.sourceExclusions ||= {};
  settings.sourceExclusions[key] = next;
  await persistSettings();
  return { changed:true, path:rel, exclusions:next };
}

export async function removeSourceExclusion(root, target) {
  const key = pathKey(root);
  const rel = cleanRelative(target);
  const wanted = compare(rel);
  const current = sourceExclusions(root);
  const next = current.filter(rule => compare(rule) !== wanted);
  if (next.length === current.length) return { changed:false, exclusions:current };
  if (next.length) settings.sourceExclusions[key] = next;
  else delete settings.sourceExclusions[key];
  await persistSettings();
  return { changed:true, exclusions:next };
}

export async function clearSourceExclusions(root) {
  const key = pathKey(root);
  if (!settings.sourceExclusions?.[key]) return false;
  delete settings.sourceExclusions[key];
  await persistSettings();
  return true;
}

export function exclusionMatchesRelative(root, relativePath) {
  const path = cleanRelative(relativePath);
  return systemPath.test(path) || (settings.ignoredFolders.length > 0 && isIgnoredFolderPath(join(root, path))) ||
    sourceExclusions(root).some(rule => matchesRule(rule, path));
}

export function purgeExcludedIndex(root, indexRoot = pathKey(root)) {
  if (!existsSync(SYNC_INDEX_PATH)) return 0;
  const db = openFormatted(SYNC_INDEX_PATH, 203, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    // Purge cached system entries even while the source drive is disconnected.
    const systemRemoved = Number(db.prepare(`DELETE FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND (
      lower(path) = '$recycle.bin' OR lower(path) LIKE '$recycle.bin/%' OR
      lower(path) LIKE '%/$recycle.bin/%' OR lower(path) LIKE '%/$recycle.bin'
    )`).run(indexRoot).changes) || 0;
    const rows = hasSourceExclusions(root)
      ? db.prepare('SELECT path FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?)').all(indexRoot).filter(row => isSourceExcluded(root, row.path))
      : [];
    const remove = db.prepare('DELETE FROM files WHERE root_id=(SELECT root_id FROM roots WHERE root=?) AND path = ?');
    for (const row of rows) remove.run(indexRoot, row.path);
    const removed = systemRemoved + rows.length;
    db.exec('COMMIT');
    return removed;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  } finally {
    db.close();
  }
}
