import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { getPriority, hostname, networkInterfaces, platform, setPriority } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { initializeInventory, inventoryIdentity, openFormatted } from './sqlite-format.js';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { api, beginJob, canceled, cancelJob, cloudTarget, pathKey, CONFIG_DIR, currentJob, forgetBackupId, invalidateServerState, json, now, queueJob, readJson, requestBackupPlan, serverState, settings } from './agent-context.js';
import { backupLocations, findBackupDrives, backupObjectPath, backupCatalogPath, openInventory, downloadVerified, copyVerified,
  saveCatalogSnapshot, verifiedBackupObject, reportReplicas } from './agent-backups.js';
import { localCandidates, localLocations, localFolders, scanSourceCoverage } from './local-locations.js';
import { hashFile as readHash } from './file-hash.js';
import { driveReadStream } from './drive-read.js';
import { installFile, writeJsonFile } from './durable-file.js';
import { syncIndex } from './sync-index.js';
import { invalidateReadHash } from './local-content.js';
import { copyToCloud, forgetTrashedOriginal, pumpSyncs, queueFolderSync, syncProtectedFolders } from './agent-sync.js';
import { backgroundWorkAllowed, waitForBackgroundWork } from './background-work.js';
import { hasBackup, isBackup } from './backup-health.js';
import { storageIdentity } from './storage-identity.js';
import { isMediaFile, mimeFor } from './mime.js';
import { isIgnoredFolderPath, isSourceExcluded } from './source-exclusions.js';

const CONFIG_PATH = join(CONFIG_DIR, 'protection.json');
const PEER_PORT = Number(process.env.MOCHIMONO_PEER_PORT || 8644);
const CONTROL_PORT = Number(process.env.MOCHIMONO_PROTECTION_PORT || 8645);
const HEADER = Buffer.from('MOMO1');
const HEADER_BYTES = HEADER.length + 12;
const TAG_BYTES = 16;
const SOURCE_SYNC_MS = 30 * 60_000;
const LOCAL_BACKUP_RESERVE_MIN = 32 * 1024 * 1024;
const LOCAL_BACKUP_RESERVE_MAX = 256 * 1024 * 1024;
let config = null;
let peerServer = null;
let controlServer = null;
let tickTimer = null;
let lastAutoAt = 0;
let lastSourceSyncAt = 0;
let sourceCoverage, pendingFullCoverage, coverageRetry;
let coverageCheckpointLoaded = false;
const retryableCoverageError = error => [502,503,504].includes(error.status);
const sourceTarget = () => createHash('sha256').update(JSON.stringify([settings.server, settings.token, settings.device])).digest('hex');
let lastSourceRevision = -1;
let lastSourceAvailability = '';
let sourceSyncPromise = null;
let sourceSyncProgress, sourceSyncObserver;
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
    keySaved:saved.keySaved === true,
    background: ['paused','auto'].includes(saved.background) ? saved.background : base.background,
    backupKey: validKey(saved.backupKey) ? String(saved.backupKey) : base.backupKey,
    peers: Array.isArray(saved.peers) ? saved.peers.filter(peer => peer?.id && peer?.url && peer?.token).map(peer => ({
      id: String(peer.id),
      name: String(peer.name || 'Remote PC'),
      url: String(peer.url).replace(/\/$/, ''),
      token: String(peer.token),
      storageId: String(peer.storageId || ''),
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
        name: peer.name, kind: 'peer', deviceName: `${peer.name}:${peer.storageId || peer.id}`, remote:true, encrypted:true,
        machine:identity.machine, failureDomain:identity.failureDomain,
        recoveryReady:config.keySaved === true
      }
    }
  });
}

async function registerLocalBackupLocations(backups) {
  for (const backup of backups) {
    const id = backup.meta?.id;
    if (!id) continue;
    let identity;
    try { identity = storageIdentity(backup.path); } catch { continue; }
    const name = backup.meta?.name || basename(backup.path);
    await api('/api/drives/register?summary=0', {
      method:'POST', body:{ id, name, storage:{
        kind:'backup', deviceName:settings.device, remote:false, encrypted:false, ...identity
      } }
    }).catch(() => {});
  }
}

