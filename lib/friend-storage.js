import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rm, stat, statfs } from 'node:fs/promises';
import { installFile, writeJsonFile } from './durable-file.js';
import http from 'node:http';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { CONFIG_DIR, api, canceled, json, now, readJson, serverState, settings, startJob } from './agent-context.js';
import { readBackup } from './agent-backups.js';
import { FriendPeerNetwork } from './friend-p2p.js';
import { availableFolder, exportFriendFiles, findShareFolders, isObjectId, isShareId, objectPathIn, storedBytes } from './friend-folder.js';
import { storageIdentity } from './storage-identity.js';
import { waitForBackgroundWork } from './background-work.js';

const PORT = Number(process.env.MOCHIMONO_FRIEND_PORT || 8644);
const AGENT_PORT = Number(process.env.MOCHIMONO_AGENT_PORT || 8646);
const CONFIG_PATH = join(CONFIG_DIR, 'friend-storage.json');
const TMP_DIR = join(CONFIG_DIR, 'friend-tmp');
const MAGIC = Buffer.from('MFR1');
const HEADER_SIZE = MAGIC.length + 12;
const TAG_SIZE = 16;
const OVERHEAD = HEADER_SIZE + TAG_SIZE;
const MAX_MANIFEST = 96 * 1024 * 1024;
const MIN_METADATA_RESERVE = 8 * 1024 * 1024;
const MAX_METADATA_RESERVE = 128 * 1024 * 1024;

let config = { shares: [], backups: [] };
try {
  const parsed = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
  config.shares = Array.isArray(parsed.shares) ? parsed.shares : [];
  config.backups = Array.isArray(parsed.backups) ? parsed.backups : [];
} catch {}

const safeName = value => String(value || '').trim().slice(0, 120);
const shareDir = share => share.directory || join(resolve(share.path), '.mochimono-friend', share.id);
const objectPath = (share, id) => objectPathIn(shareDir(share), id);
const objectMetaPath = (share, id) => `${objectPath(share, id)}.json`;
const hostedTransfers = new Map();
const relinkingShares = new Set();
const keyBytes = target => Buffer.from(String(target.key || ''), 'base64url');
const opaqueId = (key, label) => createHmac('sha256', key).update(`mochimono-friend-v1:${label}`).digest('hex');
const manifestId = key => opaqueId(key, 'manifest');
const catalogId = key => opaqueId(key, 'catalog');
const objectId = (key, hash) => opaqueId(key, `object:${hash}`);
const metadataReserve = free => Math.min(Math.max(0, Number(free) || 0), Math.min(MAX_METADATA_RESERVE, Math.max(MIN_METADATA_RESERVE, Math.floor((Number(free) || 0) * .02))));

function persist() {
  return writeJsonFile(CONFIG_PATH, config, { mode:0o600 });
}

function sameUiOrigin(req) {
  const origin = String(req.headers.origin || '');
  if (!origin) return ['127.0.0.1', '::1'].includes(String(req.socket.remoteAddress || '').replace(/^::ffff:/, ''));
  try {
    const source = new URL(origin);
    return ['127.0.0.1', 'localhost', '::1'].includes(source.hostname) && Number(source.port) === AGENT_PORT;
  } catch { return false; }
}

function cors(req, res) {
  const origin = String(req.headers.origin || '');
  if (!origin) return;
  try {
    const source = new URL(origin);
    if (!['127.0.0.1', 'localhost', '::1'].includes(source.hostname) || Number(source.port) !== AGENT_PORT) return;
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-allow-methods', 'GET,POST,DELETE,OPTIONS');
  } catch {}
}

function sendJson(req, res, status, data) { cors(req, res); json(res, status, data); return true; }

async function hostedInfo(share) {
  const fs = await statfs(resolve(share.path));
  const physicalFree = Number(fs.bavail) * Number(fs.bsize);
  const physicalTotal = Number(fs.blocks) * Number(fs.bsize);
  const used = Math.max(0, Number(share.usedBytes) || 0);
  const quota = Math.max(0, Number(share.quotaBytes) || 0);
  const free = quota ? Math.max(0, Math.min(physicalFree, quota - used)) : physicalFree;
  return { id: share.id, name: share.name, ...storageIdentity(share.path), usedBytes: used, quotaBytes: quota, capacityBytes: quota || Math.min(physicalTotal, used + physicalFree), freeBytes: free, encryptedOnly: true };
}

function shareForPeer(peerId, shareId) {
  const share = config.shares.find(item => item.id === shareId && item.peerId === peerId);
  if (!share) throw new Error('Friend storage share is not authorized for this peer');
  if (share.paused) throw Object.assign(new Error('Your friend paused this share'), { code:'FRIEND_SHARE_PAUSED' });
  return share;
}

