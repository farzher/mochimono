import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { platform } from 'node:os';
import { api as agentApi, currentJob, serverState, settings as agentSettings } from './agent-context.js';
import { withDriveRead } from './drive-read.js';
import { backgroundWorkAllowed } from './background-work.js';
import { extractMetadata } from './media-metadata.js';
import { startLocalDateIndex } from './local-date-index.js';
import { resolve, sep } from 'node:path';

let timer;
let running = false;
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

function canDiscover() {
  const job = currentJob();
  return backgroundWorkAllowed() && !(job?.status === 'running' && job.type === 'sync');
}

async function cycle() {
  if (running) return;
  running = true;
  let delay = 60_000;
  try {
    const config = await settings();
    if (!config.token || !config.folders.length || !canDiscover() || !(await serverState()).online) return;
    const imports = config.folders.map(folder => folder.importId).join(',');
    const signature = `${config.server}|${imports}`;
    if (signature !== sourceSignature) { after = ''; sourceSignature = signature; }
    const data = await api(config, `/api/media-metadata/missing?imports=${encodeURIComponent(imports)}&after=${after}&limit=80`);
    for (const file of data.files || []) {
      // Don't advance the cursor past metadata deferred by a backup.
      if (!canDiscover()) return;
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
