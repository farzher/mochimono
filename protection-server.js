import { db, json, now, readJson, DATA_DIR, catalogVersion, thumbnailReadsBusy, yieldToBrowse as yieldToRequests } from './lib/server-context.js';
import { objectPath, originalInfo, removeObject } from './lib/store.js';
import { backing } from './lib/storage-tier.js';
import { packs } from './lib/pack-library.js';
import { catalogRows, duringPublication, publishCatalog } from './lib/server-io.js';
import { cleanupThumbnail, notifyCatalogChange, THUMB_VERSION } from './thumbnail-server.js';
import { hasBackup, isBackup } from './lib/backup-health.js';
import { catalogBatch, catalogVisible, originalStored, sourceUpsert } from './lib/db.js';

import { recordChanges } from './lib/hosted-changes.js';

const validHash = hash => /^[a-f0-9]{64}$/.test(String(hash || ''));

db.exec(`
  CREATE TABLE IF NOT EXISTS storage_locations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('primary','source','backup','peer')),
    device_name TEXT NOT NULL DEFAULT '',
    remote INTEGER NOT NULL DEFAULT 0 CHECK (remote IN (0,1)),
    encrypted INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0,1)),
    last_seen TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS storage_placement (
    location_id TEXT PRIMARY KEY,
    machine TEXT NOT NULL DEFAULT '',
    failure_domain TEXT NOT NULL DEFAULT ''
  ) STRICT;

  CREATE TABLE IF NOT EXISTS storage_recovery (
    location_id TEXT PRIMARY KEY,
    key_saved INTEGER NOT NULL CHECK(key_saved IN (0,1))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS source_inventory_state (
    device_name TEXT PRIMARY KEY,
    complete INTEGER NOT NULL CHECK(complete IN (0,1))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS source_replicas (
    object_id INTEGER NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    device_name TEXT NOT NULL,
    verified_at INTEGER NOT NULL,
    scan_id TEXT NOT NULL,
    PRIMARY KEY(object_id, device_name)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS protection_intent_publications (
    device_name TEXT PRIMARY KEY,
    complete INTEGER NOT NULL CHECK(complete IN (0,1))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS source_coverage_versions (
    device_name TEXT COLLATE NOCASE NOT NULL,
    kind TEXT NOT NULL,
    scan_id TEXT NOT NULL,
    PRIMARY KEY(device_name, kind)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS intent_roots (
    id INTEGER PRIMARY KEY,
    device_name TEXT NOT NULL,
    root_path TEXT NOT NULL,
    UNIQUE(device_name,root_path)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS intent_entries (
    id INTEGER PRIMARY KEY,
    root_id INTEGER NOT NULL REFERENCES intent_roots(id),
    relative_path TEXT NOT NULL,
    digest BLOB NOT NULL CHECK(length(digest) IN (0,32)),
    size INTEGER NOT NULL,
    import_id INTEGER NOT NULL,
    scan_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(root_id,relative_path)
  ) STRICT;
  CREATE VIEW IF NOT EXISTS protection_intents AS
    SELECT e.*,r.device_name,r.root_path FROM intent_entries e JOIN intent_roots r ON r.id=e.root_id;

  CREATE TABLE IF NOT EXISTS object_lifecycle (
    object_id INTEGER PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('remote-only')),
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS protection_trash (
    object_id INTEGER PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
    trashed_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS replica_deletions (
    object_id INTEGER NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    drive_id TEXT NOT NULL REFERENCES drives(id) ON DELETE CASCADE,
    requested_at INTEGER NOT NULL,
    PRIMARY KEY(object_id, drive_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS source_deletions (
    object_id INTEGER NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    device_name TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    PRIMARY KEY(object_id, device_name)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS source_replicas_device ON source_replicas(device_name, object_id);
  CREATE INDEX IF NOT EXISTS intents_digest ON intent_entries(digest);

  CREATE INDEX IF NOT EXISTS replica_deletions_drive ON replica_deletions(drive_id, requested_at);
  CREATE INDEX IF NOT EXISTS source_deletions_device ON source_deletions(device_name, requested_at);

  -- A cascaded replica deletion makes the agent's delta baseline incomplete.
  CREATE TRIGGER IF NOT EXISTS invalidate_source_coverage_before_object_delete
  BEFORE DELETE ON objects
  BEGIN
    DELETE FROM source_coverage_versions WHERE kind='replicas' AND device_name IN (
      SELECT device_name FROM source_replicas WHERE object_id=OLD.id
    );
  END;
`);

let summaryCache, summaryPending, summaryFailure, planPending, backupPlan;
let protectionRevision = 0;
const sourcePublications = new Map();
const invalidate = () => { summaryCache = null; protectionRevision++; };
function invalidateSourcePublication(device, kind, final) {
  invalidate();
  // Give slower batches time to arrive without starting another library-wide summary.
  const key = `${device}\0${kind}`;
  if (final) sourcePublications.delete(key);
  else sourcePublications.set(key, Date.now() + 45_000);
}
const bumpCatalog = () => db.prepare('UPDATE catalog_revision SET revision = revision + 1 WHERE singleton = 1').run();
const coverageVersion = db.prepare('SELECT scan_id FROM source_coverage_versions WHERE device_name=? AND kind=?');
const saveCoverageVersion = db.prepare('INSERT OR REPLACE INTO source_coverage_versions VALUES(?,?,?)');
const clearCoverageVersion = db.prepare('DELETE FROM source_coverage_versions WHERE device_name=? AND kind=?');
const coverageConflict = () => Object.assign(new Error('Source coverage baseline changed'), { status:409 });

function recordCoverageScan(device, kind, scanId, begin) {
  if (begin === true) saveCoverageVersion.run(device, kind, scanId);
  else if (begin === false) {
    if (coverageVersion.get(device, kind)?.scan_id !== scanId) throw coverageConflict();
  } else clearCoverageVersion.run(device, kind);
}

const lookupRoot = db.prepare('SELECT id FROM intent_roots WHERE device_name=? AND root_path=?');
const createRoot = db.prepare('INSERT INTO intent_roots(device_name,root_path) VALUES(?,?)');
const currentIntent = db.prepare('SELECT lower(hex(digest)) AS hash,size,import_id AS importId FROM intent_entries WHERE root_id=? AND relative_path=?');
const saveIntent = db.prepare(`
  INSERT INTO intent_entries(root_id,relative_path,digest,size,import_id,scan_id,updated_at)
  VALUES(?,?,unhex(?),?,?,?,?)
  ON CONFLICT(root_id,relative_path) DO UPDATE SET
    digest=excluded.digest,size=excluded.size,import_id=excluded.import_id,
    scan_id=excluded.scan_id,updated_at=excluded.updated_at
`);
const intentRoot = entry => String(entry.rootPath || '').slice(0,2000);
const intentPath = entry => String(entry.path || '').slice(0,4000);
function writeIntent(device, entry, scanId, stamp) {
  const hash = String(entry.hash || '');
  if (hash && !validHash(hash)) return false;
  const root = intentRoot(entry), path = intentPath(entry);
  const size = Math.max(0, Number(entry.size) || 0), importId = Math.max(0, Number(entry.importId) || 0);
  const rootId = lookupRoot.get(device,root)?.id ?? createRoot.run(device,root).lastInsertRowid;
  const previous = currentIntent.get(rootId, path);
  saveIntent.run(rootId, path, hash, size, importId, scanId, stamp);
  return !previous || previous.hash !== hash || previous.size !== size || previous.importId !== importId;
}

const saveSourceReplica = db.prepare(`
  INSERT INTO source_replicas(object_id,device_name,verified_at,scan_id) VALUES((SELECT id FROM objects WHERE digest=unhex(?)),?,?,?)
  ON CONFLICT(object_id,device_name) DO UPDATE SET verified_at=excluded.verified_at,scan_id=excluded.scan_id
`);
const resolveSourceHashes = db.prepare('SELECT o.hash FROM json_each(?) h JOIN objects o ON o.digest=unhex(h.value)');
const sourceHashes = hashes => [...new Set((hashes || []).map(String).filter(validHash))];
const knownSourceHashes = hashes => new Set(resolveSourceHashes.all(JSON.stringify(hashes)).map(row => row.hash));

