import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants as zlib, createGzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { db, json } from './lib/server-context.js';
import { catalogVisible, originalStored as stored } from './lib/db.js';
import { THUMB_VERSION } from './thumbnail-server.js';
import { protectionCatalogStates } from './protection-server.js';
import { validHash } from './lib/store.js';
import { openHostedChanges } from './lib/hosted-changes.js';
import { openHostedTimeline } from './lib/hosted-timeline.js';
import './compression-server.js';
import { fileCollections } from './collections-server.js';
import { fileTags } from './tags-server.js';
import { fileRendition } from './rendition-remote-server.js';
import { sourceTimeline } from './web/local-date.js';
import { buildSearchText, fileKind, isVisualMedia, queryTerms } from './web/search-query.js';
import { packOutline } from './web/hosted-outline.js';

const OUTLINE_SAMPLE = 64;
const OUTLINE_SLICE = 192;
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
const filename = "COALESCE((SELECT MIN(filename) FROM sources WHERE object_hash=o.hash), o.hash)";
const path = "COALESCE((SELECT MIN(original_path) FROM sources WHERE object_hash=o.hash), '')";
const root = `(SELECT CASE WHEN MIN(COALESCE(ir.root_path,''))=MAX(COALESCE(ir.root_path,'')) THEN MIN(ir.root_path) END
  FROM sources s LEFT JOIN import_roots ir ON ir.import_id=s.import_id WHERE s.object_hash=o.hash)`;
const mtime = '(SELECT MIN(mtime) FROM sources WHERE object_hash=o.hash)';
const sourceFields = `(SELECT json_array(MIN(s.filename), MIN(s.original_path),
  CASE WHEN MIN(COALESCE(ir.root_path,''))=MAX(COALESCE(ir.root_path,'')) THEN MIN(ir.root_path) END, MIN(s.mtime))
  FROM sources s LEFT JOIN import_roots ir ON ir.import_id=s.import_id WHERE s.object_hash=o.hash)`;
const date = row => sourceTimeline({ ...row, createdAt:null });

const sources = db.prepare('SELECT MIN(id) AS id, source_name AS sourceName FROM imports GROUP BY source_name ORDER BY source_name COLLATE NOCASE, source_name');
const origin = db.prepare('SELECT source_name AS name FROM imports WHERE id=?');
const visible = `${catalogVisible()} AND (state='active' OR EXISTS(SELECT 1 FROM sources WHERE object_hash=objects.hash))`;
const visibleFile = db.prepare(`SELECT 1 FROM objects WHERE hash=? AND ${visible}`);
const fileFields = `o.hash, o.size, o.mime, o.created_at AS createdAt, o.created_at AS addedAt,
  ${filename} AS filename, ${path} AS originalPath, ${root} AS rootPath, ${mtime} AS mtime,
  mm.captured_at AS capturedAt, mm.source AS embeddedSource`;
const metadataJoin = 'LEFT JOIN media_metadata mm ON mm.object_hash=o.hash';
const replicas = '(SELECT COUNT(*) FROM replicas WHERE object_hash=o.hash)';
const sensitiveField = "EXISTS(SELECT 1 FROM tag_members tm JOIN tags t ON t.id=tm.tag_id WHERE tm.object_hash=o.hash AND t.name='sensitive')";
const dateRows = db.prepare(`SELECT o.hash, o.mime, ${sourceFields} AS source,
  mm.captured_at AS capturedAt, mm.source AS embeddedSource, ${sensitiveField} AS sensitive
  FROM json_each(?) j CROSS JOIN objects o ON o.hash=j.value ${metadataJoin}
  WHERE ${catalogVisible('o')} AND (o.state='active' OR EXISTS(SELECT 1 FROM sources WHERE object_hash=o.hash))`);