async function storedObjectStat(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function beginHostedPut(share, id) {
  const destination = objectPath(share, id);
  const previous = await storedObjectStat(destination);
  const oldSize = previous?.isFile() ? Number(previous.size) || 0 : 0;
  const quota = Math.max(0, Number(share.quotaBytes) || 0);
  const baseUsed = Math.max(0, (Number(share.usedBytes) || 0) - oldSize);
  const quotaAllowed = quota ? Math.max(0, quota - baseUsed) : Infinity;
  const fs = await statfs(resolve(share.path));
  const physicalAllowed = Math.max(0, Number(fs.bavail) * Number(fs.bsize));
  const allowed = Math.min(quotaAllowed, physicalAllowed);
  const temp = `${destination}.${randomUUID()}.tmp`;
  await mkdir(dirname(destination), { recursive: true });
  let size = 0;
  const digest = createHash('sha256');
  const input = new PassThrough({ highWaterMark: 2 * 1024 * 1024 });
  const meter = new Transform({ transform(chunk, encoding, callback) {
    size += chunk.length;
    if (size > allowed) return callback(Object.assign(new Error('Friend Drive is full'), { code: 'ENOSPC' }));
    digest.update(chunk); callback(null, chunk);
  }});
  const done = (async () => {
    try {
      await pipeline(input, meter, createWriteStream(temp, { flags: 'wx' }));
      if (size < OVERHEAD) throw new Error('Encrypted object is incomplete');
      await installFile(temp, destination);
      const sha256 = digest.digest('hex');
      await writeJsonFile(objectMetaPath(share, id), { size, sha256, storedAt:now() });
      share.usedBytes = baseUsed + size;
      await persist();
      return { id, size, sha256 };
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  })();
  return { sink: input, done };
}

async function trackHostedTransfer(share, start, completion = () => {}) {
  hostedTransfers.set(share.id, (hostedTransfers.get(share.id) || 0) + 1);
  const finish = () => {
    const count = hostedTransfers.get(share.id) - 1;
    if (count) hostedTransfers.set(share.id, count);
    else hostedTransfers.delete(share.id);
  };
  try {
    const transfer = await start(share);
    Promise.resolve(completion(transfer)).then(finish, finish);
    return transfer;
  } catch (error) {
    finish();
    throw error;
  }
}

async function openHostedGet(share, id) {
  const path = objectPath(share, id);
  const info = await storedObjectStat(path);
  if (!info?.isFile()) throw Object.assign(new Error('Encrypted object not found'), { code:'FRIEND_OBJECT_MISSING' });
  let meta = {};
  try { meta = JSON.parse(await readFile(objectMetaPath(share, id), 'utf8')); } catch {}
  return { size: Number(info.size), sha256: meta.sha256 || '', stream: createReadStream(path) };
}

async function removeHostedObject(share, id) {
  const path = objectPath(share, id);
  const info = await storedObjectStat(path);
  await rm(objectMetaPath(share, id), { force:true });
  await rm(path, { force:true });
  if (info?.isFile()) {
    share.usedBytes = Math.max(0, (Number(share.usedBytes) || 0) - info.size);
    await persist();
  }
  return { ok: true };
}

function peerPublicKey(peerId) {
  return config.shares.find(s => s.peerId === peerId)?.peerPublicKey || config.backups.find(b => b.peerId === peerId)?.peerPublicKey || '';
}

const network = await new FriendPeerNetwork({
  peerPublicKey,
  saveInvite: async (share, invite) => {
    const previous = share.invite;
    share.invite = invite;
    try { await persist(); }
    catch (error) {
      if (share.invite === invite) share.invite = previous;
      throw error;
    }
  },
  shareForInvite: id => config.shares.find(share => share.invite?.id === id || share.acceptedInviteId === id),
  onPairJoined: async ({ share, pairId, peer }) => {
    const { invite, ...previous } = share;
    Object.assign(share, {
      peerId:peer.deviceId,
      peerPublicKey:peer.publicKey,
      peerName:safeName(peer.deviceName) || 'Friend',
      pairedAt:now(),
      acceptedInviteId:pairId
    });
    delete share.invite;
    try { await persist(); }
    catch (error) {
      for (const key of ['peerId', 'peerPublicKey', 'peerName', 'pairedAt', 'acceptedInviteId']) share[key] = previous[key];
      if (!share.invite && !share.paused) share.invite = invite;
      throw error;
    }
  },
  backend: {
    info: async (peerId, shareId) => hostedInfo(shareForPeer(peerId, shareId)),
    beginPut: async (peerId, shareId, id) => trackHostedTransfer(shareForPeer(peerId, shareId), share => beginHostedPut(share, id), upload => upload.done),
    openGet: async (peerId, shareId, id) => trackHostedTransfer(shareForPeer(peerId, shareId), share => openHostedGet(share, id), download => new Promise(done => download.stream.once('close', done))),
    remove: async (peerId, shareId, id) => trackHostedTransfer(shareForPeer(peerId, shareId), share => removeHostedObject(share, id))
  }
}).start();

function encryptedReadable(source, key, state = {}) {
  return Readable.from((async function* () {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const digest = createHash('sha256');
    state.size = 0;
    const emit = chunk => { if (!chunk?.length) return null; digest.update(chunk); state.size += chunk.length; return chunk; };
    let chunk = emit(Buffer.concat([MAGIC, nonce])); if (chunk) yield chunk;
    for await (const input of source) { await waitForBackgroundWork(); canceled(); chunk = emit(cipher.update(input)); if (chunk) yield chunk; }
    chunk = emit(cipher.final()); if (chunk) yield chunk;
    chunk = emit(cipher.getAuthTag()); if (chunk) yield chunk;
    state.sha256 = digest.digest('hex');
  })());
}

async function* decryptedIterable(source, key, check = () => {}) {
  let pending = Buffer.alloc(0), decipher = null;
  for await (const input of source) {
    check();
    pending = pending.length ? Buffer.concat([pending, input]) : input;
    if (!decipher && pending.length >= HEADER_SIZE) {
      if (!pending.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Friend backup encryption header is invalid');
      decipher = createDecipheriv('aes-256-gcm', key, pending.subarray(MAGIC.length, HEADER_SIZE));
      pending = pending.subarray(HEADER_SIZE);
    }
    if (decipher && pending.length > TAG_SIZE) {
      const length = pending.length - TAG_SIZE;
      const plain = decipher.update(pending.subarray(0, length));
      pending = pending.subarray(length);
      if (plain.length) yield plain;
    }
  }
  if (!decipher || pending.length !== TAG_SIZE) throw new Error('Friend backup encrypted object is truncated');
  decipher.setAuthTag(pending);
  const final = decipher.final(); if (final.length) yield final;
}

const request = (target, op, objectIdValue) => network.call(target.peerId, { op, shareId: target.shareId, ...(objectIdValue ? { objectId: objectIdValue } : {}) });
async function uploadEncrypted(target, id, source, key) {
  const state = {};
  try {
    const result = await network.put(target.peerId, { op:'put', shareId:target.shareId, objectId:id }, encryptedReadable(source, key, state));
    if (!state.sha256 || result.sha256 !== state.sha256 || Number(result.size) !== state.size) {
      throw new Error('Friend storage ciphertext verification failed');
    }
    return result;
  } finally {
    source.destroy();
  }
}

async function encryptedObjectStream(target, id) {
  if (target.directory) {
    const path = objectPathIn(target.directory, id);
    if (!(await storedObjectStat(path))?.isFile()) {
      throw Object.assign(new Error('Encrypted object not found'), { code:'FRIEND_OBJECT_MISSING' });
    }
    return { stream:createReadStream(path) };
  }
  return network.get(target.peerId, { op:'get', shareId:target.shareId, objectId:id });
}

async function* verifiedPlaintext(stream, key, item) {
  const digest = createHash('sha256');
  let bytes = 0;
  for await (const chunk of decryptedIterable(stream, key, canceled)) {
    bytes += chunk.length;
    if (bytes > item.size) throw new Error('Backup file is larger than its index entry');
    digest.update(chunk);
    yield chunk;
  }
  if (bytes !== item.size || digest.digest('hex') !== item.hash) throw new Error('Backup file failed content verification');
}

async function decryptToFile(target, id, key, path) {
  await mkdir(dirname(path), { recursive:true });
  const { stream } = await encryptedObjectStream(target, id);
  await pipeline(Readable.from(decryptedIterable(stream, key, canceled)), createWriteStream(path));
}

async function loadManifest(target, { allowMissing = false } = {}) {
  const key = keyBytes(target);
  try {
    const { stream } = await encryptedObjectStream(target, manifestId(key));
    const chunks = [];
    let size = 0;
    for await (const chunk of decryptedIterable(stream, key)) {
      size += chunk.length;
      if (size > MAX_MANIFEST) throw new Error('Friend backup metadata is too large');
      chunks.push(chunk);
    }
    const manifest = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (manifest?.version !== 1 || !Array.isArray(manifest.objects) || !isShareId(manifest.driveId) || !manifest.updatedAt ||
        manifest.objects.some(item => !item || !isObjectId(item.hash) || !Number.isSafeInteger(item.size) || item.size < 0)) {
      throw new Error('Friend backup index is invalid');
    }
    return manifest;
  } catch (error) {
    if (allowMissing && error.code === 'FRIEND_OBJECT_MISSING') return { objects:[] };
    throw error;
  }
}

async function saveManifest(target, manifest) {
  const data = Buffer.from(JSON.stringify(manifest));
  if (data.length > MAX_MANIFEST) throw new Error('Friend backup metadata is too large');
  const key = keyBytes(target);
  return uploadEncrypted(target, manifestId(key), Readable.from([data]), key);
}
async function registerFriendBackup(target) {
  try {
    return await api('/api/drives/register', {
      method:'POST',
      body:{
        id:target.id,
        name:target.name,
        policy:target.policy || { all:true, collectionId:null },
        storage:{
          name:target.name,
          kind:'peer',
          deviceName:`${target.peerName || 'Friend'}:${target.peerId}`,
          site:target.peerName || 'Friend',
          remote:true,
          encrypted:true,
          machine:target.machine || '',
          failureDomain:target.failureDomain || '',
          recoveryReady:target.keySaved === true
        }
      }
    });
  } catch { return null; }
}
async function reportReplicas(target, replicas) { for (let offset = 0; offset < replicas.length; offset += 1000) await api(`/api/drives/${encodeURIComponent(target.id)}/replicas`, { method: 'POST', body: { replicas: replicas.slice(offset, offset + 1000) } }); }
async function removeReplicas(target, hashes) { for (let offset = 0; offset < hashes.length; offset += 1000) await api(`/api/drives/${encodeURIComponent(target.id)}/replicas/remove`, { method: 'POST', body: { hashes: hashes.slice(offset, offset + 1000) } }); }
async function uploadFriendObject(target, object, key) {
  const response = await api(`/api/objects/${object.hash}`);
  const source = Readable.fromWeb(response.body);
  const digest = createHash('sha256');
  let size = 0;
  const verifiedSource = Readable.from((async function* () {
    for await (const chunk of source) {
      digest.update(chunk);
      size += chunk.length;
      yield chunk;
    }
    if (size !== Number(object.size) || digest.digest('hex') !== object.hash) {
      throw new Error(`Original verification failed for ${object.hash}`);
    }
  })());
  try {
    await uploadEncrypted(target, objectId(key, object.hash), verifiedSource, key);
  } finally {
    source.destroy();
  }
}
async function saveEncryptedCatalog(target, key) { const response = await api('/api/catalog/export'); return uploadEncrypted(target, catalogId(key), Readable.fromWeb(response.body), key); }

async function consumeFriendDeletions(target, key, prior) {
  const page = await api(`/api/protection/deletions/${encodeURIComponent(target.id)}`).catch(() => ({ deletions:[] }));
  const done = [];
  for (const item of page.deletions || []) {
    canceled();
    try {
      await request(target, 'delete', objectId(key, item.hash));
      prior.delete(item.hash);
      done.push(item.hash);
    } catch {}
  }
  return done;
}

async function friendBackupUpdate(target, update = () => {}, planned) {
  if (!target.keySaved) throw new Error('Save this Friend Drive’s recovery key outside this PC before starting backup');
  const key = keyBytes(target); if (key.length !== 32) throw new Error('Friend backup recovery key is invalid');
  let storage = await request(target, 'info');
  target.machine = storage.machine;
  target.failureDomain = storage.failureDomain;
  target.lastSeenAt = now();
  await registerFriendBackup(target);
  const previous = await loadManifest(target, { allowMissing:!target.lastBackupAt });
  const objects = new Map(previous.objects.map(item => [item.hash, item]));
  const deleted = await consumeFriendDeletions(target, key, objects);
  if (deleted.length) storage = await request(target, 'info');

  const priorReplicas = [...objects.values()].filter(item => item.verifiedAt)
    .map(item => ({ hash:item.hash, verifiedAt:item.verifiedAt }));
  await reportReplicas(target, priorReplicas).catch(() => {});

  const reserve = metadataReserve(storage.freeBytes);
  let budget = Math.max(0, Number(storage.freeBytes) - reserve);
  let copied = 0, copiedBytes = 0, already = priorReplicas.length, skipped = 0, skippedBytes = 0;
  if (!planned) {
    const plan = await api('/api/protection/plan',{method:'POST',body:{destinations:[{id:target.id,budget,overhead:OVERHEAD}]}});
    planned = plan.destinations[0]?.objects || [];
    skipped = plan.space.length;
    skippedBytes = plan.space.reduce((sum,item) => sum + item.bytes,0);
  }
  const completedReplicas = [];
  for (const object of planned) {
    canceled();
    if (objects.get(object.hash)?.verifiedAt) continue;
    const size = Number(object.size) || 0, needed = size + OVERHEAD;
    if (needed > budget) {
      skipped++; skippedBytes += size;
      update({ phase:'Friend Drive needs space', current:object.hash.slice(0,12), copied, already, skipped, copiedBytes, capacityLimited:true, remainingCapacityBytes:budget });
      break;
    }
    update({ phase:'Encrypting to Friend Drive', current:object.hash.slice(0,12), copied, already, skipped, copiedBytes, remainingCapacityBytes:budget });
    await uploadFriendObject(target, object, key);
    budget -= needed;
    const verifiedAt = now();
    objects.set(object.hash, { hash:object.hash, size, mime:object.mime, verifiedAt });
    completedReplicas.push({ hash:object.hash, verifiedAt });
    copied++; copiedBytes += size;
  }

  update({ phase:'Saving Friend Drive index', copied, already, skipped, copiedBytes, capacityLimited:Boolean(skipped), remainingCapacityBytes:budget });
  await saveEncryptedCatalog(target, key);
  const manifest = { version:1, driveId:target.id, updatedAt:now(), objects:[...objects.values()] };
  await saveManifest(target, manifest);
  target.lastBackupAt = manifest.updatedAt;
  target.lastCapacityLimitedAt = skipped ? manifest.updatedAt : null;
  target.lastCapacitySkippedFiles = skipped;
  target.lastCapacitySkippedBytes = skippedBytes;
  await persist();
  if (deleted.length) {
    await api(`/api/protection/deletions/${encodeURIComponent(target.id)}/ack`, { method:'POST', body:{ hashes:deleted } });
  }
  await reportReplicas(target, completedReplicas);
  return { drive:target.name, copied, already, copiedBytes, encrypted:true, capacityLimited:Boolean(skipped), skipped, skippedBytes, freeBytes:Math.max(0, budget + reserve) };
}

async function verifyPlainObject(target, item, key) {
  const { stream } = await encryptedObjectStream(target, objectId(key, item.hash));
  for await (const chunk of verifiedPlaintext(stream, key, item)) { /* verification only */ }
  return true;
}

export async function verifyReachableFriendOriginal(copy, object) {
  const target = config.backups.find(item => item.id === copy.id && item.keySaved);
  if (!target) return false;
  const storage = await request(target,'info');
  if (copy.failureDomain && copy.failureDomain !== storage.failureDomain) return false;
  const manifest = await loadManifest(target);
  const item = manifest.objects.find(item => item.hash === object.hash && item.size === object.size && item.verifiedAt);
  return manifest.driveId === target.id && Boolean(item) && await verifyPlainObject(target,item,keyBytes(target));
}

async function friendBackupVerify(target, update = () => {}) {
  const key = keyBytes(target);
  const { objects, ...manifest } = await loadManifest(target);
  const good = [], bad = [];
  let repaired = 0;
  for (const [index, item] of objects.entries()) {
    canceled();
    update({ phase:'Verifying encrypted Friend Drive', current:item.hash.slice(0, 12), checked:index, total:objects.length, bad:bad.length, repaired });
    let healthy = false;
    try {
      healthy = await verifyPlainObject(target, item, key);
    } catch (error) {
      if (error.canceled || error.code === 'FRIEND_SHARE_PAUSED') throw error;
    }
    if (!healthy) {
      try {
        await uploadFriendObject(target, item, key);
        healthy = true;
        repaired++;
      } catch (error) {
        if (error.canceled || error.code === 'FRIEND_SHARE_PAUSED') throw error;
      }
    }
    if (healthy) {
      item.verifiedAt = now();
      good.push({ hash:item.hash, verifiedAt:item.verifiedAt });
    } else {
      delete item.verifiedAt;
      bad.push(item.hash);
    }
  }
  canceled();
  await saveManifest(target, { ...manifest, objects });
  await removeReplicas(target, bad).catch(() => {});
  await reportReplicas(target, good).catch(() => {});

  let catalogHealthy = false;
  const catalogPath = join(TMP_DIR, `${target.id}-verify-catalog.sqlite`);
  try {
    await decryptToFile(target, catalogId(key), key, catalogPath);
    const db = new DatabaseSync(catalogPath, { readOnly:true, timeout:5000 });
    try {
      const rows = db.prepare('PRAGMA quick_check').all();
      catalogHealthy = rows.length === 1 && rows[0].quick_check === 'ok';
    } finally {
      db.close();
    }
  } catch (error) {
    if (error.canceled) throw error;
  } finally {
    await rm(catalogPath, { force:true });
  }
  target.lastVerifiedAt = now();
  target.lastVerifyBad = bad.length;
  target.lastVerifyRepaired = repaired;
  target.lastVerifyCatalogHealthy = catalogHealthy;
  target.lastSeenAt = now();
  await persist();
  update({ phase:'Done', checked:objects.length, total:objects.length, bad:bad.length, repaired, catalogHealthy });
  return { drive:target.name, checked:objects.length, healthy:objects.length - bad.length, bad:bad.length, repaired, catalogHealthy };
}

function createInventory(path, objects, ignored) {
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE objects(hash TEXT PRIMARY KEY) WITHOUT ROWID; BEGIN;');
    const insert = db.prepare('INSERT INTO objects(hash) VALUES(?)');
    for (const { hash } of objects) {
      if (!ignored.has(hash)) insert.run(hash);
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

async function restoreSources(db) {
  const { imports } = await api('/api/imports');
  const importIds = new Map(imports.map(item => [item.sourceName, item.id]));
  const sourceNames = db.prepare(`
    SELECT DISTINCT i.source_name AS sourceName
    FROM sources s JOIN imports i ON i.id=s.import_id
    JOIN friend_inventory.objects b ON b.hash=s.object_hash
    ORDER BY lower(i.source_name)
  `).all();
  const sourceRows = db.prepare(`
    SELECT s.object_hash AS hash,s.original_path AS path,s.filename,s.mtime
    FROM sources s JOIN imports i ON i.id=s.import_id
    JOIN friend_inventory.objects b ON b.hash=s.object_hash
    WHERE i.source_name=? ORDER BY s.original_path
  `);
  for (const { sourceName } of sourceNames) {
    canceled();
    if (!importIds.has(sourceName)) {
      const imported = await api('/api/imports', { method:'POST', body:{ sourceName } });
      importIds.set(sourceName, imported.id);
    }
    const importId = importIds.get(sourceName);
    let sources = [];
    for (const row of sourceRows.iterate(sourceName)) {
      sources.push(row);
      if (sources.length === 1000) {
        canceled();
        await api('/api/sources', { method:'POST', body:{ importId, sources } });
        sources = [];
      }
    }
    if (sources.length) await api('/api/sources', { method:'POST', body:{ importId, sources } });
  }
  canceled();
  const roots = db.prepare(`
    SELECT i.source_name AS sourceName,COALESCE(MAX(ir.device_name),'') AS deviceName,COALESCE(MAX(ir.root_path),'') AS rootPath
    FROM imports i JOIN sources s ON s.import_id=i.id JOIN friend_inventory.objects b ON b.hash=s.object_hash
    LEFT JOIN import_roots ir ON ir.import_id=i.id GROUP BY i.source_name
  `).all().filter(item => item.deviceName || item.rootPath);
  if (roots.length) {
    await api('/api/import-roots', { method:'POST', body:{ roots:roots.map(({ sourceName, ...root }) => ({ importId:importIds.get(sourceName), ...root })) } });
  }
}

async function restoreMetadata(db) {
  const rows = db.prepare(`
    SELECT mm.object_hash AS hash,mm.captured_at AS capturedAt,mm.source
    FROM media_metadata mm JOIN friend_inventory.objects b ON b.hash=mm.object_hash
  `);
  const send = batch => Promise.all(batch.map(({ hash, ...body }) => api(`/api/media-metadata/${hash}`, { method:'POST', body })));
  let batch = [];
  for (const row of rows.iterate()) {
    batch.push(row);
    if (batch.length === 20) {
      canceled();
      await send(batch);
      batch = [];
    }
  }
  canceled();
  if (batch.length) await send(batch);
}

async function friendBackupRestore(target, update = () => {}) {
  const key = keyBytes(target);
  const { objects } = await loadManifest(target);
  const total = objects.length;
  if (!total) throw new Error('Friend backup is empty');
  const catalogPath = join(TMP_DIR, `${target.id}-restore-catalog.sqlite`);
  const inventoryPath = join(TMP_DIR, `${target.id}-restore-inventory.sqlite`);
  try {
    await decryptToFile(target, catalogId(key), key, catalogPath);
    const missing = new Set(), ignored = new Set();
    for (let offset = 0; offset < total; offset += 1000) {
      canceled();
      const hashes = objects.slice(offset, offset + 1000).map(item => item.hash);
      const result = await api('/api/objects/check', { method:'POST', body:{ hashes } });
      for (const hash of result.missing) missing.add(hash);
      for (const hash of result.ignored) ignored.add(hash);
    }
    const totalBytes = objects.reduce((sum, item) => sum + (missing.has(item.hash) ? Number(item.size) : 0), 0);
    const already = total - missing.size - ignored.size;
    let restored = 0, restoredBytes = 0;
    for (const [index, item] of objects.entries()) {
      canceled();
      if (missing.has(item.hash)) {
        const { stream } = await encryptedObjectStream(target, objectId(key, item.hash));
        const body = Readable.from(decryptedIterable(stream, key, canceled));
        try {
          // End the request only after the decryption stream authenticates the tag.
          await api(`/api/objects/${item.hash}`, { method:'PUT', headers:{ 'x-mochimono-mime':item.mime || 'application/octet-stream' }, body });
        } finally {
          body.destroy();
          stream.destroy();
        }
        restored++;
        restoredBytes += Number(item.size);
      }
      update({ phase:'Restoring encrypted Friend Drive', checked:index + 1, total, restored, already, ignored:ignored.size, doneBytes:restoredBytes, totalBytes, current:item.hash.slice(0, 12) });
    }
    canceled();
    await rm(inventoryPath, { force:true });
    createInventory(inventoryPath, objects, ignored);
    const db = new DatabaseSync(catalogPath, { readOnly:true, timeout:5000 });
    try {
      db.prepare('ATTACH DATABASE ? AS friend_inventory').run(inventoryPath);
      update({ phase:'Restoring file information', checked:0, total, restored, already, ignored:ignored.size });
      await restoreSources(db);
      await restoreMetadata(db);
    } finally {
      db.close();
    }
    target.lastRestoreAt = now();
    target.lastSeenAt = now();
    await persist();
    return { destination:'Mochimono', total, restored, already, ignored:ignored.size, restoredBytes };
  } finally {
    await Promise.all([rm(catalogPath, { force:true }), rm(inventoryPath, { force:true })]);
  }
}

export async function friendPlanningDestinations() {
  const destinations = [];
  for (const target of config.backups) {
    if (!target.keySaved) continue;
    const storage = await remoteInfo(target);
    if (!storage.online || !(await registerFriendBackup(target))) continue;
    destinations.push({id:target.id, budget:Math.max(0, storage.freeBytes - metadataReserve(storage.freeBytes)), overhead:OVERHEAD});
  }
  return destinations;
}

export async function protectFriendBackups(update, planned) {
  let copied=0,copiedBytes=0,skipped=0,skippedBytes=0;
  for(const target of config.backups){
    if(!target.keySaved || !planned.has(target.id))continue;
    try{
      const result=await friendBackupUpdate(target,update,planned.get(target.id));
      copied+=result.copied;copiedBytes+=result.copiedBytes;
      skipped+=result.skipped;skippedBytes+=result.skippedBytes;
    }catch(error){
      canceled();
      update({phase:`${target.name} unavailable`,current:error.message});
    }
  }
  return {copied,copiedBytes,skipped,skippedBytes};
}

async function friendBackupContents(target) {
  const manifest = await loadManifest(target, { allowMissing:!target.lastBackupAt });
  return {
    name:target.name,
    count:manifest.objects.length,
    bytes:manifest.objects.reduce((sum, item) => sum + Number(item.size), 0),
    updatedAt:manifest.updatedAt || null,
    encrypted:true
  };
}
async function remoteInfo(target) {
  try {
    const value = { online:true, connection:network.connectionInfo(target.peerId), ...(await request(target, 'info')) };
    const changed = target.machine !== value.machine || target.failureDomain !== value.failureDomain || target.storedBytes !== value.usedBytes;
    target.machine = value.machine;
    target.failureDomain = value.failureDomain;
    target.storedBytes = value.usedBytes;
    target.lastSeenAt = now();
    if (changed) await persist();
    return value;
  } catch (error) {
    return { online:false, paused:error.code === 'FRIEND_SHARE_PAUSED', connection:'offline', usedBytes:target.storedBytes || 0, error:error.message };
  }
}
function publicTarget(target) { return { id:target.id, name:target.name, peerName:target.peerName || 'Friend', policy:target.policy || { all:true, collectionId:null }, recoveryKey:target.key, keySaved:target.keySaved === true, lastBackupAt:target.lastBackupAt || null, lastVerifiedAt:target.lastVerifiedAt || null, lastVerifyBad:Number(target.lastVerifyBad) || 0, lastVerifyRepaired:Number(target.lastVerifyRepaired) || 0, lastVerifyCatalogHealthy:target.lastVerifyCatalogHealthy !== false, lastRestoreAt:target.lastRestoreAt || null, lastSeenAt:target.lastSeenAt || null, lastCapacityLimitedAt:target.lastCapacityLimitedAt || null, lastCapacitySkippedFiles:Number(target.lastCapacitySkippedFiles) || 0, lastCapacitySkippedBytes:Number(target.lastCapacitySkippedBytes) || 0 }; }
async function friendBackups() { const result = []; for (const target of config.backups) { const storage = await remoteInfo(target); const coverage = storage.online ? await registerFriendBackup(target) : null; result.push({ ...publicTarget(target), storage, coverage }); } return result; }
function normalizedRecoveryKey(value) { const text = String(value || '').trim(); if (!text) return ''; try { const key = Buffer.from(text, 'base64url'); return key.length === 32 ? key.toString('base64url') : ''; } catch { return ''; } }

async function localRecovery(body) {
  const recoveryKey = normalizedRecoveryKey(body.recoveryKey);
  if (!recoveryKey) throw Object.assign(new Error('Enter a valid recovery key'), { status:400 });
  const key = Buffer.from(recoveryKey, 'base64url');
  const matches = [];
  for (const directory of await findShareFolders(body.path)) {
    const info = await storedObjectStat(objectPathIn(directory, manifestId(key)));
    if (info?.isFile()) matches.push(directory);
  }
  if (!matches.length) throw Object.assign(new Error('No backup index matches this recovery key in the selected folder'), { status:404 });
  if (matches.length > 1) throw Object.assign(new Error('More than one copy matches. Choose a specific share folder.'), { status:409 });
  const [directory] = matches;
  const target = { directory, key:recoveryKey };
  const manifest = await loadManifest(target);
  return update => exportFriendFiles({
    directory, destination:body.destination, manifest, update,
    decryptCatalog:path => decryptToFile(target, catalogId(key), key, path),
    writeObject:async (item, path) => {
      const { stream } = await encryptedObjectStream(target, objectId(key, item.hash));
      await pipeline(Readable.from(verifiedPlaintext(stream, key, item)), createWriteStream(path, { flags:'wx' }));
    }
  });
}

async function createTarget(body) {
  const suppliedKey = normalizedRecoveryKey(body.recoveryKey);
  if (body.recoveryKey && !suppliedKey) throw Object.assign(new Error('Recovery key is invalid'), { status:400 });
  const { target, pairId } = await network.joinInvite(body.inviteCode, async host => {
    const known = config.backups.find(item => item.shareId === host.shareId);
    if (!host.recovered && !suppliedKey && known?.peerId === host.deviceId) return known;
    const recoveryKey = suppliedKey || known?.key;
    if (host.recovered && !recoveryKey) {
      throw Object.assign(new Error('Enter the recovery key for this recovered share'), { status:400 });
    }
    const target = {
      id:randomUUID(),
      name:safeName(body.name) || safeName(host.name) || 'Friend Drive',
      peerId:host.deviceId,
      peerPublicKey:host.publicKey,
      peerName:safeName(host.deviceName) || 'Friend',
      shareId:host.shareId,
      key:recoveryKey || randomBytes(32).toString('base64url'),
      policy:{ all:true, collectionId:null },
      createdAt:now()
    };
    if (recoveryKey) {
      const manifest = await loadManifest(target, { allowMissing:true });
      if (!manifest.driveId || (!suppliedKey && manifest.driveId !== known.id)) {
        throw Object.assign(new Error('Recovery key does not match an existing Friend Drive at this location'), { status:400 });
      }
      target.id = manifest.driveId;
      target.lastBackupAt = manifest.updatedAt;
      const previous = config.backups.find(item => item.id === target.id);
      if (previous) {
        if (previous.key !== recoveryKey) throw Object.assign(new Error('This recovery key does not match the connected Friend Drive'), { status:409 });
        target.name = safeName(body.name) || previous.name;
        target.policy = previous.policy;
        target.createdAt = previous.createdAt;
        target.keySaved = previous.keySaved;
      }
    }
    return target;
  });
  const previous = config.backups.find(item => item.id === target.id);
  if (previous) config.backups[config.backups.indexOf(previous)] = target;
  else config.backups.push(target);
  try { await persist(); }
  catch (error) {
    const index = config.backups.indexOf(target);
    if (index !== -1) {
      if (previous) config.backups[index] = previous;
      else config.backups.splice(index, 1);
    }
    throw error;
  }
  network.completeInvite(pairId).catch(() => {});
  const storage = await remoteInfo(target);
  if (storage.online) await registerFriendBackup(target);
  return { ...publicTarget(target), storage };
}
async function createShare(body) { const path = resolve(String(body.path || '')); const info = await stat(path).catch(() => null); if (!info?.isDirectory()) throw Object.assign(new Error('Choose an available folder or drive'), { status: 400 }); const share = { id: randomUUID(), name: safeName(body.name) || basename(path) || 'Friend storage', path, quotaBytes: Math.max(0, Number(body.quotaBytes) || 0), usedBytes: 0, createdAt: now() }; config.shares.push(share); await persist(); return { id: share.id, name: share.name, path: share.path, quotaBytes: share.quotaBytes }; }
async function recoverHostedShare(body) {
  const directory = (await findShareFolders(body.path)).find(path => path === body.directory);
  if (!directory) throw Object.assign(new Error('Choose an existing Friend Drive share'), { status:400 });
  const id = isShareId(basename(directory)) ? basename(directory) : randomUUID();
  const usedBytes = await storedBytes(directory);
  if (config.shares.some(share => share.id === id || shareDir(share) === directory)) {
    throw Object.assign(new Error('This share is already listed under Shared with friends'), { status:409 });
  }
  const share = {
    id, directory, path:directory, name:safeName(body.name) || 'Recovered share',
    quotaBytes:Math.max(0, Number(body.quotaBytes) || 0), usedBytes, recovered:true, createdAt:now()
  };
  config.shares.push(share);
  try { await persist(); }
  catch (error) {
    config.shares = config.shares.filter(item => item !== share);
    throw error;
  }
  return { id:share.id, name:share.name };
}

async function relinkShare(share, chosenPath) {
  if (!share.paused) throw Object.assign(new Error('Pause sharing before relinking the folder'), { status:409 });
  if (hostedTransfers.has(share.id)) throw Object.assign(new Error('Wait for the transfer to finish before relinking'), { status:409 });
  if (relinkingShares.has(share.id)) throw Object.assign(new Error('Already relinking this share'), { status:409 });
  relinkingShares.add(share.id);
  try {
    const path = await availableFolder(chosenPath);
    const folders = await findShareFolders(path);
    let directory = folders.find(folder => basename(folder).toLowerCase() === share.id);
    let usedBytes = 0;
    if (directory) {
      usedBytes = await storedBytes(directory);
      if (usedBytes < (Number(share.usedBytes) || 0)) {
        throw Object.assign(new Error('The new folder is missing some of this share’s data'), { status:409 });
      }
    } else if (!share.peerId && !share.recovered && !share.usedBytes && !folders.includes(path)) {
      directory = shareDir({ id:share.id, path });
    } else {
      throw Object.assign(new Error('Choose the folder containing this share’s existing data'), { status:400 });
    }
    if (config.shares.some(other => other !== share && resolve(shareDir(other)) === directory)) {
      throw Object.assign(new Error('This folder is already linked to another share'), { status:409 });
    }
    const previous = { path:share.path, directory:share.directory, usedBytes:share.usedBytes };
    Object.assign(share, { path, directory, usedBytes });
    try { await persist(); }
    catch (error) { Object.assign(share, previous); throw error; }
    return { path, usedBytes };
  } finally { relinkingShares.delete(share.id); }
}

async function localShares() {
  const result = [];
  for (const share of config.shares) {
    let storage = { online:false, usedBytes:share.usedBytes || 0 };
    try { storage = { online:true, ...(await hostedInfo(share)) }; } catch {}
    result.push({
      id:share.id, name:share.name, path:share.path, quotaBytes:share.quotaBytes,
      peerName:share.peerName || '', paired:Boolean(share.peerId), paused:Boolean(share.paused), invitePending:Boolean(share.invite),
      transferring:hostedTransfers.has(share.id), storage
    });
  }
  return result;
}

async function storageLocations() {
  const locations = [];
  const state = await serverState({ stats:true });
  if (state.online && state.stats) {
    const stats = state.stats;
    locations.push({ id:'cloud', type:'cloud', name:'Cloud', online:true,
      capacityBytes:Number(stats.capacityBytes) || 0, freeBytes:Number(stats.freeBytes) || 0,
      quotaBytes:Number(stats.quotaBytes) || 0, mochimonoBytes:Number(stats.storedMediaBytes ?? stats.bytes) || 0 });
  } else locations.push({ id:'cloud', type:'cloud', name:'Cloud', online:state.online, statsUnavailable:state.statsUnavailable });

  await mkdir(CONFIG_DIR, { recursive: true }).catch(() => {});
  const cacheRoot = parse(CONFIG_DIR).root || CONFIG_DIR;
  try {
    const fs = await statfs(CONFIG_DIR);
    locations.push({ id:'local-cache', type:'local', name:'Local cache', path:CONFIG_DIR, root:cacheRoot, online:true, capacityBytes:Number(fs.blocks) * Number(fs.bsize), freeBytes:Number(fs.bavail) * Number(fs.bsize), contents:'Index · thumbnails · local metadata' });
  } catch {
    locations.push({ id:'local-cache', type:'local', name:'Local cache', path:CONFIG_DIR, root:cacheRoot, online:false, contents:'Index · thumbnails · local metadata' });
  }

  for (const path of settings.backups || []) {
    const root = parse(resolve(path)).root || resolve(path), key = root.toLowerCase();
    let name = basename(path) || root;
    try { name = (await readBackup(path)).name || name; } catch {}
    try {
      const fs = await statfs(path);
      locations.push({ id:`backup:${key}`, type:'backup', name, path, online:true, capacityBytes:Number(fs.blocks) * Number(fs.bsize), freeBytes:Number(fs.bavail) * Number(fs.bsize) });
    } catch { locations.push({ id:`backup:${key}`, type:'backup', name, path, online:false }); }
  }
  for (const target of config.backups) {
    const storage = await remoteInfo(target);
    locations.push({ id:`friend:${target.id}`, type:'friend', name:target.name, online:storage.online, paused:storage.paused, capacityBytes:Number(storage.capacityBytes) || 0, freeBytes:Number(storage.freeBytes) || 0, mochimonoBytes:Number(storage.usedBytes) || 0, encrypted:true, connection:storage.connection, error:storage.error || '', capacityLimited:Boolean(target.lastCapacitySkippedBytes) });
  }
  return locations;
}

async function handleManagement(req, res, url) {
  cors(req, res); if (!sameUiOrigin(req)) return sendJson(req, res, 403, { error: 'Friend storage management is local to this Mochimono Agent' });
  if (req.method === 'GET' && url.pathname === '/local/storage-locations') return sendJson(req, res, 200, { locations: await storageLocations() });
  if (req.method === 'GET' && url.pathname === '/local/friend-shares') return sendJson(req, res, 200, { shares: await localShares() });
  if (req.method === 'POST' && url.pathname === '/local/friend-shares') return sendJson(req, res, 201, await createShare(await readJson(req)));
  if (req.method === 'POST' && url.pathname === '/local/friend-shares/discover') {
    const { path } = await readJson(req);
    const directories = (await findShareFolders(path)).filter(directory => !config.shares.some(share =>
      share.id === basename(directory) || resolve(shareDir(share)) === directory
    ));
    return sendJson(req, res, 200, { directories });
  }
  if (req.method === 'POST' && url.pathname === '/local/friend-shares/recover') {
    return sendJson(req, res, 201, await recoverHostedShare(await readJson(req)));
  }
  if (req.method === 'POST' && url.pathname === '/local/friend-backups/recover-files') {
    const body = await readJson(req);
    body.destination = await availableFolder(body.destination);
    const restore = await localRecovery(body);
    return startJob(res, 'restore', 'Friend restore from folder', restore);
  }
  const shareAction = /^\/local\/friend-shares\/([^/]+)\/(invite|revoke|pause|resume|settings|relink)$/.exec(url.pathname);
  if (shareAction && req.method === 'POST') {
    const [, shareId, action] = shareAction;
    const share = config.shares.find(item => item.id === shareId);
    if (!share) return sendJson(req, res, 404, { error:'Friend share not found' });
    if (action === 'relink') {
      const { path } = await readJson(req);
      return sendJson(req, res, 200, await relinkShare(share, path));
    }
    if (action === 'resume' && relinkingShares.has(share.id)) {
      return sendJson(req, res, 409, { error:'Wait for the folder to finish relinking before resuming' });
    }
    if (action === 'settings') {
      const body = await readJson(req);
      const name = typeof body.name === 'string' ? safeName(body.name) : '';
      const { quotaBytes } = body;
      if (!name) return sendJson(req, res, 400, { error:'Enter a name' });
      if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 0) return sendJson(req, res, 400, { error:'Enter a valid storage limit' });
      const previous = { name:share.name, quotaBytes:share.quotaBytes };
      if (quotaBytes && quotaBytes !== previous.quotaBytes && quotaBytes < (Number(share.usedBytes) || 0)) {
        return sendJson(req, res, 409, { error:'Limit can’t be below the space already used' });
      }
      if (quotaBytes && (!previous.quotaBytes || quotaBytes < previous.quotaBytes) && hostedTransfers.has(share.id)) {
        return sendJson(req, res, 409, { error:'Try again when the transfer finishes' });
      }
      const settings = { name, quotaBytes };
      Object.assign(share, settings);
      try { await persist(); }
      catch (error) {
        for (const key of Object.keys(settings)) if (share[key] === settings[key]) share[key] = previous[key];
        throw error;
      }
      return sendJson(req, res, 200, settings);
    }
    if (action === 'invite') {
      if (share.paused) return sendJson(req, res, 409, { error:'Resume this share before creating an invite' });
      const invite = await network.createInvite(share);
      if (share.paused) return sendJson(req, res, 409, { error:'This share was paused' });
      return sendJson(req, res, 200, invite);
    }
    const revoke = action !== 'resume' && share.invite;
    if (revoke) delete share.invite;
    if (action !== 'revoke') share.paused = action === 'pause';
    await persist();
    if (revoke) network.revokeInvite(revoke.id).catch(() => {});
    return sendJson(req, res, 200, { paused:share.paused, transferring:hostedTransfers.has(share.id) });
  }
  if (req.method === 'GET' && url.pathname === '/local/friend-backups') return sendJson(req, res, 200, { backups: await friendBackups() });
  if (req.method === 'POST' && url.pathname === '/local/friend-backups') return sendJson(req, res, 201, await createTarget(await readJson(req)));
  const savedKey = /^\/local\/friend-backups\/([^/]+)\/key-saved$/.exec(url.pathname);
  if(savedKey&&req.method==='POST'){
    const target=config.backups.find(item=>item.id===savedKey[1]);
    if(!target)return sendJson(req,res,404,{error:'Friend Drive not found'});
    const body=await readJson(req);
    if(body.confirm!==true)return sendJson(req,res,400,{error:'Confirm that the key is saved outside this PC'});
    target.keySaved=true;
    await persist();
    const storage=await remoteInfo(target);
    if(storage.online)await registerFriendBackup(target);
    else await api(`/api/protection/locations/${encodeURIComponent(target.id)}`,{method:'POST',body:{kind:'peer',name:target.name,encrypted:true,remote:true,recoveryReady:true}});
    return sendJson(req,res,200,{ok:true});
  }
  const targetDelete = /^\/local\/friend-backups\/([^/]+)$/.exec(url.pathname); if (targetDelete && req.method === 'DELETE') { const target = config.backups.find(item => item.id === targetDelete[1]); if (target) { try { const manifest = await loadManifest(target); await removeReplicas(target, manifest.objects.map(item => item.hash)); } catch {} } config.backups = config.backups.filter(item => item.id !== targetDelete[1]); await persist(); return sendJson(req, res, 200, { ok: true }); }
  const contents = /^\/local\/friend-backups\/([^/]+)\/contents$/.exec(url.pathname); if (contents && req.method === 'GET') { const target = config.backups.find(item => item.id === contents[1]); if (!target) return sendJson(req, res, 404, { error: 'Friend Drive not found' }); return sendJson(req, res, 200, await friendBackupContents(target)); }
  const action = /^\/local\/friend-backups\/([^/]+)\/(update|verify|restore)$/.exec(url.pathname);
  if(action&&req.method==='POST'){
    const target=config.backups.find(item=>item.id===action[1]);
    if(!target)return sendJson(req,res,404,{error:'Friend Drive not found'});
    const body=await readJson(req);
    if(body.automatic&&settings.backupMode==='paused')return sendJson(req,res,200,{paused:true});
    const verb=action[2],work=verb==='update'?friendBackupUpdate:verb==='verify'?friendBackupVerify:friendBackupRestore;
    return startJob(res,verb==='update'?'backup':verb,`Friend ${verb} ${target.name}`,update=>work(target,update),{background:body.automatic===true});
  }
  return false;
}

const server = http.createServer(async (req, res) => { try { const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); if (req.method === 'OPTIONS') { cors(req, res); res.writeHead(204); return res.end(); } if (url.pathname.startsWith('/local/')) { const handled = await handleManagement(req, res, url); if (handled !== false) return; } sendJson(req, res, 404, { error: 'Not found' }); } catch (error) { if (!res.headersSent) sendJson(req, res, error.status || 500, { error: error.message || 'Friend storage error' }); else if (!res.destroyed) res.destroy(); } });
server.listen(PORT, '127.0.0.1', () => console.log(`Mochimono Friend Drive management: 127.0.0.1:${PORT}`));