function locationJson(row) {
  if (!row) return null;
  const lastSeen = row.kind === 'backup'
    ? db.prepare('SELECT last_seen AS lastSeen FROM drives WHERE id=?').get(row.id)?.lastSeen || row.last_seen
    : row.last_seen;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    deviceName: row.device_name,
    remote: Boolean(row.remote),
    encrypted: Boolean(row.encrypted),
    lastSeen,
    ...placementFor(row.id)
  };
}

function placementFor(id) {
  if (id === 'primary') return { failureDomain:'primary' };
  const row = db.prepare('SELECT machine,failure_domain AS failureDomain FROM storage_placement WHERE location_id=?').get(id);
  const recovery = db.prepare('SELECT key_saved AS keySaved FROM storage_recovery WHERE location_id=?').get(id);
  return { machine:'', failureDomain:'', ...row, recoveryReady:recovery?.keySaved === 1 };
}

function normalizeLocation(id, input, previous) {
  const kind = id === 'primary' ? 'primary' : ['source','backup','peer'].includes(input.kind)
    ? input.kind : previous?.kind || 'backup';
  return {
    id,
    name: String(input.name ?? previous?.name ?? (id === 'primary' ? 'Mochimono' : id)).trim().slice(0, 120) || id,
    kind,
    deviceName: String(input.deviceName ?? previous?.device_name ?? (id === 'primary' ? 'Mochimono server' : '')).trim().slice(0, 120),
    remote: input.remote === undefined ? (previous ? Boolean(previous.remote) : id === 'primary') : Boolean(input.remote),
    encrypted: input.encrypted === undefined ? Boolean(previous?.encrypted) : Boolean(input.encrypted)
  };
}

function saveLocation(id, input = {}) {
  const current = db.prepare('SELECT * FROM storage_locations WHERE id=?').get(id);
  const value = normalizeLocation(id, input, current);
  const metadataOnly = input.machine === undefined && input.failureDomain === undefined;
  const material = !current || current.name !== value.name || current.kind !== value.kind || current.device_name !== value.deviceName ||
    Boolean(current.remote) !== value.remote || Boolean(current.encrypted) !== value.encrypted;
  const recent = current?.last_seen > new Date(Date.now() - 60_000).toISOString();
  const seen = !material && (metadataOnly || recent) ? current.last_seen : now();
  db.prepare(`
    INSERT INTO storage_locations(id,name,kind,device_name,remote,encrypted,last_seen)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, kind=excluded.kind, device_name=excluded.device_name,
      remote=excluded.remote, encrypted=excluded.encrypted, last_seen=excluded.last_seen
    WHERE (name,kind,device_name,remote,encrypted,last_seen) IS NOT
      (excluded.name,excluded.kind,excluded.device_name,excluded.remote,excluded.encrypted,excluded.last_seen)
  `).run(value.id, value.name, value.kind, value.deviceName, Number(value.remote), Number(value.encrypted), seen);
  const previous = db.prepare('SELECT * FROM storage_placement WHERE location_id=?').get(id);
  const placement = db.prepare(`INSERT INTO storage_placement(location_id,machine,failure_domain) VALUES(?,?,?)
    ON CONFLICT(location_id) DO UPDATE SET machine=excluded.machine,failure_domain=excluded.failure_domain
    WHERE (machine,failure_domain) IS NOT (excluded.machine,excluded.failure_domain)`)
    .run(id, id === 'primary' ? '' : String(input.machine ?? previous?.machine ?? '').slice(0,240),
      id === 'primary' ? 'primary' : String(input.failureDomain ?? previous?.failure_domain ?? '').slice(0,300));
  const recovery = input.recoveryReady === undefined ? null : db.prepare(`INSERT INTO storage_recovery(location_id,key_saved) VALUES(?,?)
    ON CONFLICT(location_id) DO UPDATE SET key_saved=excluded.key_saved WHERE key_saved IS NOT excluded.key_saved`)
    .run(id, Number(input.recoveryReady === true));
  if (material || placement.changes || recovery?.changes) {
    if (recovery?.changes || Boolean(current?.encrypted) !== value.encrypted || id === 'primary') {
      bumpCatalog();
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='hosted_changes'").get()) {
        db.prepare(recordChanges('SELECT digest FROM replicas JOIN objects ON objects.id=object_id WHERE drive_id=?')).run(id);
      }
    }
    invalidate();
  }
  return locationJson(db.prepare('SELECT * FROM storage_locations WHERE id=?').get(id));
}

function primaryLocation() {
  const row = db.prepare("SELECT * FROM storage_locations WHERE id='primary'").get();
  return row ? locationJson(row) : { ...normalizeLocation('primary', {}), failureDomain:'primary' };
}

function sourceCopies(hash) {
  return db.prepare(`
    SELECT sr.device_name AS deviceName,strftime('%Y-%m-%dT%H:%M:%fZ', sr.verified_at/1000.0, 'unixepoch') AS verifiedAt,
           sl.name,sl.remote,sl.encrypted,inventory.complete
    FROM source_replicas sr
    LEFT JOIN storage_locations sl ON sl.id=('source:' || sr.device_name)
    LEFT JOIN source_inventory_state inventory ON inventory.device_name=sr.device_name
    WHERE sr.object_id=(SELECT id FROM objects WHERE digest=unhex(?)) ORDER BY sr.device_name
  `).all(hash).map(row => ({
    id: `source:${row.deviceName}`,
    kind: 'source',
    name: row.name || row.deviceName,
    deviceName: row.deviceName,
    remote: Boolean(row.remote),
    encrypted: Boolean(row.encrypted),
    verified: Boolean(row.verifiedAt&&row.complete),
    verifiedAt: row.verifiedAt,
    representation: 'original',
    ...placementFor(`source:${row.deviceName}`)
  }));
}

function backupCopies(hash) {
  return db.prepare(`
    SELECT r.drive_id AS id,strftime('%Y-%m-%dT%H:%M:%fZ', r.verified_at/1000.0, 'unixepoch') AS verifiedAt,d.name AS name,d.last_seen AS lastSeen,
           sl.kind,sl.device_name AS deviceName,sl.remote,sl.encrypted,
           'original' AS representation
    FROM replicas r JOIN drives d ON d.id=r.drive_id
    LEFT JOIN storage_locations sl ON sl.id=r.drive_id
    WHERE r.object_id=(SELECT id FROM objects WHERE digest=unhex(?)) ORDER BY d.name
  `).all(hash).map(row => ({
    id: row.id,
    kind: row.kind || 'backup',
    name: row.name,
    deviceName: row.deviceName || row.name,
    remote: Boolean(row.remote),
    encrypted: Boolean(row.encrypted),
    verified: Boolean(row.verifiedAt),
    verifiedAt: row.verifiedAt,
    lastSeen: row.lastSeen,
    representation: row.representation,
    ...placementFor(row.id)
  }));
}

function primaryCopy(hash) {
  const integrity = db.prepare(`SELECT status,strftime('%Y-%m-%dT%H:%M:%fZ', verified_at/1000.0, 'unixepoch') AS verifiedAt FROM object_integrity WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))`).get(hash);
  if (integrity && integrity.status !== 'healthy') return null;
  const s3Verified = backing?.verified(packs.segmentPath(hash) ?? objectPath(DATA_DIR,hash));
  return { ...primaryLocation(), verified:true, verifiedAt:integrity?.verifiedAt || null, representation:'original', s3Verified };
}

function protectionState(hash) {
  const object = db.prepare(`SELECT o.hash,o.size,o.mime,
    CASE WHEN o.state='active' THEN 'active' WHEN ${catalogVisible('o')} THEN 'pending' ELSE 'deleted' END AS state
    FROM objects o WHERE o.digest=unhex(?)`).get(hash);
  if (!object) return null;
  const copies = [];
  if (object.state === 'active') {
    const primary = primaryCopy(hash);
    if (primary) copies.push(primary);
  }
  if (object.state !== 'deleted') copies.push(...backupCopies(hash));
  copies.push(...sourceCopies(hash));
  const intended = Boolean(db.prepare(`SELECT 1 FROM intent_entries intent WHERE digest=unhex(?)
    AND NOT EXISTS(SELECT 1 FROM ignored_content ignored WHERE ignored.digest=intent.digest) LIMIT 1`).get(hash));
  const remoteOnly = Boolean(db.prepare("SELECT 1 FROM object_lifecycle WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?)) AND mode='remote-only'").get(hash));
  const excluded = Boolean(db.prepare('SELECT 1 FROM ignored_content WHERE digest=unhex(?)').get(hash));
  const meets = !excluded && hasBackup(copies);
  const lifecycle = intended ? 'current' : remoteOnly ? 'remote-only' : 'unlinked';
  const protectionState = excluded ? 'excluded' : meets ? 'protected' : object.state === 'pending' ? 'pending' : 'needs-backup';
  return { object, lifecycle, protectionState, excluded, meets, copies };
}