const recycleBin = /(?:^|[\\/])\$recycle\.bin(?:[\\/]|$)/i;
const cards = db.prepare(`SELECT o.hash, o.size, o.mime, o.created_at AS createdAt, o.created_at AS addedAt,
  ${sourceFields} AS source, mm.captured_at AS capturedAt, mm.source AS embeddedSource,
  COALESCE(NULLIF(mm.width,0), th.width, 0) AS width, COALESCE(NULLIF(mm.height,0), th.height, 0) AS height,
  th.created_at AS previewRevision, th.duration, rd.rendition_hash AS compactHash,
  ${stored} AS serverStored, ${replicas} AS backupCount,
  EXISTS(SELECT 1 FROM reviewed_hashes WHERE hash=o.hash) AS reviewed,
  ${sensitiveField} AS sensitive
  FROM json_each(?) j CROSS JOIN objects o ON o.hash=j.value ${metadataJoin}
  LEFT JOIN thumbnails th ON th.object_hash=o.hash AND th.version=${THUMB_VERSION}
  LEFT JOIN renditions rd ON rd.original_hash=o.hash
  WHERE ${catalogVisible('o')} AND (o.state='active' OR EXISTS(SELECT 1 FROM sources WHERE object_hash=o.hash))`);

function cardRows(hashes, includeRoot = false) {
  const rows = new Map(cards.all(JSON.stringify(hashes)).map(({ source, embeddedSource, ...file }) => {
    const [filename, originalPath, rootPath, mtime] = JSON.parse(source);
    file.filename = filename ?? file.hash;
    file.originalPath = originalPath ?? '';
    return [file.hash, { ...file, ...(includeRoot ? { rootPath } : {}), ...date({ ...file, rootPath, mtime, embeddedSource }),
      serverStored:Boolean(file.serverStored), previewReady:Boolean(file.previewRevision) }];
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

function matchesProtection(file, state, filter) {
  const { lifecycle, protectionState, protectionLevel, protected: meets } = state || {};
  if (filter === 'managed') return lifecycle === 'current';
  if (filter === 'not-backed-up') return lifecycle === 'unlinked' && !file.serverStored && !file.backupCount;
  if (filter === 'protected') return protectionLevel !== 'disposable' && lifecycle !== 'unlinked' && (protectionState === 'protected' || meets === true);
  if (filter === 'needs-backup') return lifecycle !== 'unlinked' && (['needs-backup','pending','preparing'].includes(protectionState) || (lifecycle === 'remote-only' && meets === false));
  return lifecycle === filter;
}

function invalid(message) { return Object.assign(new Error(message), { status:400 }); }

const hostedEnabled = Boolean(process.env.MOCHIMONO_LIBRARY_ID);
const mirrorPage = 320;
let journal;
const snapshot = db.prepare(`SELECT hash FROM objects WHERE ${visible} AND hash>? ORDER BY hash LIMIT ${mirrorPage + 1}`);
const mirrorSources = db.prepare(`SELECT MIN(id) AS id, source_name AS sourceName, group_concat(id) AS ids
  FROM imports GROUP BY source_name ORDER BY source_name COLLATE NOCASE, source_name`);
const mirrorFields = db.prepare(`SELECT j.value AS hash,
  (SELECT group_concat(DISTINCT s.filename || ' ' || s.original_path || ' ' || COALESCE(r.root_path,''))
    FROM sources s LEFT JOIN import_roots r ON r.import_id=s.import_id WHERE s.object_hash=j.value) AS searchText,
  (SELECT json_group_array(DISTINCT json_array(i.source_name,s.original_path)) FROM sources s JOIN imports i ON i.id=s.import_id
    WHERE s.object_hash=j.value) AS paths,
  (SELECT json_group_array(tag_id) FROM tag_members WHERE object_hash=j.value) AS tags,
  (SELECT json_group_array(collection_id) FROM collection_members WHERE object_hash=j.value) AS groups
  FROM json_each(?) j`);
function hostedJournal() {
  if (journal) return journal;
  db.exec('BEGIN IMMEDIATE');
  let epoch;
  try {
    epoch = `${openHostedChanges()}:${THUMB_VERSION}`;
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

let timeline;
function hostedTimeline() {
  return timeline ||= openHostedTimeline(hostedJournal(), hashes => {
    if (!hashes.length) return [];
    const files = [];
    for (const {source, ...row} of dateRows.all(JSON.stringify(hashes))) {
      const [name, originalPath, rootPath, mtime] = JSON.parse(source);
      if (recycleBin.test(`${rootPath || ''}/${originalPath || ''}`)) continue;
      const file = { ...row, filename:name || row.hash, originalPath, rootPath, mtime };
      files.push({ ...file, ...date(file) });
    }
    return files;
  }, hashes => cardRows(hashes, true).filter(file => !recycleBin.test(`${file.rootPath || ''}/${file.originalPath}`))));
}

export function warmHostedTimeline() {
  if (!hostedEnabled) return;
  try { hostedTimeline().warm(); }
  catch (error) { console.warn('Hosted timeline unavailable:', error); }
}

function mirrorCards(hashes) {
  if (!hashes.length) return [];
  const files = cardRows(hashes, true);
  const fields = new Map(mirrorFields.all(JSON.stringify(files.map(file => file.hash))).map(row => [row.hash, row]));
  return files.map(file => {
    const { searchText, paths, tags, groups } = fields.get(file.hash);
    return { ...file, searchText, paths:JSON.parse(paths), tags:JSON.parse(tags), groups:JSON.parse(groups) };
  });
}

function mirror(req, res, params) {
  const { epoch:mirrorEpoch, head:changeHead, floor:changeFloor, changes } = hostedJournal();
  const epoch = params.get('epoch');
  const head = changeHead.get()?.seq || 0;
  const since = Number(params.get('since'));
  const after = params.get('after');
  if (epoch && (epoch !== mirrorEpoch || !Number.isSafeInteger(since) || since > head || since < (changeFloor.get()?.seq || 1) - 1)) {
    return json(res, 200, { reset:true });
  }
  if (!epoch || after) {
    if (after && !validHash(after)) throw invalid('Invalid snapshot cursor');
    const rows = snapshot.all(after || '');
    const more = rows.length > mirrorPage;
    if (more) rows.pop();
    return mirrorJson(req, res, { epoch:mirrorEpoch, seq:epoch ? since : head, after:more ? rows.at(-1).hash : null,
      files:mirrorCards(rows.map(row => row.hash)) });
  }
  const rows = changes.all(since);
  const more = rows.length > mirrorPage;
  if (more) rows.pop();
  const hashes = new Set(rows.map(row => row.hash));
  const sourcesChanged = hashes.delete('');
  const files = mirrorCards([...hashes]);
  for (const file of files) hashes.delete(file.hash);
  return mirrorJson(req, res, { epoch:mirrorEpoch, seq:rows.at(-1)?.seq ?? since, after:null, ready:!more, files, deleted:[...hashes],
    ...(sourcesChanged || (!more && params.has('sources')) ? { imports:mirrorSources.all() } : {}) });
}

async function browse(req, res, params) {
  const started = Date.now();
  const type = params.get('type');
  const protection = params.get('protection');
  const where = params.get('where');
  const query = (params.get('q') || '').trim();
  if (query.length > 1000) throw invalid('Search is too long');
  const scope = [], args = [];
  for (const [name, table, column] of [['collection','collection_members','collection_id'], ['tag','tag_members','tag_id']]) {
    if (params.get(name)) {
      scope.push(`EXISTS(SELECT 1 FROM ${table} WHERE ${column}=? AND object_hash=o.hash)`);
      args.push(Number(params.get(name)) || 0);
    }
  }
  const folder = params.get('folder');
  const folderPath = params.get('path');
  const originId = params.get('origin');
  const originName = originId && origin.get(Number(originId) || 0)?.name;
  if (originId && originName == null) scope.push('0');
  for (const [source, relative] of [[folder, folderPath], [originName, '']]) {
    if (!source) continue;
    scope.push(`EXISTS(SELECT 1 FROM sources s JOIN imports i ON i.id=s.import_id
      WHERE s.object_hash=o.hash AND i.source_name=? ${relative ? 'AND s.original_path>=? AND s.original_path<?' : ''})`);
    args.push(source, ...(relative ? [`${relative}/`, `${relative}0`] : []));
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
  const orderKey = sort === 'size-desc' ? 'size' : sort === 'date-added' ? 'created_at' : null;
  let startCursor;
  if (params.has('cursor')) {
    try { startCursor = JSON.parse(params.get('cursor')); }
    catch { throw invalid('Invalid browse cursor'); }
    if (!validHash(startCursor?.hash) || (orderKey === 'size' && !Number.isSafeInteger(startCursor.key)) ||
        (orderKey === 'created_at' && (typeof startCursor.key !== 'string' || startCursor.key.length > 64))) {
      throw invalid('Invalid browse cursor');
    }
  }
  const recentSample = !startCursor && sort === 'date-desc' && db.prepare(`SELECT hash FROM objects INDEXED BY objects_browse_recent
    WHERE ${visible} ORDER BY created_at DESC, hash LIMIT ?`);
  const orderIndex = orderKey === 'size' ? 'objects_browse_size' : 'objects_browse_recent';
  const ordered = `SELECT hash, ${orderKey} AS key FROM objects INDEXED BY ${orderIndex} WHERE ${visible}`;
  const first = orderKey && db.prepare(`${ordered} ORDER BY ${orderKey} DESC, hash LIMIT ?`);
  const tied = orderKey && db.prepare(`${ordered} AND ${orderKey}=? AND hash>? ORDER BY hash LIMIT ?`);
  const older = orderKey && db.prepare(`${ordered} AND ${orderKey}<? ORDER BY ${orderKey} DESC, hash LIMIT ?`);
  const outlineFields = `o.hash, o.mime, o.size, o.created_at AS createdAt,
    ${sourceFields} AS source,
    COALESCE(NULLIF(mm.width,0), th.width, 0) AS width, COALESCE(NULLIF(mm.height,0), th.height, 0) AS height,
    th.created_at AS previewRevision, rd.rendition_hash AS compactHash,
    ${stored} AS serverStored, ${replicas} AS backupCount,
    mm.captured_at AS capturedAt, mm.source AS embeddedSource`;
  const outlineJoins = `${metadataJoin}
    LEFT JOIN thumbnails th ON th.object_hash=o.hash AND th.version=${THUMB_VERSION}
    LEFT JOIN renditions rd ON rd.original_hash=o.hash`;
  const outlineScope = `${catalogVisible('o')} AND (o.state='active' OR EXISTS(SELECT 1 FROM sources WHERE object_hash=o.hash))
    ${scope.map(sql => `AND ${sql}`).join(' ')}`;
  const outline = orderKey || recentSample ? db.prepare(`SELECT ${outlineFields}
    FROM json_each(?) j CROSS JOIN objects o ON o.hash=j.value ${outlineJoins} WHERE ${outlineScope}`) : null;
  const hashOutline = !orderKey && db.prepare(`SELECT ${outlineFields} FROM objects o ${outlineJoins}
    WHERE o.hash>? AND o.hash<=? AND ${outlineScope} ORDER BY o.hash`);
  const names = query ? sources.all() : [];
  const terms = queryTerms(query, names.map(row => ({ value:row.id, textContent:row.sourceName })));
  const sourceNames = new Map(names.map(row => [row.id, row.sourceName]));
  const searchFields = terms.length ? db.prepare(`SELECT ${fileFields}, ${replicas} AS backupCount,
    (SELECT group_concat(DISTINCT s.filename || ' ' || s.original_path || ' ' || COALESCE(r.root_path,''))
      FROM sources s LEFT JOIN import_roots r ON r.import_id=s.import_id WHERE s.object_hash=o.hash) AS searchText,
    (SELECT group_concat(DISTINCT (SELECT MIN(id) FROM imports WHERE source_name=i.source_name))
      FROM sources s JOIN imports i ON i.id=s.import_id WHERE s.object_hash=o.hash) AS importIds
    FROM objects o ${metadataJoin} WHERE o.hash=?`) : null;
  function outlineRows(rows) {
    const matches = [];
    for (const { source, ...row } of rows) {
      const [name, originalPath, rootPath, mtime] = JSON.parse(source);
      const file = { ...row, filename:name || row.hash, originalPath:originalPath || '' };
      if (recycleBin.test(`${rootPath || ''}/${file.originalPath}`) || !matchesType(file, type)) continue;
      file.fileDate = date({ ...file, rootPath, mtime }).fileDate;
      if (searchFields) {
        const fields = searchFields.get(file.hash);
        const text = ` ${buildSearchText({ ...fields, ...date(fields), importIds:String(fields.importIds || '').split(',').filter(Boolean) }, sourceNames)} `;
        if (!terms.every(term => text.includes(term.startsWith('__sourceid__') ? ` ${term} ` : term))) continue;
      }
      matches.push(file);
    }
    const states = protection ? new Map(protectionCatalogStates(matches.map(file => file.hash)).map(state => [state.hash, state])) : null;
    const packed = [];
    for (const file of matches) {
      const state = states?.get(file.hash);
      if (!protection || matchesProtection(file, state, protection)) packed.push(packOutline(state ? { ...file, ...state } : file));
    }
    return packed;
  }

  async function* batches() {
    let cursor = startCursor, firstPaint = !cursor, batch = [], sentAt = Date.now();
    // Capture dates require source metadata. Show a bounded recent sample while
    // the hash scan assembles the complete, correctly sorted view.
    if (recentSample && !res.destroyed) {
      const hashes = recentSample.all(OUTLINE_SAMPLE).map(row => row.hash);
      const rows = outlineRows(outline.all(JSON.stringify(hashes), ...args));
      if (rows.length) {
        yield JSON.stringify({rows}) + '\n';
        firstPaint = false;
        sentAt = Date.now();
      }
      await yieldToRequests();
    }
    while (!res.destroyed) {
      const after = cursor?.hash || '';
      const limit = !cursor && firstPaint ? OUTLINE_SAMPLE : OUTLINE_SLICE;
      const keys = orderKey ? (cursor ? tied.all(cursor.key, after, limit) : first.all(limit)) : candidates.all(after, limit);
      if (orderKey && cursor && keys.length < limit) keys.push(...older.all(cursor.key, limit - keys.length));
      if (!keys.length) break;
      cursor = keys.at(-1);
      const rows = orderKey ? outline.all(JSON.stringify(keys.map(row => row.hash)), ...args) : hashOutline.all(after, cursor.hash, ...args);
      batch.push(...outlineRows(rows));
      if (keys.length < limit) break;
      // Report scan progress even when a selective filter matches nothing.
      if ((firstPaint && batch.length) || batch.length >= OUTLINE_BATCH || Date.now() - sentAt >= 1000) {
        yield JSON.stringify({rows:batch, cursor}) + '\n';
        if (batch.length) firstPaint = false;
        batch = [];
        sentAt = Date.now();
      }
      // This is a foreground request too. Yield between slices, without waiting
      // for thumbnail transfers or long-running original downloads to finish.
      await yieldToRequests();
    }
    if (!res.destroyed) yield JSON.stringify({rows:batch, done:true}) + '\n';
  }
  const compressed = acceptsGzip(req);
  res.writeHead(200, {
    'content-type':'application/x-ndjson', 'cache-control':'no-store', 'x-accel-buffering':'no',
    'server-timing':`outline_prepare;dur=${Date.now() - started}`,
    ...(compressed ? { 'content-encoding':'gzip' } : {})
  });
  res.flushHeaders();
  await yieldToRequests();
  if (res.destroyed) return;
  const stream = Readable.from(batches());
  if (compressed) await pipeline(stream, createGzip({ level:1, flush:zlib.Z_SYNC_FLUSH }), res);
  else await pipeline(stream, res);
}

export async function handleBrowse(req, res, url) {
  if (req.method !== 'GET') return false;
  const { pathname, searchParams } = url;
  if (pathname === '/api/browse') await browse(req, res, searchParams);
  else if (pathname === '/api/browse/mirror' && hostedEnabled) await mirror(req, res, searchParams);
  else if (pathname === '/api/browse/timeline' && hostedEnabled) hostedTimeline().serve(res, searchParams);
  else if (pathname === '/api/browse/sources') json(res, 200, { imports:sources.all() });
  else if (pathname === '/api/browse/folders') {
    const folder = searchParams.get('folder') || '';
    const path = searchParams.get('path') || '';
    const prefix = path ? `${path}/` : '';
    const folders = db.prepare(`WITH paths AS (
      SELECT substr(s.original_path, length(?) + 1) AS rest
      FROM sources s JOIN objects o ON o.hash=s.object_hash AND ${catalogVisible('o')}
      WHERE s.import_id IN (SELECT id FROM imports WHERE source_name=?) ${path ? 'AND s.original_path>=? AND s.original_path<?' : ''}
    ) SELECT DISTINCT substr(rest,1,instr(rest,'/')-1) AS name FROM paths WHERE instr(rest,'/')>1
    ORDER BY name COLLATE NOCASE, name`).all(prefix, folder, ...(path ? [prefix, `${path}0`] : []));
    json(res, 200, { folders });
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