const sourceAvailability = (folders = localFolders()) => JSON.stringify(folders.map(folder =>
  [folder.rootPath, folder.available, folder.importId, folder.protected, folder.scope]));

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

const checkpoint = syncIndex.checkpoint;

function restoreCoverageCheckpoint(target) {
  const stored = checkpoint.read();
  if (!stored || stored.snapshot.snapshot.target !== target) return;
  const { snapshot, ...publication } = stored.snapshot;
  const { progress, unknown } = stored;
  const { byPath:intents, verifiedHashes:hashes } = snapshot;
  snapshot.byPath = new Map();
  for (const entry of intents) snapshot.byPath.set(intentKey(entry), entry);
  snapshot.verifiedHashes = new Set(hashes);
  if (progress.complete) {
    sourceCoverage = { scanId:publication.scanId, unknown, checkedUnknownAt:progress.checkedUnknownAt,
      target, intents:snapshot.byPath, hashes:snapshot.verifiedHashes };
    return;
  }
  pendingFullCoverage = { ...publication, ...progress, snapshot, unknown, restored:true, intents, hashes };
}

function finishSourceCoverage(published, snapshot) {
  const { target, byPath, verifiedHashes, revision, availability } = snapshot;
  if (target !== sourceTarget()) throw new Error('Cloud connection changed during backup coverage update');
  sourceCoverage = { ...published, target, intents:byPath, hashes:verifiedHashes };
  pendingFullCoverage = coverageRetry = undefined;
  lastSourceRevision = revision;
  lastSourceAvailability = availability;
  lastSourceSyncAt = Date.now();
  return true;
}

function deferSourceCoverage(target, error) {
  const delay = coverageRetry?.target === target ? Math.min(coverageRetry.delay * 2, 5 * 60_000) : 60_000;
  coverageRetry = { target, delay, at:Date.now() + delay, error:error.message, status:error.status };
}

async function syncSourceReplicas(update, manual = false) {
  const target = sourceTarget();
  if (!settings.token || (!manual && coverageRetry?.target === target && Date.now() < coverageRetry.at)) return false;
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
  const revision=syncIndex.coverageRevision();
  const folders = localFolders();
  const availability = sourceAvailability(folders);
  const unchanged = lastSourceSyncAt && sourceCoverage?.target === target && revision === lastSourceRevision &&
    availability === lastSourceAvailability;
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
    return syncSourceReplicas(update, manual);
  }
  publishing = true;
  sourceSyncProgress = undefined;
  let resumed = false, restoredPending = false;
  sourceSyncPromise = (async () => {
    if (!coverageCheckpointLoaded) {
      restoreCoverageCheckpoint(target);
      coverageCheckpointLoaded = true;
    }
    const pending = pendingFullCoverage;
    restoredPending = pending?.restored;
    if (pending?.snapshot.target === target && pending.snapshot.availability === availability &&
        (!restoredPending || pending.snapshot.revision === revision)) {
      resumed = true;
      return finishSourceCoverage(await publishFullSourceCoverage(pending, progress, request), pending.snapshot);
    }
    if (pending) checkpoint.clear();
    pendingFullCoverage = undefined;
    const previous = sourceCoverage;
    let verifiedHashes = previous?.hashes, byPath = previous?.intents;
    if (!unchanged) {
      progress({ phase:'Reading local backup index', scanned:0, unit:'indexed paths' });
      byPath = new Map();
      verifiedHashes = await scanSourceCoverage(folders, entry => byPath.set(intentKey(entry), entry), scanned => {
        canceled();
        progress({ scanned });
      });
      canceled();
    }
    const scanId = randomUUID();
    const device = encodeURIComponent(settings.device);
    let published;
    if (previous?.target === target) {
      const retryUnknown = manual || Date.now() - previous.checkedUnknownAt >= SOURCE_SYNC_MS;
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
    const snapshot = { target, byPath, verifiedHashes, revision, availability };
    if (!published) {
      sourceCoverage = undefined;
      const publication = { device, scanId };
      const cursor = { intentOffset:0, replicaOffset:0, intentsFinalized:false };
      const record = coverageRecord(snapshot, publication);
      checkpoint.replace(record, cursor);
      pendingFullCoverage = { ...publication, ...cursor, snapshot, intents:record.snapshot.byPath, hashes:record.snapshot.verifiedHashes, unknown:new Set() };
      published = await publishFullSourceCoverage(pendingFullCoverage, progress, request);
    } else if (published.scanId !== previous.scanId) {
      checkpoint.replace(coverageRecord(snapshot, { scanId:published.scanId }),
        { complete:true, checkedUnknownAt:published.checkedUnknownAt }, [...published.unknown]);
    }
    return finishSourceCoverage(published, snapshot);
  })().catch(error => {
    lastSourceSyncAt = 0;
    if (!error.canceled) {
      if (!retryableCoverageError(error) && pendingFullCoverage) {
        checkpoint.clear();
        pendingFullCoverage = undefined;
      }
      deferSourceCoverage(target, error);
    }
    throw error;
  }).finally(() => {
    sourceSyncPromise = null;
    sourceSyncProgress = undefined;
  });
  const complete = await sourceSyncPromise;
  if (resumed && complete) {
    if (restoredPending) {
      // The browser intent counter only covers changes seen by this process.
      lastSourceRevision = -1;
      lastSourceSyncAt = 0;
    }
    if (lastSourceRevision !== syncIndex.coverageRevision() ||
        lastSourceAvailability !== sourceAvailability()) {
      return syncSourceReplicas(update);
    }
  }
  return complete;
}