const intentFields = `device_name AS deviceName,root_path AS rootPath,relative_path AS relativePath,
    lower(hex(digest)) AS hash,size,import_id AS importId,strftime('%Y-%m-%dT%H:%M:%fZ', updated_at/1000.0, 'unixepoch') AS publishedAt`;
const includedIntent = `NOT EXISTS(SELECT 1 FROM ignored_content WHERE digest=intent.digest)`;
const intentRows = `SELECT ${intentFields} FROM protection_intents intent WHERE ${includedIntent}`;
const PAGE = 192;
const readIntentHashes = db.prepare(`SELECT lower(hex(digest)) AS hash FROM intent_entries intent
  WHERE digest>unhex(?) AND ${includedIntent} GROUP BY digest ORDER BY digest LIMIT ${PAGE}`);
const readActiveHashes = db.prepare(`SELECT o.hash,o.size,EXISTS(SELECT 1 FROM object_lifecycle WHERE object_id=o.id) AS retained
  FROM objects o WHERE o.state='active' AND o.digest>unhex(?) ORDER BY o.digest LIMIT ${PAGE}`);
// One repeated file can have far more paths than the hash page size.
const readHashIntents = db.prepare(`SELECT ${intentFields},id FROM protection_intents intent
  WHERE ${includedIntent} AND digest IN (SELECT unhex(value) FROM json_each(?))
    AND (digest,id) > (unhex(?),?) ORDER BY digest,id LIMIT ${PAGE + 1}`);
const reportRows = (statement, ...args) => catalogRows(statement, args, 'reports');

async function accountingPage(after) {
  const active = await reportRows(readActiveHashes, after);
  const intended = new Set((await reportRows(readIntentHashes, after)).map(row => row.hash));
  const end = [...new Set([...active.map(row => row.hash), ...intended])].sort()[PAGE - 1];
  return {active:active.filter(row => !end || row.hash <= end), intended:[...intended].filter(hash => !end || hash <= end), end};
}

function publishingDevices() {
  return new Set(db.prepare('SELECT device_name FROM protection_intent_publications WHERE complete=0').all().map(row => row.device_name));
}

// Shared by browsing, backup accounting, and upload deduplication.
const replicaExists = (filter = '') => `EXISTS(SELECT 1 FROM replicas r
  LEFT JOIN storage_locations sl ON sl.id=r.drive_id
  LEFT JOIN storage_recovery sr ON sr.location_id=r.drive_id
  WHERE r.object_id=o.id AND r.verified_at IS NOT NULL
    AND (COALESCE(sl.encrypted,0)=0 OR sr.key_saved=1) ${filter})`;
const backupReplica = replicaExists();
export const backedUp = `((${originalStored}) OR ${backupReplica})`;
export const backupLifecycle = `CASE WHEN EXISTS(SELECT 1 FROM protection_intents intent
    WHERE intent.digest=o.digest AND intent.digest<>X'' AND ${includedIntent}) THEN 'current'
  WHEN EXISTS(SELECT 1 FROM object_lifecycle WHERE object_id=o.id) THEN 'remote-only'
  ELSE 'unlinked' END`;
const catalogBackup = db.prepare(`SELECT o.hash,${backupLifecycle} AS lifecycle,${backedUp} AS protected
  FROM json_each(?) j CROSS JOIN objects o ON o.digest=unhex(j.value) WHERE ${catalogVisible('o')}`);

function copyPage(hashes, primary) {
  const scope = column => ` AND ${column} IN (SELECT unhex(value) FROM json_each(?))`;
  const params = [JSON.stringify(hashes)];
  const placements = new Map();
  const getPlacement=id=>{ if(!placements.has(id))placements.set(id,placementFor(id));return placements.get(id); };

  const copiesByHash=new Map();
  const addCopy=(hash,copy)=>{
    let copies=copiesByHash.get(hash);
    if(!copies)copiesByHash.set(hash,copies=[]);
    if(!copies.some(existing=>existing.id===copy.id && existing.representation===copy.representation)){
      const placement={...getPlacement(copy.id)};
      copies.push({ ...copy, ...placement });
    }
  };
  placements.set('primary', primary);
  const originals = db.prepare(`SELECT o.hash, strftime('%Y-%m-%dT%H:%M:%fZ', i.verified_at/1000.0, 'unixepoch') AS verifiedAt
    FROM objects o LEFT JOIN object_integrity i ON i.object_id=o.id
    WHERE o.state='active' AND (i.status IS NULL OR i.status='healthy')${scope('o.digest')}`).iterate(...params);
  for (const row of originals) {
    let copies = copiesByHash.get(row.hash);
    if (!copies) copiesByHash.set(row.hash, copies = []);
    copies.push({ id:primary.id, kind:primary.kind, name:primary.name, failureDomain:primary.failureDomain,
      lastSeen:primary.lastSeen, encrypted:primary.encrypted, recoveryReady:primary.recoveryReady,
      verified:true, verifiedAt:row.verifiedAt, representation:'original' });
  }

  for(const row of db.prepare(`
    SELECT o.hash,r.drive_id AS id,strftime('%Y-%m-%dT%H:%M:%fZ', r.verified_at/1000.0, 'unixepoch') AS verifiedAt,d.name,d.last_seen AS lastSeen,
           sl.kind,sl.device_name AS deviceName,sl.remote,sl.encrypted
    FROM replicas r JOIN objects o ON o.id=r.object_id JOIN drives d ON d.id=r.drive_id LEFT JOIN storage_locations sl ON sl.id=r.drive_id
    WHERE 1=1${scope('o.digest')}
  `).iterate(...params))addCopy(row.hash,{
    id:row.id,kind:row.kind||'backup',name:row.name,deviceName:row.deviceName||row.name,
    remote:Boolean(row.remote),encrypted:Boolean(row.encrypted),verified:Boolean(row.verifiedAt),verifiedAt:row.verifiedAt,lastSeen:row.lastSeen,representation:'original'
  });

  return copiesByHash;
}

const summaryKey = () => `${catalogVersion()}:${protectionRevision}`;

async function yieldSummary() {
  do { await yieldToRequests(); } while (thumbnailReadsBusy());
}

function protectionSummary() {
  if (summaryCache?.key === summaryKey()) return summaryCache.value;
  if (summaryPending) return null;
  for (const [key, until] of sourcePublications) if (until <= Date.now()) sourcePublications.delete(key);
  if (sourcePublications.size || planPending) return null;
  if (summaryFailure && Date.now() - summaryFailure.at < 15_000) throw summaryFailure.error;
  summaryPending ||= buildProtectionSummary().catch(error => {
    summaryFailure = { error, at:Date.now() };
  }).finally(() => { summaryPending = null; });
  return null;
}

