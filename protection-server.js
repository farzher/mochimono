import { db, json, now, readJson, DATA_DIR, devPreview, catalogVersion, thumbnailReadsBusy, yieldToBrowse as yieldToRequests } from './lib/server-context.js';
import { objectPath, removeObject } from './lib/store.js';
import { stat } from 'node:fs/promises';
import { cleanupThumbnail, THUMB_VERSION } from './thumbnail-server.js';
import { BACKUP_TARGETS, evaluateBackup } from './lib/backup-health.js';
import { storageIdentity } from './lib/storage-identity.js';
import { catalogVisible, originalStored, sourceUpsert } from './lib/db.js';

const LEVELS = ['disposable', 'normal', 'important', 'critical'];
const TARGETS = BACKUP_TARGETS;
const rank = level => Math.max(0, LEVELS.indexOf(level));
const validLevel = level => LEVELS.includes(String(level || ''));
const validHash = hash => /^[a-f0-9]{64}$/.test(String(hash || ''));

db.exec(`
  CREATE TABLE IF NOT EXISTS protection_rules (
    scope_type TEXT NOT NULL CHECK (scope_type IN ('import')),
    scope_id TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('disposable','normal','important','critical')),
    updated_at TEXT NOT NULL,
    PRIMARY KEY(scope_type, scope_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS subfolder_protection (
    import_id INTEGER NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('normal','important')),
    PRIMARY KEY(import_id,path)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS object_protection (
    object_hash TEXT PRIMARY KEY REFERENCES objects(hash) ON DELETE CASCADE,
    level TEXT NOT NULL CHECK (level IN ('disposable','normal','important','critical')),
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS storage_locations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('primary','source','backup','peer')),
    device_name TEXT NOT NULL DEFAULT '',
    site TEXT NOT NULL DEFAULT '',
    reliability TEXT NOT NULL DEFAULT 'normal' CHECK (reliability IN ('low','normal','high')),
    remote INTEGER NOT NULL DEFAULT 0 CHECK (remote IN (0,1)),
    encrypted INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0,1)),
    last_seen TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS storage_placement (
    location_id TEXT PRIMARY KEY,
    machine TEXT NOT NULL DEFAULT '',
    failure_domain TEXT NOT NULL DEFAULT '',
    place TEXT NOT NULL DEFAULT ''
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
    object_hash TEXT NOT NULL REFERENCES objects(hash) ON DELETE CASCADE,
    device_name TEXT NOT NULL,
    site TEXT NOT NULL DEFAULT '',
    reliability TEXT NOT NULL DEFAULT 'normal' CHECK (reliability IN ('low','normal','high')),
    verified_at TEXT NOT NULL,
    scan_id TEXT NOT NULL,
    PRIMARY KEY(object_hash, device_name)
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

  CREATE TABLE IF NOT EXISTS protection_intents (
    device_name TEXT NOT NULL,
    root_path TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    object_hash TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    import_id INTEGER NOT NULL DEFAULT 0,
    scan_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(device_name, root_path, relative_path)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS object_lifecycle (
    object_hash TEXT PRIMARY KEY REFERENCES objects(hash) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('remote-only')),
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS retained_protection (
    object_hash TEXT PRIMARY KEY REFERENCES object_lifecycle(object_hash) ON DELETE CASCADE,
    level TEXT NOT NULL CHECK (level IN ('disposable','normal','important','critical'))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS protection_trash (
    object_hash TEXT PRIMARY KEY REFERENCES objects(hash) ON DELETE CASCADE,
    trashed_at TEXT NOT NULL,
    ignored INTEGER NOT NULL DEFAULT 0 CHECK (ignored IN (0,1))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS replica_deletions (
    object_hash TEXT NOT NULL REFERENCES objects(hash) ON DELETE CASCADE,
    drive_id TEXT NOT NULL REFERENCES drives(id) ON DELETE CASCADE,
    requested_at TEXT NOT NULL,
    PRIMARY KEY(object_hash, drive_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS source_deletions (
    object_hash TEXT NOT NULL REFERENCES objects(hash) ON DELETE CASCADE,
    device_name TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    PRIMARY KEY(object_hash, device_name)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS protection_rules_scope ON protection_rules(scope_type, scope_id);
  CREATE INDEX IF NOT EXISTS source_replicas_device ON source_replicas(device_name, object_hash);
  CREATE INDEX IF NOT EXISTS protection_intents_hash ON protection_intents(object_hash) WHERE object_hash <> '';
  CREATE INDEX IF NOT EXISTS protection_intents_device ON protection_intents(device_name, root_path);
  CREATE INDEX IF NOT EXISTS protection_intents_folder_hash ON protection_intents(device_name, root_path, object_hash);
  CREATE INDEX IF NOT EXISTS protection_intents_preparing ON protection_intents(device_name,root_path,relative_path) WHERE object_hash='';
  CREATE INDEX IF NOT EXISTS replica_deletions_drive ON replica_deletions(drive_id, requested_at);
  CREATE INDEX IF NOT EXISTS source_deletions_device ON source_deletions(device_name, requested_at);

  -- A cascaded replica deletion makes the agent's delta baseline incomplete.
  CREATE TRIGGER IF NOT EXISTS invalidate_source_coverage_before_object_delete
  BEFORE DELETE ON objects
  BEGIN
    DELETE FROM source_coverage_versions WHERE kind='replicas' AND device_name IN (
      SELECT device_name FROM source_replicas WHERE object_hash=OLD.hash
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

const currentIntent = db.prepare('SELECT object_hash AS hash,size,import_id AS importId FROM protection_intents WHERE device_name=? AND root_path=? AND relative_path=?');
const saveIntent = db.prepare(`
  INSERT INTO protection_intents(device_name,root_path,relative_path,object_hash,size,import_id,scan_id,updated_at)
  VALUES(?,?,?,?,?,?,?,?)
  ON CONFLICT(device_name,root_path,relative_path) DO UPDATE SET
    object_hash=excluded.object_hash,size=excluded.size,import_id=excluded.import_id,
    scan_id=excluded.scan_id,updated_at=excluded.updated_at
`);
const intentRoot = entry => String(entry.rootPath || '').slice(0,2000);
const intentPath = entry => String(entry.path || '').slice(0,4000);
function writeIntent(device, entry, scanId, stamp) {
  const hash = String(entry.hash || '');
  if (hash && !validHash(hash)) return false;
  const root = intentRoot(entry), path = intentPath(entry);
  const size = Math.max(0, Number(entry.size) || 0), importId = Math.max(0, Number(entry.importId) || 0);
  const previous = currentIntent.get(device, root, path);
  saveIntent.run(device, root, path, hash, size, importId, scanId, stamp);
  return !previous || previous.hash !== hash || previous.size !== size || previous.importId !== importId;
}

const saveSourceReplica = db.prepare(`
  INSERT INTO source_replicas(object_hash,device_name,site,reliability,verified_at,scan_id) VALUES(?,?,?,?,?,?)
  ON CONFLICT(object_hash,device_name) DO UPDATE SET site=excluded.site,reliability=excluded.reliability,verified_at=excluded.verified_at,scan_id=excluded.scan_id
`);
const resolveSourceHashes = db.prepare('SELECT o.hash FROM json_each(?) h JOIN objects o ON o.hash=h.value');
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
    site: row.site,
    reliability: row.reliability,
    remote: Boolean(row.remote),
    encrypted: Boolean(row.encrypted),
    lastSeen,
    ...placementFor(row.id)
  };
}

function placementFor(id) {
  const row = db.prepare('SELECT machine,failure_domain AS failureDomain,place FROM storage_placement WHERE location_id=?').get(id);
  const recovery=db.prepare('SELECT key_saved AS keySaved FROM storage_recovery WHERE location_id=?').get(id);
  if (!row) return { machine:'', failureDomain:'', place:'', recoveryReady:recovery ? Boolean(recovery.keySaved) : undefined };
  row.recoveryReady=recovery ? Boolean(recovery.keySaved) : undefined;
  if(row.failureDomain){
    const latest=db.prepare(`SELECT sp.place,sl.last_seen AS confirmedAt FROM storage_placement sp JOIN storage_locations sl ON sl.id=sp.location_id
      WHERE sp.failure_domain=? ORDER BY sl.last_seen DESC LIMIT 1`).get(row.failureDomain);
    row.place=latest?.place || '';
    row.placementConfirmedAt=latest?.confirmedAt || null;
  }
  return row;
}

function sourcePlacementFor(device){
  const placement=placementFor(`source:${device}`);
  // A PC's place does not locate files on an unidentified network/virtual drive.
  if(!placement.failureDomain)placement.place='';
  return placement;
}

function normalizeLocation(id, input, previous) {
  const kind = ['primary','source','backup','peer'].includes(input.kind)
    ? input.kind
    : previous?.kind || (id === 'primary' ? 'primary' : 'backup');
  const reliability = ['low','normal','high'].includes(input.reliability)
    ? input.reliability
    : previous?.reliability || 'normal';
  return {
    id,
    name: String(input.name ?? previous?.name ?? (id === 'primary' ? 'Mochimono' : id)).trim().slice(0, 120) || id,
    kind,
    deviceName: String(input.deviceName ?? previous?.device_name ?? (id === 'primary' ? 'Mochimono server' : '')).trim().slice(0, 120),
    site: String(input.site ?? previous?.site ?? (id === 'primary' ? 'Mochimono server' : '')).trim().slice(0, 120),
    reliability,
    remote: input.remote === undefined ? (previous ? Boolean(previous.remote) : id === 'primary') : Boolean(input.remote),
    encrypted: input.encrypted === undefined ? Boolean(previous?.encrypted) : Boolean(input.encrypted)
  };
}

function saveLocation(id, input = {}) {
  const current = db.prepare('SELECT * FROM storage_locations WHERE id=?').get(id);
  const value = normalizeLocation(id, input, current);
  const metadataOnly = input.machine === undefined && input.failureDomain === undefined && input.place === undefined;
  const material = !current || current.name !== value.name || current.kind !== value.kind || current.device_name !== value.deviceName ||
    current.site !== value.site || current.reliability !== value.reliability || Boolean(current.remote) !== value.remote || Boolean(current.encrypted) !== value.encrypted;
  const recent = current?.last_seen > new Date(Date.now() - 60_000).toISOString();
  const seen = !material && (metadataOnly || recent) ? current.last_seen : now();
  db.prepare(`
    INSERT INTO storage_locations(id,name,kind,device_name,site,reliability,remote,encrypted,last_seen)
    VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, kind=excluded.kind, device_name=excluded.device_name, site=excluded.site,
      reliability=excluded.reliability, remote=excluded.remote, encrypted=excluded.encrypted, last_seen=excluded.last_seen
    WHERE (name,kind,device_name,site,reliability,remote,encrypted,last_seen) IS NOT
      (excluded.name,excluded.kind,excluded.device_name,excluded.site,excluded.reliability,excluded.remote,excluded.encrypted,excluded.last_seen)
  `).run(value.id, value.name, value.kind, value.deviceName, value.site, value.reliability, Number(value.remote), Number(value.encrypted), seen);
  const previous = db.prepare('SELECT * FROM storage_placement WHERE location_id=?').get(id);
  const placement = db.prepare(`INSERT INTO storage_placement(location_id,machine,failure_domain,place) VALUES(?,?,?,?)
    ON CONFLICT(location_id) DO UPDATE SET machine=excluded.machine,failure_domain=excluded.failure_domain,place=excluded.place
    WHERE (machine,failure_domain,place) IS NOT (excluded.machine,excluded.failure_domain,excluded.place)`)
    .run(id, String(input.machine ?? previous?.machine ?? '').slice(0,240), String(input.failureDomain ?? previous?.failure_domain ?? '').slice(0,300), String(input.place ?? previous?.place ?? '').trim().slice(0,120));
  const recovery = input.recoveryReady === undefined ? null : db.prepare(`INSERT INTO storage_recovery(location_id,key_saved) VALUES(?,?)
    ON CONFLICT(location_id) DO UPDATE SET key_saved=excluded.key_saved WHERE key_saved IS NOT excluded.key_saved`)
    .run(id, Number(input.recoveryReady === true));
  if (material || placement.changes || recovery?.changes) invalidate();
  return locationJson(db.prepare('SELECT * FROM storage_locations WHERE id=?').get(id));
}

function primaryLocation(readOnly = false) {
  const identity = storageIdentity(DATA_DIR, { background:true });
  const localPlace=identity.machine ? db.prepare(`SELECT sp.place FROM storage_placement sp JOIN storage_locations sl ON sl.id=sp.location_id
    WHERE sl.kind='source' AND sp.machine=? AND sl.last_seen>? ORDER BY sl.last_seen DESC LIMIT 1`).get(identity.machine,new Date(Date.now()-5*60_000).toISOString()) : null;
  let row = db.prepare("SELECT * FROM storage_locations WHERE id='primary'").get();
  if (readOnly) {
    const location = locationJson(row);
    return { id:'primary', kind:'primary', name:'Mochimono', reliability:'normal', remote:true, ...location, ...identity,
      place:localPlace?.place ?? (location?.failureDomain === identity.failureDomain ? location?.place || '' : '') };
  }
  if (!row) {
    saveLocation('primary', {
      name: 'Mochimono', kind: 'primary', deviceName: 'Mochimono server',
      site: 'Mochimono server', reliability: 'normal', remote: true, encrypted: false
    });
    row = db.prepare("SELECT * FROM storage_locations WHERE id='primary'").get();
  }
  const placement = placementFor('primary');
  if (placement.failureDomain !== identity.failureDomain || (localPlace && placement.place!==localPlace.place)) {
    saveLocation('primary', { ...identity, ...(localPlace ? {place:localPlace.place} : {}) });
    row = db.prepare("SELECT * FROM storage_locations WHERE id='primary'").get();
  }
  return locationJson(row);
}

function folderGoals() {
  const roots = new Map(db.prepare('SELECT scope_id,level FROM protection_rules').all().map(row => [Number(row.scope_id),row.level]));
  const nested = new Map();
  for (const row of db.prepare('SELECT import_id AS importId,path,level FROM subfolder_protection ORDER BY path').all()) {
    if (!nested.has(row.importId)) nested.set(row.importId, []);
    nested.get(row.importId).push(row);
  }
  const base = importId => roots.get(importId) || 'normal';
  const rules = (importId, path) => (nested.get(importId) || []).filter(rule => path.startsWith(`${rule.path}/`));
  const level = ({importId,relativePath}) => {
    let best = base(importId);
    const subfolders = nested.get(importId);
    if (subfolders) for (const rule of subfolders) {
      if (rank(rule.level) > rank(best) && relativePath.startsWith(`${rule.path}/`)) best = rule.level;
    }
    return best;
  };
  return {base, nested, rules, level};
}

function inheritedLevel(hash, goals = folderGoals()) {
  const current = db.prepare(`SELECT import_id AS importId,relative_path AS relativePath FROM protection_intents intent
    WHERE object_hash=? AND NOT EXISTS(SELECT 1 FROM ignored_hashes WHERE hash=intent.object_hash)
      AND NOT EXISTS(SELECT 1 FROM protection_trash WHERE object_hash=intent.object_hash)`).all(hash);
  // Without active intent, use the last recorded origins unless overridden.
  if (!current.length) {
    const retained = db.prepare('SELECT level FROM retained_protection WHERE object_hash=?').get(hash)?.level;
    if (retained) return retained;
  }
  const rows = current.length ? current : db.prepare('SELECT import_id AS importId,original_path AS relativePath FROM sources WHERE object_hash=?').all(hash);
  return rows.map(goals.level).reduce((best,level) => rank(level) > rank(best) ? level : best, rows.length ? 'disposable' : 'normal');
}

function sourceCopies(hash) {
  return db.prepare(`
    SELECT sr.device_name AS deviceName,sr.site,sr.reliability,sr.verified_at AS verifiedAt,
           sl.name,sl.remote,sl.encrypted,inventory.complete
    FROM source_replicas sr
    LEFT JOIN storage_locations sl ON sl.id=('source:' || sr.device_name)
    LEFT JOIN source_inventory_state inventory ON inventory.device_name=sr.device_name
    WHERE sr.object_hash=? ORDER BY sr.device_name
  `).all(hash).map(row => ({
    id: `source:${row.deviceName}`,
    kind: 'source',
    name: row.name || row.deviceName,
    deviceName: row.deviceName,
    site: row.site || row.deviceName,
    reliability: row.reliability || 'normal',
    remote: Boolean(row.remote),
    encrypted: Boolean(row.encrypted),
    verified: Boolean(row.verifiedAt&&row.complete),
    verifiedAt: row.verifiedAt,
    representation: 'original',
    ...sourcePlacementFor(row.deviceName)
  }));
}

function backupCopies(hash) {
  return db.prepare(`
    SELECT r.drive_id AS id,r.verified_at AS verifiedAt,d.name AS name,d.last_seen AS lastSeen,
           sl.kind,sl.device_name AS deviceName,sl.site,sl.reliability,sl.remote,sl.encrypted,
           'original' AS representation
    FROM replicas r JOIN drives d ON d.id=r.drive_id
    LEFT JOIN storage_locations sl ON sl.id=r.drive_id
    WHERE r.object_hash=?

    UNION ALL

    SELECT substr(rp.location_id,8) AS id,rp.verified_at AS verifiedAt,d.name AS name,d.last_seen AS lastSeen,
           sl.kind,sl.device_name AS deviceName,sl.site,sl.reliability,sl.remote,sl.encrypted,
           'compact' AS representation
    FROM representation_presence rp
    JOIN drives d ON rp.location_id=('backup:' || d.id)
    JOIN objects o ON o.hash=rp.original_hash
    JOIN representation_policies p ON p.location_id=rp.location_id
      AND p.media_type=CASE WHEN o.mime LIKE 'image/%' THEN 'image' WHEN o.mime LIKE 'video/%' THEN 'video' ELSE '' END
      AND p.representation='compact'
    LEFT JOIN storage_locations sl ON sl.id=d.id
    WHERE rp.original_hash=? AND rp.representation='compact' AND rp.verified_at IS NOT NULL
    ORDER BY name
  `).all(hash, hash).map(row => ({
    id: row.id,
    kind: row.kind || 'backup',
    name: row.name,
    deviceName: row.deviceName || row.name,
    site: row.site || row.deviceName || row.name,
    reliability: row.reliability || 'normal',
    remote: Boolean(row.remote),
    encrypted: Boolean(row.encrypted),
    verified: Boolean(row.verifiedAt),
    verifiedAt: row.verifiedAt,
    lastSeen: row.lastSeen,
    representation: row.representation,
    reducedFidelity: row.representation === 'compact',
    ...placementFor(row.id)
  }));
}

function primaryCopy(hash) {
  const integrity = db.prepare('SELECT status,verified_at AS verifiedAt FROM object_integrity WHERE hash=?').get(hash);
  if (integrity && integrity.status !== 'healthy') return null;
  return { ...primaryLocation(), verified: Boolean(integrity?.verifiedAt), verifiedAt: integrity?.verifiedAt || null, representation: 'original' };
}

function evaluate(level, copies, referencePlaces=[]) {
  return evaluateBackup({ ...TARGETS[level],referencePlaces }, copies);
}

function sourcePlacesFor(hash){
  const rows=db.prepare('SELECT DISTINCT device_name AS deviceName FROM protection_intents WHERE object_hash=?').all(hash);
  return [...new Set(rows.map(row=>sourcePlacementFor(row.deviceName).place || ''))];
}

export function protectionAfterRemovingCopy(hash, id) {
  const state = protectionState(hash);
  return state ? evaluateBackup(state.target, state.copies.filter(copy => copy.id !== id)) : null;
}

function protectionState(hash, { excludeSourceDevice = '' } = {}) {
  const object = db.prepare(`SELECT o.hash,o.size,o.mime,
    CASE WHEN o.state='active' THEN 'active' WHEN ${catalogVisible('o')} THEN 'pending' ELSE 'deleted' END AS state
    FROM objects o WHERE o.hash=?`).get(hash);
  if (!object) return null;
  const overrideLevel = db.prepare('SELECT level FROM object_protection WHERE object_hash=?').get(hash)?.level || null;
  const inherited = inheritedLevel(hash);
  const level = overrideLevel || inherited;
  const copies = [];
  if (object.state === 'active') {
    const primary = primaryCopy(hash);
    if (primary) copies.push(primary);
  }
  if (object.state !== 'deleted') copies.push(...backupCopies(hash));
  for (const source of sourceCopies(hash)) {
    if (!excludeSourceDevice || source.deviceName.toLowerCase() !== excludeSourceDevice.toLowerCase()) copies.push(source);
  }
  const intended = Boolean(db.prepare(`SELECT 1 FROM protection_intents intent WHERE object_hash=?
    AND NOT EXISTS(SELECT 1 FROM ignored_hashes ignored WHERE ignored.hash=intent.object_hash)
    AND NOT EXISTS(SELECT 1 FROM protection_trash trash WHERE trash.object_hash=intent.object_hash) LIMIT 1`).get(hash));
  const remoteOnly = Boolean(db.prepare("SELECT 1 FROM object_lifecycle WHERE object_hash=? AND mode='remote-only'").get(hash));
  const excluded=Boolean(db.prepare(`SELECT 1 WHERE EXISTS(SELECT 1 FROM ignored_hashes WHERE hash=?)
    OR EXISTS(SELECT 1 FROM protection_trash WHERE object_hash=?)`).get(hash,hash));
  const evaluated = evaluate(level, copies, intended ? sourcePlacesFor(hash) : []);
  const lifecycle = intended ? 'current' : remoteOnly ? 'remote-only' : 'unlinked';
  const protectionState = excluded ? 'excluded' : lifecycle === 'current' ? (evaluated.meets ? 'protected' : 'needs-backup') : lifecycle;
  return { object: { ...object, size: Number(object.size) || 0 }, level, overrideLevel, inheritedLevel:inherited, lifecycle, protectionState, excluded, ...evaluated, copies };
}

const previewPlacement = copy => copy.id === 'primary' ? {...copy, failureDomain:'dev:server', place:'Development server'} : copy;

function protectionView(state) {
  if (!devPreview || !state) return state;
  const evaluated = evaluateBackup(state.target,state.copies.map(previewPlacement));
  return { ...state, ...evaluated, protectionState:!state.excluded && state.lifecycle === 'current'
    ? (evaluated.meets ? 'protected' : 'needs-backup') : state.protectionState };
}

const intentFields = `device_name AS deviceName,root_path AS rootPath,relative_path AS relativePath,
    object_hash AS hash,size,import_id AS importId,updated_at AS publishedAt`;
const includedIntent = `NOT EXISTS(SELECT 1 FROM ignored_hashes WHERE hash=intent.object_hash)
    AND NOT EXISTS(SELECT 1 FROM protection_trash WHERE object_hash=intent.object_hash)`;
const intentRows = `SELECT ${intentFields} FROM protection_intents intent WHERE ${includedIntent}`;
const PAGE = 192;
const readIntentHashes = db.prepare(`SELECT DISTINCT object_hash AS hash FROM protection_intents intent
  WHERE object_hash <> '' AND object_hash > ? AND ${includedIntent} ORDER BY object_hash LIMIT ${PAGE}`);
const readActiveHashes = db.prepare(`SELECT o.hash,o.size,EXISTS(SELECT 1 FROM object_lifecycle WHERE object_hash=o.hash) AS retained
  FROM objects o WHERE o.state='active' AND o.hash > ? ORDER BY o.hash LIMIT ${PAGE}`);
const readHashIntents = db.prepare(`${intentRows} AND object_hash <> '' AND object_hash IN (SELECT value FROM json_each(?))`);

function accountingPage(after) {
  const active = readActiveHashes.all(after);
  const intended = new Set(readIntentHashes.all(after).map(row => row.hash));
  const end = [...new Set([...active.map(row => row.hash), ...intended])].sort()[PAGE - 1];
  return {active:active.filter(row => !end || row.hash <= end), intended:[...intended].filter(hash => !end || hash <= end), end};
}

function publishingDevices() {
  return new Set(db.prepare('SELECT device_name FROM protection_intent_publications WHERE complete=0').all().map(row => row.device_name));
}

function protectionPage(hashes, { primary = primaryLocation(true), goals = folderGoals(), placements = new Map(), display = devPreview, pending = false, compact = false, details = true } = {}) {
  const scope = column => ` AND ${column} IN (SELECT value FROM json_each(?))`;
  const params = [JSON.stringify(hashes)];
  const objects = db.prepare(`SELECT hash,size,mime FROM objects WHERE ${pending ? catalogVisible() : "state='active'"}${scope('hash')} ORDER BY hash`).all(...params);
  const remoteOnly = new Set();
  const levelsByHash = new Map();
  const overridden = new Set();
  for (const row of db.prepare(`SELECT object_hash AS hash FROM object_lifecycle WHERE mode='remote-only'${scope('object_hash')}`).iterate(...params)) remoteOnly.add(row.hash);
  for (const row of db.prepare(`SELECT object_hash AS hash,level FROM object_protection WHERE 1=1${scope('object_hash')}`).iterate(...params)) {
    overridden.add(row.hash);
    levelsByHash.set(row.hash,row.level);
  }
  const getPlacement=id=>{ if(!placements.has(id))placements.set(id,placementFor(id));return placements.get(id); };
  const intentLevelByHash=new Map(), references=new Map();
  for(const intent of readHashIntents.iterate(...params)){
    const level=goals.level(intent);
    const current=intentLevelByHash.get(intent.hash);
    if(!current||rank(level)>rank(current))intentLevelByHash.set(intent.hash,level);
    if(!references.has(intent.hash)) references.set(intent.hash,new Set());
    const placement=getPlacement(`source:${intent.deviceName}`);
    references.get(intent.hash).add(placement.failureDomain ? placement.place || '' : '');
  }
  // Legacy source paths and retained goals only matter without a current intent or override.
  const fallback = hashes?.filter(hash => !intentLevelByHash.has(hash) && !overridden.has(hash));
  if (!fallback || fallback.length) {
    const filter = fallback ? ' WHERE object_hash IN (SELECT value FROM json_each(?))' : '';
    const args = fallback ? [JSON.stringify(fallback)] : [];
    for (const row of db.prepare(`SELECT object_hash AS hash,import_id AS importId,original_path AS relativePath FROM sources${filter}`).iterate(...args)) {
      if (intentLevelByHash.has(row.hash) || overridden.has(row.hash)) continue;
      const previous = levelsByHash.get(row.hash), level = goals.level(row);
      if (!previous || rank(level) > rank(previous)) levelsByHash.set(row.hash, level);
    }
    for (const row of db.prepare(`SELECT object_hash AS hash,level FROM retained_protection${filter}`).iterate(...args)) {
      if (!intentLevelByHash.has(row.hash) && !overridden.has(row.hash)) levelsByHash.set(row.hash, row.level);
    }
  }
  for(const [hash,level] of intentLevelByHash)if(!overridden.has(hash))levelsByHash.set(hash,level);

  const copiesByHash=new Map();
  const addCopy=(hash,copy)=>{
    let copies=copiesByHash.get(hash);
    if(!copies)copiesByHash.set(hash,copies=[]);
    if(!copies.some(existing=>existing.id===copy.id && existing.representation===copy.representation)){
      const placement={...getPlacement(copy.id)};
      if(copy.kind==='source'&&!placement.failureDomain)placement.place='';
      copies.push({ ...copy, ...placement });
    }
  };
  if (display) primary = previewPlacement(primary);
  placements.set('primary', primary);
  const originals = db.prepare(`SELECT o.hash, i.verified_at AS verifiedAt
    FROM objects o LEFT JOIN object_integrity i ON i.hash=o.hash
    WHERE o.state='active' AND (i.status IS NULL OR i.status='healthy')${scope('o.hash')}`).iterate(...params);
  for (const row of originals) {
    let copies = copiesByHash.get(row.hash);
    if (!copies) copiesByHash.set(row.hash, copies = []);
    copies.push({ id:primary.id, kind:primary.kind, name:primary.name, reliability:primary.reliability,
      failureDomain:primary.failureDomain, place:primary.place, placementConfirmedAt:primary.placementConfirmedAt,
      lastSeen:primary.lastSeen, encrypted:primary.encrypted, recoveryReady:primary.recoveryReady,
      verified:Boolean(row.verifiedAt), verifiedAt:row.verifiedAt, representation:'original' });
  }

  for(const row of db.prepare(`
    SELECT sr.object_hash AS hash,sr.device_name AS deviceName,sr.site,sr.reliability,sr.verified_at AS verifiedAt,
           sl.name,sl.remote,sl.encrypted,inventory.complete
    FROM source_replicas sr LEFT JOIN storage_locations sl ON sl.id=('source:' || sr.device_name)
    LEFT JOIN source_inventory_state inventory ON inventory.device_name=sr.device_name
    WHERE 1=1${scope('sr.object_hash')}
  `).iterate(...params))addCopy(row.hash,{
    id:`source:${row.deviceName}`,kind:'source',name:row.name||row.deviceName,
    deviceName:row.deviceName,site:row.site||row.deviceName,reliability:row.reliability||'normal',
    remote:Boolean(row.remote),encrypted:Boolean(row.encrypted),verified:Boolean(row.verifiedAt&&row.complete),verifiedAt:row.verifiedAt,representation:'original'
  });

  for(const row of db.prepare(`
    SELECT r.object_hash AS hash,r.drive_id AS id,r.verified_at AS verifiedAt,d.name,d.last_seen AS lastSeen,
           sl.kind,sl.device_name AS deviceName,sl.site,sl.reliability,sl.remote,sl.encrypted
    FROM replicas r JOIN drives d ON d.id=r.drive_id LEFT JOIN storage_locations sl ON sl.id=r.drive_id
    WHERE 1=1${scope('r.object_hash')}
  `).iterate(...params))addCopy(row.hash,{
    id:row.id,kind:row.kind||'backup',name:row.name,deviceName:row.deviceName||row.name,
    site:row.site||row.deviceName||row.name,reliability:row.reliability||'normal',
    remote:Boolean(row.remote),encrypted:Boolean(row.encrypted),verified:Boolean(row.verifiedAt),verifiedAt:row.verifiedAt,lastSeen:row.lastSeen,representation:'original'
  });

  // Compact copies are shown in detailed plans but never satisfy an Original goal.
  if (compact) for(const row of db.prepare(`
    SELECT rp.original_hash AS hash,substr(rp.location_id,8) AS id,rp.verified_at AS verifiedAt,d.name,
           sl.kind,sl.device_name AS deviceName,sl.site,sl.reliability,sl.remote,sl.encrypted
    FROM representation_presence rp
    JOIN drives d ON rp.location_id=('backup:' || d.id)
    JOIN objects o ON o.hash=rp.original_hash AND o.state='active'
    JOIN representation_policies p ON p.location_id=rp.location_id
      AND p.media_type=CASE WHEN o.mime LIKE 'image/%' THEN 'image' WHEN o.mime LIKE 'video/%' THEN 'video' ELSE '' END
      AND p.representation='compact'
    LEFT JOIN storage_locations sl ON sl.id=d.id
    WHERE rp.representation='compact' AND rp.verified_at IS NOT NULL${scope('rp.original_hash')}
  `).iterate(...params))addCopy(row.hash,{
    id:row.id,kind:row.kind||'backup',name:row.name,deviceName:row.deviceName||row.name,
    site:row.site||row.deviceName||row.name,reliability:row.reliability||'normal',
    remote:Boolean(row.remote),encrypted:Boolean(row.encrypted),verified:true,verifiedAt:row.verifiedAt,
    representation:'compact',reducedFidelity:true
  });

  const states=new Map();
  for(const object of objects){
    const level=levelsByHash.get(object.hash)||'normal';
    const target={ ...TARGETS[level], referencePlaces:[...(references.get(object.hash)||[])] };
    const evaluated=evaluateBackup(target,copiesByHash.get(object.hash)||[],!details);
    const meets=details ? evaluated.meets : evaluated;
    const lifecycle=references.has(object.hash)?'current':remoteOnly.has(object.hash)?'remote-only':'unlinked';
    states.set(object.hash,{
      hash:object.hash, lifecycle,
      protectionState:lifecycle==='current'?(meets?'protected':'needs-backup'):lifecycle,
      level, meets,
      ...(details ? { status:evaluated.status, missing:evaluated.missing } : {})
    });
  }
  return {states,objects,copiesByHash,references,overridden,levelsByHash};
}

function summaryKey(primary) {
  return JSON.stringify([catalogVersion(), protectionRevision, primary.failureDomain, primary.place, primary.site, primary.reliability]);
}

async function yieldSummary() {
  do { await yieldToRequests(); } while (thumbnailReadsBusy());
}

function protectionSummary() {
  if (summaryCache && (Date.now() - summaryCache.at < 60_000 || summaryCache.key === summaryKey(primaryLocation(true)))) return summaryCache.value;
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
  const primary = primaryLocation(true), goals = folderGoals(), placements = new Map();
  const revision = protectionRevision, key = summaryKey(primary);
  const levels = Object.fromEntries(LEVELS.map(level => [level,{files:0,bytes:0,needsProtection:0,protectedFiles:0}]));
  const imports = new Map(), sources = new Map(), publishing = publishingDevices();
  const totals = {files:0,currentFiles:0,bytes:0,storedFiles:0,protectedFiles:0,protectedBytes:0,needsProtection:0,
    needsBytes:0,pendingFiles:0,preparingFiles:0,unlinkedFiles:0,unlinkedBytes:0,remoteOnlyFiles:0,
    remoteOnlyBytes:0,remoteOnlyNeedsProtection:0};
  const counts = () => ({files:0,protectedFiles:0,needsProtection:0,pendingFiles:0,preparingFiles:0});
  const count = (group, hash, state) => {
    group.files++;
    if (!hash) group.preparingFiles++;
    else if (state?.meets) group.protectedFiles++;
    else { group.needsProtection++; if (!state) group.pendingFiles++; }
  };
  const add = (size, level, hash, state, remote = false) => {
    const bucket = levels[level];
    bucket.files++; bucket.bytes += size;
    count(totals, hash, state);
    totals.bytes += size;
    if (state) totals.storedFiles++;
    if (state?.meets) { totals.protectedBytes += size; bucket.protectedFiles++; }
    else if (hash) { totals.needsBytes += size; bucket.needsProtection++; }
    if (remote) {
      totals.remoteOnlyFiles++; totals.remoteOnlyBytes += size;
      if (!state.meets) totals.remoteOnlyNeedsProtection++;
    } else totals.currentFiles++;
  };
  let intents = 0, evaluated = 0;
  const countPath = (intent, state, level, seen) => {
    intents++;
    const {hash, importId, deviceName, rootPath, publishedAt} = intent;
    const key = `${deviceName}\0${rootPath}`;
    if (!sources.has(key)) sources.set(key, { ...counts(), deviceName, rootPath, importId, publishedAt,
      publishing:publishing.has(deviceName), oneCopyFiles:0, oneCopyProtectedFiles:0 });
    const source = sources.get(key);
    count(source, hash, state);
    if (publishedAt < source.publishedAt) source.publishedAt = publishedAt;
    if (level === 'disposable') {
      source.oneCopyFiles++;
      if (state?.meets) source.oneCopyProtectedFiles++;
    }
    if (!seen?.has(importId)) {
      if (!imports.has(importId)) imports.set(importId, { importId, ...counts() });
      count(imports.get(importId), hash, state);
      seen?.add(importId);
    }
  };
  for (let after = '';;) {
    await yieldSummary();
    if (revision !== protectionRevision || planPending) return;
    const {active,intended,end} = accountingPage(after);
    const wanted = new Set(intended);
    for (const row of active) if (row.retained) wanted.add(row.hash);
    if (!wanted.size) {
      for (const row of active) { totals.unlinkedFiles++; totals.unlinkedBytes += row.size; }
      if (!end) break;
      after = end;
      continue;
    }
    const page = protectionPage([...wanted], {primary, goals, placements, details:false});
    const seen = new Map();
    for (const intent of readHashIntents.iterate(JSON.stringify(intended))) {
      const state = page.states.get(intent.hash);
      const level = page.levelsByHash.get(intent.hash) || goals.level(intent);
      if (!seen.has(intent.hash)) {
        seen.set(intent.hash, new Set());
        add(intent.size, level, intent.hash, state);
        if (state) evaluated++;
      }
      countPath(intent, state, level, seen.get(intent.hash));
    }
    for (const object of active) if (!seen.has(object.hash)) {
      const state = page.states.get(object.hash);
      if (state?.lifecycle === 'remote-only') { add(object.size, state.level, object.hash, state, true); evaluated++; }
      else { totals.unlinkedFiles++; totals.unlinkedBytes += object.size; }
    }
    if (!end) break;
    after = end;
  }
  const preparing = db.prepare(`${intentRows} AND object_hash='' AND (device_name,root_path,relative_path) > (?,?,?)
    ORDER BY device_name,root_path,relative_path LIMIT ${PAGE}`);
  let cursor = {deviceName:'',rootPath:'',relativePath:''};
  for (;;) {
    await yieldSummary();
    if (revision !== protectionRevision || planPending) return;
    const rows = preparing.all(cursor.deviceName,cursor.rootPath,cursor.relativePath);
    for (const intent of rows) {
      const level = goals.level(intent);
      countPath(intent, null, level);
      add(intent.size, level, '', null);
    }
    if (rows.length < PAGE) break;
    cursor = rows.at(-1);
  }
  const trash = db.prepare('SELECT COUNT(*) AS count FROM protection_trash').get().count;
  const ignoredSourceFiles = db.prepare(`SELECT COUNT(*) AS files
    FROM (SELECT hash FROM ignored_hashes UNION SELECT object_hash FROM protection_trash) excluded
    WHERE EXISTS(SELECT 1 FROM protection_intents intent WHERE intent.object_hash <> '' AND intent.object_hash=excluded.hash)`).get().files;
  const value = {...totals, levels, imports:[...imports.values()], sources:[...sources.values()], trash, ignoredSourceFiles, generatedAt:now()};
  const finished = Date.now();
  if (finished - started >= 1000) console.warn(`Protection summary (${intents} intents, ${evaluated} evaluated objects): ${finished - started} ms`);
  summaryCache = {value, at:finished, key};
}

export function protectionCatalogStates(hashes){
  if (!hashes.length) return [];
  const states=protectionPage(hashes, { pending:true, details:false }).states;
  return hashes.map(hash=>{
    const state=states.get(String(hash));
    return state?{
      hash:state.hash,lifecycle:state.lifecycle,protectionState:state.protectionState,
      protectionLevel:state.level,protected:state.meets
    }:null;
  }).filter(Boolean);
}

const verifiedOriginal = copy => copy.verified && copy.representation === 'original' && (!copy.encrypted || copy.recoveryReady === true);
const folderIndex = db.prepare(`SELECT device_name AS deviceName,root_path AS path,MIN(import_id) AS importId,
    COUNT(*) AS indexed,MIN(updated_at) AS publishedAt
  FROM protection_intents GROUP BY device_name,root_path ORDER BY device_name,root_path`);
const mapRemoteOnly = db.prepare(`SELECT EXISTS(SELECT 1 FROM object_lifecycle l CROSS JOIN objects o ON o.hash=l.object_hash
  WHERE l.mode='remote-only' AND o.state='active' AND NOT EXISTS(SELECT 1 FROM protection_intents intent
    WHERE intent.object_hash <> '' AND intent.object_hash=l.object_hash AND ${includedIntent})) AS present`);
let mapIndex, remoteIndex, mapVersion;
const mapPages = new Map();
function storageMap(excludedIds, query) {
  const primary = primaryLocation(true);
  const version = JSON.stringify([protectionRevision, catalogVersion(), primary.failureDomain, primary.place]);
  if (version !== mapVersion) {
    mapVersion = version;
    remoteIndex = null;
    mapPages.clear();
  }
  const goals = folderGoals();
  const registered = db.prepare(`SELECT sl.id,sl.name,COALESCE(sp.failure_domain,'') AS failureDomain
    FROM storage_locations sl LEFT JOIN storage_placement sp ON sp.location_id=sl.id
    WHERE sl.id!='primary' ORDER BY sl.kind,sl.name`).all();
  registered.unshift(devPreview ? previewPlacement(primary) : primary);
  const drives = new Map(), excludedDomains = new Set();
  for (const {id,name,failureDomain} of registered) {
    const key = failureDomain || id;
    if (!drives.has(key)) drives.set(key, {id:key, name, unknown:!failureDomain});
    else drives.get(key).name += ` / ${name}`;
    if (excludedIds.has(key)) excludedDomains.add(failureDomain || '');
  }
  const simulated = excludedDomains.size > 0, unknownDisk = excludedDomains.has('');
  if (!query.has('device') && !query.has('remote')) {
    if (mapIndex?.revision !== protectionRevision) mapIndex = {revision:protectionRevision, folders:folderIndex.all()};
    remoteIndex ??= mapRemoteOnly.get().present;
    const publishing = publishingDevices();
    return { folders:mapIndex.folders.map(folder => ({...folder, goal:goals.base(folder.importId), publishing:publishing.has(folder.deviceName)})),
      remoteOnly:remoteIndex, drives:[...drives.values()] };
  }
  const remote = query.has('remote');
  const after = query.get('after');
  const device = query.get('device'), path = query.get('path') || '';
  const key = JSON.stringify([remote, device, path, after]);
  let cached = mapPages.get(key);
  if (!cached) {
    const rows = remote ? db.prepare(`SELECT o.hash, o.size, o.hash AS relativePath FROM object_lifecycle l
        CROSS JOIN objects o ON o.hash=l.object_hash WHERE l.object_hash>? AND l.mode='remote-only' AND o.state='active'
          AND NOT EXISTS(SELECT 1 FROM protection_intents intent WHERE intent.object_hash <> '' AND intent.object_hash=l.object_hash AND ${includedIntent})
        ORDER BY l.object_hash LIMIT ${PAGE + 1}`).all(after || '')
      : db.prepare(`${intentRows} AND device_name=? AND root_path=? AND relative_path>?
        ORDER BY relative_path LIMIT ${PAGE + 1}`).all(device, path, after || '');
    const more = rows.length > PAGE;
    if (more) rows.pop();
    const page = protectionPage([...new Set(rows.map(row => row.hash).filter(validHash))], {primary, goals, compact:true});
    cached = {rows, page, next:more ? rows.at(-1).relativePath : null};
    if (mapPages.size >= 16) mapPages.delete(mapPages.keys().next().value);
    mapPages.set(key, cached);
  }
  const {rows, page, next} = cached;
  const detail = {files:0, bytes:0, unchecked:0, cloudVerified:0, noOriginal:0, needsOffsite:0, needsIndependentDrive:0,
    exceptions:[], cloudUnconfirmed:[], attention:[], locations:[], simulated, next};
  const locations = new Map();
  for (const intent of rows) {
    let state = page.states.get(intent.hash);
    if ((page.levelsByHash.get(intent.hash) || (remote ? state?.level : goals.level(intent))) === 'disposable') continue;
    detail.files++;
    detail.bytes += intent.size;
    let copies = page.copiesByHash.get(intent.hash) || [];
    const file = {path:intent.relativePath, hash:intent.hash};
    if (simulated) {
      copies = unknownDisk ? [] : copies.filter(copy => copy.failureDomain && !excludedDomains.has(copy.failureDomain));
      if (state) state = {...state, ...evaluate(state.level, copies, [...(page.references.get(intent.hash) || [])])};
    }
    if (!intent.hash) detail.unchecked++;
    else {
      if (!copies.some(verifiedOriginal)) detail.noOriginal++;
      if (copies.some(copy => copy.id === 'primary' && verifiedOriginal(copy))) detail.cloudVerified++;
      else if (!simulated && !remote) detail.cloudUnconfirmed.push(file);
      if (!state?.meets) detail.attention.push(file);
    }
    if (state?.missing.remote || state?.missing.sites) detail.needsOffsite++;
    if (state?.missing.devices && state.status.originals > state.status.qualifyingCopies) detail.needsIndependentDrive++;
    if (!remote && page.overridden.has(intent.hash) && rank(state?.level) > rank(goals.level(intent))) {
      detail.exceptions.push({path:intent.relativePath, hash:intent.hash, level:state.level});
    }
    for (const copy of copies) {
      if (!locations.has(copy.id)) locations.set(copy.id, {id:copy.id, name:copy.name, kind:copy.kind, verified:0, verifiedBytes:0, unknown:0, smaller:0});
      const location = locations.get(copy.id);
      if (copy.representation === 'compact') location.smaller++;
      else if (verifiedOriginal(copy)) { location.verified++; location.verifiedBytes += intent.size; }
      else location.unknown++;
    }
  }
  detail.locations = [...locations.values()];
  return detail;
}

function offsiteGain(state, candidate) {
  if (state.meets || state.copies.some(copy => copy.id === candidate.id && verifiedOriginal(copy))) return null;
  const {missing} = evaluateBackup(state.target, [...state.copies, candidate]);
  if (!Object.keys(missing).some(key => missing[key] < state.missing[key])) return null;
  return state.missing.remote + state.missing.sites - missing.remote - missing.sites;
}

async function planProtection(requested, work) {
  const targets = new Map();
  for (const item of requested) {
    const location = locationJson(db.prepare('SELECT * FROM storage_locations WHERE id=?').get(String(item.id)));
    if (!location || !['backup','peer'].includes(location.kind) || location.reliability === 'low' || (location.encrypted && !location.recoveryReady)) continue;
    targets.set(location.id, { copy:{...location, verified:true, representation:'original'},
      budget:Math.max(0, Number(item.budget) || 0), overhead:Math.max(0, Number(item.overhead) || 0), objects:new Map() });
  }
  const space = [];
  const result = () => ({destinations:[...targets].map(([id,target]) => ({id,objects:[...target.objects.values()]})),space});
  if (!targets.size) return result();
  const primary = primaryLocation(), goals = folderGoals(), placements = new Map();
  const revision = protectionRevision;
  const publishing = publishingDevices();
  const pageFor = hashes => protectionPage(hashes, {primary,goals,placements,display:false,details:false});
  const pause = async () => {
    await yieldToRequests();
    if (Date.now() - work.polledAt > 60_000) throw Object.assign(new Error('Backup plan was not collected'), {status:409});
    if (revision !== protectionRevision) throw Object.assign(new Error('Backup records changed; plan again'), {status:409});
  };
  const copiesFor = (page, hash) => [...(page.copiesByHash.get(hash) || []),
    ...[...targets.values()].filter(target => target.objects.has(hash)).map(target => target.copy)];
  const missingCopy = (copies, target) => !copies.some(copy => copy.id === target.copy.id && verifiedOriginal(copy));
  async function visit(read, args, level, use) {
    for (let after = '';;) {
      await pause();
      const matches = read.all(...args, after);
      if (!matches.length) break;
      after = matches.at(-1).hash;
      const page = pageFor(matches.map(row => row.hash));
      if (matches.length !== page.objects.length) return false;
      for (const row of page.objects) if (rank(page.states.get(row.hash).level) >= rank(level)) use(page, row);
      if (matches.length < PAGE) break;
    }
    return true;
  }
  async function placeGroup(folder, level, read, args) {
    for (;;) {
      const options = [...targets.values()].map(target => ({target,needed:0,offsite:0,existing:0,improves:false}));
      const complete = await visit(read,args,level,(page,row) => {
        const copies = copiesFor(page,row.hash);
        const state = {...evaluate(level,copies,[...(page.references.get(row.hash) || [])]),copies};
        for (const option of options) {
          if (!missingCopy(copies,option.target)) { option.existing++; continue; }
          option.needed += row.size + option.target.overhead;
          const gain = offsiteGain(state,option.target.copy);
          if (gain == null) continue;
          option.improves = true;
          option.offsite += gain;
        }
      });
      if (!complete) break;
      const choices = options.filter(option => option.improves);
      const choice = choices.filter(option => option.needed <= option.target.budget).sort((a,b) =>
        b.offsite-a.offsite || b.existing-a.existing || Number(a.target.copy.encrypted)-Number(b.target.copy.encrypted) || a.target.copy.id.localeCompare(b.target.copy.id))[0];
      if (!choice) {
        if (choices.length) space.push({folder, bytes:Math.min(...choices.map(option => option.needed-option.target.budget))});
        break;
      }
      const {target,needed} = choice;
      let remaining = needed;
      const applied = await visit(read,args,level,(page,row) => {
        if (!missingCopy(copiesFor(page,row.hash),target)) return;
        remaining -= row.size + target.overhead;
        if (remaining < 0) throw Object.assign(new Error('Backup records changed; plan again'), {status:409});
        target.objects.set(row.hash,row);
      });
      if (!applied) throw Object.assign(new Error('Backup records changed; plan again'), {status:409});
      for (const alias of targets.values()) if (alias === target || (target.copy.failureDomain && alias.copy.failureDomain === target.copy.failureDomain)) alias.budget -= needed;
    }
  }
  const scope = `device_name=? AND root_path=? AND (?='' OR (relative_path >= ? AND relative_path < ?)) AND ${includedIntent}`;
  const groupHashes = db.prepare(`SELECT DISTINCT object_hash AS hash FROM protection_intents intent
    WHERE ${scope} AND object_hash>? ORDER BY object_hash LIMIT ${PAGE}`);
  const groupPreparing = db.prepare(`SELECT 1 FROM protection_intents intent WHERE ${scope} AND object_hash='' LIMIT 1`);
  const folders = folderIndex.all(), groups = [], nested = [];
  for (const folder of folders) {
    if (publishing.has(folder.deviceName)) continue;
    groups.push({...folder, level:goals.base(folder.importId), sub:''});
    for (const rule of goals.nested.get(folder.importId) || []) {
      if (rank(rule.level) > rank(goals.level({importId:folder.importId,relativePath:rule.path}))) nested.push({...folder,level:rule.level,sub:rule.path});
    }
  }
  for (const folder of [...groups,...nested.sort((a,b) => (a.path.length+a.sub.length)-(b.path.length+b.sub.length))]) {
    const args = [folder.deviceName,folder.path,folder.sub,`${folder.sub}/`,`${folder.sub}0`];
    await pause();
    if (!groupPreparing.get(...args)) await placeGroup(folder.sub ? `${folder.path}/${folder.sub}` : folder.path,folder.level,groupHashes,args);
  }
  const individual = db.prepare(`SELECT o.hash FROM objects o WHERE o.hash>? AND o.state='active' AND (
    EXISTS(SELECT 1 FROM object_protection WHERE object_hash=o.hash) OR EXISTS(SELECT 1 FROM object_lifecycle WHERE object_hash=o.hash))
    ORDER BY o.hash LIMIT ${PAGE}`);
  await visit(individual,[],'disposable',(page,row) => {
    const state = page.states.get(row.hash);
    const remote = state.lifecycle === 'remote-only';
    if (!remote && (state.lifecycle !== 'current' || !page.overridden.has(row.hash))) return;
    let origin;
    if (!remote) for (const intent of readHashIntents.iterate(JSON.stringify([row.hash]))) {
      if (!publishing.has(intent.deviceName) && goals.level(intent) !== state.level) { origin = intent; break; }
    }
    if (!remote && !origin) return;
    for (;;) {
      const copies = copiesFor(page,row.hash);
      const assessment = {...evaluate(state.level,copies,[...(page.references.get(row.hash)||[])]),copies};
      if (assessment.meets) break;
      const options = [...targets.values()].map(target => ({target,needed:row.size+target.overhead,offsite:offsiteGain(assessment,target.copy)}))
        .filter(option => option.offsite != null);
      const choice = options.filter(option => option.needed <= option.target.budget).sort((a,b) =>
        b.offsite-a.offsite || Number(a.target.copy.encrypted)-Number(b.target.copy.encrypted) || a.target.copy.id.localeCompare(b.target.copy.id))[0];
      if (!choice) {
        if (options.length) space.push({folder:remote ? 'Remote only' : origin.rootPath,bytes:Math.min(...options.map(option => option.needed-option.target.budget))});
        break;
      }
      const {target,needed} = choice;
      for (const alias of targets.values()) if (alias === target || (target.copy.failureDomain && alias.copy.failureDomain === target.copy.failureDomain)) alias.budget -= needed;
      target.objects.set(row.hash,row);
    }
  });
  return result();
}

function setRetained(hashes, keep) {
  const active = db.prepare("SELECT 1 FROM objects WHERE hash=? AND state='active'");
  const save = db.prepare(`INSERT INTO object_lifecycle(object_hash,mode,updated_at) VALUES(?,'remote-only',?)
    ON CONFLICT(object_hash) DO UPDATE SET mode=excluded.mode,updated_at=excluded.updated_at`);
  const saveLevel = db.prepare(`INSERT INTO retained_protection(object_hash,level) VALUES(?,?)
    ON CONFLICT(object_hash) DO UPDATE SET level=excluded.level`);
  const remove = db.prepare('DELETE FROM object_lifecycle WHERE object_hash=?');
  const goals = keep ? folderGoals() : null;
  const stamp = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const hash of hashes) {
      if (!keep) { remove.run(hash); continue; }
      if (!active.get(hash)) continue;
      const level = inheritedLevel(hash,goals);
      save.run(hash,stamp);
      saveLevel.run(hash,level);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  bumpCatalog();
  invalidate();
}

async function trashObjects(hashes, ignore) {
  const unique = [...new Set((hashes || []).map(String).filter(validHash))];
  const stamp = now();
  const mark = db.prepare("UPDATE objects SET state='deleted' WHERE hash=?");
  const visible = db.prepare(`SELECT 1 FROM objects WHERE hash=? AND ${catalogVisible()}`);
  const hidePending = db.prepare('UPDATE pending_originals SET trashed=1 WHERE hash=?');
  const save = db.prepare('INSERT INTO protection_trash(object_hash,trashed_at,ignored) VALUES(?,?,?)');
  let count = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const hash of unique) {
      if (!visible.get(hash)) continue;
      mark.run(hash);
      hidePending.run(hash);
      save.run(hash, stamp, Number(Boolean(ignore)));
      db.prepare('DELETE FROM reviewed_hashes WHERE hash=?').run(hash);
      if (ignore) db.prepare('INSERT OR REPLACE INTO ignored_hashes(hash,ignored_at) VALUES(?,?)').run(hash, stamp);
      count++;
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
  invalidate();
  return count;
}

async function purgeObjects(hashes) {
  const unique = [...new Set((hashes || []).map(String).filter(validHash))];
  let count = 0;
  for (const hash of unique) {
    if (!db.prepare('SELECT 1 FROM protection_trash WHERE object_hash=?').get(hash)) continue;
    const drives = db.prepare('SELECT drive_id FROM replicas WHERE object_hash=?').all(hash);
    await removeObject(DATA_DIR, hash);
    await cleanupThumbnail(hash).catch(() => {});
    const stamp = now();
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const drive of drives) db.prepare('INSERT OR REPLACE INTO replica_deletions(object_hash,drive_id,requested_at) VALUES(?,?,?)').run(hash, drive.drive_id, stamp);
      // Permanent managed deletion must not be undone by the still-present
      // working source on the next scan. Never delete that source implicitly.
      db.prepare('INSERT OR REPLACE INTO ignored_hashes(hash,ignored_at) VALUES(?,?)').run(hash, stamp);
      db.prepare('DELETE FROM protection_trash WHERE object_hash=?').run(hash);
      db.prepare('DELETE FROM pending_originals WHERE hash=?').run(hash);
      db.prepare('DELETE FROM object_integrity WHERE hash=?').run(hash);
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

const publishObject = db.prepare(`INSERT INTO objects(hash,size,mime,state,created_at) VALUES(?,?,?,'deleted',?)
  ON CONFLICT(hash) DO UPDATE SET size=excluded.size,mime=excluded.mime,state='deleted'
  WHERE objects.state!='active' AND (objects.state!='deleted' OR objects.size!=excluded.size OR objects.mime!=excluded.mime)`);
const stageOriginal = db.prepare('INSERT OR IGNORE INTO pending_originals(hash) VALUES(?)');
const publishSource = sourceUpsert(db);

async function checkCloudObjects(req, res, publish, verifyStorage) {
  const started = Date.now();
  const body = await readJson(req);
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
  // Routine sync trusts the catalog. Restore and explicit checks still probe disk.
  const rows = db.prepare(`SELECT h.value AS hash${verifyStorage ? ',o.size' : ''},
    (EXISTS(SELECT 1 FROM ignored_hashes WHERE hash=h.value) OR
     EXISTS(SELECT 1 FROM protection_trash WHERE object_hash=h.value) OR
     EXISTS(SELECT 1 FROM source_deletions WHERE object_hash=h.value)) AS suppressed,
    (${originalStored}) AS available, ${catalogVisible('o')} AS published
    ${publish ? ', t.object_hash IS NOT NULL AS previewReady' : ''}
    FROM json_each(?) h LEFT JOIN objects o ON o.hash=h.value
    ${publish ? `LEFT JOIN thumbnails t ON t.object_hash=o.hash AND t.version=${THUMB_VERSION} AND ${catalogVisible('o')}` : ''}
  `).all(JSON.stringify([...new Set([...hashes, ...(records?.keys() || [])])]));
  const ignored = new Set(rows.filter(row => row.suppressed).map(row => row.hash));
  let savedPaths = 0;
  if (publish && sources.some(source => !ignored.has(source.hash))) {
    const timestamp = now();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { hash, published, suppressed } of rows) {
        if (suppressed || published || !records.has(hash)) continue;
        const { size, mime } = records.get(hash);
        publishObject.run(hash, size, mime, timestamp);
        stageOriginal.run(hash);
      }
      for (const source of sources) if (!ignored.has(source.hash)) {
        savedPaths += Number(publishSource.run(source.hash, importId, source.path, source.filename, source.mtime || null, timestamp).changes);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const checked = rows.filter(row => hashes.has(row.hash) && !row.suppressed);
  if (verifyStorage) {
    let at = 0;
    const candidates = checked.filter(row => row.available);
    await Promise.all(Array.from({ length:Math.min(4, candidates.length) }, async () => {
      while (!res.destroyed && at < candidates.length) {
        const row = candidates[at++];
        try {
          const file = await stat(objectPath(DATA_DIR, row.hash));
          row.available = file.isFile() && file.size === row.size;
        } catch (error) {
          if (error.code !== 'ENOENT') throw Object.assign(new Error('Could not check server storage'), { status:503, cause:error });
          row.available = false;
        }
      }
    }));
  }
  if (res.destroyed) return;
  if (Date.now() - started >= 5000) console.warn(`Cloud ${publish ? 'publish' : verifyStorage ? 'storage check' : 'presence'} (${rows.length} hashes): ${Date.now() - started} ms`);
  json(res, 200, { known:checked.filter(row => row.available).map(row => row.hash),
    missing:checked.filter(row => !row.available).map(row => row.hash), ignored:[...ignored],
    unpublished:checked.filter(row => !row.published && !records?.has(row.hash)).map(row => row.hash),
    ...(publish ? { savedPaths, previewReady:rows.filter(row => !row.suppressed && row.previewReady).map(row => row.hash) } : {}) });
}

export async function handleProtectionServer(req, res, url) {
  const publish = url.pathname === '/api/sources/publish';
  const verifyStorage = url.pathname === '/api/objects/check';
  if (req.method === 'POST' && (publish || verifyStorage || url.pathname === '/api/objects/presence')) {
    await checkCloudObjects(req, res, publish, verifyStorage);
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

  if (req.method === 'GET' && url.pathname === '/api/protection/rules') {
    json(res, 200, { rules: db.prepare('SELECT scope_type AS scopeType,scope_id AS scopeId,level,updated_at AS updatedAt FROM protection_rules ORDER BY scope_type,scope_id').all(),
      subfolders:db.prepare('SELECT import_id AS importId,path,level FROM subfolder_protection ORDER BY path').all() });
    return true;
  }

  const importRule = /^\/api\/protection\/rules\/import\/(\d+)$/.exec(url.pathname);
  if (importRule && req.method === 'POST') {
    const importId = Number(importRule[1]);
    if (!db.prepare('SELECT 1 FROM imports WHERE id=?').get(importId)) return void json(res, 404, { error: 'Import not found' });
    const level = String((await readJson(req)).level || 'normal');
    if (!validLevel(level)) return void json(res, 400, { error: 'Invalid protection level' });
    const result = level === 'normal'
      ? db.prepare("DELETE FROM protection_rules WHERE scope_type='import' AND scope_id=?").run(String(importId))
      : db.prepare(`
        INSERT INTO protection_rules(scope_type,scope_id,level,updated_at) VALUES('import',?,?,?)
        ON CONFLICT(scope_type,scope_id) DO UPDATE SET level=excluded.level,updated_at=excluded.updated_at
        WHERE protection_rules.level IS NOT excluded.level
      `).run(String(importId), level, now());
    if (result.changes) invalidate();
    json(res, 200, { ok: true, level });
    return true;
  }

  const subfolderRule = /^\/api\/protection\/rules\/import\/(\d+)\/subfolder$/.exec(url.pathname);
  if (subfolderRule && req.method === 'POST') {
    const importId = Number(subfolderRule[1]);
    if (!db.prepare('SELECT 1 FROM imports WHERE id=?').get(importId)) return void json(res,404,{error:'Source not found'});
    const body = await readJson(req);
    const path = String(body.path || '').trim().replaceAll('\\','/').replace(/\/+$/,'');
    const level = String(body.level || '');
    if (path.length > 4000 || /^[a-z]:/i.test(path) || path.split('/').some(part => !part || part === '.' || part === '..') || !['inherit','normal','important'].includes(level)) {
      return void json(res,400,{error:'Choose a subfolder and backup goal'});
    }
    if (level === 'inherit') db.prepare('DELETE FROM subfolder_protection WHERE import_id=? AND path=?').run(importId,path);
    else {
      const inherited = folderGoals().level({importId,relativePath:path});
      if (rank(level) <= rank(inherited)) return void json(res,400,{error:'Subfolder protection must be stronger than its parent'});
      db.prepare(`INSERT INTO subfolder_protection(import_id,path,level) VALUES(?,?,?)
        ON CONFLICT(import_id,path) DO UPDATE SET level=excluded.level`).run(importId,path,level);
    }
    invalidate();
    bumpCatalog();
    json(res,200,{ok:true});
    return true;
  }

  const keepImport = /^\/api\/protection\/imports\/(\d+)\/keep$/.exec(url.pathname);
  if (keepImport && req.method === 'POST') {
    const importId = Number(keepImport[1]);
    if (!db.prepare('SELECT 1 FROM imports WHERE id=?').get(importId)) return void json(res,404,{error:'Source not found'});
    const rows = db.prepare(`SELECT o.hash FROM objects o WHERE o.state='active'
        AND (EXISTS(SELECT 1 FROM sources WHERE import_id=? AND object_hash=o.hash)
          OR EXISTS(SELECT 1 FROM protection_intents WHERE import_id=? AND object_hash=o.hash))
        AND NOT EXISTS(SELECT 1 FROM protection_intents WHERE import_id<>? AND object_hash=o.hash)
        AND NOT EXISTS(SELECT 1 FROM ignored_hashes WHERE hash=o.hash)
        AND NOT EXISTS(SELECT 1 FROM protection_trash WHERE object_hash=o.hash)
    `).all(importId,importId,importId);
    setRetained(rows.map(row => row.hash),true);
    json(res,200,{ok:true});
    return true;
  }

  const objectLevel = /^\/api\/protection\/objects\/([a-f0-9]{64})\/level$/.exec(url.pathname);
  if (objectLevel && req.method === 'POST') {
    const hash = objectLevel[1];
    if (!db.prepare('SELECT 1 FROM objects WHERE hash=?').get(hash)) return void json(res, 404, { error: 'Object not found' });
    const level = String((await readJson(req)).level || '');
    if (!level || level === 'inherit') db.prepare('DELETE FROM object_protection WHERE object_hash=?').run(hash);
    else {
      if (!validLevel(level)) return void json(res, 400, { error: 'Invalid protection level' });
      db.prepare(`INSERT INTO object_protection(object_hash,level,updated_at) VALUES(?,?,?)
        ON CONFLICT(object_hash) DO UPDATE SET level=excluded.level,updated_at=excluded.updated_at`).run(hash, level, now());
    }
    invalidate();
    const state = protectionState(hash);
    json(res, 200, url.searchParams.has('display') ? protectionView(state) : state);
    return true;
  }

  const objectDetail = /^\/api\/protection\/objects\/([a-f0-9]{64})$/.exec(url.pathname);
  if (objectDetail && req.method === 'GET') {
    const state = protectionState(objectDetail[1], { excludeSourceDevice: String(url.searchParams.get('excludeSourceDevice') || '') });
    if (!state) json(res, 404, { error: 'Object not found' });
    else json(res, 200, url.searchParams.has('display') ? protectionView(state) : state);
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/protection/locations') {
    const locations = db.prepare("SELECT * FROM storage_locations WHERE id!='primary' ORDER BY kind,name").all().map(locationJson);
    json(res, 200, { locations:[primaryLocation(true), ...locations] });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/protection/storage-map') {
    json(res, 200, storageMap(new Set(url.searchParams.getAll('exclude')), url.searchParams));
    return true;
  }

  const locationImpact = /^\/api\/protection\/locations\/([^/]+)\/impact$/.exec(url.pathname);
  if(locationImpact&&req.method==='GET'){
    const id=decodeURIComponent(locationImpact[1]);
    const primary = primaryLocation(), goals = folderGoals(), placements = new Map();
    const revision = protectionRevision;
    let files=0,bytes=0,newlyUnderProtected=0,newlyUnderProtectedBytes=0;
    for (let cursor = '';;) {
      await yieldToRequests(res);
      if (res.destroyed) return true;
      if (revision !== protectionRevision) {
        json(res,409,{error:'Backup records changed; check again'});
        return true;
      }
      const hashes = readActiveHashes.all(cursor).map(row => row.hash);
      if (!hashes.length) break;
      cursor = hashes.at(-1);
      const page = protectionPage(hashes,{primary,goals,placements,display:false,compact:true,details:false});
      for (const {hash,size} of page.objects) {
        const state = page.states.get(hash), copies = page.copiesByHash.get(hash) || [];
        if (state.lifecycle === 'unlinked' || !copies.some(copy => copy.id === id)) continue;
        files++; bytes += size;
        if (state.meets && !evaluate(state.level,copies.filter(copy => copy.id !== id),[...(page.references.get(hash) || [])]).meets) {
          newlyUnderProtected++; newlyUnderProtectedBytes += size;
        }
      }
    }
    json(res,200,{id,files,bytes,newlyUnderProtected,newlyUnderProtectedBytes});
    return true;
  }

  const locationRoute = /^\/api\/protection\/locations\/([^/]+)$/.exec(url.pathname);
  if (locationRoute && req.method === 'POST') {
    json(res, 200, saveLocation(decodeURIComponent(locationRoute[1]), await readJson(req)));
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/protection/browser-originals') {
    const files = db.prepare(`
      SELECT i.device_name AS device,i.root_path AS root,i.import_id AS importId,i.relative_path AS path,i.object_hash AS hash,o.size
      FROM protection_intents i
      JOIN protection_intent_publications p ON p.device_name=i.device_name AND p.complete=1
      JOIN objects o ON o.hash=i.object_hash AND o.state='active'
      WHERE i.import_id>0 AND i.device_name GLOB 'Browser:*'
        AND (i.device_name,i.root_path,i.relative_path) > (?,?,?)
        AND NOT EXISTS(SELECT 1 FROM ignored_hashes WHERE hash=i.object_hash)
        AND NOT EXISTS(SELECT 1 FROM protection_trash WHERE object_hash=i.object_hash)
      ORDER BY i.device_name,i.root_path,i.relative_path LIMIT 513
    `).all(url.searchParams.get('device') || '',url.searchParams.get('root') || '',url.searchParams.get('path') || '');
    const more = files.length > 512;
    if (more) files.pop();
    const last = files.at(-1);
    json(res, 200, { files:files.map(({importId,path,hash,size}) => ({importId,path,hash,size})),
      next:more ? {device:last.device,root:last.root,path:last.path} : null });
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
    const location = db.prepare('SELECT site,reliability FROM storage_locations WHERE id=?').get(`source:${device}`);
    if (currentScan('intents') !== base || currentScan('replicas') !== base || !location ||
        !completeIntents.get(device)?.complete || !completeReplicas.get(device)?.complete) throw coverageConflict();
    if (!entries.length && !removedPaths.length && !addedHashes.length && !removedHashes.length) {
      return void json(res,200,{ scanId:base, unknown:[] });
    }

    // Nothing in a delta changes a stored original. Apply both coverage inventories together.
    const removeIntent = db.prepare('DELETE FROM protection_intents WHERE device_name=? AND root_path=? AND relative_path=?');
    const removeReplica = db.prepare('DELETE FROM source_replicas WHERE device_name=? AND object_hash=?');
    const known = knownSourceHashes(addedHashes);
    const stamp = now();
    let changedIntents = false, changedReplicas = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const entry of entries) if (writeIntent(device, entry, scanId, stamp)) changedIntents = true;
      for (const entry of removedPaths) if (removeIntent.run(device, entry.rootPath, entry.path).changes) changedIntents = true;
      for (const hash of known) {
        saveSourceReplica.run(hash, device, location.site, location.reliability, stamp, scanId);
        changedReplicas = true;
      }
      for (const hash of removedHashes) if (removeReplica.run(device, hash).changes) changedReplicas = true;
      if (changedIntents || changedReplicas) {
        saveCoverageVersion.run(device, 'intents', scanId);
        saveCoverageVersion.run(device, 'replicas', scanId);
      }
      if (changedIntents) bumpCatalog();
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
    const stamp=now();
    let materialChange=false;
    try{
      db.exec('BEGIN IMMEDIATE');
      recordCoverageScan(device, 'intents', scanId, body.begin);
      db.prepare(`INSERT INTO protection_intent_publications(device_name,complete) VALUES(?,?)
        ON CONFLICT(device_name) DO UPDATE SET complete=excluded.complete`).run(device,Number(body.final===true));
      for (const entry of entries) if (writeIntent(device, entry, scanId, stamp)) materialChange = true;
      if(body.final===true){
        const removed=db.prepare('DELETE FROM protection_intents WHERE lower(device_name)=lower(?) AND scan_id<>?').run(device,scanId);
        if(Number(removed?.changes)||0)materialChange=true;
      }
      db.exec('COMMIT');
    }catch(error){
      try{db.exec('ROLLBACK');}catch{}
      throw error;
    }
    if(materialChange)bumpCatalog();
    invalidateSourcePublication(device, 'intents', body.final === true);
    if (body.final === true && device.startsWith('Browser:')) res.setHeader('x-mochimono-browser-intents', 'complete');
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
    const site = String(body.site || device).trim().slice(0, 120) || device;
    const reliability = ['low','normal','high'].includes(body.reliability) ? body.reliability : 'normal';
    const location={ name:device,kind:'source',deviceName:device,site,reliability,remote:false,encrypted:false,machine:body.machine,failureDomain:body.failureDomain,place:body.place };
    const hashes = sourceHashes(body.hashes);
    const known = knownSourceHashes(hashes);
    const verifiedAt = now();
    try {
      db.exec('BEGIN IMMEDIATE');
      recordCoverageScan(device, 'replicas', scanId, body.begin);
      db.prepare(`INSERT INTO source_inventory_state(device_name,complete) VALUES(?,0)
        ON CONFLICT(device_name) DO UPDATE SET complete=0`).run(device);
      for (const hash of hashes) if (known.has(hash)) saveSourceReplica.run(hash, device, site, reliability, verifiedAt, scanId);
      if (body.final === true) {
        db.prepare('DELETE FROM source_replicas WHERE lower(device_name)=lower(?) AND scan_id<>?').run(device, scanId);
        saveLocation(`source:${device}`,location);
        db.prepare('UPDATE source_inventory_state SET complete=1 WHERE device_name=?').run(device);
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
    const remove = db.prepare('DELETE FROM source_replicas WHERE lower(device_name)=lower(?) AND object_hash=?');
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const hash of hashes) remove.run(device, hash);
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
    const {id,destinations} = await readJson(req);
    if (typeof id !== 'string' || id.length > 64 || !Array.isArray(destinations) || destinations.length > 100 || destinations.some(item => !item?.id)) {
      json(res, 400, {error:'Request ID and up to 100 backup destinations required'});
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
      work.value = await planProtection(destinations,work);
      work.revision = protectionRevision;
    })().catch(error => { work.error = error; }).finally(() => {
      planPending = false;
      setTimeout(() => { if (backupPlan === work) backupPlan = null; }, 30_000).unref();
    });
    json(res,202,{pending:true},{'retry-after':'5'});
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/protection/trash') {
    const body = await readJson(req, 2 * 1024 * 1024);
    if (!Array.isArray(body.hashes) || body.hashes.length > 5000) return void json(res, 400, { error: 'hashes must be an array of at most 5000 hashes' });
    json(res, 200, { ok: true, count: await trashObjects(body.hashes, body.ignore === true) });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/protection/trash') {
    const ignoredOnly = url.searchParams.get('ignored') === '1';
    const rows = db.prepare(`
      SELECT t.object_hash AS hash,t.trashed_at AS trashedAt,t.ignored,o.size,o.mime,
             COALESCE((SELECT MIN(filename) FROM sources s WHERE s.object_hash=o.hash),o.hash) AS filename
      FROM protection_trash t JOIN objects o ON o.hash=t.object_hash
      ${ignoredOnly ? 'WHERE t.ignored = 1' : ''}
      ORDER BY t.trashed_at DESC ${ignoredOnly ? '' : 'LIMIT 1000'}
    `).all().map(row => ({ ...row, ignored: Boolean(row.ignored) }));
    json(res, 200, { files: rows });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/protection/restore') {
    const hashes = [...new Set(((await readJson(req, 2 * 1024 * 1024)).hashes || []).map(String).filter(validHash))];
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const hash of hashes) {
        if (!db.prepare('SELECT 1 FROM protection_trash WHERE object_hash=?').get(hash)) continue;
        // Restoring the catalog cannot make an original that was never uploaded available.
        if (!db.prepare('UPDATE pending_originals SET trashed=0 WHERE hash=?').run(hash).changes) {
          db.prepare("UPDATE objects SET state='active' WHERE hash=?").run(hash);
        }
        db.prepare('DELETE FROM protection_trash WHERE object_hash=?').run(hash);
        db.prepare('DELETE FROM ignored_hashes WHERE hash=?').run(hash);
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
      SELECT sd.object_hash AS hash,sd.requested_at AS requestedAt
      FROM source_deletions sd JOIN objects o ON o.hash=sd.object_hash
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
        db.prepare('DELETE FROM source_deletions WHERE lower(device_name)=lower(?) AND object_hash=?').run(device, hash);
        db.prepare('DELETE FROM source_replicas WHERE lower(device_name)=lower(?) AND object_hash=?').run(device, hash);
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
      SELECT rd.object_hash AS hash,rd.requested_at AS requestedAt
      FROM replica_deletions rd JOIN objects o ON o.hash=rd.object_hash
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
        db.prepare('DELETE FROM replicas WHERE drive_id=? AND object_hash=?').run(id, hash);
        db.prepare('DELETE FROM replica_deletions WHERE drive_id=? AND object_hash=?').run(id, hash);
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
