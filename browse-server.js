import { createHash } from 'node:crypto';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { db, json, catalogVersion } from './lib/server-context.js';
import { THUMB_VERSION } from './thumbnail-server.js';
import { protectionCatalogStates } from './protection-server.js';
import { validHash } from './lib/store.js';
import { openHostedChanges } from './lib/hosted-changes.js';
import './compression-server.js';
import { sourceTimeline } from './web/local-date.js';
import { buildSearchText, fileKind, isVisualMedia, queryTerms } from './web/search-query.js';

const PAGE = 160;
const filename = "COALESCE((SELECT MIN(filename) FROM sources WHERE object_hash=o.hash), o.hash)";
const path = "COALESCE((SELECT MIN(original_path) FROM sources WHERE object_hash=o.hash), '')";
const root = `(SELECT CASE WHEN MIN(COALESCE(ir.root_path,''))=MAX(COALESCE(ir.root_path,'')) THEN MIN(ir.root_path) END
  FROM sources s LEFT JOIN import_roots ir ON ir.import_id=s.import_id WHERE s.object_hash=o.hash)`;
const mtime = '(SELECT MIN(mtime) FROM sources WHERE object_hash=o.hash)';
const date = row => sourceTimeline(row);
const rankDate = (originalPath, filename, rootPath, mtime, createdAt, capturedAt, embeddedSource) =>
  Date.parse(date({ originalPath, filename, rootPath, mtime, createdAt, capturedAt, embeddedSource }).fileDate) || 0;
db.function('browse_capture_date', rankDate);
const capture = `browse_capture_date(${path}, ${filename}, ${root}, ${mtime}, o.created_at,
  (SELECT captured_at FROM media_metadata WHERE object_hash=o.hash), (SELECT source FROM media_metadata WHERE object_hash=o.hash))`;

const sources = db.prepare('SELECT MIN(id) AS id, source_name AS sourceName FROM imports GROUP BY source_name ORDER BY source_name COLLATE NOCASE, source_name');
const origin = db.prepare('SELECT source_name AS name FROM imports WHERE id=?');
const fileFields = `o.hash, o.size, o.mime, o.created_at AS createdAt, o.created_at AS addedAt,
  ${filename} AS filename, ${path} AS originalPath, ${root} AS rootPath, ${mtime} AS mtime,
  mm.captured_at AS capturedAt, mm.source AS embeddedSource`;
const metadataJoin = 'LEFT JOIN media_metadata mm ON mm.object_hash=o.hash';
const stored = "NOT EXISTS(SELECT 1 FROM object_integrity WHERE hash=o.hash AND status!='healthy')";
const replicas = '(SELECT COUNT(*) FROM replicas WHERE object_hash=o.hash)';
const cards = db.prepare(`SELECT ${fileFields},
  COALESCE(NULLIF(mm.width,0), th.width, 0) AS width, COALESCE(NULLIF(mm.height,0), th.height, 0) AS height,
  th.created_at AS previewRevision, th.duration, rd.rendition_hash AS compactHash,
  ${stored} AS serverStored, ${replicas} AS backupCount,
  EXISTS(SELECT 1 FROM reviewed_hashes WHERE hash=o.hash) AS reviewed,
  EXISTS(SELECT 1 FROM tag_members tm JOIN tags t ON t.id=tm.tag_id WHERE tm.object_hash=o.hash AND t.name='sensitive') AS sensitive
  FROM json_each(?) j CROSS JOIN objects o ON o.hash=j.value ${metadataJoin}
  LEFT JOIN thumbnails th ON th.object_hash=o.hash AND th.version=${THUMB_VERSION}
  LEFT JOIN renditions rd ON rd.original_hash=o.hash WHERE o.state='active'`);