async function buildProtectionSummary() {
  const started = Date.now();
  await yieldSummary();
  const key = summaryKey();
  const sources = new Map(), publishing = publishingDevices();
  const totals = {files:0,currentFiles:0,bytes:0,storedFiles:0,protectedFiles:0,protectedBytes:0,needsProtection:0,
    needsBytes:0,pendingFiles:0,preparingFiles:0,unlinkedFiles:0,unlinkedBytes:0,remoteOnlyFiles:0,
    remoteOnlyBytes:0,remoteOnlyNeedsProtection:0};
  const counts = () => ({files:0,protectedFiles:0,needsProtection:0,pendingFiles:0,preparingFiles:0});
  const count = (group, hash, state) => {
    group.files++;
    if (!hash) group.preparingFiles++;
    else if (state?.protected) group.protectedFiles++;
    else { group.needsProtection++; if (!state) group.pendingFiles++; }
  };
  const add = (size, hash, state, remote = false) => {
    count(totals, hash, state);
    totals.bytes += size;
    if (state?.protected) { totals.storedFiles++; totals.protectedBytes += size; }
    else if (hash) totals.needsBytes += size;
    if (remote) {
      totals.remoteOnlyFiles++; totals.remoteOnlyBytes += size;
      if (!state.protected) totals.remoteOnlyNeedsProtection++;
    } else totals.currentFiles++;
  };
  let intents = 0, evaluated = 0;
  const countPath = (intent, state) => {
    intents++;
    const {hash, importId, deviceName, rootPath, publishedAt} = intent;
    const key = `${deviceName}\0${rootPath}`;
    if (!sources.has(key)) sources.set(key, { ...counts(), deviceName, rootPath, importId, publishedAt,
      publishing:publishing.has(deviceName) });
    const source = sources.get(key);
    count(source, hash, state);
    if (publishedAt < source.publishedAt) source.publishedAt = publishedAt;
  };
  for (let after = '';;) {
    await yieldSummary();
    if (key !== summaryKey() || planPending) return;
    const {active,intended,end} = await accountingPage(after);
    const wanted = new Set(intended);
    for (const row of active) if (row.retained) wanted.add(row.hash);
    if (!wanted.size) {
      for (const row of active) { totals.unlinkedFiles++; totals.unlinkedBytes += row.size; }
      if (!end) break;
      after = end;
      continue;
    }
    const rows = await reportRows(catalogBackup, JSON.stringify([...wanted]));
    const states = new Map(rows.map(row => [row.hash, row]));
    const seen = new Set();
    const hashes = JSON.stringify(intended);
    for (let hash = '', id = 0; intended.length;) {
      const paths = await reportRows(readHashIntents, hashes, hash, id);
      const more = paths.length > PAGE;
      if (more) paths.pop();
      for (const intent of paths) {
        const state = states.get(intent.hash);
        if (!seen.has(intent.hash)) {
          seen.add(intent.hash);
          add(intent.size, intent.hash, state);
          if (state) evaluated++;
        }
        countPath(intent, state);
      }
      if (!more) break;
      ({ hash, id } = paths.at(-1));
      await yieldSummary();
      if (key !== summaryKey() || planPending) return;
    }
    for (const object of active) if (!seen.has(object.hash)) {
      const state = states.get(object.hash);
      if (state?.lifecycle === 'remote-only') { add(object.size, object.hash, state, true); evaluated++; }
      else { totals.unlinkedFiles++; totals.unlinkedBytes += object.size; }
    }
    if (!end) break;
    after = end;
  }
  const preparing = db.prepare(`SELECT ${intentFields},id FROM protection_intents intent
    WHERE digest=X'' AND id>? AND ${includedIntent} ORDER BY id LIMIT ${PAGE}`);
  let cursor = 0;
  for (;;) {
    await yieldSummary();
    if (key !== summaryKey() || planPending) return;
    const rows = await reportRows(preparing, cursor);
    for (const intent of rows) {
      countPath(intent, null);
      add(intent.size, '', null);
    }
    if (rows.length < PAGE) break;
    cursor = rows.at(-1).id;
  }
  const trash = db.prepare('SELECT COUNT(*) AS count FROM protection_trash').get().count;
  const ignoredSourceFiles = db.prepare(`SELECT COUNT(DISTINCT excluded.digest) AS files
    FROM ignored_content excluded
    WHERE EXISTS(SELECT 1 FROM protection_intents intent WHERE intent.digest<>X'' AND intent.digest=excluded.digest)`).get().files;
  const value = {...totals, sources:[...sources.values()], trash, ignoredSourceFiles, generatedAt:now()};
  const finished = Date.now();
  if (finished - started >= 1000) console.warn(`Protection summary (${intents} intents, ${evaluated} evaluated objects): ${finished - started} ms`);
  if (key === summaryKey()) summaryCache = {value, key};
}

const folderIndex = db.prepare(`SELECT device_name AS deviceName,root_path AS path,MIN(import_id) AS importId,
    COUNT(*) AS indexed,strftime('%Y-%m-%dT%H:%M:%fZ', MIN(updated_at)/1000.0, 'unixepoch') AS publishedAt
  FROM protection_intents GROUP BY root_id ORDER BY device_name,root_path`);
const mapRemoteOnly = db.prepare(`SELECT EXISTS(SELECT 1 FROM object_lifecycle l CROSS JOIN objects o ON o.id=l.object_id
  WHERE l.mode='remote-only' AND o.state='active' AND NOT EXISTS(SELECT 1 FROM protection_intents intent
    WHERE intent.digest<>X'' AND intent.digest=o.digest AND ${includedIntent})) AS present`);
let mapIndex, remoteIndex, mapVersion;
const mapPages = new Map();
async function storageMap(excludedIds, query) {
  const primary = primaryLocation();
  const version = JSON.stringify([protectionRevision, catalogVersion()]);
  if (version !== mapVersion) {
    mapVersion = version;
    remoteIndex = null;
    mapPages.clear();
  }
  const registered = db.prepare(`SELECT sl.id,sl.name,COALESCE(sp.failure_domain,'') AS failureDomain
    FROM storage_locations sl LEFT JOIN storage_placement sp ON sp.location_id=sl.id
    WHERE sl.kind IN ('backup','peer') ORDER BY sl.kind,sl.name`).all();
  registered.unshift(primary);
  const drives = new Map(), excludedDomains = new Set();
  for (const {id,name,failureDomain} of registered) {
    const key = failureDomain || id;
    if (!drives.has(key)) drives.set(key, {id:key, name, unknown:!failureDomain});
    else drives.get(key).name += ` / ${name}`;
    if (excludedIds.has(key)) excludedDomains.add(failureDomain || '');
  }
  const simulated = excludedDomains.size > 0, unknownDisk = excludedDomains.has('');
  if (!query.has('device') && !query.has('remote')) {
    const revision = protectionRevision;
    const folders = mapIndex?.revision === revision ? mapIndex.folders : await reportRows(folderIndex);
    const remoteOnly = remoteIndex ?? (await reportRows(mapRemoteOnly))[0].present;
    if (revision === protectionRevision) mapIndex = { revision, folders };
    if (version === mapVersion) remoteIndex = remoteOnly;
    const publishing = publishingDevices();
    return { folders:folders.map(folder => ({...folder, publishing:publishing.has(folder.deviceName)})),
      remoteOnly, drives:[...drives.values()] };
  }
  const remote = query.has('remote');
  const after = query.get('after');
  const device = query.get('device'), path = query.get('path') || '';
  const key = JSON.stringify([remote, device, path, after]);
  let cached = mapPages.get(key);
  if (!cached) {
    const rows = remote ? db.prepare(`SELECT o.hash, o.size, o.hash AS relativePath FROM objects o
        JOIN object_lifecycle l ON o.id=l.object_id WHERE o.digest>unhex(?) AND l.mode='remote-only' AND o.state='active'
          AND NOT EXISTS(SELECT 1 FROM protection_intents intent WHERE intent.digest<>X'' AND intent.digest=o.digest AND ${includedIntent})
        ORDER BY o.digest LIMIT ${PAGE + 1}`).all(after || '')
      : db.prepare(`${intentRows} AND device_name=? AND root_path=? AND relative_path>?
        ORDER BY relative_path LIMIT ${PAGE + 1}`).all(device, path, after || '');
    const more = rows.length > PAGE;
    if (more) rows.pop();
    const copies = copyPage([...new Set(rows.map(row => row.hash).filter(validHash))], primary);
    cached = {rows, copies, next:more ? rows.at(-1).relativePath : null};
    if (mapPages.size >= 16) mapPages.delete(mapPages.keys().next().value);
    mapPages.set(key, cached);
  }
  const {rows, copies:copyRecords, next} = cached;
  const detail = {files:0, bytes:0, unchecked:0, backedUp:0, attention:[], locations:[], simulated, next};
  const locations = new Map();
  for (const intent of rows) {
    detail.files++;
    detail.bytes += intent.size;
    let copies = copyRecords.get(intent.hash) || [];
    if (simulated) copies = unknownDisk ? [] : copies.filter(copy => copy.failureDomain && !excludedDomains.has(copy.failureDomain));
    if (!intent.hash) detail.unchecked++;
    else if (hasBackup(copies)) detail.backedUp++;
    else detail.attention.push({ path:intent.relativePath, hash:intent.hash });
    for (const copy of copies) {
      if (copy.kind === 'source') continue;
      if (!locations.has(copy.id)) locations.set(copy.id, {id:copy.id, name:copy.name, kind:copy.kind, verified:0, unknown:0});
      const location = locations.get(copy.id);
      if (isBackup(copy)) location.verified++;
      else location.unknown++;
    }
  }
  detail.locations = [...locations.values()];
  return detail;
}