async function publishFullSourceCoverage(pending, progress, request) {
  const { intents, hashes, device, scanId, unknown } = pending;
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
      method:'POST', body:{ scanId, begin:offset === 0, hashes:batch }
    });
    for (const hash of result.unknown) unknown.add(hash);
    pending.replicaOffset += batch.length;
    saveCursor(result.unknown, offset);
    progress({ checked:pending.replicaOffset });
  }
  progress({ phase:'Finalizing local copies' });
  await request(`/api/protection/source-replicas/${device}`, {
    method:'POST', body:{ scanId, begin:!hashes.length, hashes:[], final:true }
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

async function localBackupBudget(backup) {
  const fs = await statfs(backup.path);
  const free = fs.bavail * fs.bsize;
  const reserve = Math.min(LOCAL_BACKUP_RESERVE_MAX, Math.max(LOCAL_BACKUP_RESERVE_MIN, Math.floor(free * .02)));
  const quota = Number(backup.meta.quotaBytes);
  return Math.max(0, Math.min(free - reserve, quota > 0 ? quota - backup.local.bytes : Infinity));
}

function noSpace(error) {
  return error?.code === 'ENOSPC' || /no space|not enough free space|disk full|ENOSPC/i.test(String(error?.message || ''));
}

async function consumeLocalBackupDeletions(backup) {
  const id = backup.meta?.id;
  if (!id) return 0;
  const page = await api(`/api/protection/deletions/${encodeURIComponent(id)}`).catch(() => ({ deletions: [] }));
  if (!page.deletions?.length) return 0;
  const db = openInventory(backup.path, id);
  const done = [];
  try {
    const forget = db.prepare('DELETE FROM objects WHERE digest=unhex(?) RETURNING size');
    for (const item of page.deletions) {
      try {
        await rm(backupObjectPath(backup.path, item.hash), { force: true });
        const removed = forget.get(item.hash);
        if (removed) backup.local.bytes -= removed.size;
        done.push(item.hash);
      } catch {}
    }
  } finally { db.close(); }
  if (done.length) await api(`/api/protection/deletions/${encodeURIComponent(id)}/ack`, { method: 'POST', body: { hashes: done } }).catch(() => {});
  return done.length;
}

// Publication and placement are separate. Each destination owns its cursor,
// receipts and backoff; a failed lane never cancels another lane.
const retryCopies = new WeakMap();
export async function copyFolderDestinations(folder, update, manual = false, feed) {
  const root = pathKey(folder.path), target = cloudTarget(folder);
  const selected = folder.destinations;
  const summary = {copied:0,copiedBytes:0,errors:0};
  if (!syncIndex.hasCopies(root)) {
    delete folder.destinationStatus;
    return summary;
  }
  const coverage = feed ? null : syncIndex.destinationCoverage(root,target,selected);
  if (!folder.destinationStatus) Object.defineProperty(folder,'destinationStatus',{value:Object.create(null),configurable:true});
  const status = folder.destinationStatus;
  let retries = retryCopies.get(folder);
  if (!retries || retries.selected !== selected) {
    retries = new Map();
    retries.selected = selected;
    retryCopies.set(folder,retries);
  }
  const current = () => settings.folders.includes(folder) && folder.destinations === selected &&
    target === cloudTarget(folder) && (manual || settings.backupMode !== 'paused');
  let discovery;
  async function copy(id) {
    const total = coverage?.[id].pending;
    if (total === 0 || !current()) {
      delete status[id];
      retries.delete(id);
      return;
    }
    const retry = retries.get(id);
    if (!manual && retry?.at > Date.now()) {
      summary.errors++;
      return;
    }
    let done = 0, lastUpdate = 0, issue;
    const progress = patch => {
      const count = done + (patch.copied || 0) + (patch.already || 0);
      const time = Date.now();
      if (time - lastUpdate < 180 && count !== total) return;
      lastUpdate = time;
      status[id] = {phase:patch.phase || 'Copying',done:count,total,
        bytes:patch.upload?.displayBytes ?? ((patch.copiedBytes || 0) + (patch.currentBytes || 0))};
      update({phase:status[id].phase,path:folder.path,current:'',coverage:false,
        upload:null,backupFiles:null, ...patch,destination:id,destinationStatus:{...status}});
    };
    const missingRows = new Map(), counted = new Set();
    async function* missing() {
      let after = 0;
      while (current()) {
        canceled();
        const page = syncIndex.copyPage(root,target,id,after);
        if (!page.length) {
          if (!feed || feed.finished) break;
          await feed.wake.promise;
          continue;
        }
        after = page.at(-1).sequence;
        const hashes = [...new Set(page.map(row => row.hash))];
        const result = await api('/api/objects/presence',{method:'POST',body:{hashes,destination:id},signal:AbortSignal.timeout(30000)});
        const needed = new Set(result.missing), unpublished = new Set(result.unpublished);
        const ignored = new Set(result.ignored);
        const known = [], originals = new Set();
        for (const row of page) {
          if (!current()) return;
          if (isSourceExcluded(folder.path,row.relative) || (folder.scope === 'media' && !isMediaFile(row.relative))) {
            syncIndex.forgetPublication(row);
            continue;
          }
          if (unpublished.has(row.hash)) {
            syncIndex.forgetPublication(row);
            queueFolderSync(folder.path,row.relative);
            issue = 'Waiting for catalog';
            continue;
          }
          if (ignored.has(row.hash)) {
            syncIndex.forgetPublication(row);
            continue;
          }
          if (!needed.has(row.hash)) {
            known.push(row);
            continue;
          }
          let group = missingRows.get(row.hash);
          if (!group) {
            group = {rows:[],next:0,selected:false};
            missingRows.set(row.hash,group);
          }
          group.rows.push(row);
          if (!group.selected) originals.add(group);
        }
        syncIndex.finishCopies(id,known);
        for (const row of known) {
          if (!counted.has(row.hash)) done++;
          counted.add(row.hash);
        }
        let remaining = originals.size;
        for (const group of originals) {
          remaining--;
          // Keep every row for the receipt, but only send one readable source.
          while (!group.selected && group.next < group.rows.length) {
            if (!current()) return;
            const row = group.rows[group.next++];
            const path = join(folder.path,row.relative);
            group.selected = true;
            let mismatch = false;
            yield {...row,path,mime:mimeFor(path),endOfPage:remaining === 0,
              onMismatch() {
                mismatch = true;
                invalidateReadHash(path,row.hash);
              },
              skipSource(error) {
                if (error && !mismatch && error.path !== path) return false;
                group.selected = false;
                queueFolderSync(folder.path,row.relative);
                return true;
              }
            };
          }
        }
      }
    }
    const stored = receipts => {
      if (!current()) return;
      const rows = [];
      for (const {hash} of receipts) {
        const copies = missingRows.get(hash);
        if (!copies) continue;
        counted.add(hash);
        for (const row of copies.rows) rows.push(row);
        missingRows.delete(hash);
      }
      syncIndex.finishCopies(id,rows);
    };
    try {
      progress({phase:'Checking copies'});
      const objects = missing();
      const first = await objects.next();
      if (!current()) return;
      if (!first.done) {
        async function* originals() {
          if (!current()) return;
          yield first.value;
          yield* objects;
        }
        let result;
        if (id === 'primary') {
          const receipts = [];
          try {
            result = await copyToCloud(folder,originals(),progress,row => {
              receipts.push(row);
              if (receipts.length >= 128) stored(receipts.splice(0));
            });
          } finally { stored(receipts); }
        } else {
          const {copyToFriend,hasFriendDestination} = await import('./friend-storage.js');
          if (hasFriendDestination(id)) result = await copyToFriend(id,originals(),progress,stored);
          else {
            discovery ??= findBackupDrives(selected);
            const find = await discovery;
            const backup = await find(id);
            if (!backup) throw Error('Drive offline');
            await registerLocalBackupLocations([backup]);
            result = await protectLocalBackup(backup,progress,originals(),stored);
          }
        }
        summary.copied += result.copied || 0;
        summary.copiedBytes += result.copiedBytes || 0;
        if (result.capacityLimited) issue = 'Needs space';
        else if (missingRows.size) issue = 'Waiting for source';
      }
    } catch (error) {
      if (error.canceled || currentJob()?.cancelRequested) { delete status[id]; return; }
      issue = error.message;
    }
    if (!current()) return;
    if (issue) {
      const attempts = (retry?.attempts || 0) + 1;
      const at = Date.now() + Math.min(15 * 60000,60000 * 2 ** (attempts - 1));
      retries.set(id,{attempts,at});
      status[id] = {phase:issue,retryAt:at};
      summary.errors++;
    } else {
      retries.delete(id);
      delete status[id];
    }
    const next = selected.find(key => status[key] && !status[key].retryAt);
    update({path:folder.path,destination:next || null,destinationStatus:{...status},
      phase:next ? status[next].phase : 'Finishing backup',current:'',upload:null,backupFiles:null});
  }
  const results = await Promise.allSettled(selected.map(copy));
  canceled();
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  return summary;
}

async function protectLocalBackup(backup, update, objects, stored) {
  const id = backup.meta?.id;
  if (!id) return { copied: 0, copiedBytes: 0, already: 0, skipped: 0, skippedBytes: 0, capacityLimited: false };
  const name = backup.meta?.name || basename(backup.path);
  let budgetBytes = await localBackupBudget(backup);
  const db = openInventory(backup.path, id);
  const save = db.prepare(`INSERT INTO objects(digest,size,stored_at,verified_at) VALUES(unhex(?),?,?,?)
    ON CONFLICT(digest) DO UPDATE SET size=excluded.size,stored_at=excluded.stored_at,verified_at=excluded.verified_at`);
  let copied = 0;
  let copiedBytes = 0;
  let already = 0;
  let skipped = 0;
  let skippedBytes = 0;
  let capacityLimited = false;
  const completedReplicas = [];
  try {
      for await (const object of objects) {
        await waitForBackgroundWork();
        canceled();
        const destination = backupObjectPath(backup.path, object.hash);
        const size = Math.max(0, Number(object.size) || 0);
        const present = await verifiedBackupObject(destination, object.hash, size);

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
            if (object.path) await copyVerified(object,destination,waitForBackgroundWork,currentBytes =>
              update({phase:`Backing up to ${name}`,current:object.relative,copied,copiedBytes,already,currentBytes}));
            else await downloadVerified(object.hash, size, destination, waitForBackgroundWork);
          } catch (error) {
            if (!error.canceled && object.skipSource?.(error)) continue;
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

        const storedAt = Date.parse(timestamp);
        save.run(object.hash, size, storedAt, storedAt);
        completedReplicas.push({ hash:object.hash, verifiedAt:timestamp });
        if (settings.workMode === 'idle') await sleep(120);
      }
  } finally {
    db.close();
    if (completedReplicas.length) {
      try {
        // Record completed copies even when the job was canceled.
        await saveCatalogSnapshot(backup.path, () => {});
        await reportReplicas(id, completedReplicas);
        stored?.(completedReplicas);
      } catch (error) {
        if (!noSpace(error)) throw error;
        capacityLimited = true;
        update({ phase:`${name} is full · existing catalog kept`, copied, copiedBytes, already,
          skipped, skippedBytes, remainingCapacityBytes:budgetBytes, capacityLimited:true });
      }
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
  const replicas = [];
  try {
    for (const object of objects) {
      canceled();
      await uploadPeerObject(peer, object, update);
      replicas.push({ hash:object.hash, verifiedAt:now() });
      if (replicas.length >= 100) await reportReplicas(peer.id, replicas.splice(0));
      copied++;
      copiedBytes += Number(object.size) || 0;
      update({ phase:`Backing up to ${peer.name}`, copied, copiedBytes, current:object.hash.slice(0, 12) });
      if (settings.workMode === 'idle') await sleep(120);
    }
  } finally {
    if (replicas.length) await reportReplicas(peer.id, replicas);
  }
  peer.lastBackupAt = now();
  await persist();
  return { copied, copiedBytes };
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
        await reportReplicas(peer.id, good.splice(0), failed.splice(0));
      }
      if (settings.workMode === 'idle') await sleep(80);
    }
    after = page.nextAfter || '';
  } while (after);
  if (good.length || failed.length) await reportReplicas(peer.id, good, failed);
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
    if (!isBackup(copy)) continue;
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
      break;
    } catch { /* An unreachable or unreadable copy cannot make this action safe. */ }
  }
  return verified;
}

