import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants as zlib, createGzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { db, json, yieldToBrowse } from './lib/server-context.js';
import { catalogVisible, originalStored as stored } from './lib/db.js';
import { THUMB_VERSION } from './thumbnail-server.js';
import { backedUp, backupLifecycle } from './protection-server.js';
import { validHash } from './lib/store.js';
import { openHostedChanges } from './lib/hosted-changes.js';
import { openHostedTimeline } from './lib/hosted-timeline.js';
import './compression-server.js';
import { fileCollections } from './collections-server.js';
import { fileTags } from './tags-server.js';
import { fileRendition } from './rendition-remote-server.js';
import { sourceTimeline } from './web/local-date.js';
import { buildSearchText, fileKind, isVisualMedia, normalizeText, queryTerms } from './web/search-query.js';
import { compareText, packOutline, sqliteLower } from './web/hosted-outline.js';
import { catalogRows, io } from './lib/server-io.js';

const OUTLINE_SLICE = 64;
const OUTLINE_BATCH = 768;
const gzipBuffer = promisify(gzip);
const acceptsGzip = req => /(?:^|,)\s*gzip\s*(?:,|$)/i.test(req.headers['accept-encoding'] || '');

async function mirrorJson(req, res, data) {
  const headers = { vary:'Accept-Encoding' };
  if (!data.files?.length || !acceptsGzip(req)) return json(res, 200, data, headers);
  const body = await gzipBuffer(JSON.stringify(data), { level:1 });
  if (res.destroyed) return;
  res.writeHead(200, { ...headers, 'content-type':'application/json; charset=utf-8',
    'content-encoding':'gzip', 'content-length':body.length, 'cache-control':'no-store' });
  res.end(body);
}
const sourceFields = `(SELECT json_array(MIN(s.filename), MIN(s.original_path),
  CASE WHEN MIN(COALESCE(ir.root_path,''))=MAX(COALESCE(ir.root_path,'')) THEN MIN(ir.root_path) END, MIN(s.mtime))
  FROM sources s LEFT JOIN import_roots ir ON ir.import_id=s.import_id WHERE s.object_hash=o.hash)`;
const date = row => sourceTimeline({ ...row, createdAt:null });

const sources = db.prepare('SELECT MIN(id) AS id, source_name AS sourceName FROM imports GROUP BY source_name ORDER BY source_name COLLATE NOCASE, source_name');
const origin = db.prepare('SELECT source_name AS name FROM imports WHERE id=?');
const importsForSource = db.prepare('SELECT id FROM imports WHERE source_name=? ORDER BY id');
const sourcePaths = db.prepare(`SELECT object_hash AS hash, original_path AS path FROM sources
  WHERE import_id=? AND original_path>? AND original_path<? ORDER BY original_path LIMIT ?`);

const allSourcePaths = db.prepare(`SELECT object_hash AS hash, original_path AS path FROM sources
  WHERE import_id=? AND original_path>? ORDER BY original_path LIMIT ?`);
const visible = `${catalogVisible()} AND (state='active' OR EXISTS(SELECT 1 FROM sources WHERE object_hash=objects.hash))`;
const visibleFile = db.prepare(`SELECT 1 FROM objects WHERE hash=? AND ${visible}`);
const visiblePaths = db.prepare(`SELECT o.hash FROM json_each(?) j CROSS JOIN objects o ON o.hash=j.value
  WHERE ${catalogVisible('o')}`);
const remainingFolderPaths = db.prepare(`SELECT object_hash AS hash, original_path AS path FROM sources
  WHERE import_id=? AND original_path>=? AND original_path<? ORDER BY original_path LIMIT ?`);
const remainingSourcePaths = db.prepare(`SELECT object_hash AS hash, original_path AS path FROM sources
  WHERE import_id=? AND original_path>=? ORDER BY original_path LIMIT ?`);

async function* pathPages(res, source, relative, cursor) {
  const prefix = relative ? `${relative}/` : '';
  const range = relative ? [`${relative}0`] : [];
  const seek = relative ? remainingFolderPaths : remainingSourcePaths;
  const next = relative ? sourcePaths : allSourcePaths;
  for (const { id } of await catalogRows(importsForSource, [source], 'grid')) {
    if (id < (cursor?.importId ?? 0)) continue;
    let inclusive = id !== cursor?.importId;
    let after = inclusive ? prefix : cursor.path;
    while (!res.destroyed) {
      const keys = await catalogRows(inclusive ? seek : next, [id, after, ...range, OUTLINE_SLICE], 'grid');
      if (!keys.length || res.destroyed) break;
      yield { keys, cursor:{ ...keys.at(-1), importId:id } };
      if (keys.length < OUTLINE_SLICE) break;
      after = keys.at(-1).path;
      inclusive = false;
    }
    if (res.destroyed) return;
    await yieldToRequests();
  }
}

