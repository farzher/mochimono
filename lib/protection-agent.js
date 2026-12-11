import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { getPriority, hostname, networkInterfaces, platform, setPriority } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { api, beginJob, canceled, cancelJob, CONFIG_DIR, currentJob, forgetBackupId, invalidateServerState, json, now, queueJob, readJson, requestBackupPlan, serverState, settings, SYNC_INDEX_PATH } from './agent-context.js';
import { backupLocations } from './agent-backups.js';
import { localCandidates, localFolders, localLocations, localLocationSnapshot, protectionIntents } from './local-locations.js';
import { hashFile as readHash } from './file-hash.js';
import { driveReadStream } from './drive-read.js';
import { installFile, writeJsonFile } from './durable-file.js';
import { openSourceCoverageCheckpoint, syncIndexRevision } from './sync-index.js';
import { forgetTrashedOriginal, pumpSyncs, queueFolderSync, syncProtectedFolders } from './agent-sync.js';
import { backgroundWorkAllowed, waitForBackgroundWork } from './background-work.js';
import { evaluateBackup } from './backup-health.js';
import { storageIdentity, storageMachine } from './storage-identity.js';
import { mimeFor } from './mime.js';
import { isIgnoredFolderPath, isSourceExcluded } from './source-exclusions.js';

const CONFIG_PATH = join(CONFIG_DIR, 'protection.json');
const PEER_PORT = Number(process.env.MOCHIMONO_PEER_PORT || 8644);
const CONTROL_PORT = Number(process.env.MOCHIMONO_PROTECTION_PORT || 8645);
const HEADER = Buffer.from('MOMO1');
const HEADER_BYTES = HEADER.length + 12;
const TAG_BYTES = 16;
const LEVELS = new Set(['disposable','normal','important','critical']);
const SOURCE_SYNC_MS = 30 * 60_000;
const LOCAL_BACKUP_RESERVE_MIN = 32 * 1024 * 1024;
const LOCAL_BACKUP_RESERVE_MAX = 256 * 1024 * 1024;
let config = null;
let peerServer = null;
let controlServer = null;
let tickTimer = null;
let lastAutoAt = 0;
let attachedBackupTargets = false;
let disconnectedTarget;
const reportedDisconnects = new Set();
let lastSourceSyncAt = 0;
let sourceCoverage, pendingFullCoverage, coverageRetry;
let coverageCheckpointLoaded = false;
const retryableCoverageError = error => [502,503,504].includes(error.status);
const sourceTarget = () => createHash('sha256').update(JSON.stringify([settings.server, settings.token, settings.device])).digest('hex');
let lastSourceRevision = -1;
let lastSourceAvailability = '';
let sourceSyncPromise = null;
let sourceSyncProgress, sourceSyncObserver;
let browserIntentRevision = 0;
let lastBrowserIntentRevision = -1;
let browserOriginalHashes = new Map();
process.on('mochimono:browser-intents-changed', () => { browserIntentRevision++; });
let placementSpace = [];
const freeing = new Set();

const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));
const validKey = value => {
  try {
    const bytes = Buffer.from(String(value || ''), 'base64url');
    return bytes.length === 32 && bytes.toString('base64url') === String(value || '');
  } catch { return false; }
};

function defaults() {
  return {
    background: 'auto',
    site: settings.device || hostname(),
    place: '',
    backupKey: randomBytes(32).toString('base64url'),
    keySaved: false,
    peers: [],
    share: {
      enabled: false,
      path: '',
      name: `${settings.device || hostname()} storage`,
      token: randomBytes(32).toString('base64url'),
      maxBytes: 0,
      storageId: ''
    }
  };
}

async function loadConfig() {
  if (config) return config;
  let saved = {};
  try { saved = JSON.parse(await readFile(CONFIG_PATH, 'utf8')); }
  catch(error){if(error.code!=='ENOENT')throw error;}
  if(!saved||typeof saved!=='object'||Array.isArray(saved))throw new Error('Invalid backup settings');
  if(saved.backupKey!==undefined&&!validKey(saved.backupKey))throw new Error('Invalid backup recovery key');
  const base = defaults();
  config = {
    ...base,
    ...saved,
    background: ['paused','auto'].includes(saved.background) ? saved.background : base.background,
    site: String(saved.site || base.site),
    backupKey: validKey(saved.backupKey) ? String(saved.backupKey) : base.backupKey,
    peers: Array.isArray(saved.peers) ? saved.peers.filter(peer => peer?.id && peer?.url && peer?.token).map(peer => ({
      id: String(peer.id),
      name: String(peer.name || 'Remote PC'),
      url: String(peer.url).replace(/\/$/, ''),
      token: String(peer.token),
      storageId: String(peer.storageId || ''),
      site: String(peer.site || peer.name || 'Remote'),
      reliability: ['low','normal','high'].includes(peer.reliability) ? peer.reliability : 'normal',
      enabled: peer.enabled !== false,
      lastBackupAt: peer.lastBackupAt || null
    })) : [],
    share: {
      ...base.share,
      ...(saved.share || {}),
      enabled: Boolean(saved.share?.enabled),
      path: saved.share?.path ? resolve(String(saved.share.path)) : '',
      token: /^[A-Za-z0-9_-]{20,}$/.test(String(saved.share?.token || '')) ? String(saved.share.token) : base.share.token,
      maxBytes: Math.max(0, Number(saved.share?.maxBytes) || 0),
      storageId: String(saved.share?.storageId || '')
    }
  };
  if (!saved.backupKey) await persist();
  settings.backupMode=config.background;
  return config;
}

async function persist() {
  if (!config) return;
  await writeJsonFile(CONFIG_PATH, config);
}

function publicConfig(value) {
  return {
    background: value.background,
    site: value.site,
    place: value.place || '',
    deviceName: settings.device,
    keyFingerprint: createHash('sha256').update(Buffer.from(value.backupKey, 'base64url')).digest('hex').slice(0, 12),
    keySaved:value.keySaved === true,
    peers: value.peers.map(({ token, ...peer }) => ({ ...peer, hasToken: Boolean(token) })),
    share: {
      enabled: value.share.enabled,
      path: value.share.path,
      name: value.share.name,
      maxBytes: value.share.maxBytes,
      storageId: value.share.storageId,
      tokenHint: value.share.token ? `${value.share.token.slice(0, 6)}…` : ''
    }
  };
}

const masterKey = (value = config) => Buffer.from(value.backupKey, 'base64url');
const opaqueId = (hash, value = config) => createHmac('sha256', masterKey(value)).update(`object:${hash}`).digest('hex');
const objectKey = (hash, value = config) => Buffer.from(hkdfSync('sha256', masterKey(value), Buffer.from(hash, 'hex'), Buffer.from('mochimono-peer-object-v1'), 32));
const peerHeaders = peer => ({ authorization: `Bearer ${peer.token}` });