async function protectionWork(value) {
  const checkSources = Boolean(settings.token && settings.folders.length && (sourceCoverage?.target !== sourceTarget() ||
    Date.now() - lastSourceSyncAt >= SOURCE_SYNC_MS || lastSourceRevision !== syncIndex.coverageRevision() ||
    lastSourceAvailability !== sourceAvailability()));
  const [backups, deletionPage] = await Promise.all([backupLocations(), sourceDeletionPage()]);
  if (!checkSources && !backups.length && !deletionPage.deletions?.length && !value.peers.some(peer => peer.enabled !== false)) return null;
  return { backups, deletionPage, checkSources };
}

async function runProtection(update, automatic, { backups, deletionPage, checkSources, locationId }) {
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
    const enabledPeers = value.peers.filter(peer => peer.enabled !== false && (automatic || peer.id === locationId));
    const primaryRepaired = await repairPrimaryFromPeers(enabledPeers, update);
    await registerLocalBackupLocations(backups);
    let destination;
    for (const backup of backups) {
      if (!backup.meta?.id) continue;
      try { await consumeLocalBackupDeletions(backup); }
      catch (error) {
        if (!automatic || error.canceled) throw error;
        continue;
      }
      if (automatic) continue;
      destination = { id:backup.meta.id, budget:await localBackupBudget(backup) };
    }
    for (const peer of enabledPeers) {
      try {
        const storage = await peerStatus(peer);
        await registerPeer(peer, storage);
        await consumePeerDeletions(peer);
        if (automatic) continue;
        const budget = Math.min(storage.freeBytes, storage.maxBytes ? Math.max(0,storage.maxBytes - storage.bytes) : Infinity);
        destination = {id:peer.id,budget,overhead:HEADER_BYTES + TAG_BYTES};
      } catch (error) {
        if (!automatic) throw error;
        update({phase:`${peer.name} unavailable`,current:error.message});
      }
    }
    if (checkSources) await syncSourceReplicas(update, !automatic);
    if (automatic) {
      return { deletedSources, primaryRepaired };
    }
    if (!destination) throw new Error('Backup location unavailable');
    update({ phase:'Finding missing backup copies' });
    const { objects, space } = await requestBackupPlan(destination);
    placementSpace = space;
    const backup = backups[0];
    const result = !objects.length ? {copied:0,copiedBytes:0} : backup
      ? await protectLocalBackup(backup, update, objects)
      : await updatePeer(enabledPeers[0], update, objects);
    const capacityLimited = Boolean(result.capacityLimited || space.length);
    update({ ...result, phase:capacityLimited ? 'More backup space needed' : 'Done', capacityLimited });
    return { ...result, capacityLimited, deletedSources, primaryRepaired };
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
    const stateUrl = `/api/protection/objects/${hash}`;
    const state = await api(stateUrl);
    if (state.excluded || state.object.state !== 'active') throw blocked('This file is not in active storage.');
    const reachable = await reachableVerifiedOriginals(state,value);
    const current = await api(stateUrl);
    const remaining = current.copies.filter(copy => reachable.some(checked => checked.id === copy.id && checked.representation === copy.representation && checked.failureDomain === copy.failureDomain));
    if (current.excluded || !hasBackup(remaining)) {
      throw blocked('No reachable backup could be verified. Reconnect backup storage and try again.');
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
  const db = openFormatted(path, 208, create);
  try {
    const id = value.share.storageId;
    if (!create) inventoryIdentity(db, id);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
    if (create) initializeInventory(db, 208, id, `
      CREATE TABLE IF NOT EXISTS objects(
        id BLOB PRIMARY KEY CHECK(length(id)=32), size INTEGER NOT NULL, stored_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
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
      db.prepare('INSERT INTO objects(id,size,stored_at) VALUES(unhex(?),?,?) ON CONFLICT(id) DO UPDATE SET size=excluded.size,stored_at=excluded.stored_at').run(id, length, Date.now());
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
    db.prepare('DELETE FROM objects WHERE id=unhex(?)').run(id);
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
    json(res, 200, publicConfig(value));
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
      if(wasPaused&&settings.backupMode!=='paused')for(const folder of settings.folders)queueFolderSync(folder.path,undefined,0);
    }
    await persist();
    json(res, 200, publicConfig(value));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/client/protection/run') {
    const { locationId } = await readJson(req);
    if (typeof locationId === 'string' && locationId) {
      const backups = (await backupLocations()).filter(backup => backup.meta?.id === locationId);
      if (!backups.length && !value.peers.some(peer => peer.id === locationId && peer.enabled !== false)) {
        return void json(res, 404, { error:'Backup location unavailable' });
      }
      const job = queueJob('protection', 'Update backup copies', update => runProtection(update, false, { backups, locationId }));
      json(res, 202, { job });
      return true;
    }
    const job = queueJob('sync', 'Back up folders', async update => {
      const folders = await syncProtectedFolders(update);
      canceled();
      return {
        folders:folders.length,
        scanned:folders.reduce((total, folder) => total + (folder.scanned ?? folder.changed ?? 0), 0),
        hashed:folders.reduce((total, folder) => total + (folder.hashed || 0), 0),
        new:folders.reduce((total, folder) => total + (folder.new || 0), 0),
        largestUpload:folders.reduce((largest, folder) =>
          (folder.largestUpload?.size ?? -1) > (largest?.size ?? -1) ? folder.largestUpload : largest, undefined),
        uploadedBytes:folders.reduce((total, folder) => total + (folder.uploadedBytes || 0), 0),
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
      if (!await syncSourceReplicas(update, true)) throw new Error('Could not check backup coverage');
    });
    json(res, 202, { job });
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
  if (value.background === 'paused') return;
  const pending = settings.folders.filter(folder => {
    const root = pathKey(folder.path);
    if (!syncIndex.hasCopies(root)) return false;
    const coverage = syncIndex.destinationCoverage(root,cloudTarget(folder),folder.destinations);
    return folder.destinations.some(id => coverage[id].pending && !(folder.destinationStatus?.[id]?.retryAt > Date.now()));
  });
  if (pending.length && (await serverState()).online && currentJob()?.status !== 'running') {
    beginJob('sync','Retry backup copies',async update => {
      for (const folder of pending) {
        canceled();
        await copyFolderDestinations(folder,update);
      }
    },{background:true});
    return;
  }
  if (Date.now() - lastAutoAt < interval) return;
  lastAutoAt = Date.now();
  if (!(await serverState()).online || currentJob()?.status === 'running') return;
  const work = await protectionWork(value);
  if (!work || currentJob()?.status === 'running' || !backgroundWorkAllowed()) return;
  beginJob('protection', 'Backup maintenance', update => runProtection(update, true, work), { background:true });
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