const missingFromDrive = db.prepare(`SELECT o.hash,o.size,o.mime FROM objects o
  WHERE o.digest>unhex(?) AND ${originalStored} AND NOT EXISTS(SELECT 1 FROM replicas r
    WHERE r.object_id=o.id AND r.drive_id=? AND r.verified_at IS NOT NULL)
  ORDER BY o.digest LIMIT ${PAGE}`);

async function planProtection(destination, work) {
  const location = locationJson(db.prepare('SELECT * FROM storage_locations WHERE id=?').get(destination.id));
  if (!location || !['backup','peer'].includes(location.kind) || (location.encrypted && !location.recoveryReady)) {
    throw Object.assign(new Error('Backup location unavailable or recovery key not saved'), {status:409});
  }
  let budget = Math.max(0, Number(destination.budget) || 0), missingBytes = 0;
  const overhead = Math.max(0, Number(destination.overhead) || 0), objects = [];
  for (let after = '';;) {
    if (Date.now() - work.polledAt > 60_000) throw Object.assign(new Error('Backup update was not collected'), {status:409});
    const rows = missingFromDrive.all(after, location.id);
    for (const row of rows) {
      const bytes = row.size + overhead;
      if (bytes > budget) { missingBytes += bytes; continue; }
      budget -= bytes;
      objects.push(row);
    }
    if (rows.length < PAGE) break;
    after = rows.at(-1).hash;
    await yieldToRequests();
  }
  return { objects, space:missingBytes ? [{folder:location.name, bytes:missingBytes}] : [] };
}

function setRetained(hashes, keep) {
  const active = db.prepare("SELECT 1 FROM objects WHERE digest=unhex(?) AND state='active'");
  const save = db.prepare(`INSERT INTO object_lifecycle(object_id,mode,updated_at) VALUES((SELECT id FROM objects WHERE digest=unhex(?)),'remote-only',?)
    ON CONFLICT(object_id) DO UPDATE SET mode=excluded.mode,updated_at=excluded.updated_at`);
  const remove = db.prepare('DELETE FROM object_lifecycle WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))');
  const stamp = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const hash of hashes) {
      if (!keep) { remove.run(hash); continue; }
      if (!active.get(hash)) continue;
      save.run(hash,stamp);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  bumpCatalog();
  invalidate();
}

let ignoredVersion = crypto.randomUUID();

function trashObjects(hashes) {
  const unique = [...new Set((hashes || []).map(String).filter(validHash))];
  const stamp = Date.now();
  const mark = db.prepare("UPDATE objects SET state='deleted' WHERE digest=unhex(?)");
  const visible = db.prepare(`SELECT 1 FROM objects WHERE digest=unhex(?) AND ${catalogVisible()}`);
  const hidePending = db.prepare('UPDATE pending_originals SET trashed=1 WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))');
  const save = db.prepare('INSERT INTO protection_trash(object_id,trashed_at) VALUES((SELECT id FROM objects WHERE digest=unhex(?)),?)');
  let count = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const hash of unique) {
      if (!visible.get(hash)) continue;
      mark.run(hash);
      hidePending.run(hash);
      save.run(hash, stamp);
      db.prepare('DELETE FROM reviewed_hashes WHERE digest=unhex(?)').run(hash);
      count++;
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
  if (count) ignoredVersion = crypto.randomUUID();
  invalidate();
  return count;
}

// A restore must not reactivate an object while its bytes are being removed.
const purging = new Set();