async function browseFolders(res, source, path) {
  const prefix = path ? `${path}/` : '';
  const range = path ? [`${path}0`] : [];
  const seek = path ? remainingFolderPaths : remainingSourcePaths;
  const next = path ? sourcePaths : allSourcePaths;
  const names = new Set();
  const child = relative => {
    const end = relative.indexOf('/', prefix.length);
    return end > prefix.length ? relative.slice(prefix.length, end) : '';
  };
  for (const { id } of await catalogRows(importsForSource, [source], 'grid')) {
    let after = prefix, inclusive = true;
    while (!res.destroyed) {
      const keys = await catalogRows(inclusive ? seek : next, [id, after, ...range, OUTLINE_SLICE], 'grid');
      if (!keys.length || res.destroyed) break;
      const candidates = keys.flatMap(({ hash, path }) => {
        const name = child(path);
        return name && !names.has(name) ? [{ hash, name }] : [];
      });
      if (candidates.length) {
        const rows = await catalogRows(visiblePaths, [JSON.stringify(candidates.map(row => row.hash))], 'grid');
        const visible = new Set(rows.map(row => row.hash));
        for (const { hash, name } of candidates) if (visible.has(hash)) names.add(name);
      }
      if (keys.length < OUTLINE_SLICE) break;
      const last = keys.at(-1).path;
      const name = child(last);
      // Once a child is known to be visible, skip the rest of its subtree.
      inclusive = names.has(name);
      after = inclusive ? `${prefix}${name}0` : last;
      await yieldToRequests();
    }
    if (res.destroyed) return;
    await yieldToRequests();
  }
  if (!res.destroyed) json(res, 200, { folders:[...names].sort((a, b) =>
    compareText(sqliteLower(a), sqliteLower(b)) || compareText(a, b)).map(name => ({ name })) });
}
const metadataJoin = 'LEFT JOIN media_metadata mm ON mm.object_hash=o.hash';
const replicas = '(SELECT COUNT(*) FROM replicas WHERE object_hash=o.hash)';
const sensitiveField = "EXISTS(SELECT 1 FROM tag_members tm JOIN tags t ON t.id=tm.tag_id WHERE tm.object_hash=o.hash AND t.name='sensitive')";
const recycleBin = /(?:^|[\\/])\$recycle\.bin(?:[\\/]|$)/i;
const cards = db.prepare(`SELECT o.hash, o.size, o.mime, o.created_at AS createdAt, o.created_at AS addedAt,
  ${sourceFields} AS source, mm.captured_at AS capturedAt, mm.source AS embeddedSource,
  COALESCE(NULLIF(mm.width,0), th.width, 0) AS width, COALESCE(NULLIF(mm.height,0), th.height, 0) AS height,
  th.created_at AS previewRevision, th.duration, rd.rendition_hash AS compactHash,
  ${stored} AS serverStored, ${replicas} AS backupCount, ${backedUp} AS protected,
  EXISTS(SELECT 1 FROM reviewed_hashes WHERE hash=o.hash) AS reviewed,
  ${sensitiveField} AS sensitive
  FROM json_each(?) j CROSS JOIN objects o ON o.hash=j.value ${metadataJoin}
  LEFT JOIN thumbnails th ON th.object_hash=o.hash AND th.version=${THUMB_VERSION}
  LEFT JOIN renditions rd ON rd.original_hash=o.hash
  WHERE ${catalogVisible('o')} AND (o.state='active' OR EXISTS(SELECT 1 FROM sources WHERE object_hash=o.hash))`);

function cardRows(hashes, includeRoot = false) {
  return formatCards(hashes, includeRoot, cards.all(JSON.stringify(hashes)));
}

