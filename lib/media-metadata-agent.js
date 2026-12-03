import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { platform } from 'node:os';
import { api as agentApi, serverState, settings as agentSettings } from './agent-context.js';
import { withDriveRead } from './drive-read.js';
import { backgroundWorkAllowed } from './background-work.js';
import { extractMetadata } from './media-metadata.js';
import { startLocalDateIndex } from './local-date-index.js';
import { resolve, sep } from 'node:path';

let timer;
let running = false;
let publishedRoots = '';
let after = '';
let sourceSignature = '';

async function settings() {
  return { ...agentSettings, folders:agentSettings.folders.filter(folder => folder.importId && existsSync(folder.path)) };
}

const api = (config, path, options) => agentApi(path, options);

function safeLocalPath(root, relativePath) {
  const base = resolve(root);
  const target = resolve(base, ...String(relativePath || '').replaceAll('\\', '/').split('/').filter(Boolean));
  const normalize = value => platform() === 'win32' ? value.toLowerCase() : value;
  const baseKey = normalize(base);
  const targetKey = normalize(target);
  if (targetKey !== baseKey && !targetKey.startsWith(`${baseKey}${sep}`)) return null;
  return target;
}

async function localPath(config, file) {
  for (const source of file.sources || []) {
    const folder = config.folders.find(item => item.importId === Number(source.importId));
    if (!folder) continue;
    const path = safeLocalPath(folder.path, source.originalPath);
    if (!path) continue;
    try {
      const info = await stat(path);
      const expectedMtime = Date.parse(source.mtime || '');
      if (info.isFile() && Number(info.size) === Number(file.size) &&
          (!Number.isFinite(expectedMtime) || Math.trunc(info.mtimeMs) === expectedMtime)) return path;
    } catch {}
  }
  return null;
}

async function publishRoots(config) {
  if (!config.token || !config.folders.length) return;
  const roots = config.folders.map(folder => ({ importId: folder.importId, deviceName: config.device, rootPath: folder.path }));
  const signature = JSON.stringify([config.server, config.device, roots]);
  if (signature === publishedRoots) return;
  await api(config, '/api/import-roots', { method: 'POST', body: { roots } });
  publishedRoots = signature;
}

async function cycle() {
  if (running) return;
  running = true;
  let delay = 60_000;
  try {
    const config = await settings();
    if (!config.token || !config.folders.length || !backgroundWorkAllowed() || !(await serverState()).online) return;
    await publishRoots(config).catch(() => {});
    const imports = config.folders.map(folder => folder.importId).join(',');
    const signature = `${config.server}|${imports}`;
    if (signature !== sourceSignature) { after = ''; sourceSignature = signature; }
    const data = await api(config, `/api/media-metadata/missing?imports=${encodeURIComponent(imports)}&after=${after}&limit=80`);
    for (const file of data.files || []) {
      if (!backgroundWorkAllowed()) break;
      const path = await localPath(config, file);
      if (!path) continue;
      try {
        const before = await stat(path);
        const metadata = await withDriveRead(path, () => extractMetadata(path, file));
        const latest = await stat(path);
        if (latest.size !== before.size || latest.mtimeMs !== before.mtimeMs) continue;
        await api(config, `/api/media-metadata/${file.hash}`, { method:'POST', body:metadata });
      } catch (error) { console.warn(`Metadata unavailable for ${file.hash.slice(0,12)}: ${error.message}`); }
    }
    after = data.nextAfter || '';
    if (after) delay = 2000;
  } catch (error) {
    if (!/fetch failed|ECONNREFUSED|not connected/i.test(error.message)) console.warn(`Mochimono metadata: ${error.message}`);
  } finally {
    running = false;
    clearTimeout(timer);
    timer = setTimeout(cycle, delay);
    timer.unref?.();
  }
}

export function startMediaMetadataAgent() {
  startLocalDateIndex();
  clearTimeout(timer);
  timer = setTimeout(cycle, 1500);
  timer.unref?.();
}