async function peerRequest(peer, path, options = {}) {
  const response = await fetch(`${peer.url}${path}`, {
    ...options,
    headers: { ...peerHeaders(peer), ...(options.headers || {}) },
    duplex: options.body ? 'half' : undefined
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try { message = (await response.json()).error || message; } catch {}
    throw new Error(message);
  }
  return response;
}

async function peerStatus(peer, { allowUnbound = false } = {}) {
  const response = await peerRequest(peer, '/v1/status');
  const status = await response.json();
  if (status.online === false) throw new Error(status.error || 'Remote backup storage is offline');
  if (!status.storageId) throw new Error('Remote backup storage has no identity');
  if (!allowUnbound && (!peer.storageId || peer.storageId !== status.storageId)) throw new Error('A different backup drive is connected to this remote PC');
  return status;
}

async function registerPeer(peer, identity) {
  identity ??= await peerStatus(peer);
  await api('/api/drives/register?summary=0', {
    method: 'POST',
    body: {
      id: peer.id,
      name: peer.name,
      storage: {
        name: peer.name, kind: 'peer', deviceName: `${peer.name}:${peer.storageId || peer.id}`, site: peer.site,
        reliability: peer.reliability, remote: true, encrypted: true,
        machine:identity.machine, failureDomain:identity.failureDomain,
        recoveryReady:config.keySaved === true
      }
    }
  });
}

async function registerLocalBackupLocations(value, backups) {
  for (const backup of backups) {
    const id = backup.meta?.id;
    if (!id) continue;
    let identity;
    try { identity = storageIdentity(backup.path); } catch { continue; }
    const name = backup.meta?.name || basename(backup.path);
    await api('/api/drives/register?summary=0', {
      method:'POST', body:{ id, name, storage:{
        kind:'backup', deviceName:settings.device, site:value.site || settings.device,
        remote:false, encrypted:false, ...identity, place:identity.failureDomain ? value.place || '' : ''
      } }
    }).catch(() => {});
  }
}

const sourceAvailability = () => JSON.stringify([
  ...settings.folders.map(folder => [folder.path, existsSync(folder.path), folder.importId, folder.protected, folder.scope]),
  ...settings.browseFolders.map(path => [path, existsSync(path)])
]);

const windows = platform() === 'win32';
const pathParts = path => path.split(/[\\/]/);
const pathPartKey = part => windows ? part.toLowerCase() : part;
const sameFile = (before, after) => ['dev','ino','size','mtimeMs','ctimeMs'].every(key => before[key] === after[key]);
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

async function verifyBrowserOriginals(data, hashes, domains, progress, request, page) {
  const cache = new Map();
  if (!hashes.size) { browserOriginalHashes = cache; return; }
  progress({ phase:'Fetching browser backup records' });
  const imports = new Map();
  page ||= await request('/api/protection/browser-originals');
  for (;;) {
    canceled();
    for (const file of page.files) {
      const parts = pathParts(file.path);
      if (parts.some(part => !part || part === '.' || part === '..' || (windows && part.includes(':')))) continue;
      if (!imports.has(file.importId)) imports.set(file.importId, []);
      imports.get(file.importId).push({...file, parts});
    }
    if (!page.next) break;
    page = await request(`/api/protection/browser-originals?${new URLSearchParams(page.next)}`);
  }
  const partial = [...imports.values()].filter(files => files.some(file => hashes.has(file.hash)) && files.some(file => !hashes.has(file.hash)));
  if (!partial.length) { browserOriginalHashes = cache; return; }
  const wanted = new Set(partial.flatMap(files => files.filter(file => hashes.has(file.hash)).map(file => file.hash)));
  const locations = new Map(data.locations.map(location => [location.id, location.rootPath]));
  const anchors = new Map();
  for (const [hash, id, path] of data.files) {
    if (!wanted.has(hash) || !locations.has(id)) continue;
    if (!anchors.has(hash)) anchors.set(hash, []);
    anchors.get(hash).push({source:locations.get(id), parts:pathParts(path)});
  }
  let checked = 0, reportedAt = 0;
  progress({ phase:'Checking browser copies', scanned:0, unit:'candidates checked' });
  for (const files of partial) {
    const pending = files.filter(file => !hashes.has(file.hash));
    if (!pending.length) continue;
    const roots = new Map();
    // A matching indexed path and content hash locate the browser folder without walking the disk.
    for (const file of files) {
      for (const anchor of anchors.get(file.hash) || []) {
        const offset = anchor.parts.length - file.parts.length;
        if (offset < 0 || !file.parts.every((part, i) => pathPartKey(part) === pathPartKey(anchor.parts[offset + i]))) continue;
        const path = join(anchor.source, ...anchor.parts.slice(0, offset));
        if (inside(anchor.source, path)) roots.set(path, anchor.source);
      }
    }
    for (const [path, source] of roots) {
      if (pending.every(file => hashes.has(file.hash))) break;
      const [root, sourceRoot] = await Promise.all([realpath(path).catch(() => null), realpath(source).catch(() => null)]);
      if (!root || !sourceRoot || !inside(sourceRoot, root)) continue;
      const disk = await stat(root).catch(() => null);
      if (!disk?.isDirectory()) continue;
      let matched = false;
      for (const file of pending) {
        if (hashes.has(file.hash)) continue;
        canceled();
        checked++;
        if (Date.now() - reportedAt >= 250) {
          progress({ scanned:checked });
          reportedAt = Date.now();
        }
        try {
          const expected = join(root, ...file.parts);
          const candidate = await realpath(expected);
          if (!inside(root, candidate) || isSourceExcluded(source, relative(sourceRoot, expected)) || isSourceExcluded(source, relative(sourceRoot, candidate))) continue;
          const before = await stat(candidate);
          if (!before.isFile() || before.dev !== disk.dev || before.size !== file.size) continue;
          const cached = cache.get(candidate) || browserOriginalHashes.get(candidate);
          const hash = cached && sameFile(cached.info, before) ? cached.hash : await readHash(candidate, {check:canceled});
          if (!sameFile(before, await stat(candidate)) || await realpath(expected) !== candidate) continue;
          cache.set(candidate, {info:before, hash});
          if (hash !== file.hash) continue;
          hashes.add(hash);
          matched = true;
        } catch (error) {
          if (error.canceled) throw error;
        }
      }
      if (matched) domains.add(storageIdentity(root).failureDomain);
    }
  }
  browserOriginalHashes = cache;
}

function sourceCoverageDelta(previous, intents, hashes, retryUnknown) {
  const entries = [], removedPaths = [];
  const added = new Set(hashes === previous.hashes ? [] : [...hashes].filter(hash => !previous.hashes.has(hash)));
  const removedHashes = hashes === previous.hashes ? [] : [...previous.hashes].filter(hash => !hashes.has(hash) && !previous.unknown.has(hash));
  if (intents !== previous.intents) {
    for (const [key, entry] of intents) {
      const before = previous.intents.get(key);
      if (!before || before.hash !== entry.hash || before.size !== entry.size || before.importId !== entry.importId) {
        entries.push(entry);
        if (previous.unknown.has(entry.hash) && hashes.has(entry.hash)) added.add(entry.hash);
      }
    }
    for (const [key, {rootPath, path}] of previous.intents) {
      if (!intents.has(key)) removedPaths.push({ rootPath, path });
    }
  }
  if (retryUnknown) {
    for (const hash of previous.unknown) {
      if (added.size + removedHashes.length >= 2000) break;
      if (hashes.has(hash)) added.add(hash);
    }
  }
  return { entries, removedPaths, addedHashes:[...added], removedHashes };
}

const intentKey = entry => `${entry.rootPath}\0${entry.path}`;

function coverageRecord(snapshot, publication) {
  return { ...publication, snapshot:{ ...snapshot, byPath:[...snapshot.byPath.values()], verifiedHashes:[...snapshot.verifiedHashes] } };
}

function restoreCoverageCheckpoint(checkpoint, target) {
  const stored = checkpoint.read();
  if (!stored || stored.snapshot.snapshot.target !== target) return;
  const { snapshot, ...publication } = stored.snapshot;
  const { progress, unknown } = stored;
  snapshot.byPath = new Map(snapshot.byPath.map(entry => [intentKey(entry), entry]));
  snapshot.verifiedHashes = new Set(snapshot.verifiedHashes);
  if (progress.complete) {
    sourceCoverage = { scanId:publication.scanId, unknown, checkedUnknownAt:progress.checkedUnknownAt,
      target, placement:snapshot.placement, intents:snapshot.byPath, hashes:snapshot.verifiedHashes, browserCopies:snapshot.browserCopies };
    return;
  }
  pendingFullCoverage = { ...publication, ...progress, snapshot, unknown, restored:true,
    intents:[...snapshot.byPath.values()], hashes:[...snapshot.verifiedHashes] };
}

function finishSourceCoverage(published, snapshot) {
  const { target, placement, byPath, verifiedHashes, revision, availability, browserRevision, browserCopies } = snapshot;
  if (target !== sourceTarget()) throw new Error('Cloud connection changed during backup coverage update');
  sourceCoverage = { ...published, target, placement, intents:byPath, hashes:verifiedHashes, browserCopies };
  pendingFullCoverage = coverageRetry = undefined;
  lastSourceRevision = revision;
  lastSourceAvailability = availability;
  lastBrowserIntentRevision = browserRevision;
  lastSourceSyncAt = Date.now();
  return true;
}

function deferSourceCoverage(target, error) {
  const delay = coverageRetry?.target === target ? Math.min(coverageRetry.delay * 2, 5 * 60_000) : 60_000;
  coverageRetry = { target, delay, at:Date.now() + delay, error:error.message, status:error.status };
}

async function syncSourceReplicas(value, force = false, update, manual = false) {
  const target = sourceTarget();
  if (!settings.token || (!manual && !force && coverageRetry?.target === target && Date.now() < coverageRetry.at)) return false;
  let publishing = false;
  const progress = patch => {
    const next = patch.phase ? {
      current:'', checked:0, total:0, scanned:null, unit:'', coverage:true, indeterminate:!patch.total, ...patch
    } : patch;
    update?.(next);
    if (publishing) {
      sourceSyncProgress = { ...sourceSyncProgress, ...next };
      sourceSyncObserver?.(sourceSyncProgress);
    }
  };
  const request = async (path, options) => {
    if (target !== sourceTarget()) throw new Error('Cloud connection changed during backup coverage update');
    const showWait = Boolean(sourceSyncProgress);
    if (showWait) progress({ serverWaitSince:Date.now() });
    try { return await api(path, options); }
    finally { if (showWait) progress({ serverWaitSince:null }); }
  };
  const revision=syncIndexRevision(SYNC_INDEX_PATH, { coverage:true });
  const availability=sourceAvailability();
  const browserRevision = browserIntentRevision;
  const unchanged = !force && lastSourceSyncAt && sourceCoverage?.target === target && revision === lastSourceRevision &&
    availability === lastSourceAvailability && browserRevision === lastBrowserIntentRevision;
  if (!manual && unchanged && Date.now() - lastSourceSyncAt < SOURCE_SYNC_MS) return true;
  if (!unchanged) progress({ phase:'Checking Cloud connection', serverWaitSince:Date.now() });
  const connection = await serverState();
  if (!unchanged) progress({ serverWaitSince:null });
  if (!connection.online) {
    const error = Object.assign(new Error(connection.error || 'Cloud unavailable'), {status:connection.status});
    deferSourceCoverage(target, error);
    if (manual) throw error;
    return false;
  }
  if (sourceSyncPromise) {
    const observe = update && (patch => {
      if (!currentJob()?.cancelRequested) update(patch);
    });
    if (observe) sourceSyncObserver = observe;
    try {
      observe?.(sourceSyncProgress);
      await sourceSyncPromise;
    } finally {
      if (sourceSyncObserver === observe) sourceSyncObserver = undefined;
    }
    return syncSourceReplicas(value, force, update, manual);
  }
  publishing = true;
  sourceSyncProgress = undefined;
  let resumed = false, restoredPending = false, checkpoint;
  sourceSyncPromise = (async () => {
    checkpoint = openSourceCoverageCheckpoint(SYNC_INDEX_PATH);
    if (!coverageCheckpointLoaded) {
      restoreCoverageCheckpoint(checkpoint, target);
      coverageCheckpointLoaded = true;
    }
    const site = value.site || settings.device;
    const place = value.place || '';
    const pending = pendingFullCoverage;
    restoredPending = pending?.restored;
    if (!force && pending?.snapshot.target === target && pending.snapshot.availability === availability &&
        (!restoredPending || pending.snapshot.revision === revision) && pending.site === site && pending.identity.place === place) {
      resumed = true;
      return finishSourceCoverage(await publishFullSourceCoverage(pending, progress, request, checkpoint), pending.snapshot);
    }
    if (pending) checkpoint.clear();
    pendingFullCoverage = undefined;
    const previous = sourceCoverage;
    // Periodic confirmations still discover browser-side changes, but don't rebuild
    // the native inventory when there are no browser copies to reconcile.
    const browserPage = unchanged ? await request('/api/protection/browser-originals') : null;
    const reuseNative = browserPage?.files.length === 0 && previous.browserCopies === false;
    let data;
    if (!reuseNative) {
      progress({ phase:'Reading local backup index', scanned:0, unit:'indexed paths' });
      data = await localLocationSnapshot({ contentOnly:true, onPage:scanned => {
        if (!currentJob()?.cancelRequested) progress({ scanned });
      } });
    }
    canceled();
    const domains = new Set();
    for (const location of data?.locations || localFolders()) {
      if (!location.available) continue;
      try { domains.add(storageIdentity(location.rootPath).failureDomain); } catch { domains.add(''); }
    }
    const verifiedHashes = data ? new Set(data.files.map(([hash]) => hash).filter(hash => /^[a-f0-9]{64}$/.test(hash))) : previous.hashes;
    const indexedHashes = verifiedHashes.size;
    if (data) await verifyBrowserOriginals(data, verifiedHashes, domains, progress, request, browserPage);
    const browserCopies = verifiedHashes.size > indexedHashes;
    const identity = { machine:storageMachine, failureDomain:domains.size === 1 ? [...domains][0] : '', place };
    const placement = JSON.stringify([site, identity]);
    let byPath = previous?.intents;
    if (force || previous?.target !== target || revision !== lastSourceRevision || availability !== lastSourceAvailability) {
      progress({ phase:'Preparing backup records', scanned:0, unit:'paths prepared' });
      const intents = await protectionIntents(scanned => progress({ scanned }));
      byPath = new Map(intents.map(entry => [intentKey(entry), entry]));
    }
    const scanId = randomUUID();
    const device = encodeURIComponent(settings.device);
    let published;
    if (previous?.target === target && previous.placement === placement) {
      const retryUnknown = manual || force || Date.now() - previous.checkedUnknownAt >= SOURCE_SYNC_MS;
      const delta = sourceCoverageDelta(previous, byPath, verifiedHashes, retryUnknown);
      const paths = delta.entries.length + delta.removedPaths.length;
      const copies = delta.addedHashes.length + delta.removedHashes.length;
      const body = { base:previous.scanId, scanId, ...delta };
      if (paths <= 1500 && copies <= 2000 && Buffer.byteLength(JSON.stringify(body)) < 4 * 1024 * 1024) {
        const unknown = new Set([...previous.unknown].filter(hash => verifiedHashes.has(hash)));
        try {
          if (paths || copies) progress({ phase:'Publishing backup changes', total:paths || copies, unit:paths ? 'paths' : 'hashes' });
          const result = paths || copies
            ? await request(`/api/protection/source-coverage/${device}`, { method:'POST', body })
            : { scanId:previous.scanId, unknown:[] };
          for (const hash of delta.addedHashes) unknown.delete(hash);
          for (const hash of result.unknown) unknown.add(hash);
          if (paths || copies) progress({ checked:paths || copies });
          published = { scanId:result.scanId, unknown,
            checkedUnknownAt:retryUnknown ? Date.now() : previous.checkedUnknownAt };
        } catch (error) {
          if (error.status !== 409) throw error;
          sourceCoverage = undefined;
        }
      }
    }
    const snapshot = { target, placement, byPath, verifiedHashes, revision, availability, browserRevision, browserCopies };
    if (!published) {
      sourceCoverage = undefined;
      const publication = { device, scanId, site, identity };
      const cursor = { intentOffset:0, replicaOffset:0, intentsFinalized:false };
      checkpoint.replace(coverageRecord(snapshot, publication), cursor);
      pendingFullCoverage = { ...publication, ...cursor, snapshot, intents:[...byPath.values()], hashes:[...verifiedHashes], unknown:new Set() };
      published = await publishFullSourceCoverage(pendingFullCoverage, progress, request, checkpoint);
    } else if (published.scanId !== previous.scanId) {
      checkpoint.replace(coverageRecord(snapshot, { scanId:published.scanId }),
        { complete:true, checkedUnknownAt:published.checkedUnknownAt }, [...published.unknown]);
    }
    return finishSourceCoverage(published, snapshot);
  })().catch(error => {
    lastSourceSyncAt = 0;
    if (!error.canceled) {
      if (!retryableCoverageError(error) && pendingFullCoverage) {
        checkpoint?.clear();
        pendingFullCoverage = undefined;
      }
      deferSourceCoverage(target, error);
    }
    throw error;
  }).finally(() => {
    sourceSyncPromise = null;
    sourceSyncProgress = undefined;
    checkpoint?.close();
  });
  const complete = await sourceSyncPromise;
  if (resumed && complete) {
    if (restoredPending) {
      // The browser intent counter only covers changes seen by this process.
      lastSourceRevision = -1;
      lastSourceSyncAt = 0;
    }
    if (lastSourceRevision !== syncIndexRevision(SYNC_INDEX_PATH, { coverage:true }) ||
        lastSourceAvailability !== sourceAvailability() || lastBrowserIntentRevision !== browserIntentRevision) {
      return syncSourceReplicas(value, false, update);
    }
  }
  return complete;
}

async function publishFullSourceCoverage(pending, progress, request, checkpoint) {
  const { intents, hashes, device, scanId, site, identity, unknown } = pending;
  const saveCursor = (missing, offset) => checkpoint.advance({ intentOffset:pending.intentOffset,
    replicaOffset:pending.replicaOffset, intentsFinalized:pending.intentsFinalized }, missing, offset);
  if (!pending.intentsFinalized) {
    progress({ phase:'Recording protection coverage', checked:pending.intentOffset, total:intents.length, unit:'paths' });
    while (pending.intentOffset < intents.length) {
      canceled();
      const offset = pending.intentOffset;
      const entries = intents.slice(offset, offset + 1500);
      await request(`/api/protection/intents/${device}`, { method:'POST', body:{ scanId, begin:offset === 0, entries } });
      pending.intentOffset += entries.length;
      saveCursor();
      progress({ checked:pending.intentOffset });
    }
    progress({ phase:'Finalizing protection coverage' });
    await request(`/api/protection/intents/${device}`, {
      method:'POST', body:{ scanId, begin:!intents.length, entries:[], final:true }
    });
    pending.intentsFinalized = true;
    saveCursor();
  }

  progress({ phase:'Publishing local copies', checked:pending.replicaOffset, total:hashes.length, unit:'hashes' });
  while (pending.replicaOffset < hashes.length) {
    canceled();
    const offset = pending.replicaOffset;
    const batch = hashes.slice(offset, offset + 2000);
    const result = await request(`/api/protection/source-replicas/${device}`, {
      method:'POST', body:{ scanId, begin:offset === 0, site, ...identity, hashes:batch }
    });
    for (const hash of result.unknown) unknown.add(hash);
    pending.replicaOffset += batch.length;
    saveCursor(result.unknown, offset);
    progress({ checked:pending.replicaOffset });
  }
  progress({ phase:'Finalizing local copies' });
  await request(`/api/protection/source-replicas/${device}`, {
    method:'POST', body:{ scanId, begin:!hashes.length, site, ...identity, hashes:[], final:true }
  });
  const checkedUnknownAt = Date.now();
  checkpoint.advance({ complete:true, checkedUnknownAt });
  return { scanId, unknown, checkedUnknownAt };
}

async function encryptedBody(hash, source, expectedSize, nonce) {
  const digest = createHash('sha256');
  let size = 0;
  const cipher = createCipheriv('aes-256-gcm', objectKey(hash), nonce);
  async function* chunks() {
    yield HEADER;
    yield nonce;
    for await (const chunk of source) {
      canceled();
      digest.update(chunk);
      size += chunk.length;
      const out = cipher.update(chunk);
      if (out.length) yield out;
    }
    const final = cipher.final();
    if (final.length) yield final;
    yield cipher.getAuthTag();
    if (digest.digest('hex') !== hash || size !== Number(expectedSize)) throw new Error(`Source verification failed for ${hash}`);
  }
  return Readable.from(chunks());
}

async function uploadPeerObject(peer, object, update) {
  const response = await api(`/api/objects/${object.hash}`);
  if (!response.body) throw new Error(`Object unavailable: ${object.hash}`);
  const nonce = randomBytes(12);
  const source = Readable.fromWeb(response.body);
  source.on('error', () => {});
  const body = await encryptedBody(object.hash, source, Number(object.size), nonce);
  update({ phase: `Encrypting to ${peer.name}`, current: object.hash.slice(0, 12) });
  await peerRequest(peer, `/v1/objects/${opaqueId(object.hash)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream', 'content-length': String(Number(object.size) + HEADER_BYTES + TAG_BYTES) },
    body
  });
}

async function downloadEncryptedPeerObject(peer, hash, expectedSize) {
  const response = await peerRequest(peer, `/v1/objects/${opaqueId(hash)}`);
  if (!response.body) throw new Error(`Encrypted backup unavailable: ${hash}`);
  const tmpDir = join(CONFIG_DIR, 'tmp');
  await mkdir(tmpDir, { recursive: true });
  const path = join(tmpDir, `peer-${process.pid}-${Date.now()}-${opaqueId(hash)}`);
  const source = Readable.fromWeb(response.body);
  source.on('error', () => {});
  await pipeline(source, createWriteStream(path, { flags: 'wx' }));
  const wanted = Number(expectedSize) + HEADER_BYTES + TAG_BYTES;
  if (Number((await stat(path)).size) !== wanted) {
    await rm(path, { force: true }).catch(() => {});
    throw new Error(`Encrypted backup size mismatch for ${hash}`);
  }
  return path;
}

async function verifyEncryptedPeerObject(peer, object) {
  const encrypted = await downloadEncryptedPeerObject(peer, object.hash, object.size);
  let handle;
  try {
    handle = await open(encrypted, 'r');
    const prefix = Buffer.alloc(HEADER_BYTES);
    const tag = Buffer.alloc(TAG_BYTES);
    await handle.read(prefix, 0, prefix.length, 0);
    await handle.read(tag, 0, tag.length, HEADER_BYTES + Number(object.size));
    if (!prefix.subarray(0, HEADER.length).equals(HEADER)) throw new Error('Unknown encrypted backup format');
    const decipher = createDecipheriv('aes-256-gcm', objectKey(object.hash), prefix.subarray(HEADER.length));
    decipher.setAuthTag(tag);
    const digest = createHash('sha256');
    let bytes = 0;
    const source = driveReadStream(encrypted, { start: HEADER_BYTES, end: HEADER_BYTES + Number(object.size) - 1 }).pipe(decipher);
    for await (const chunk of source) {
      canceled();
      digest.update(chunk);
      bytes += chunk.length;
    }
    if (bytes !== Number(object.size) || digest.digest('hex') !== object.hash) throw new Error(`Decrypted backup verification failed for ${object.hash}`);
    return true;
  } finally {
    try { await handle?.close(); } catch {}
    await rm(encrypted, { force: true }).catch(() => {});
  }
}

async function repairFromPeer(peer, object, update) {
  await peerStatus(peer);
  const encrypted = await downloadEncryptedPeerObject(peer, object.hash, object.size);
  let handle;
  try {
    handle = await open(encrypted, 'r');
    const prefix = Buffer.alloc(HEADER_BYTES);
    const tag = Buffer.alloc(TAG_BYTES);
    await handle.read(prefix, 0, prefix.length, 0);
    await handle.read(tag, 0, tag.length, HEADER_BYTES + Number(object.size));
    if (!prefix.subarray(0, HEADER.length).equals(HEADER)) throw new Error('Unknown encrypted backup format');
    const nonce = prefix.subarray(HEADER.length);
    const decipher = createDecipheriv('aes-256-gcm', objectKey(object.hash), nonce);
    decipher.setAuthTag(tag);
    const digest = createHash('sha256');
    let bytes = 0;
    const verify = new Transform({
      transform(chunk, encoding, callback) {
        digest.update(chunk);
        bytes += chunk.length;
        callback(null, chunk);
      },
      flush(callback) {
        if (bytes !== Number(object.size) || digest.digest('hex') !== object.hash) callback(new Error(`Decrypted backup verification failed for ${object.hash}`));
        else callback();
      }
    });
    update({ phase: `Restoring from ${peer.name}`, current: object.hash.slice(0, 12) });
    const body = driveReadStream(encrypted, { start: HEADER_BYTES, end: HEADER_BYTES + Number(object.size) - 1 }).pipe(decipher).pipe(verify);
    await api(`/api/integrity/repair/${object.hash}`, {
      method: 'PUT', headers: { 'content-length': String(object.size) }, body
    });
    return true;
  } finally {
    try { await handle?.close(); } catch {}
    await rm(encrypted, { force: true }).catch(() => {});
  }
}

async function repairPrimaryFromPeers(peers, update) {
  if (!peers.length) return 0;
  let after = '';
  let repaired = 0;
  do {
    canceled();
    const page = await api(`/api/integrity/bad?limit=500&after=${encodeURIComponent(after)}`).catch(() => ({ objects: [] }));
    for (const object of page.objects || []) {
      const state = await api(`/api/protection/objects/${object.hash}`).catch(() => null);
      const ids = new Set((state?.copies || []).filter(copy => copy.kind === 'peer' && copy.verified).map(copy => copy.id));
      for (const peer of peers.filter(item => ids.has(item.id))) {
        try {
          if (await repairFromPeer(peer, object, update)) { repaired++; break; }
        } catch {}
      }
    }
    after = page.nextAfter || '';
  } while (after);
  return repaired;
}

const backupObjectPath = (root, hash) => join(resolve(root), '.mochimono', 'objects', hash.slice(0, 2), hash);
const backupInventoryPath = root => join(resolve(root), '.mochimono', 'inventory.sqlite');
const backupCatalogPath = root => join(resolve(root), '.mochimono', 'catalog.sqlite');

function openBackupInventory(root) {
  const db = new DatabaseSync(backupInventoryPath(root), { timeout: 5000 });
  db.exec(`
    PRAGMA journal_mode=DELETE;
    PRAGMA synchronous=FULL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS objects(hash TEXT PRIMARY KEY,size INTEGER NOT NULL,stored_at TEXT NOT NULL,verified_at TEXT) STRICT;
  `);
  return db;
}

const hashFile = path => readHash(path, { check:canceled });

async function downloadPrimary(hash, size, destination) {
  const response = await api(`/api/objects/${hash}`);
  if (!response.body) throw new Error(`Object unavailable: ${hash}`);
  const temp = `${destination}.tmp-${process.pid}-${Date.now()}`;
  await mkdir(dirname(destination), { recursive: true });
  const digest = createHash('sha256');
  let bytes = 0;
  const verify = new Transform({
    transform(chunk, encoding, callback) {
      waitForBackgroundWork().then(()=>{
        digest.update(chunk);bytes+=chunk.length;callback(null,chunk);
      }).catch(callback);
    }
  });
  const source = Readable.fromWeb(response.body);
  source.on('error', () => {});
  try {
    await pipeline(source, verify, createWriteStream(temp, { flags: 'wx' }));
    if (bytes !== Number(size) || digest.digest('hex') !== hash) throw new Error(`Verification failed for ${hash}`);
    await installFile(temp, destination);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function saveBackupCatalog(root) {
  const response = await api('/api/catalog/export');
  const target = backupCatalogPath(root);
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  const source = Readable.fromWeb(response.body);
  source.on('error', () => {});
  try {
    await pipeline(source, createWriteStream(temp, { flags: 'wx' }));
    await installFile(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function localBackupSpace(path, quotaBytes = 0, usedBytes = 0) {
  const fs = await statfs(path);
  const freeBytes = Math.max(0, Number(fs.bavail) * Number(fs.bsize));
  const reserveBytes = Math.min(
    freeBytes,
    Math.min(LOCAL_BACKUP_RESERVE_MAX, Math.max(LOCAL_BACKUP_RESERVE_MIN, Math.floor(freeBytes * .02)))
  );
  const diskBudget = Math.max(0, freeBytes - reserveBytes);
  const quota = Math.max(0, Number(quotaBytes) || 0);
  const quotaBudget = quota ? Math.max(0, quota - Math.max(0, Number(usedBytes) || 0)) : diskBudget;
  return { freeBytes, reserveBytes, budgetBytes:Math.min(diskBudget, quotaBudget), quotaBytes:quota };
}

function noSpace(error) {
  return error?.code === 'ENOSPC' || /no space|not enough free space|disk full|ENOSPC/i.test(String(error?.message || ''));
}

async function consumeLocalBackupDeletions(backup) {
  const id = backup.meta?.id;
  if (!id) return 0;
  const page = await api(`/api/protection/deletions/${encodeURIComponent(id)}`).catch(() => ({ deletions: [] }));
  if (!page.deletions?.length) return 0;
  const db = openBackupInventory(backup.path);
  const done = [];
  try {
    const forget = db.prepare('DELETE FROM objects WHERE hash=?');
    for (const item of page.deletions) {
      try {
        await rm(backupObjectPath(backup.path, item.hash), { force: true });
        forget.run(item.hash);
        done.push(item.hash);
      } catch {}
    }
  } finally { db.close(); }
  if (done.length) await api(`/api/protection/deletions/${encodeURIComponent(id)}/ack`, { method: 'POST', body: { hashes: done } }).catch(() => {});
  return done.length;
}

async function protectLocalBackup(backup, update, objects) {
  const id = backup.meta?.id;
  if (!id) return { copied: 0, copiedBytes: 0, already: 0, skipped: 0, skippedBytes: 0, capacityLimited: false };
  const name = backup.meta?.name || basename(backup.path);
  const space = await localBackupSpace(backup.path, backup.meta?.quotaBytes, backup.local?.bytes);
  let budgetBytes = space.budgetBytes;
  const db = openBackupInventory(backup.path);
  const find = db.prepare('SELECT hash,size,verified_at AS verifiedAt FROM objects WHERE hash=?');
  const save = db.prepare(`INSERT INTO objects(hash,size,stored_at,verified_at) VALUES(?,?,?,?)
    ON CONFLICT(hash) DO UPDATE SET size=excluded.size,stored_at=excluded.stored_at,verified_at=excluded.verified_at`);
  let copied = 0;
  let copiedBytes = 0;
  let already = 0;
  let skipped = 0;
  let skippedBytes = 0;
  let capacityLimited = false;
  let touched = false;
  const completedReplicas = [];
  try {
      for (const object of objects) {
        await waitForBackgroundWork();
        canceled();
        const destination = backupObjectPath(backup.path, object.hash);
        const local = find.get(object.hash);
        const size = Math.max(0, Number(object.size) || 0);
        let present = false;
        if (local && existsSync(destination)) {
          try {
            const info = await stat(destination);
            present = info.isFile() && Number(info.size) === size && await hashFile(destination) === object.hash;
          } catch {}
        }

        if (!present && size > budgetBytes) {
          skipped++;
          skippedBytes += size;
          capacityLimited = true;
          update({
            phase: `${name} needs space`, current: object.hash.slice(0, 12),
            copied, copiedBytes, already, skipped, skippedBytes,
            remainingCapacityBytes: budgetBytes, capacityLimited: true
          });
          break;
        }

        const timestamp = now();
        if (!present) {
          update({
            phase: `Backing up to ${name}`, current: object.hash.slice(0, 12),
            copied, copiedBytes, already, skipped, skippedBytes,
            remainingCapacityBytes: budgetBytes
          });
          try {
            await downloadPrimary(object.hash, size, destination);
          } catch (error) {
            if (!noSpace(error)) throw error;
            skipped++;
            skippedBytes += size;
            capacityLimited = true;
            budgetBytes = 0;
            update({
              phase: `${name} is full`, current: object.hash.slice(0, 12),
              copied, copiedBytes, already, skipped, skippedBytes,
              remainingCapacityBytes: 0, capacityLimited: true
            });
            break;
          }
          copied++;
          copiedBytes += size;
          budgetBytes = Math.max(0, budgetBytes - size);
        } else already++;

        save.run(object.hash, size, timestamp, timestamp);
        completedReplicas.push({ hash:object.hash, verifiedAt:timestamp });
        touched = true;
        if (settings.workMode === 'idle') await sleep(120);
      }
  } finally { db.close(); }

  if (touched) {
    try {
      await saveBackupCatalog(backup.path);
      for (let offset=0; offset<completedReplicas.length; offset+=1000) {
        await api(`/api/drives/${encodeURIComponent(id)}/replicas`, { method:'POST', body:{ replicas:completedReplicas.slice(offset,offset+1000) } });
      }
    }
    catch (error) {
      if (!noSpace(error)) throw error;
      capacityLimited = true;
      update({
        phase: `${name} is full · existing catalog kept`, copied, copiedBytes, already,
        skipped, skippedBytes, remainingCapacityBytes: budgetBytes, capacityLimited: true
      });
    }
  }
  return { copied, copiedBytes, already, skipped, skippedBytes, capacityLimited, remainingCapacityBytes: budgetBytes };
}

async function consumePeerDeletions(peer) {
  const page = await api(`/api/protection/deletions/${encodeURIComponent(peer.id)}`).catch(() => ({ deletions: [] }));
  const done = [];
  for (const item of page.deletions || []) {
    canceled();
    const response = await fetch(`${peer.url}/v1/objects/${opaqueId(item.hash)}`, { method: 'DELETE', headers: peerHeaders(peer) }).catch(() => null);
    if (response?.ok || response?.status === 404) done.push(item.hash);
  }
  if (done.length) await api(`/api/protection/deletions/${encodeURIComponent(peer.id)}/ack`, { method: 'POST', body: { hashes: done } });
}

async function updatePeer(peer, update, objects) {
  await peerStatus(peer);
  let copied = 0;
  let copiedBytes = 0;
  for (const object of objects) {
      canceled();
      await uploadPeerObject(peer, object, update);
      const verifiedAt = now();
      await api(`/api/drives/${encodeURIComponent(peer.id)}/replicas`, {
        method: 'POST', body: { replicas: [{ hash: object.hash, verifiedAt }] }
      });
      copied++;
      copiedBytes += Number(object.size) || 0;
      update({ phase: `Backing up to ${peer.name}`, copied, copiedBytes, current: object.hash.slice(0, 12) });
      if (settings.workMode === 'idle') await sleep(120);
  }
  peer.lastBackupAt = now();
  await persist();
  return { copied, copiedBytes };
}

async function reportPeerVerification(peer, good, bad) {
  for (let offset = 0; offset < good.length; offset += 1000) {
    await api(`/api/drives/${encodeURIComponent(peer.id)}/replicas`, { method:'POST', body:{ replicas:good.slice(offset, offset + 1000) } });
  }
  for (let offset = 0; offset < bad.length; offset += 1000) {
    await api(`/api/drives/${encodeURIComponent(peer.id)}/replicas/remove`, { method:'POST', body:{ hashes:bad.slice(offset, offset + 1000) } });
  }
}

async function verifyPeer(peer, update) {
  await peerStatus(peer);
  let after = '';
  let checked = 0;
  let verified = 0;
  let bad = 0;
  const good = [];
  const failed = [];
  do {
    canceled();
    const page = await api(`/api/drives/${encodeURIComponent(peer.id)}/files?after=${encodeURIComponent(after)}&limit=200`);
    for (const object of page.files || []) {
      canceled();
      update({ phase:`Verifying ${peer.name}`, current:object.hash.slice(0, 12), checked, verified, bad });
      try {
        await verifyEncryptedPeerObject(peer, object);
        good.push({ hash:object.hash, verifiedAt:now() });
        verified++;
      } catch (error) {
        if (error.canceled) throw error;
        failed.push(object.hash);
        bad++;
      }
      checked++;
      if (good.length + failed.length >= 100) {
        await reportPeerVerification(peer, good.splice(0), failed.splice(0));
      }
      if (settings.workMode === 'idle') await sleep(80);
    }
    after = page.nextAfter || '';
  } while (after);
  if (good.length || failed.length) await reportPeerVerification(peer, good, failed);
  update({ phase:'Done', checked, verified, bad });
  return { checked, verified, bad };
}

const sourceDeletionPage = () => api(`/api/protection/source-deletions/${encodeURIComponent(settings.device)}`).catch(() => ({ deletions:[] }));

async function consumeSourceDeletions(page) {
  page ??= await sourceDeletionPage();
  const done = [];
  for (const item of page.deletions || []) {
    canceled();
    const local = localLocations(item.hash);
    const definitions = new Map((local.locations || []).map(location => [location.id, location]));
    let failed = false;
    for (const [, locationId, relativePath] of local.files || []) {
      const location = definitions.get(locationId);
      const root = location?.rootPath;
      if (!root) continue;
      const base = resolve(root);
      const target = resolve(base, ...String(relativePath || '').replaceAll('\\', '/').split('/').filter(Boolean));
      const key = value => platform() === 'win32' ? value.toLowerCase() : value;
      const inside = key(target) === key(base) || key(target).startsWith(`${key(base)}${platform() === 'win32' ? '\\' : '/'}`);
      if (!inside || !existsSync(target)) continue;
      try { await rm(target, { force: true }); }
      catch { failed = true; }
    }
    if (!failed) done.push(item.hash);
  }
  if (done.length) await api(`/api/protection/source-deletions/${encodeURIComponent(settings.device)}/ack`, { method: 'POST', body: { hashes: done } }).catch(() => {});
  return done.length;
}

async function reachableVerifiedOriginals(state, value) {
  const object = state.object;
  const attached = new Map((await backupLocations()).map(item => [item.meta?.id,item]));
  const { verifyReachableFriendOriginal } = await import('./friend-storage.js');
  const verified = [];
  for (const copy of state.copies) {
    if (!copy.verified || copy.representation !== 'original' || copy.kind === 'source' || copy.reliability === 'low' || (copy.encrypted && !copy.recoveryReady)) continue;
    try {
      if (copy.kind === 'primary') {
        const response = await api(`/api/objects/${object.hash}`,{signal:AbortSignal.timeout(10*60_000)});
        const digest = createHash('sha256');
        let size = 0;
        for await (const chunk of response.body) { digest.update(chunk); size += chunk.length; }
        if (size !== object.size || digest.digest('hex') !== object.hash) continue;
      } else if (copy.kind === 'backup') {
        const disk = attached.get(copy.id);
        if (!disk || (copy.failureDomain && storageIdentity(disk.path).failureDomain !== copy.failureDomain)) continue;
        const path = backupObjectPath(disk.path,object.hash);
        if (!existsSync(backupCatalogPath(disk.path)) || (await stat(path)).size !== object.size || await readHash(path) !== object.hash) continue;
      } else if (copy.kind === 'peer') {
        const peer = value.peers.find(item => item.id === copy.id && item.enabled !== false);
        if (peer) {
          const identity = await peerStatus(peer);
          if (copy.failureDomain && identity.failureDomain !== copy.failureDomain) continue;
          await verifyEncryptedPeerObject(peer,object);
        } else if (!(await verifyReachableFriendOriginal(copy,object))) continue;
      } else continue;
      verified.push(copy);
      if (evaluateBackup(state.target,verified).meets) break;
    } catch { /* An unreachable or unreadable copy cannot make this action safe. */ }
  }
  return verified;
}

async function protectionWork(value, manual = false) {
  const checkSources = Boolean(settings.token && settings.folders.length && (manual || sourceCoverage?.target !== sourceTarget() ||
    Date.now() - lastSourceSyncAt >= SOURCE_SYNC_MS || lastSourceRevision !== syncIndexRevision(SYNC_INDEX_PATH, { coverage:true }) ||
    lastSourceAvailability !== sourceAvailability() || lastBrowserIntentRevision !== browserIntentRevision));
  const [backups, deletionPage, friends] = await Promise.all([backupLocations(), sourceDeletionPage(), import('./friend-storage.js')]);
  attachedBackupTargets = backups.length > 0;
  if (!checkSources && !attachedBackupTargets && !deletionPage.deletions?.length && !value.peers.some(peer => peer.enabled !== false) && !friends.hasFriendBackupTargets()) return null;
  return { backups, deletionPage, checkSources };
}

async function runProtection(update, automatic, { backups, deletionPage, checkSources }) {
  const value = await loadConfig();
  const mode = value.background;
  if (mode === 'paused' && automatic) return { skipped: true };
  let previousPriority = null;
  if (automatic || settings.workMode === 'idle') {
    try {
      previousPriority = getPriority(process.pid);
      setPriority(process.pid, Math.max(10, previousPriority));
    } catch {}
  }
  try {
    update({ phase:'Checking backup locations', current:'', checked:0, total:0, scanned:null, unit:'', coverage:false, indeterminate:true });
    const deletedSources = await consumeSourceDeletions(deletionPage);
    const enabledPeers = value.peers.filter(peer => peer.enabled !== false);
    const primaryRepaired = await repairPrimaryFromPeers(enabledPeers, update);
    await registerLocalBackupLocations(value, backups);
    const destinations = [];
    for (const backup of backups) {
      if (!backup.meta?.id) continue;
      await consumeLocalBackupDeletions(backup);
      const {budgetBytes:budget} = await localBackupSpace(backup.path,backup.meta.quotaBytes,backup.local?.bytes);
      destinations.push({id:backup.meta.id,budget});
    }
    for (const peer of enabledPeers) {
      try {
        const storage = await peerStatus(peer);
        await registerPeer(peer, storage);
        await consumePeerDeletions(peer);
        const budget = Math.min(storage.freeBytes, storage.maxBytes ? Math.max(0,storage.maxBytes - storage.bytes) : Infinity);
        destinations.push({id:peer.id,budget,overhead:HEADER_BYTES + TAG_BYTES});
      } catch (error) { update({phase:`${peer.name} unavailable`,current:error.message}); }
    }
    const { friendPlanningDestinations, protectFriendBackups } = await import('./friend-storage.js');
    destinations.push(...await friendPlanningDestinations());
    if ((checkSources || destinations.length) && !await syncSourceReplicas(value, false, update, !automatic)) return { skipped:true };
    if (destinations.length) {
      update({ phase:'Planning backup copies', current:'', coverage:false, checked:0, total:0, scanned:null, indeterminate:true });
    }
    const plan = destinations.length ? await requestBackupPlan(destinations)
      : { space:[], destinations:[] };
    placementSpace = plan.space;
    const planned = new Map(plan.destinations.map(item => [item.id,item.objects]));
    let copied = 0;
    let copiedBytes = 0;
    let skipped = 0;
    let skippedBytes = 0;
    let capacityLimitedTargets = 0;
    for (const backup of backups) {
      canceled();
      const objects = planned.get(backup.meta?.id);
      if (!objects?.length) continue;
      const result = await protectLocalBackup(backup, update, objects);
      copied += result.copied;
      copiedBytes += result.copiedBytes;
      skipped += result.skipped;
      skippedBytes += result.skippedBytes;
      if (result.capacityLimited) capacityLimitedTargets++;
      if (settings.workMode === 'idle') await sleep(250);
    }
    for (const peer of enabledPeers) {
      canceled();
      try {
        const objects = planned.get(peer.id);
        if (!objects?.length) continue;
        const result = await updatePeer(peer, update, objects);
        copied += result.copied;
        copiedBytes += result.copiedBytes;
      } catch (error) {
        update({ phase: `${peer.name} unavailable`, current: error.message });
        if (!automatic) throw error;
      }
    }
    const friends = await protectFriendBackups(update, planned);
    copied+=friends.copied;copiedBytes+=friends.copiedBytes;
    skipped+=friends.skipped;skippedBytes+=friends.skippedBytes;
    update({
      phase: skipped || placementSpace.length ? 'More backup space needed' : 'Done',
      copied, copiedBytes, skipped, skippedBytes, capacityLimited: Boolean(skipped)
    });
    return {
      copied, copiedBytes, skipped, skippedBytes, capacityLimitedTargets,
      deletedSources, primaryRepaired, targets: backups.length + enabledPeers.length
    };
  } finally {
    if (previousPriority !== null) try { setPriority(process.pid, previousPriority); } catch {}
  }
}

function runCommand(command, args, env = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore', env: { ...process.env, ...env } });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolvePromise() : reject(new Error(`${command} failed (${code})`)));
  });
}

async function sendToTrash(path) {
  path = resolve(path);
  if (platform() === 'win32') {
    const script = "$ErrorActionPreference='Stop'; $bin=(New-Object -ComObject Shell.Application).NameSpace(10); if (!$bin) { throw 'Recycle Bin unavailable' }; $bin.MoveHere($env:MOCHI_PATH)";
    await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { MOCHI_PATH: path });
  } else if (platform() === 'darwin') {
    await runCommand('osascript', ['-e', 'on run argv', '-e', 'tell application "Finder" to move (POSIX file (item 1 of argv) as alias) to trash', '-e', 'end run', path]);
  } else {
    await runCommand('gio', ['trash', path]);
  }
  // The Windows shell move may complete asynchronously.
  for (let i = 0; i < 20 && existsSync(path); i++) await sleep(100);
  if (existsSync(path)) throw new Error('The file could not be moved to Trash');
}

const blocked = message => Object.assign(new Error(message),{status:409});
async function freeLocalCandidate(hash) {
  const candidate = localCandidates([hash]).get(hash);
  if (!candidate) return null;
  try {
    const info = await lstat(candidate.path);
    const path = await realpath(candidate.path);
    const root = await realpath(candidate.root);
    const prefix = root.replace(/[\\/]+$/,'') + (platform() === 'win32' ? '\\' : '/');
    if (!info.isFile() || !path.startsWith(prefix) || /(?:^|[\\/])\.mochimono(?:[\\/]|$)|[\\/]objects[\\/][a-f0-9]{2}[\\/][a-f0-9]{64}$/i.test(path)) return null;
    return {...candidate,realPath:path,info};
  } catch { return null; }
}

async function freeLocal(hash, path, value) {
  if (freeing.has(hash)) throw blocked('Already checking this original.');
  freeing.add(hash);
  try {
    const candidate = await freeLocalCandidate(hash);
    if (!candidate || candidate.realPath !== path) throw blocked('The selected local original is no longer available. Reopen Copies.');
    if (await readHash(candidate.realPath) !== hash) throw blocked('The local original changed. Back it up before freeing space.');
    await syncSourceReplicas(value,true);
    const stateUrl = `/api/protection/objects/${hash}?excludeSourceDevice=${encodeURIComponent(settings.device)}`;
    const state = await api(stateUrl);
    if (state.excluded || state.object.state !== 'active') throw blocked('This file is not in active storage.');
    const reachable = await reachableVerifiedOriginals(state,value);
    const current = await api(stateUrl);
    const remaining = current.copies.filter(copy => reachable.some(checked => checked.id === copy.id && checked.representation === copy.representation && checked.failureDomain === copy.failureDomain));
    if (current.excluded || !evaluateBackup(current.target,remaining).meets) {
      throw blocked('Not enough reachable, verified originals would remain for this backup goal. Reconnect or add backup storage.');
    }
    await api('/api/protection/lifecycle',{method:'POST',body:{hashes:[hash],mode:'remote-only'}});
    const latest = await freeLocalCandidate(hash);
    if (!latest || latest.realPath !== path || ['dev','ino','size','ctimeMs','mtimeMs'].some(key => latest.info[key] !== candidate.info[key])) {
      throw blocked('The local original changed. Reopen Copies.');
    }
    try { await sendToTrash(candidate.realPath); }
    catch { throw blocked('The OS Trash did not accept this file. Mochimono does not permanently delete it.'); }
    const relativePath = relative(candidate.root, candidate.path).replaceAll('\\','/');
    try { forgetTrashedOriginal(candidate.root, relativePath, candidate.protected); } catch {}
    await api(`/api/protection/source-replicas/${encodeURIComponent(settings.device)}/remove`,{method:'POST',body:{hashes:[hash]}}).catch(() => {});
    lastSourceSyncAt = 0;
    if (candidate.protected) queueFolderSync(candidate.root, relativePath, 0);
    return {ok:true,path,bytes:candidate.info.size};
  } finally { freeing.delete(hash); }
}

async function estimateFolder(path, update = () => {}) {
  const root = resolve(String(path || ''));
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) throw Object.assign(new Error('Choose a folder'), { status: 400 });
  let files = 0;
  let bytes = 0;
  let truncated = false;
  let unreadable = 0;
  let excluded = 0;
  const kinds = Object.fromEntries(['image','video','document','other'].map(kind => [kind,{ files:0,bytes:0 }]));
  const queue = [root];
  while (queue.length) {
    canceled();
    const current = queue.pop();
    if (isIgnoredFolderPath(current)) { excluded++; continue; }
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); }
    catch { unreadable++; continue; }
    for (const entry of entries) {
      const child = join(current, entry.name);
      if (entry.name === '.mochimono' || entry.name === '.mochimono-friend' || isSourceExcluded(root,child)) { excluded++; continue; }
      if (entry.isDirectory()) queue.push(child);
      else if (entry.isFile()) {
        let size;
        try { size = Number((await stat(child)).size) || 0; } catch { unreadable++; continue; }
        files++;
        bytes += size;
        const mime = mimeFor(child);
        const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('text/') || /\.(pdf|docx?|xlsx?|pptx?|odt|rtf)$/i.test(child) ? 'document' : 'other';
        kinds[kind].files++;
        kinds[kind].bytes += size;
        if (!(files % 500)) update({ phase: 'Measuring folder', scanned: files, doneBytes: bytes });
        if (files >= 250_000) { truncated = true; queue.length = 0; break; }
      }
    }
  }
  return { path: root, files, bytes, truncated, unreadable, excluded, kinds };
}

const shareRoot = value => value.share.path ? resolve(value.share.path) : '';
const peerControlRoot = value => join(shareRoot(value), '.mochimono');
const peerDataRoot = value => join(peerControlRoot(value), 'peer-share');
const peerIdentityPath = value => join(peerControlRoot(value), 'peer-storage.json');
const peerObjectPath = (value, id) => join(peerDataRoot(value), 'objects', id.slice(0, 2), id);

function peerDb(value, create = false) {
  const path = join(peerDataRoot(value), 'inventory.sqlite');
  if (!create && !existsSync(path)) throw new Error('Peer storage inventory is missing');
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS objects(id TEXT PRIMARY KEY,size INTEGER NOT NULL,stored_at TEXT NOT NULL) STRICT;`);
  return db;
}

async function readPeerIdentity(value) {
  try {
    const data = JSON.parse(await readFile(peerIdentityPath(value), 'utf8'));
    return data?.storageId ? data : null;
  } catch { return null; }
}

async function preparePeerStorage(value) {
  const root = shareRoot(value);
  const info = root ? await stat(root).catch(() => null) : null;
  if (!root || !info?.isDirectory()) throw Object.assign(new Error('The shared backup folder is not currently connected'), { status: 409 });
  const markerExists = existsSync(peerIdentityPath(value));
  let identity = await readPeerIdentity(value);
  if (identity?.storageId) {
    if (value.share.storageId && value.share.storageId !== identity.storageId) throw Object.assign(new Error('A different storage device is mounted at this backup path'), { status: 409 });
    value.share.storageId = String(identity.storageId);
  } else {
    if (markerExists) throw Object.assign(new Error('The backup storage identity file is damaged'), { status: 409 });
    if (value.share.storageId) throw Object.assign(new Error('The configured backup drive is missing. Choose a different folder to configure replacement storage.'), { status: 409 });
    await mkdir(peerControlRoot(value), { recursive: true });
    value.share.storageId = randomUUID();
    identity = { format: 1, storageId: value.share.storageId, createdAt: now() };
    await writeFile(peerIdentityPath(value), `${JSON.stringify(identity, null, 2)}\n`, { flag: 'wx' });
  }
  await mkdir(peerDataRoot(value), { recursive: true });
  peerDb(value, true).close();
  await persist();
  return identity;
}

async function peerStorageAvailability(value) {
  if (!value.share.enabled || !shareRoot(value)) return { enabled: false, online: false };
  const root = shareRoot(value);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) return { enabled: true, online: false, storageId: value.share.storageId, error: 'Configured backup storage is not connected' };
  const identity = await readPeerIdentity(value);
  if (!identity?.storageId) return { enabled: true, online: false, storageId: value.share.storageId, error: 'Backup storage identity is missing or damaged' };
  if (!value.share.storageId || identity.storageId !== value.share.storageId) return { enabled: true, online: false, storageId: value.share.storageId, error: 'A different storage device is mounted at this path' };
  if (!existsSync(join(peerDataRoot(value), 'inventory.sqlite'))) return { enabled: true, online: false, storageId: value.share.storageId, error: 'Backup storage inventory is missing' };
  return { enabled: true, online: true, storageId: value.share.storageId };
}