function formatCards(hashes, includeRoot, records) {
  const rows = new Map(records.map(({ source, embeddedSource, ...file }) => {
    const [filename, originalPath, rootPath, mtime] = JSON.parse(source);
    file.filename = filename ?? file.hash;
    file.originalPath = originalPath ?? '';
    return [file.hash, { ...file, ...(includeRoot ? { rootPath } : {}), ...date({ ...file, rootPath, mtime, embeddedSource }),
      serverStored:Boolean(file.serverStored), protected:Boolean(file.protected), previewReady:Boolean(file.previewRevision) }];
  }));
  return hashes.map(hash => rows.get(hash)).filter(Boolean);
}

function matchesType(file, type) {
  const kind = fileKind(file);
  if (type === 'media') return isVisualMedia(kind);
  if (type === 'not-media') return !isVisualMedia(kind);
  if (type === 'application') return kind === 'application' || kind === 'text';
  if (type === 'other') return !['image','video','audio','application','text'].includes(kind);
  return !type || kind === type;
}

function invalid(message) { return Object.assign(new Error(message), { status:400 }); }

const hostedEnabled = Boolean(process.env.MOCHIMONO_LIBRARY_ID);
const mirrorPage = 320;
// A cold random lookup can take hundreds of ms. Bound the synchronous
// work (including visibility checks), not just the response size.
const mirrorSlice = 4;
const mirrorBudgetMs = 750;
let journal;
const snapshot = db.prepare(`SELECT hash FROM objects WHERE ${visible} AND hash>? ORDER BY hash LIMIT ${mirrorSlice + 1}`);
const mirrorSources = db.prepare(`SELECT MIN(id) AS id, source_name AS sourceName, group_concat(id) AS ids
  FROM imports GROUP BY source_name ORDER BY source_name COLLATE NOCASE, source_name`);
const mirrorFields = db.prepare(`SELECT j.value AS hash,
  (SELECT json_array(group_concat(DISTINCT s.filename || ' ' || s.original_path || ' ' || COALESCE(r.root_path,'')),
    json_group_array(DISTINCT json_array(i.source_name,s.original_path)))
    FROM sources s JOIN imports i ON i.id=s.import_id LEFT JOIN import_roots r ON r.import_id=s.import_id
    WHERE s.object_hash=j.value) AS source,
  (SELECT json_group_array(tag_id) FROM tag_members WHERE object_hash=j.value) AS tags,
  (SELECT json_group_array(collection_id) FROM collection_members WHERE object_hash=j.value) AS groups
  FROM json_each(?) j`);