async function purgeObjects(hashes) {
  const unique = [...new Set((hashes || []).map(String).filter(validHash))];
  let count = 0;
  for (const hash of unique) {
    if (!db.prepare('SELECT 1 FROM protection_trash WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').get(hash)) continue;
    if (purging.has(hash)) continue;
    const drives = db.prepare('SELECT drive_id FROM replicas WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').all(hash);
    purging.add(hash);
    try {
      await removeObject(DATA_DIR, hash);
      await cleanupThumbnail(hash).catch(() => {});
    } finally {
      purging.delete(hash);
    }
    const stamp = Date.now();
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const drive of drives) db.prepare('INSERT OR REPLACE INTO replica_deletions(object_id,drive_id,requested_at) VALUES((SELECT id FROM objects WHERE digest=unhex(?)),?,?)').run(hash, drive.drive_id, stamp);
      // Retain suppression after the recoverable Trash entry is gone.
      db.prepare('INSERT OR IGNORE INTO ignored_hashes(digest,ignored_at) VALUES(unhex(?),?)').run(hash, stamp);
      db.prepare('DELETE FROM protection_trash WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(hash);
      db.prepare('DELETE FROM pending_originals WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(hash);
      db.prepare('DELETE FROM object_integrity WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(hash);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    count++;
  }
  invalidate();
  return count;
}

export function registerProtectionStorage(id, input) {
  return saveLocation(String(id), input);
}

export function removeProtectionStorage(id) {
  const location = db.prepare('DELETE FROM storage_locations WHERE id=?').run(String(id));
  const placement = db.prepare('DELETE FROM storage_placement WHERE location_id=?').run(String(id));
  const recovery = db.prepare('DELETE FROM storage_recovery WHERE location_id=?').run(String(id));
  if (location.changes || placement.changes || recovery.changes) invalidate();
}

const publishObject = db.prepare(`INSERT INTO objects(digest,size,mime,state,created_at) VALUES(unhex(?),?,?,'deleted',?)
  ON CONFLICT(digest) DO UPDATE SET size=excluded.size,mime=excluded.mime,state='deleted'
  WHERE objects.state!='active' AND (objects.state!='deleted' OR objects.size!=excluded.size OR objects.mime!=excluded.mime)`);
const stageOriginal = db.prepare('INSERT OR IGNORE INTO pending_originals(object_id) VALUES(?)');
const publishSource = sourceUpsert(db);
// A bulk insert has to seek several unrelated B-trees before changing any
// pages. Fault the destination leaves into the OS cache on the reader, not
// while holding the HTTP thread and the write transaction. No decisions or
// returned values depend on these hints. Skip unchanged source paths.
const warmPublication = db.prepare(`WITH incoming AS (
    SELECT unhex(json_extract(value,'$[0]')) AS digest, json_extract(value,'$[1]') AS size,
      json_extract(value,'$[2]') AS prefix, json_extract(value,'$[3]') AS leaf FROM json_each(?)
  ) SELECT sum(
    EXISTS(SELECT 1 FROM source_entries WHERE object_id=o.id) +
    EXISTS(SELECT 1 FROM objects INDEXED BY objects_browse_size WHERE size=i.size) +
    EXISTS(SELECT 1 FROM pending_originals WHERE object_id=o.id)
  ) FROM incoming i LEFT JOIN objects o ON o.digest=i.digest
    LEFT JOIN source_folders f ON f.import_id=? AND f.prefix=i.prefix
    LEFT JOIN source_entries e ON e.folder_id=f.id AND e.leaf=i.leaf
  WHERE e.id IS NULL OR e.object_id IS NOT o.id`);

async function checkCloudObjects(body, res, publish, verifyStorage) {
  if (res.destroyed) return;
  const started = Date.now();
  const bad = error => json(res, 400, { error });
  if (!Array.isArray(body.hashes) || body.hashes.length > 1000 || body.hashes.some(hash => typeof hash !== 'string' || !validHash(hash))) {
    return bad('hashes must be an array of at most 1000 SHA-256 hashes');
  }
  const hashes = new Set(body.hashes);
  const importId = Number(body.importId);
  let sources, records;
  if (publish) {
    sources = body.sources;
    if (!Array.isArray(sources) || sources.length > 1000 || sources.some(source =>
      typeof source?.hash !== 'string' || !validHash(source.hash) ||
      typeof source.path !== 'string' || !source.path || typeof source.filename !== 'string' ||
      typeof source.mime !== 'string' || source.mime.length > 200 ||
      !Number.isSafeInteger(source.size) || source.size < 0 || (source.mtime != null && typeof source.mtime !== 'string'))) {
      return bad('sources must be an array of at most 1000 catalog records');
    }
    if (!Number.isInteger(importId) || !db.prepare('SELECT 1 FROM imports WHERE id=?').get(importId)) return bad('Valid importId is required');
    records = new Map(sources.map(source => [source.hash, source]));
    if (new Set([...hashes, ...records.keys()]).size > 1000) return bad('At most 1000 distinct hashes per batch');
  }
  // Folder policies require presence at a specific location, not just any copy.
  const drive = !verifyStorage && typeof body.destination === 'string' && body.destination !== 'primary';
  const previews = publish || body.previews === true;
  const available = drive ? replicaExists('AND r.drive_id=?')
    : verifyStorage || body.destination === 'primary' ? `(${originalStored})` : backedUp;
  // Routine sync trusts the catalog. Restore and explicit checks still probe disk.
  const query = db.prepare(`SELECT h.value AS hash${verifyStorage ? ',o.size' : ''},
    (EXISTS(SELECT 1 FROM ignored_content WHERE digest=unhex(h.value)) OR
     EXISTS(SELECT 1 FROM source_deletions WHERE object_id=o.id)) AS suppressed,
    ${available} AS available, ${catalogVisible('o')} AS published
    ${previews ? ', t.object_id IS NOT NULL AS previewReady' : ''}
    ${publish ? ', o.id AS objectId, (' + originalStored + ') AS cloudStored' : ''}
    FROM json_each(?) h LEFT JOIN objects o ON o.digest=unhex(h.value)
    ${previews ? `LEFT JOIN thumbnails t ON t.object_id=o.id AND t.version=${THUMB_VERSION} AND ${catalogVisible('o')}` : ''}
  `);
  const args = [JSON.stringify([...new Set([...hashes, ...(records?.keys() || [])])])];
  if (drive) args.unshift(body.destination);
  // Never publish using stale suppression or presence decisions. The library
  // owns the sole catalog writer; if it wrote while the reader was working,
  // recheck on that connection immediately before the existing transaction.
  let warmMs = 0;
  if (publish && sources.length >= 32 && process.env.MOCHIMONO_LIBRARY_ID) {
    const keys = sources.map(s => {
      const split = s.path.lastIndexOf('/') + 1;
      return [s.hash,s.size,s.path.slice(0,split),s.path.slice(split)];
    });
    const warming = Date.now();
    await catalogRows(warmPublication, [JSON.stringify(keys), importId]);
    warmMs = Date.now() - warming;
    if (res.destroyed) return;
    if (!db.prepare('SELECT 1 FROM imports WHERE id=?').get(importId)) return bad('Valid importId is required');
  }
  const changes = publish && db.prepare('SELECT total_changes() AS n');
  const before = publish && changes.get().n;
  let rows = await catalogRows(query, args);
  if (res.destroyed) return;
  if (publish && changes.get().n !== before) {
    if (!db.prepare('SELECT 1 FROM imports WHERE id=?').get(importId)) return bad('Valid importId is required');
    rows = query.all(...args);
  }
  const ignored = new Set(rows.filter(row => row.suppressed).map(row => row.hash));
  let savedPaths = 0;
  let commitMs = 0, checkpointMs = 0;
  if (publish && sources.some(source => !ignored.has(source.hash))) {
    const timestamp = Date.now();
    const writing = Date.now();
    const checkpoint = publishCatalog(() => catalogBatch(db, () => {
      const ids = new Map();
      for (const { hash, published, suppressed, objectId } of rows) {
        if (published) ids.set(hash, objectId);
        if (suppressed || published || !records.has(hash)) continue;
        const { size, mime } = records.get(hash);
        const result = publishObject.run(hash, size, mime, timestamp);
        const id = objectId ?? result.lastInsertRowid;
        ids.set(hash, id);
        stageOriginal.run(id);
      }
      for (const source of sources) if (!ignored.has(source.hash)) {
        savedPaths += Number(publishSource.run(ids.get(source.hash), importId, source.path, source.filename, source.mtime || null, timestamp).changes);
      }
    }));
    commitMs = Date.now() - writing;
    await checkpoint;
    checkpointMs = Date.now() - writing - commitMs;
    if (savedPaths) notifyCatalogChange();
  }
  const checked = rows.filter(row => hashes.has(row.hash) && !row.suppressed);
  if (verifyStorage) {
    let at = 0;
    const candidates = checked.filter(row => row.available);
    await Promise.all(Array.from({ length:Math.min(thumbnailReadsBusy() ? 1 : 3, candidates.length) }, async () => {
      while (!res.destroyed && at < candidates.length) {
        const row = candidates[at++];
        try {
          const file = await originalInfo(row.hash);
          row.available = file.isFile() && file.size === row.size;
        } catch (error) {
          if (error.code !== 'ENOENT') throw Object.assign(new Error('Could not check server storage'), { status:503, cause:error });
          row.available = false;
        }
      }
    }));
  }
  if (res.destroyed) return;
  if (Date.now() - started >= (publish ? 1000 : 5000)) console.warn(`Cloud ${publish ? 'publish' : verifyStorage ? 'storage check' : 'presence'} (${rows.length} hashes): ${Date.now() - started} ms${publish ? ` (writer ${commitMs} ms, checkpoint ${checkpointMs} ms, prewarm ${warmMs} ms)` : ''}`);
  json(res, 200, {
    known:checked.filter(row => row.available).map(row => row.hash),
    missing:checked.filter(row => !row.available).map(row => row.hash), ignored:[...ignored],
    unpublished:checked.filter(row => !row.published && !records?.has(row.hash)).map(row => row.hash),
    ...(publish ? { savedPaths, cloudStored:checked.filter(row => row.cloudStored).map(row => row.hash) } : {}),
    ...(previews ? {previewReady:rows.filter(row => !row.suppressed && row.previewReady).map(row => row.hash)} : {}) });
}

export async function handleProtectionServer(req, res, url) {
  const publish = url.pathname === '/api/sources/publish';
  const verifyStorage = url.pathname === '/api/objects/check';
  if (req.method === 'POST' && (publish || verifyStorage || url.pathname === '/api/objects/presence')) {
    const body = await readJson(req);
    const check = () => checkCloudObjects(body, res, publish, verifyStorage);
    if (publish) await duringPublication(check);
    else await check();
    return true;
  }

  if (!url.pathname.startsWith('/api/protection/')) return false;

  if (req.method === 'GET' && url.pathname === '/api/protection/summary') {
    if (res.destroyed) return true;
    const summary = protectionSummary();
    if (summary) json(res, 200, summary);
    else json(res, 202, { pending:true }, { 'retry-after':'5' });
    return true;
  }

  const keepImport = /^\/api\/protection\/imports\/(\d+)\/keep$/.exec(url.pathname);
  if (keepImport && req.method === 'POST') {
    const importId = Number(keepImport[1]);
    if (!db.prepare('SELECT 1 FROM imports WHERE id=?').get(importId)) return void json(res,404,{error:'Source not found'});
    const rows = db.prepare(`SELECT o.hash FROM objects o WHERE o.state='active'
        AND (EXISTS(SELECT 1 FROM sources WHERE import_id=? AND object_id=o.id)
          OR EXISTS(SELECT 1 FROM intent_entries WHERE import_id=? AND digest=o.digest))
        AND NOT EXISTS(SELECT 1 FROM intent_entries WHERE import_id<>? AND digest=o.digest)
        AND NOT EXISTS(SELECT 1 FROM ignored_content WHERE digest=o.digest)
    `).all(importId,importId,importId);
    setRetained(rows.map(row => row.hash),true);
    json(res,200,{ok:true});
    return true;
  }

  const objectDetail = /^\/api\/protection\/objects\/([a-f0-9]{64})$/.exec(url.pathname);
  if (objectDetail && req.method === 'GET') {
    const state = protectionState(objectDetail[1]);
    if (!state) json(res, 404, { error: 'Object not found' });
    else json(res, 200, state);
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/protection/locations') {
    const locations = db.prepare("SELECT * FROM storage_locations WHERE id!='primary' ORDER BY kind,name").all().map(locationJson);
    json(res, 200, { locations:[primaryLocation(), ...locations] });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/protection/storage-map') {
    const map = await storageMap(new Set(url.searchParams.getAll('exclude')), url.searchParams);
    if (!res.destroyed) json(res, 200, map);
    return true;
  }

  const locationImpact = /^\/api\/protection\/locations\/([^/]+)\/impact$/.exec(url.pathname);
  if (locationImpact && req.method === 'GET') {
    const id = decodeURIComponent(locationImpact[1]);
    const lastBackupFiles = db.prepare(`SELECT COUNT(*) AS count FROM replicas copy
      CROSS JOIN objects o ON o.id=copy.object_id
      LEFT JOIN storage_locations sl ON sl.id=copy.drive_id
      LEFT JOIN storage_recovery sr ON sr.location_id=copy.drive_id
      WHERE copy.drive_id=? AND copy.verified_at IS NOT NULL AND ${catalogVisible('o')}
        AND (COALESCE(sl.encrypted,0)=0 OR sr.key_saved=1)
        AND NOT (${originalStored}) AND NOT ${replicaExists('AND r.drive_id!=copy.drive_id')}`).get(id).count;
    json(res,200,{id,lastBackupFiles});
    return true;
  }

  const locationRoute = /^\/api\/protection\/locations\/([^/]+)$/.exec(url.pathname);
  if (locationRoute && req.method === 'POST') {
    json(res, 200, saveLocation(decodeURIComponent(locationRoute[1]), await readJson(req)));
    return true;
  }

  const coverageRoute = /^\/api\/protection\/source-coverage\/([^/]+)$/.exec(url.pathname);
  if (coverageRoute && req.method === 'POST') {
    const device = decodeURIComponent(coverageRoute[1]).trim().slice(0,120);
    const { base, scanId, entries, removedPaths, addedHashes, removedHashes } = await readJson(req,4*1024*1024);
    const pathEntry = entry => typeof entry?.rootPath === 'string' && entry.rootPath.length > 0 && entry.rootPath.length <= 2000 &&
      typeof entry.path === 'string' && entry.path.length > 0 && entry.path.length <= 4000;
    if (!device || typeof base !== 'string' || !base || base.length > 100 || typeof scanId !== 'string' ||
        !scanId || scanId.length > 100 || scanId === base || ![entries, removedPaths, addedHashes, removedHashes].every(Array.isArray) ||
        entries.length + removedPaths.length > 1500 || addedHashes.length + removedHashes.length > 2000 ||
        !entries.every(entry => pathEntry(entry) && (entry.hash === '' || validHash(entry.hash))) || !removedPaths.every(pathEntry) ||
        !addedHashes.every(validHash) || !removedHashes.every(validHash)) {
      return void json(res,400,{error:'Invalid source coverage update'});
    }
    const currentScan = kind => coverageVersion.get(device, kind)?.scan_id;
    const completeIntents = db.prepare('SELECT complete FROM protection_intent_publications WHERE device_name=?');
    const completeReplicas = db.prepare('SELECT complete FROM source_inventory_state WHERE device_name=?');
    const location = db.prepare('SELECT 1 FROM storage_locations WHERE id=?').get(`source:${device}`);
    if (currentScan('intents') !== base || currentScan('replicas') !== base || !location ||
        !completeIntents.get(device)?.complete || !completeReplicas.get(device)?.complete) throw coverageConflict();
    if (!entries.length && !removedPaths.length && !addedHashes.length && !removedHashes.length) {
      return void json(res,200,{ scanId:base, unknown:[] });
    }

    // Nothing in a delta changes a stored original. Apply both coverage inventories together.
    const removeIntent = db.prepare('DELETE FROM intent_entries WHERE root_id=(SELECT id FROM intent_roots WHERE device_name=? AND root_path=?) AND relative_path=?');
    const removeReplica = db.prepare('DELETE FROM source_replicas WHERE device_name=? AND object_id=(SELECT id FROM objects WHERE digest=unhex(?))');
    const known = knownSourceHashes(addedHashes);
    const stamp = Date.now();
    let changedIntents = false, changedReplicas = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const entry of entries) if (writeIntent(device, entry, scanId, stamp)) changedIntents = true;
      for (const entry of removedPaths) if (removeIntent.run(device, entry.rootPath, entry.path).changes) changedIntents = true;
      for (const hash of known) {
        saveSourceReplica.run(hash, device, stamp, scanId);
        changedReplicas = true;
      }
      for (const hash of removedHashes) if (removeReplica.run(device, hash).changes) changedReplicas = true;
      if (changedIntents || changedReplicas) {
        saveCoverageVersion.run(device, 'intents', scanId);
        saveCoverageVersion.run(device, 'replicas', scanId);
      }
      if (changedIntents || changedReplicas) bumpCatalog();
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    if (changedIntents || changedReplicas) invalidate();
    return void json(res,200,{ scanId:changedIntents || changedReplicas ? scanId : base, unknown:addedHashes.filter(hash => !known.has(hash)) });
  }

  const intentRoute = /^\/api\/protection\/intents\/([^/]+)$/.exec(url.pathname);
  if (intentRoute && req.method === 'POST') {
    const device=decodeURIComponent(intentRoute[1]).trim().slice(0,120);
    const body=await readJson(req,4*1024*1024);
    const scanId=String(body.scanId||'').slice(0,100);
    const entries=Array.isArray(body.entries)?body.entries:[];
    if(!device||!scanId)return void json(res,400,{error:'device and scanId are required'});
    if(entries.length>2000)return void json(res,400,{error:'entries must contain at most 2000 files'});
    const stamp=Date.now();
    let materialChange=false;
    try{
      db.exec('BEGIN IMMEDIATE');
      recordCoverageScan(device, 'intents', scanId, body.begin);
      db.prepare(`INSERT INTO protection_intent_publications(device_name,complete) VALUES(?,?)
        ON CONFLICT(device_name) DO UPDATE SET complete=excluded.complete`).run(device,Number(body.final===true));
      for (const entry of entries) if (writeIntent(device, entry, scanId, stamp)) materialChange = true;
      if(body.final===true){
        const removed=db.prepare('DELETE FROM intent_entries WHERE root_id IN (SELECT id FROM intent_roots WHERE lower(device_name)=lower(?)) AND scan_id<>?').run(device,scanId);
        if(Number(removed?.changes)||0)materialChange=true;
      }
      db.exec('COMMIT');
    }catch(error){
      try{db.exec('ROLLBACK');}catch{}
      throw error;
    }
    if(materialChange)bumpCatalog();
    invalidateSourcePublication(device, 'intents', body.final === true);
    json(res,200,{ok:true,accepted:entries.length,final:body.final===true});
    return true;
  }

  if(req.method==='POST'&&url.pathname==='/api/protection/lifecycle'){
    const body=await readJson(req,2*1024*1024);
    const hashes=[...new Set((body.hashes||[]).map(String).filter(validHash))];
    if(hashes.length>5000)return void json(res,400,{error:'hashes must contain at most 5000 files'});
    const mode=String(body.mode||'');
    if(mode&&mode!=='remote-only')return void json(res,400,{error:'Invalid lifecycle'});
    setRetained(hashes,mode==='remote-only');
    json(res,200,{ok:true,count:hashes.length,mode:mode||'unlinked'});
    return true;
  }

  const sourceReplicas = /^\/api\/protection\/source-replicas\/([^/]+)$/.exec(url.pathname);
  if (sourceReplicas && req.method === 'POST') {
    const device = decodeURIComponent(sourceReplicas[1]).trim().slice(0, 120);
    const body = await readJson(req, 4 * 1024 * 1024);
    const scanId = String(body.scanId || '').slice(0, 100);
    if (!device || !scanId) return void json(res, 400, { error: 'device and scanId are required' });
    const location={ name:device,kind:'source',deviceName:device,remote:false,encrypted:false,machine:body.machine,failureDomain:body.failureDomain };
    const hashes = sourceHashes(body.hashes);
    const known = knownSourceHashes(hashes);
    const verifiedAt = Date.now();
    try {
      db.exec('BEGIN IMMEDIATE');
      recordCoverageScan(device, 'replicas', scanId, body.begin);
      db.prepare(`INSERT INTO source_inventory_state(device_name,complete) VALUES(?,0)
        ON CONFLICT(device_name) DO UPDATE SET complete=0`).run(device);
      for (const hash of hashes) if (known.has(hash)) saveSourceReplica.run(hash, device, verifiedAt, scanId);
      if (body.final === true) {
        db.prepare('DELETE FROM source_replicas WHERE lower(device_name)=lower(?) AND scan_id<>?').run(device, scanId);
        saveLocation(`source:${device}`,location);
        db.prepare('UPDATE source_inventory_state SET complete=1 WHERE device_name=?').run(device);
        bumpCatalog();
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    invalidateSourcePublication(device, 'replicas', body.final === true);
    json(res, 200, { ok:true, accepted:known.size, unknown:hashes.filter(hash => !known.has(hash)), final:body.final === true });
    return true;
  }

  const sourceRemove = /^\/api\/protection\/source-replicas\/([^/]+)\/remove$/.exec(url.pathname);
  if (sourceRemove && req.method === 'POST') {
    const device = decodeURIComponent(sourceRemove[1]);
    const hashes = [...new Set(((await readJson(req)).hashes || []).map(String).filter(validHash))];
    const remove = db.prepare('DELETE FROM source_replicas WHERE lower(device_name)=lower(?) AND object_id=(SELECT id FROM objects WHERE digest=unhex(?))');
    try {
      db.exec('BEGIN IMMEDIATE');
      let changed = 0;
      for (const hash of hashes) changed += Number(remove.run(device, hash).changes);
      if (changed) bumpCatalog();
      if (hashes.length) clearCoverageVersion.run(device, 'replicas');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    invalidate();
    json(res, 200, { ok: true, count: hashes.length });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/protection/plan') {
    const {id,destination} = await readJson(req);
    if (typeof id !== 'string' || id.length > 64 || typeof destination?.id !== 'string' || !destination.id) {
      json(res, 400, {error:'Request ID and backup destination required'});
      return true;
    }
    if (backupPlan?.id === id) {
      backupPlan.polledAt = Date.now();
      if (planPending) json(res,202,{pending:true},{'retry-after':'5'});
      else {
        const {value,error,revision} = backupPlan;
        backupPlan = null;
        if (error) throw error;
        if (revision !== protectionRevision) json(res,409,{error:'Backup records changed; plan again'});
        else json(res,200,value);
      }
      return true;
    }
    if (planPending) {
      json(res,429,{error:'A backup plan is already running'});
      return true;
    }
    const work = backupPlan = {id,polledAt:Date.now()};
    planPending = true;
    void (async () => {
      await summaryPending;
      work.value = await planProtection(destination,work);
      work.revision = protectionRevision;
    })().catch(error => { work.error = error; }).finally(() => {
      planPending = false;
      setTimeout(() => { if (backupPlan === work) backupPlan = null; }, 30_000).unref();
    });
    json(res,202,{pending:true},{'retry-after':'5'});
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/protection/ignored') {
    const hashes = url.searchParams.get('since') === ignoredVersion ? undefined
      : db.prepare('SELECT DISTINCT lower(hex(digest)) AS hash FROM ignored_content').all().map(row => row.hash);
    json(res, 200, { version:ignoredVersion, hashes });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/protection/trash') {
    const body = await readJson(req, 2 * 1024 * 1024);
    if (!Array.isArray(body.hashes) || body.hashes.length > 5000) return void json(res, 400, { error: 'hashes must be an array of at most 5000 hashes' });
    json(res, 200, { ok: true, count: trashObjects(body.hashes) });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/protection/trash') {
    const rows = db.prepare(`
      SELECT o.hash,strftime('%Y-%m-%dT%H:%M:%fZ', t.trashed_at/1000.0, 'unixepoch') AS trashedAt,o.size,o.mime,
             (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', created_at/1000.0, 'unixepoch') FROM thumbnails WHERE object_id=o.id AND version=${THUMB_VERSION}) AS previewRevision,
             COALESCE((SELECT MIN(filename) FROM sources s WHERE s.object_id=o.id),o.hash) AS filename
      FROM protection_trash t JOIN objects o ON o.id=t.object_id
      ORDER BY t.trashed_at DESC, o.digest
    `).all();
    json(res, 200, { files: rows });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/protection/restore') {
    const hashes = [...new Set(((await readJson(req, 2 * 1024 * 1024)).hashes || []).map(String).filter(validHash))];
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const hash of hashes) {
        if (!db.prepare('SELECT 1 FROM protection_trash WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').get(hash)) continue;
        if (purging.has(hash)) throw new Error('Permanent deletion is already in progress.');
        // Restoring the catalog cannot make an original that was never uploaded available.
        if (!db.prepare('UPDATE pending_originals SET trashed=0 WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(hash).changes) {
          db.prepare("UPDATE objects SET state='active' WHERE digest=unhex(?)").run(hash);
        }
        db.prepare('DELETE FROM protection_trash WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(hash);
        db.prepare('DELETE FROM ignored_hashes WHERE digest=unhex(?)').run(hash);
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    ignoredVersion = crypto.randomUUID();
    invalidate();
    json(res, 200, { ok: true, count: hashes.length });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/protection/purge') {
    const body = await readJson(req, 2 * 1024 * 1024);
    if (body.confirm !== 'DELETE') return void json(res, 400, { error: 'Permanent deletion requires confirmation' });
    if (!Array.isArray(body.hashes) || body.hashes.length > 5000) return void json(res, 400, { error: 'hashes must be an array of at most 5000 hashes' });
    json(res, 200, { ok: true, count: await purgeObjects(body.hashes) });
    return true;
  }

  const sourceDeletions = /^\/api\/protection\/source-deletions\/([^/]+)$/.exec(url.pathname);
  if (sourceDeletions && req.method === 'GET') {
    const device = decodeURIComponent(sourceDeletions[1]);
    const rows = db.prepare(`
      SELECT o.hash,strftime('%Y-%m-%dT%H:%M:%fZ', sd.requested_at/1000.0, 'unixepoch') AS requestedAt
      FROM source_deletions sd JOIN objects o ON o.id=sd.object_id
      WHERE lower(sd.device_name)=lower(?) AND o.state='deleted'
      ORDER BY sd.requested_at LIMIT 1000
    `).all(device);
    json(res, 200, { deletions: rows });
    return true;
  }

  const sourceAck = /^\/api\/protection\/source-deletions\/([^/]+)\/ack$/.exec(url.pathname);
  if (sourceAck && req.method === 'POST') {
    const device = decodeURIComponent(sourceAck[1]);
    const hashes = [...new Set(((await readJson(req)).hashes || []).map(String).filter(validHash))];
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const hash of hashes) {
        db.prepare('DELETE FROM source_deletions WHERE lower(device_name)=lower(?) AND object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(device, hash);
        db.prepare('DELETE FROM source_replicas WHERE lower(device_name)=lower(?) AND object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(device, hash);
      }
      if (hashes.length) clearCoverageVersion.run(device, 'replicas');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    invalidate();
    json(res, 200, { ok: true, count: hashes.length });
    return true;
  }

  const deletions = /^\/api\/protection\/deletions\/([^/]+)$/.exec(url.pathname);
  if (deletions && req.method === 'GET') {
    const id = decodeURIComponent(deletions[1]);
    const rows = db.prepare(`
      SELECT o.hash,strftime('%Y-%m-%dT%H:%M:%fZ', rd.requested_at/1000.0, 'unixepoch') AS requestedAt
      FROM replica_deletions rd JOIN objects o ON o.id=rd.object_id
      WHERE rd.drive_id=? AND o.state='deleted' ORDER BY rd.requested_at LIMIT 1000
    `).all(id);
    json(res, 200, { deletions: rows });
    return true;
  }

  const deletionAck = /^\/api\/protection\/deletions\/([^/]+)\/ack$/.exec(url.pathname);
  if (deletionAck && req.method === 'POST') {
    const id = decodeURIComponent(deletionAck[1]);
    const hashes = [...new Set(((await readJson(req)).hashes || []).map(String).filter(validHash))];
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const hash of hashes) {
        db.prepare('DELETE FROM replicas WHERE drive_id=? AND object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(id, hash);
        db.prepare('DELETE FROM replica_deletions WHERE drive_id=? AND object_id=(SELECT id FROM objects WHERE digest=unhex(?))').run(id, hash);
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    invalidate();
    json(res, 200, { ok: true, count: hashes.length });
    return true;
  }

  json(res, 405, { error: 'Method not allowed' });
  return true;
}