async function shareStatus(value) {
  const availability = await peerStorageAvailability(value);
  if (!availability.enabled || !availability.online) return { ...availability, name: value.share.name, maxBytes: Number(value.share.maxBytes) || 0 };
  try {
    const fs = await statfs(shareRoot(value));
    const db = peerDb(value);
    const usage = db.prepare('SELECT COUNT(*) AS count,COALESCE(SUM(size),0) AS bytes FROM objects').get();
    db.close();
    return {
      ...availability,
      ...storageIdentity(shareRoot(value)),
      name: value.share.name,
      count: Number(usage.count) || 0,
      bytes: Number(usage.bytes) || 0,
      freeBytes: Number(fs.bavail) * Number(fs.bsize),
      maxBytes: Number(value.share.maxBytes) || 0
    };
  } catch (error) {
    return { enabled: true, online: false, storageId: value.share.storageId, name: value.share.name, maxBytes: Number(value.share.maxBytes) || 0, error: error.message };
  }
}

const authorized = (req, value) => req.headers.authorization === `Bearer ${value.share.token}`;

async function handlePeerRequest(req, res) {
  const value = await loadConfig();
  if (!value.share.enabled || !shareRoot(value)) return void json(res, 404, { error: 'Peer storage is disabled' });
  if (!authorized(req, value)) return void json(res, 401, { error: 'Unauthorized' });
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const status = await shareStatus(value);
  if (req.method === 'GET' && url.pathname === '/v1/status') return void json(res, 200, status);
  if (!status.online) return void json(res, 503, { error: status.error || 'Peer backup storage is offline' });
  const match = /^\/v1\/objects\/([a-f0-9]{64})$/.exec(url.pathname);
  if (!match) return void json(res, 404, { error: 'Not found' });
  const id = match[1];
  const target = peerObjectPath(value, id);
  if (req.method === 'HEAD' || req.method === 'GET') {
    const info = await stat(target).catch(() => null);
    if (!info?.isFile()) return void json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': info.size, 'cache-control': 'no-store' });
    if (req.method === 'HEAD') return void res.end();
    const source = driveReadStream(target, { priority:true });
    source.once('error', () => res.destroy());
    res.once('close', () => source.destroy());
    return void source.pipe(res);
  }
  if (req.method === 'PUT') {
    const length = Number(req.headers['content-length'] || 0);
    if (!Number.isFinite(length) || length < HEADER_BYTES + TAG_BYTES) return void json(res, 400, { error: 'Content-Length required' });
    const previous = await stat(target).catch(() => null);
    const projected = Number(status.bytes || 0) - Number(previous?.size || 0) + length;
    if (status.maxBytes > 0 && projected > status.maxBytes) return void json(res, 507, { error: 'Peer storage limit reached' });
    if (length > Number(status.freeBytes || 0) + Number(previous?.size || 0)) return void json(res, 507, { error: 'Not enough free space' });
    await mkdir(dirname(target), { recursive: true });
    const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
    try {
      await pipeline(req, createWriteStream(temp, { flags: 'wx' }));
      if (Number((await stat(temp)).size) !== length) throw new Error('Incomplete upload');
      await installFile(temp, target);
      const db = peerDb(value);
      db.prepare('INSERT INTO objects(id,size,stored_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET size=excluded.size,stored_at=excluded.stored_at').run(id, length, now());
      db.close();
      return void json(res, 201, { ok: true });
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }
  if (req.method === 'DELETE') {
    await rm(target, { force: true });
    const db = peerDb(value);
    db.prepare('DELETE FROM objects WHERE id=?').run(id);
    db.close();
    return void json(res, 200, { ok: true });
  }
  json(res, 405, { error: 'Method not allowed' });
}

function networkUrls() {
  const urls = [`http://${hostname()}:${PEER_PORT}`];
  for (const addresses of Object.values(networkInterfaces())) for (const address of addresses || []) {
    if (address.family === 'IPv4' && !address.internal) urls.push(`http://${address.address}:${PEER_PORT}`);
  }
  return [...new Set(urls)];
}

async function updatePeerServer(value) {
  if (!value.share.enabled) {
    if (peerServer) await new Promise(resolvePromise => peerServer.close(resolvePromise));
    peerServer = null;
    return;
  }
  if (peerServer) return;
  peerServer = http.createServer((req, res) => handlePeerRequest(req, res).catch(error => {
    console.error(error);
    if (!res.headersSent) json(res, error.status || 500, { error: error.message || 'Peer storage error' });
    else res.destroy();
  }));
  peerServer.listen(PEER_PORT, '0.0.0.0', () => console.log(`Mochimono peer storage: port ${PEER_PORT}`));
}

let pendingProtectionState;

function localState(value, includeSummary) {
  const key = JSON.stringify([settings.server, settings.token, includeSummary]);
  if (pendingProtectionState?.key === key) return pendingProtectionState.result;
  const entry = { key };
  entry.result = readProtectionState(value, includeSummary).finally(() => {
    if (pendingProtectionState === entry) pendingProtectionState = null;
  });
  pendingProtectionState = entry;
  return entry.result;
}

function publishedSourceRevision(publicationAt) {
  return publicationAt && !sourceSyncProgress && sourceCoverage?.target === sourceTarget() &&
    publicationAt === lastSourceSyncAt && lastSourceAvailability === sourceAvailability() ? lastSourceRevision : null;
}

async function readProtectionState(value, includeSummary) {
  const publicationAt = sourceSyncProgress ? 0 : lastSourceSyncAt;
  const publishingFull = Boolean(pendingFullCoverage && sourceSyncProgress);
  let summaryError, summaryStatus;
  const summary = !includeSummary ? null : publishingFull ? {pending:true} : await api('/api/protection/summary').catch(error => {
    summaryError = error.message;
    summaryStatus = error.status;
    return null;
  });
  const retry = !sourceSyncPromise && coverageRetry?.target === sourceTarget() ? coverageRetry : null;
  return {
    config:publicConfig(value),
    summary:summary && !summary.pending ? { ...summary, sourceRevision:publishedSourceRevision(publicationAt) } : null,
    summaryPending:summary?.pending === true,
    summaryError, summaryStatus,
    coverageError:retry?.error, coverageStatus:retry?.status
  };
}

export async function handleProtectionAgent(req, res, url) {
  if (!url.pathname.startsWith('/api/client/protection/')) return false;
  const value = await loadConfig();
  if (req.method === 'GET' && url.pathname === '/api/client/protection/storage-map') {
    const query = url.searchParams;
    const publicationAt = lastSourceSyncAt;
    const map = settings.token ? await api(`/api/protection/storage-map?${query}`) : null;
    json(res, 200, { map, sourceRevision:publishedSourceRevision(publicationAt), space:placementSpace });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/client/protection/state') {
    json(res, 200, await localState(value, url.searchParams.get('summary') === '1'));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/client/protection/settings') {
    const { hasFriendBackupTargets } = await import('./friend-storage.js');
    json(res, 200, { ...publicConfig(value), additionalBackups:attachedBackupTargets || settings.backups.length > 0 ||
      value.peers.some(peer => peer.enabled !== false) || hasFriendBackupTargets() });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/settings') {
    const body = await readJson(req);
    if (body.keySaved === true) value.keySaved = true;
    if (body.background !== undefined) {
      if (!['paused','auto'].includes(body.background)) return void json(res, 400, { error: 'Invalid background mode' });
      const wasPaused=settings.backupMode==='paused';
      value.background = body.background;
      settings.backupMode=body.background;
      const job=currentJob();
      if(settings.backupMode==='paused'&&job?.background&&['sync','protection','backup'].includes(job.type))cancelJob(job.id);
      if(wasPaused&&settings.backupMode!=='paused')for(const folder of settings.folders)queueFolderSync(folder.path,null,0);
    }
    const site = value.site, place = value.place;
    if (body.site !== undefined) value.site = String(body.site || settings.device).trim().slice(0, 120) || settings.device;
    if (body.place !== undefined) value.place = String(body.place || '').trim().slice(0, 120);
    await persist();
    if (value.site !== site || value.place !== place) {
      lastSourceSyncAt = 0;
      if (body.place !== undefined) await syncSourceReplicas(value, true);
    }
    json(res, 200, publicConfig(value));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/run') {
    const job = queueJob('sync', 'Sync folders to Cloud', async update => {
      const folders = await syncProtectedFolders(update);
      canceled();
      void protectionWork(value, true).then(work => {
        if (work) queueJob('protection', 'Update backup copies', next => runProtection(next, false, work));
      }).catch(error => console.warn('Could not discover backup destinations:', error.message));
      return {
        folders:folders.length,
        errors:folders.reduce((total, folder) => total + (folder.errors || 0), 0),
        localOnly:folders.length > 0 && folders.every(folder => folder.localOnly),
        unchanged:folders.every(folder => folder.unchanged)
      };
    });
    json(res, 202, { job });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/audit') {
    const job = queueJob('protection', 'Check protection', async update => {
      invalidateServerState();
      if (!await syncSourceReplicas(value, false, update, true)) throw new Error('Could not check protection coverage');
    });
    json(res, 202, { job });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/folder-level') {
    const body = await readJson(req);
    const importId = Number(body.importId);
    const level = String(body.level || 'normal');
    if (!Number.isInteger(importId) || importId < 1 || !LEVELS.has(level)) return void json(res, 400, { error: 'Invalid folder protection setting' });
    json(res, 200, await api(`/api/protection/rules/import/${importId}`, { method: 'POST', body: { level } }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/backup/forget') {
    const body = await readJson(req);
    const id = String(body.id || '');
    if (!id) return void json(res, 400, { error:'Backup drive required' });
    const attached = (await backupLocations()).some(item => String(item.meta?.id || '') === id);
    if (attached) return void json(res, 409, { error:'Disconnect this drive from its Storage card while it is attached.' });
    await forgetBackupId(id);
    await api(`/api/drives/${encodeURIComponent(id)}`, { method:'DELETE' });
    json(res, 200, { ok:true, id });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/client/protection/location') {
    const body = await readJson(req);
    if (!body.id) return void json(res, 400, { error: 'Storage location required' });
    const registered = body.place !== undefined ? (await api('/api/protection/locations')).locations?.find(item => item.id === body.id) : null;
    const attached=registered?.kind==='backup' ? (await backupLocations()).find(backup=>backup.meta?.id===body.id) : null;
    const attachedHere=attached&&Boolean(storageIdentity(attached.path).failureDomain);
    if (attached && !attachedHere && body.place) return void json(res,400,{error:'The physical disk is unidentified; its place cannot be confirmed while attached.'});
    if ((body.id === `source:${settings.device}` || attachedHere) && (body.site !== undefined || body.place !== undefined)) {
      const site = value.site, place = value.place;
      if (body.site !== undefined) value.site = String(body.site || settings.device).trim().slice(0, 120) || settings.device;
      if (body.place !== undefined) value.place = String(body.place || '').trim().slice(0, 120);
      if (value.site !== site || value.place !== place) {
        await persist();
        lastSourceSyncAt = 0;
        if (body.place !== undefined) {
          await registerLocalBackupLocations(value, await backupLocations());
          await syncSourceReplicas(value, true);
        }
      }
    }
    const peer = value.peers.find(item => item.id === String(body.id));
    if (peer) {
      if (body.site !== undefined) peer.site = String(body.site || peer.name).trim().slice(0, 120) || peer.name;
      if (['low','normal','high'].includes(body.reliability)) peer.reliability = body.reliability;
      await persist();
    }
    json(res, 200, await api(`/api/protection/locations/${encodeURIComponent(body.id)}`, { method: 'POST', body }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/peers') {
    const body = await readJson(req);
    const urlValue = String(body.url || '').trim().replace(/\/$/, '');
    const token = String(body.token || '').trim();
    if (!/^https?:\/\//i.test(urlValue) || !token) return void json(res, 400, { error: 'Peer URL and token are required' });
    const existing = body.id ? value.peers.find(peer => peer.id === body.id) : null;
    const probe = {
      id: existing?.id || `peer-${randomUUID()}`,
      name: String(body.name || existing?.name || 'Remote PC').trim().slice(0, 120) || 'Remote PC',
      url: urlValue,
      token,
      storageId: existing?.storageId || '',
      site: String(body.site || existing?.site || body.name || 'Remote').trim().slice(0, 120) || 'Remote',
      reliability: ['low','normal','high'].includes(body.reliability) ? body.reliability : existing?.reliability || 'normal',
      enabled: body.enabled === undefined ? existing?.enabled !== false : Boolean(body.enabled)
    };
    let remote;
    try { remote = await peerStatus(probe, { allowUnbound: !existing?.storageId }); }
    catch (error) { return void json(res, 409, { error: error.message }); }
    if (existing?.storageId && existing.storageId !== remote.storageId) return void json(res, 409, { error: 'This remote PC is presenting a different backup drive. Add it as new storage instead of reusing the old backup identity.' });
    probe.storageId = remote.storageId;
    if (existing) Object.assign(existing, probe);
    else value.peers.push(probe);
    await persist();
    try { await registerPeer(existing || probe); } catch {}
    const saved = existing || probe;
    json(res, 200, { ok: true, peer: { ...saved, token: undefined, hasToken: true } });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/peers/toggle') {
    const body = await readJson(req);
    const peer = value.peers.find(item => item.id === String(body.id || ''));
    if (!peer) return void json(res, 404, { error: 'Remote PC not found' });
    peer.enabled = body.enabled !== false;
    await persist();
    json(res, 200, { ok: true, enabled: peer.enabled });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/peers/verify') {
    const body = await readJson(req);
    const peer = value.peers.find(item => item.id === String(body.id || ''));
    if (!peer) return void json(res, 404, { error: 'Remote backup not found' });
    const job = queueJob('protection', `Verify ${peer.name}`, update => verifyPeer(peer, update));
    json(res, 202, { job });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/share') {
    const body = await readJson(req);
    if (body.path !== undefined) {
      const nextPath = body.path ? resolve(String(body.path)) : '';
      if (nextPath !== value.share.path) value.share.storageId = '';
      value.share.path = nextPath;
    }
    if (body.name !== undefined) value.share.name = String(body.name || `${settings.device} storage`).trim().slice(0, 120);
    if (body.maxBytes !== undefined) value.share.maxBytes = Math.max(0, Number(body.maxBytes) || 0);
    if (body.enabled !== undefined) value.share.enabled = Boolean(body.enabled);
    if (value.share.enabled) {
      if (!value.share.path) return void json(res, 400, { error: 'Choose a folder to share' });
      await preparePeerStorage(value);
    } else await persist();
    await updatePeerServer(value);
    json(res, 200, { ...(await shareStatus(value)), urls: networkUrls() });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/client/protection/share-token') {
    json(res, 200, { token: value.share.token, urls: networkUrls(), storageId: value.share.storageId });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/client/protection/key') {
    json(res, 200, { key: value.backupKey, fingerprint: publicConfig(value).keyFingerprint });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/key') {
    const body = await readJson(req);
    const key = String(body.key || '').trim();
    if (!validKey(key)) return void json(res, 400, { error: 'Recovery key must be a 32-byte base64url key' });
    if (key !== value.backupKey && value.peers.some(peer => peer.lastBackupAt) && body.confirm !== 'REPLACE') return void json(res, 409, { error: 'Replacing this key makes existing remote backups unreadable. Confirm REPLACE only when restoring the original saved key.', requiresConfirmation: true });
    if(value.backupKey!==key)value.keySaved=false;
    value.backupKey = key;
    await persist();
    json(res, 200, { ok: true, fingerprint: publicConfig(value).keyFingerprint });
    return true;
  }
  if (url.pathname === '/api/client/protection/free-local' && ['GET','POST'].includes(req.method)) {
    const body = req.method === 'POST' ? await readJson(req) : {hash:url.searchParams.get('hash')};
    const hash = String(body.hash || '');
    if (!/^[a-f0-9]{64}$/.test(hash)) return void json(res, 400, { error: 'Valid file hash required' });
    if (req.method === 'GET') {
      const candidate = await freeLocalCandidate(hash);
      json(res,200,{path:candidate?.realPath || ''});
    } else json(res,200,await freeLocal(hash,String(body.path || ''),value));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/estimate-folder') {
    json(res, 200, await estimateFolder((await readJson(req)).path));
    return true;
  }
  return false;
}

async function backgroundTick() {
  const value = await loadConfig();
  if (currentJob()?.status === 'running' || !backgroundWorkAllowed() || !settings.token) return;
  pumpSyncs();
  if (currentJob()?.status === 'running') return;
  const interval = 10 * 60_000;
  if (value.background === 'paused' || Date.now() - lastAutoAt < interval) return;
  lastAutoAt = Date.now();
  if (!(await serverState()).online || currentJob()?.status === 'running') return;
  const target = sourceTarget();
  if (disconnectedTarget !== target) {
    reportedDisconnects.clear();
    disconnectedTarget = target;
  }
  const disconnected = new Set(settings.disconnectedBackups);
  for (const id of reportedDisconnects) if (!disconnected.has(id)) reportedDisconnects.delete(id);
  for (const id of disconnected) if (!reportedDisconnects.has(id)) {
    await api(`/api/drives/${encodeURIComponent(id)}`, { method:'DELETE' }).then(() => reportedDisconnects.add(id)).catch(() => {});
  }
  const work = await protectionWork(value);
  if (!work || currentJob()?.status === 'running' || !backgroundWorkAllowed()) return;
  beginJob('protection', 'Automatic protection', update => runProtection(update, true, work), { background:true });
}

export async function startProtectionAgent() {
  const value = await loadConfig();
  if (!controlServer) {
    controlServer = http.createServer(async (req, res) => {
      const origin = String(req.headers.origin || '');
      const localOrigin = !origin || /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/i.test(origin);
      if (!localOrigin) return json(res, 403, { error: 'Local Mochimono UI only' });
      if (origin) {
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('vary', 'Origin');
      }
      res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
      res.setHeader('access-control-allow-headers', 'content-type');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      try {
        const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
        if (await handleProtectionAgent(req, res, url) || res.headersSent) return;
        json(res, 404, { error: 'Not found' });
      } catch (error) {
        console.error(error);
        if (!res.headersSent) json(res, error.status || 500, { error: error.message || 'Protection error' });
        else res.destroy();
      }
    });
    controlServer.listen(CONTROL_PORT, '127.0.0.1', () => console.log(`Mochimono protection control: http://127.0.0.1:${CONTROL_PORT}`));
  }
  await updatePeerServer(value);
  clearInterval(tickTimer);
  tickTimer = setInterval(() => backgroundTick().catch(console.error), 60_000);
  tickTimer.unref?.();
  const first = setTimeout(() => backgroundTick().catch(console.error), 15_000);
  first.unref?.();
}