function hostedJournal() {
  if (journal) return journal;
  db.exec('BEGIN IMMEDIATE');
  let epoch;
  try {
    epoch = `${openHostedChanges()}:${THUMB_VERSION}:backup`;
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
  return journal = {
    epoch,
    head:db.prepare("SELECT seq FROM sqlite_sequence WHERE name='hosted_changes'"),
    floor:db.prepare('SELECT seq FROM hosted_changes ORDER BY seq LIMIT 1'),
    changes:db.prepare(`SELECT seq, hash FROM hosted_changes WHERE seq>? ORDER BY seq LIMIT ${mirrorPage + 1}`)
  };
}

const searchFields = db.prepare(`SELECT j.value AS hash,
  (SELECT json_array(group_concat(DISTINCT s.filename || ' ' || s.original_path || ' ' || COALESCE(r.root_path,'')),
    json_group_array(DISTINCT i.source_name))
    FROM sources s JOIN imports i ON i.id=s.import_id LEFT JOIN import_roots r ON r.import_id=s.import_id
    WHERE s.object_hash=j.value) AS source
  FROM json_each(?) j`);
const sourceKey = name => `n:${encodeURIComponent(name)}`;

async function addSearchText(files, lane = 'grid') {
  if (!files.length) return files;
  const rows = await catalogRows(searchFields, [JSON.stringify(files.map(file => file.hash))], lane);
  const fields = new Map(rows.map(row => [row.hash, JSON.parse(row.source)]));
  return files.map(file => {
    const [searchText, names] = fields.get(file.hash);
    return { ...file, searchText:` ${buildSearchText({ ...file, searchText })} ${names.map(name =>
      `${normalizeText(name)} __sourceid__${sourceKey(name)}`).join(' ')} ` };
  });
}

async function hostedCards(hashes, lane) {
  if (!hashes.length) return [];
  const rows = await catalogRows(cards, [JSON.stringify(hashes)], lane);
  return formatCards(hashes, true, rows).filter(file => !recycleBin.test(`${file.rootPath || ''}/${file.originalPath}`));
}

let timeline;
function hostedTimeline() {
  return timeline ||= openHostedTimeline(hostedJournal(), async hashes =>
    addSearchText(await hostedCards(hashes, 'index'), 'index'), scheduleGridCache);
}

export function warmHostedTimeline() {
  if (!hostedEnabled) return;
  try { hostedTimeline().warm(1500); }
  catch (error) { console.warn('Hosted timeline unavailable:', error); }
}

async function mirrorCards(hashes) {
  if (!hashes.length) return [];
  return addMirrorFields(await hostedTimeline().cards({ hashes }) ?? await hostedCards(hashes, 'mirror'));
}

async function addMirrorFields(files) {
  if (!files.length) return [];
  const rows = await catalogRows(mirrorFields, [JSON.stringify(files.map(file => file.hash))], 'mirror');
  const fields = new Map(rows.map(row => [row.hash, row]));
  return files.map(file => {
    const { source, tags, groups } = fields.get(file.hash);
    const [searchText, paths] = JSON.parse(source);
    return { ...file, searchText, paths, tags:JSON.parse(tags), groups:JSON.parse(groups) };
  });
}

async function mirror(req, res, params) {
  const { epoch:mirrorEpoch, head:changeHead, floor:changeFloor, changes } = hostedJournal();
  const epoch = params.get('epoch');
  const head = changeHead.get()?.seq || 0;
  const since = Number(params.get('since'));
  const after = params.get('after');
  if (epoch && (epoch !== mirrorEpoch || !Number.isSafeInteger(since) || since > head || since < (changeFloor.get()?.seq || 1) - 1)) {
    return json(res, 200, { reset:true });
  }
  const deadline = performance.now() + mirrorBudgetMs;
  const files = [];
  if (!epoch || after) {
    if (after && !validHash(after)) throw invalid('Invalid snapshot cursor');
    // Keep the initial journal watermark across yields. Concurrent changes
    // (including inserts behind the cursor) are replayed after the snapshot.
    let cursor = after || '';
    for (let scanned = 0; scanned < mirrorPage; scanned += mirrorSlice) {
      await yieldToBrowse(res);
      if (res.destroyed) return;
      const projected = await hostedTimeline().cards({ after:cursor, limit:mirrorSlice });
      if (res.destroyed) return;
      if (projected) {
        // Don't fetch an extra random card just for lookahead. An exact
        // multiple ends with an empty seek, possibly on the next page.
        files.push(...await addMirrorFields(projected));
        cursor = projected.length === mirrorSlice ? projected.at(-1).hash : null;
      } else {
        const rows = await catalogRows(snapshot, [cursor], 'mirror');
        if (res.destroyed) return;
        const more = rows.length > mirrorSlice;
        if (more) rows.pop();
        files.push(...await mirrorCards(rows.map(row => row.hash)));
        cursor = more ? rows.at(-1).hash : null;
      }
      if (!cursor || performance.now() >= deadline) break;
    }
    return mirrorJson(req, res, { epoch:mirrorEpoch, seq:epoch ? since : head, after:cursor, files });
  }
  const rows = changes.all(since);
  const seen = new Set(), deleted = new Set();
  let consumed = 0;
  while (consumed < Math.min(rows.length, mirrorPage)) {
    await yieldToBrowse(res);
    if (res.destroyed) return;
    const hashes = [];
    for (const { hash } of rows.slice(consumed, consumed + mirrorSlice)) {
      consumed++;
      if (hash && !seen.has(hash)) { hashes.push(hash); deleted.add(hash); }
      seen.add(hash);
    }
    for (const file of await mirrorCards(hashes)) { files.push(file); deleted.delete(file.hash); }
    if (performance.now() >= deadline) break;
  }
  const more = consumed < rows.length;
  const sourcesChanged = seen.has('');
  return mirrorJson(req, res, { epoch:mirrorEpoch, seq:rows[consumed - 1]?.seq ?? since, after:null, ready:!more, files, deleted:[...deleted],
    ...(sourcesChanged || (!more && params.has('sources')) ? { imports:await catalogRows(mirrorSources, [], 'mirror') } : {}) });
}

const fastGzip = () => createGzip({ level:1, flush:zlib.Z_SYNC_FLUSH });
async function streamOutline(req, res, batches, started, ordered = false, cache = null) {
  const compressed = acceptsGzip(req);
  res.writeHead(200, {
    'content-type':'application/x-ndjson', 'cache-control':'no-store', 'x-accel-buffering':'no',
    'server-timing':`${ordered ? 'indexed_outline' : 'outline_prepare'};dur=${Date.now() - started}`,
    ...(ordered ? { 'x-mochimono-outline-ordered':'1' } : {}),
    ...(compressed ? { 'content-encoding':'gzip', vary:'Accept-Encoding' } : {})
  });
  res.flushHeaders();
  await yieldToRequests();
  if (res.destroyed) return;
  const stream = Readable.from(batches());
  if (compressed && cache) await pipeline(stream, fastGzip(), cache.capture, res);
  else if (compressed) await pipeline(stream, fastGzip(), res);
  else await pipeline(stream, res);
}

async function* indexedBatches(id, background) {
  for (;;) {
    if (background) {
      await yieldToBrowse();
      if (!background.current()) throw Object.assign(new Error('Grid changed'), { code:'GRID_CHANGED' });
    }
    const { batch, done } = await io('grid', 'next', id);
    yield `{"rows":[${batch.join(',')}]${done ? ',"done":true' : ''}}\n`;
    if (done) return;
  }
}

let gridTimer;
function scheduleGridCache() {
  clearTimeout(gridTimer);
  gridTimer = setTimeout(() => precomputeGrid().catch(error => {
    if (error.code !== 'GRID_CHANGED') console.warn('Grid warmup:', error.message);
  }), 15_000);
  gridTimer.unref();
}

export async function precomputeGrid() {
  const params = new URLSearchParams({ sort:'date-desc', type:'media', sensitive:'hide' });
  const indexed = await hostedTimeline().read(params, []);
  if (!indexed || indexed.cache.busy()) return;
  const hit = await indexed.cache.lookup();
  if (hit) return hit.file.close();
  const id = await indexed.open();
  if (!id) return;
  try {
    await pipeline(Readable.from(indexedBatches(id, indexed)), fastGzip(), indexed.cache.capture,
      async chunks => { for await (const _ of chunks) { /* cache only */ } });
  } finally { await io('grid', 'close', id); }
}

async function browseIndexed(req, res, params, terms, started) {
  const indexed = await hostedTimeline().read(params, terms);
  if (!indexed) return false;
  const ordered = params.get('sort') === 'date-desc';
  const hit = indexed.cache && acceptsGzip(req) && await indexed.cache.lookup();
  if (hit) {
    try {
      if (res.destroyed) return true;
      res.writeHead(200, { 'content-type':'application/x-ndjson', 'cache-control':'no-store',
        'content-length':hit.size, 'content-encoding':'gzip', vary:'Accept-Encoding',
        'server-timing':`grid_cache;dur=${Date.now() - started}`,
        ...(ordered ? { 'x-mochimono-outline-ordered':'1' } : {}) });
      await pipeline(hit.file.createReadStream({ start:hit.start }), res);
      return true;
    } finally { await hit.file.close(); }
  }
  const id = await indexed.open();
  if (!id) return false;
  try {
    await streamOutline(req, res, () => indexedBatches(id), started, ordered, indexed.cache);
    return true;
  } finally { await io('grid', 'close', id); }
}

async function browse(req, res, params) {
  const started = Date.now();
  const type = params.get('type');
  const protection = params.get('protection');
  const where = params.get('where');
  const query = (params.get('q') || '').trim();
  if (query.length > 1000) throw invalid('Search is too long');
  const terms = queryTerms(query, /source:/i.test(query) ? sources.all().map(row => ({ value:sourceKey(row.sourceName), textContent:row.sourceName })) : [])
    .map(term => term.startsWith('__sourceid__') ? ` ${term} ` : term);
  if (hostedEnabled && !params.has('cursor') && await browseIndexed(req, res, params, terms, started)) return;
  const scope = [], args = [];
  let seed;
  for (const [name, table, column] of [['collection','collection_members','collection_id'], ['tag','tag_members','tag_id']]) {
    if (params.get(name)) {
      scope.push(`EXISTS(SELECT 1 FROM ${table} WHERE ${column}=? AND object_hash=o.hash)`);
      const id = Number(params.get(name)) || 0;
      args.push(id);
      seed ??= { sql:`SELECT object_hash AS hash FROM ${table} WHERE ${column}=? AND object_hash>? ORDER BY object_hash LIMIT ?`, args:[id] };
    }
  }
  const folder = params.get('folder');
  const folderPath = params.get('path');
  const originId = params.get('origin');
  const originName = originId && origin.get(Number(originId) || 0)?.name;
  if (originId && originName == null) {
    await streamOutline(req, res, async function* () { yield '{"rows":[],"done":true}\n'; }, started);
    return;
  }
  for (const [source, relative] of [[folder, folderPath], [originName, '']]) {
    if (!source) continue;
    scope.push(`EXISTS(SELECT 1 FROM sources s JOIN imports i ON i.id=s.import_id
      WHERE s.object_hash=o.hash AND i.source_name=? ${relative ? 'AND s.original_path>=? AND s.original_path<?' : ''})`);
    const range = relative ? [`${relative}/`, `${relative}0`] : [];
    args.push(source, ...range);
    if (relative || !seed) seed = { source, relative };
  }
  if (params.get('sensitive') !== 'show') scope.push("NOT EXISTS(SELECT 1 FROM tag_members tm JOIN tags t ON t.id=tm.tag_id WHERE tm.object_hash=o.hash AND t.name='sensitive')");
  // Known non-media MIME families cannot match. Application files still need their filename checked.
  if (type === 'media') scope.push("(o.mime GLOB 'image*' OR o.mime GLOB 'video*' OR o.mime GLOB 'application*' OR o.mime IS NULL OR o.mime GLOB '/*' OR o.mime='')");
  if (where === 'server') scope.push(stored);
  if (where === 'backup' || where === 'unbacked') scope.push(`${where === 'unbacked' ? 'NOT ' : ''}EXISTS(SELECT 1 FROM replicas WHERE object_hash=o.hash)`);
  // Seek by immutable hash in short slices. In particular, don't repeatedly
  // scan and sort the library for Name or Capture date.
  const candidates = db.prepare('SELECT hash FROM objects WHERE hash>? ORDER BY hash LIMIT ?');
  const sort = params.get('sort');
  const orderKey = seed ? null : sort === 'size-desc' ? 'size' : sort === 'date-added' ? 'created_at' : null;
  let startCursor;
  if (params.has('cursor')) {
    try { startCursor = JSON.parse(params.get('cursor')); }
    catch { throw invalid('Invalid browse cursor'); }
    if (!validHash(startCursor?.hash) || (orderKey === 'size' && !Number.isSafeInteger(startCursor.key)) ||
        (orderKey === 'created_at' && (typeof startCursor.key !== 'string' || startCursor.key.length > 64)) ||
        (seed?.source && (!Number.isSafeInteger(startCursor.importId) || typeof startCursor.path !== 'string'))) {
      throw invalid('Invalid browse cursor');
    }
  }
  const scoped = seed?.sql && db.prepare(seed.sql);
  const orderIndex = orderKey === 'size' ? 'objects_browse_size' : 'objects_browse_recent';
  const ordered = `SELECT hash, ${orderKey} AS key FROM objects INDEXED BY ${orderIndex} WHERE ${visible}`;
  const first = orderKey && db.prepare(`${ordered} ORDER BY ${orderKey} DESC, hash LIMIT ?`);
  const tied = orderKey && db.prepare(`${ordered} AND ${orderKey}=? AND hash>? ORDER BY hash LIMIT ?`);
  const older = orderKey && db.prepare(`${ordered} AND ${orderKey}<? ORDER BY ${orderKey} DESC, hash LIMIT ?`);
  const outlineFields = `o.hash, o.mime, o.size, o.created_at AS createdAt,
    ${sourceFields} AS source,
    COALESCE(NULLIF(mm.width,0), th.width, 0) AS width, COALESCE(NULLIF(mm.height,0), th.height, 0) AS height,
    th.created_at AS previewRevision, rd.rendition_hash AS compactHash,
    ${stored} AS serverStored, ${replicas} AS backupCount, ${backedUp} AS protected,
    ${protection ? `${backupLifecycle} AS lifecycle,` : ''}
    mm.captured_at AS capturedAt, mm.source AS embeddedSource`;
  const outlineJoins = `${metadataJoin}
    LEFT JOIN thumbnails th ON th.object_hash=o.hash AND th.version=${THUMB_VERSION}
    LEFT JOIN renditions rd ON rd.original_hash=o.hash`;
  if (protection === 'protected') scope.push(backedUp);
  if (protection === 'not-backed-up') scope.push(`NOT ${backedUp}`);
  if (protection === 'managed') scope.push(`${backupLifecycle}='current'`);
  if (protection === 'needs-backup') scope.push(`NOT ${backedUp} AND ${backupLifecycle}!='unlinked'`);
  if (protection === 'remote-only' || protection === 'unlinked') scope.push(`${backupLifecycle}='${protection}'`);
  const outlineScope = `${catalogVisible('o')} AND (o.state='active' OR EXISTS(SELECT 1 FROM sources WHERE object_hash=o.hash))
    ${scope.map(sql => `AND ${sql}`).join(' ')}`;
  const outline = orderKey || seed ? db.prepare(`SELECT ${outlineFields}
    FROM json_each(?) j CROSS JOIN objects o ON o.hash=j.value ${outlineJoins} WHERE ${outlineScope}`) : null;
  const hashOutline = !orderKey && !seed && db.prepare(`SELECT ${outlineFields} FROM objects o ${outlineJoins}
    WHERE o.hash>? AND o.hash<=? AND ${outlineScope} ORDER BY o.hash`);
  async function outlineRows(rows) {
    const matches = [];
    for (const { source, ...row } of rows) {
      const [name, originalPath, rootPath, mtime] = JSON.parse(source);
      const file = { ...row, filename:name || row.hash, originalPath:originalPath || '' };
      if (recycleBin.test(`${rootPath || ''}/${file.originalPath}`) || !matchesType(file, type)) continue;
      file.fileDate = date({ ...file, rootPath, mtime }).fileDate;
      matches.push(file);
    }
    const filtered = terms.length ? (await addSearchText(matches)).filter(file => terms.every(term => file.searchText.includes(term))) : matches;
    return filtered.map(packOutline);
  }

  async function* batches() {
    const query = (statement, ...params) => catalogRows(statement, params, 'grid');
    let cursor = startCursor, batch = [], sentAt = Date.now();
    const paths = seed?.source && pathPages(res, seed.source, seed.relative, cursor);
    while (!res.destroyed) {
      const after = cursor?.hash || '';
      const limit = OUTLINE_SLICE;
      const page = paths && (await paths.next()).value;
      if (paths && !page) break;
      const keys = page ? page.keys : scoped ? await query(scoped, ...seed.args, after, limit)
        : orderKey ? await (cursor ? query(tied, cursor.key, after, limit) : query(first, limit)) : await query(candidates, after, limit);
      if (orderKey && cursor && keys.length < limit) keys.push(...await query(older, cursor.key, limit - keys.length));
      if (!keys.length) break;
      cursor = page?.cursor ?? keys.at(-1);
      const rows = outline ? await query(outline, JSON.stringify([...new Set(keys.map(row => row.hash))]), ...args) : await query(hashOutline, after, cursor.hash, ...args);
      batch.push(...await outlineRows(rows));
      if (!paths && keys.length < limit) break;
      // Report scan progress even when a selective filter matches nothing.
      if (batch.length >= OUTLINE_BATCH || Date.now() - sentAt >= 1000) {
        yield JSON.stringify({rows:batch, cursor}) + '\n';
        batch = [];
        sentAt = Date.now();
      }
      // This is a foreground request too. Yield between slices, without waiting
      // for thumbnail transfers or long-running original downloads to finish.
      await yieldToRequests();
    }
    if (!res.destroyed) yield JSON.stringify({rows:batch, done:true}) + '\n';
  }
  await streamOutline(req, res, batches, started);
}

export async function handleBrowse(req, res, url) {
  if (req.method !== 'GET') return false;
  const { pathname, searchParams } = url;
  if (pathname === '/api/browse') await browse(req, res, searchParams);
  else if (pathname === '/api/browse/mirror' && hostedEnabled) await mirror(req, res, searchParams);
  else if (pathname === '/api/browse/sources') json(res, 200, { imports:sources.all() });
  else if (pathname === '/api/browse/folders') {
    await browseFolders(res, searchParams.get('folder') || '', searchParams.get('path') || '');
  } else if (pathname.startsWith('/api/browse/file/')) {
    const hash = pathname.slice('/api/browse/file/'.length);
    if (searchParams.has('viewer')) {
      if (!validHash(hash) || !visibleFile.get(hash)) json(res, 404, { error:'File not found' });
      else json(res, 200, { collections:fileCollections(hash), tags:fileTags(hash), rendition:fileRendition(hash) });
      return true;
    }
    const file = validHash(hash) && cardRows([hash])[0];
    json(res, file ? 200 : 404, file || { error:'File not found' });
  } else return false;
  return true;
}