function cardRows(hashes, states = new Map(), includeRoot = false) {
  const rows = new Map(cards.all(JSON.stringify(hashes)).map(row => {
    const { mtime, embeddedSource, rootPath, ...file } = row;
    return [row.hash, { ...file, ...(includeRoot ? { rootPath } : {}), ...date(row), serverStored:Boolean(row.serverStored), previewReady:Boolean(row.previewRevision), ...states.get(row.hash) }];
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
const snapshot = db.prepare(`SELECT hash FROM objects WHERE state='active' AND hash>? ORDER BY hash LIMIT ${mirrorPage + 1}`);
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

function mirrorCards(hashes) {
  if (!hashes.length) return [];
  const files = cardRows(hashes, undefined, true);
  const fields = new Map(mirrorFields.all(JSON.stringify(files.map(file => file.hash))).map(row => [row.hash, row]));
  return files.map(file => {
    const { searchText, paths, tags, groups } = fields.get(file.hash);
    return { ...file, searchText, paths:JSON.parse(paths), tags:JSON.parse(tags), groups:JSON.parse(groups) };
  });
}

function mirror(res, params) {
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
    return json(res, 200, { epoch:mirrorEpoch, seq:epoch ? since : head, after:more ? rows.at(-1).hash : null,
      files:mirrorCards(rows.map(row => row.hash)) });
  }
  const rows = changes.all(since);
  const more = rows.length > mirrorPage;
  if (more) rows.pop();
  const hashes = new Set(rows.map(row => row.hash));
  const sourcesChanged = hashes.delete('');
  const files = mirrorCards([...hashes]);
  for (const file of files) hashes.delete(file.hash);
  json(res, 200, { epoch:mirrorEpoch, seq:rows.at(-1)?.seq ?? since, after:null, ready:!more, files, deleted:[...hashes],
    ...(sourcesChanged || (!more && params.has('sources')) ? { imports:mirrorSources.all() } : {}) });
}

async function browse(req, res, params) {
  const started = Date.now();
  const version = catalogVersion();
  const sort = params.get('sort');
  const type = params.get('type');
  const protection = params.get('protection');
  const where = params.get('where');
  const query = (params.get('q') || '').trim();
  if (query.length > 1000) throw invalid('Search is too long');
  const cursor = params.get('after');
  const descending = sort !== 'name-asc';
  const numeric = sort === 'size-desc' || sort === 'date-captured';
  const key = sort === 'size-desc' ? 'o.size' : sort === 'name-asc' ? `lower(${filename})` : sort === 'date-captured' ? capture : 'o.created_at';
  // Cursor order is a total order, independent of page size or the number of matches.
  const signature = createHash('sha256').update(new URLSearchParams([...params].filter(([name]) => name !== 'after')).toString()).digest('base64url');
  let after;
  if (cursor) {
    try { after = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch { throw invalid('Invalid browse cursor'); }
    if (!Array.isArray(after) || after[2] !== signature || !validHash(after[1]) ||
        (numeric ? !Number.isFinite(after[0]) : typeof after[0] !== 'string')) throw invalid('Invalid browse cursor');
  }
  const etag = !after && !protection && !params.get('collection')
    ? `"${createHash('sha256').update(`browse-v1\n${version}\n${signature}`).digest('base64url')}"` : null;
  const headers = etag ? { etag, 'cache-control':'private, no-cache' } : { 'cache-control':'no-store' };
  if (etag && req.headers['if-none-match'] === etag) {
    return res.writeHead(304, { ...headers, 'server-timing':`catalog_revision;dur=${Date.now() - started}` }).end();
  }

  const scope = [], args = [];
  for (const [name, table, column] of [['collection','collection_members','collection_id'], ['tag','tag_members','tag_id']]) {
    if (params.get(name)) {
      scope.push(`o.hash IN (SELECT object_hash FROM ${table} WHERE ${column}=?)`);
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
    scope.push(`o.hash IN (SELECT s.object_hash FROM sources s
      WHERE s.import_id IN (SELECT id FROM imports WHERE source_name=?) ${relative ? 'AND s.original_path>=? AND s.original_path<?' : ''})`);
    args.push(source, ...(relative ? [`${relative}/`, `${relative}0`] : []));
  }
  const eligible = [];
  if (params.get('sensitive') !== 'show') eligible.push("NOT EXISTS(SELECT 1 FROM tag_members tm JOIN tags t ON t.id=tm.tag_id WHERE tm.object_hash=o.hash AND t.name='sensitive')");
  if (where === 'server') eligible.push(stored);
  if (where === 'backup' || where === 'unbacked') eligible.push(`${where === 'unbacked' ? 'NOT ' : ''}EXISTS(SELECT 1 FROM replicas WHERE object_hash=o.hash)`);
  const direction = descending ? 'DESC' : 'ASC';
  const seek = descending ? '<' : '>';
  const derivedSort = sort === 'name-asc' || sort === 'date-captured';
  const statement = cursor => db.prepare(`WITH candidates AS MATERIALIZED (
    SELECT o.hash, o.mime, ${key} AS sortKey FROM objects o WHERE o.state='active'
    ${scope.map(sql => `AND ${sql}`).join(' ')}
    ${cursor ? `AND ${key} ${descending ? '<=' : '>='} ? AND (${key} ${seek} ? OR o.hash>?)` : ''}
    ORDER BY sortKey ${direction}, o.hash LIMIT ${PAGE + 1}
  ) SELECT o.*, (${eligible.join(' AND ') || '1'}) AS inScope FROM candidates o ORDER BY sortKey ${direction}, hash`);
  const first = after ? null : statement(false);
  const next = statement(true);
  const names = query ? sources.all() : [];
  const terms = queryTerms(query, names.map(row => ({ value:row.id, textContent:row.sourceName })));
  const sourceNames = new Map(names.map(row => [row.id, row.sourceName]));
  const searchFields = terms.length ? db.prepare(`SELECT ${fileFields}, ${replicas} AS backupCount,
    (SELECT group_concat(DISTINCT s.filename || ' ' || s.original_path || ' ' || COALESCE(r.root_path,''))
      FROM sources s LEFT JOIN import_roots r ON r.import_id=s.import_id WHERE s.object_hash=o.hash) AS searchText,
    (SELECT group_concat(DISTINCT (SELECT MIN(id) FROM imports WHERE source_name=i.source_name))
      FROM sources s JOIN imports i ON i.id=s.import_id WHERE s.object_hash=o.hash) AS importIds
    FROM objects o ${metadataJoin} WHERE o.hash=?`) : null;
  const typeFields = db.prepare(`SELECT ${filename} AS filename, ${path} AS originalPath, ${root} AS rootPath FROM objects o WHERE o.hash=?`);
  const integrity = protection === 'not-backed-up' ? db.prepare(`SELECT ${stored} AS serverStored, ${replicas} AS backupCount FROM objects o WHERE o.hash=?`) : null;
  const hashes = [], states = new Map();
  let more = false;
  for (let batch = 0; ; batch++) {
    const rows = after ? next.all(...args, after[0], after[0], after[1]) : first.all(...args);
    more = rows.length > PAGE;
    if (more) rows.pop();
    const matches = rows.filter(row => {
      if (!row.inScope) return false;
      const fields = typeFields.get(row.hash);
      if (/(?:^|[\\/])\$recycle\.bin(?:[\\/]|$)/i.test(`${fields.rootPath || ''}/${fields.originalPath}`)) return false;
      if (!matchesType({ ...fields, mime:row.mime }, type)) return false;
      if (!searchFields) return true;
      const file = searchFields.get(row.hash);
      const text = buildSearchText({ ...file, ...date(file), importIds:String(file.importIds || '').split(',').filter(Boolean) }, sourceNames);
      return terms.every(term => term.startsWith('__sourceid__') ? text.split(' ').includes(term) : text.includes(term));
    });
    const byHash = protection ? new Map(protectionCatalogStates(matches.map(row => row.hash)).map(state => [state.hash, state])) : null;
    const eligible = new Set(matches.map(row => row.hash));
    for (const [index, row] of rows.entries()) {
      after = [row.sortKey, row.hash, signature];
      if (!eligible.has(row.hash)) continue;
      const state = byHash?.get(row.hash);
      if (protection && !matchesProtection(integrity?.get(row.hash) || {}, state, protection)) continue;
      hashes.push(row.hash);
      if (state) states.set(row.hash, state);
      if (hashes.length === PAGE) {
        more ||= index + 1 < rows.length;
        break;
      }
    }
    // Derived sorts already scan their scope. Do not repeat that scan within
    // one request, even when this slice has few matches.
    // Substring search may need the full scope; yield between slices. Keep
    // ordinary pages (and live copy evaluation) bounded even in sparse views.
    if (!more || hashes.length === PAGE || derivedSort || (batch >= 3 && (!terms.length || protection))) break;
    await yieldToRequests();
    if (res.destroyed) return;
  }
  const files = cardRows(hashes, states);
  json(res, 200, { files, nextAfter:more ? Buffer.from(JSON.stringify(after)).toString('base64url') : null }, {
    ...headers, 'server-timing':`browse;dur=${Date.now() - started}`
  });
}

export async function handleBrowse(req, res, url) {
  if (req.method !== 'GET') return false;
  const { pathname, searchParams } = url;
  if (pathname === '/api/browse') await browse(req, res, searchParams);
  else if (pathname === '/api/browse/mirror' && hostedEnabled) mirror(res, searchParams);
  else if (pathname === '/api/browse/sources') json(res, 200, { imports:sources.all() });
  else if (pathname === '/api/browse/folders') {
    const folder = searchParams.get('folder') || '';
    const path = searchParams.get('path') || '';
    const prefix = path ? `${path}/` : '';
    const folders = db.prepare(`WITH paths AS (
      SELECT substr(s.original_path, length(?) + 1) AS rest
      FROM sources s JOIN objects o ON o.hash=s.object_hash AND o.state='active'
      WHERE s.import_id IN (SELECT id FROM imports WHERE source_name=?) ${path ? 'AND s.original_path>=? AND s.original_path<?' : ''}
    ) SELECT DISTINCT substr(rest,1,instr(rest,'/')-1) AS name FROM paths WHERE instr(rest,'/')>1
    ORDER BY name COLLATE NOCASE, name`).all(prefix, folder, ...(path ? [prefix, `${path}0`] : []));
    json(res, 200, { folders });
  } else if (pathname.startsWith('/api/browse/file/')) {
    const hash = pathname.slice('/api/browse/file/'.length);
    const file = validHash(hash) && cardRows([hash])[0];
    json(res, file ? 200 : 404, file || { error:'File not found' });
  } else return false;
  return true;
}
