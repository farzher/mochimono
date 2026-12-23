import { initializeSchema, openFormatted } from './sqlite-format.js';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DATA_DIR, db, thumbnailReadsBusy, yieldToBrowse } from './server-context.js';
import { unpackOutline } from '../web/hosted-outline.js';
import { catalogFlushBusy, catalogRows, io } from './server-io.js';
import { outlineCache } from './hosted-cache.js';

const pageSize = 64;
const typeKinds = {
  media:['image','video'], 'not-media':['audio','application','text','other'],
  image:['image'], video:['video'], audio:['audio'], application:['application','text'], other:['other']
};
export function openHostedTimeline(journal, readCards, onReady) {
  const path = join(DATA_DIR, 'browse-index.sqlite');
  const outline = openFormatted(path, 202);
  outline.exec(`
    -- Keep typical cards inline in the timeline B-tree (about 2 KiB per
    -- record before overflow). Page size must be set before enabling WAL.
    PRAGMA page_size=8192;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
  `);
  initializeSchema(outline, 202, `
    CREATE TABLE IF NOT EXISTS outline_state (
      id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL, seq INTEGER NOT NULL, cursor TEXT
    );
    CREATE TABLE IF NOT EXISTS outline_cards (
      ms INTEGER NOT NULL, hash BLOB NOT NULL UNIQUE CHECK(length(hash)=32), kind TEXT NOT NULL, sensitive INTEGER NOT NULL, row TEXT NOT NULL,
      search_text TEXT NOT NULL,
      PRIMARY KEY(ms DESC, hash)
    ) WITHOUT ROWID;
  `);
  const stateSql = 'SELECT epoch,seq,cursor FROM outline_state';
  const state = outline.prepare(stateSql);
  const snapshot = db.prepare('SELECT hash FROM objects WHERE digest>unhex(?) ORDER BY digest LIMIT ?');
  const changes = db.prepare('SELECT seq,lower(hex(digest)) AS hash FROM hosted_changes WHERE seq>? ORDER BY seq LIMIT ?');
  const head = () => journal.head.get()?.seq ?? 0;
  const readHashes = outline.prepare(`SELECT card.row,card.sensitive,card.kind FROM json_each(?) hashes
    CROSS JOIN outline_cards card ON card.hash=unhex(hashes.value)`);

  // Snapshot rows already passed catalog visibility and recycle-bin checks.
  // Walk the unique hash index directly, in the same transaction as the
  // generation check. A lagging projection must use the catalog instead.
  const mirrorSnapshot = outline.prepare('SELECT row,sensitive FROM outline_cards WHERE hash>unhex(?) ORDER BY hash LIMIT ?');
  async function cards({ hashes, after, limit }) {
    const current = state.get();
    if (current?.epoch !== journal.epoch || current.cursor !== null || current.seq !== head()) return null;
    const query = hashes ? readHashes : mirrorSnapshot;
    const args = hashes ? [JSON.stringify(hashes)] : [after, limit];
    const rows = await io('mirror', 'cards', query.sourceSQL, args, journal.epoch, current.seq);
    return rows?.map(({ row, sensitive }) => ({ ...unpackOutline(JSON.parse(row)), sensitive })) ?? null;
  }
  let work, queued, updating;

  async function update(hashes, seq, cursor) {
    const files = hashes ? await readCards(hashes) : [];
    await io('index', 'update', hashes, files, journal.epoch, seq, cursor);
  }

  function catchUp(current, limit, latest = null) {
    if (updating) return updating;
    const rows = changes.all(current.seq, limit);
    // Superseded events leave holes. Bound foreground work by live rows.
    if (latest !== null && rows.at(-1)?.seq !== latest) return;
    const hashes = rows.map(row => row.hash).filter(Boolean);
    return updating = update(hashes, rows.at(-1).seq, null).finally(() => { updating = null; });
  }

  async function build() {
    for (;;) {
      await yieldToBrowse();
      if (thumbnailReadsBusy()) continue;
      // Do not start another background slice during the most write-heavy
      // part of backup. Foreground cache hits and small deltas still work.
      if (catalogFlushBusy()) {
        await delay(250, undefined, { ref:false });
        continue;
      }
      const started = Date.now();
      const latest = head();
      const current = state.get();
      if (current?.epoch !== journal.epoch || current.seq > latest || current.seq < (journal.floor.get()?.seq ?? 1) - 1) {
        await update(null, latest, '');
      } else if (current.cursor !== null) {
        const hashes = (await catalogRows(snapshot, [current.cursor, pageSize], 'index')).map(row => row.hash);
        await update(hashes, current.seq, hashes.length === pageSize ? hashes.at(-1) : null);
      } else if (current.seq < latest) await catchUp(current, pageSize);
      else { onReady?.(); return; }
      const elapsed = Date.now() - started;
      // Yield disk time as well as the event loop. Back off further when the
      // previous index slice hit a slow volume.
      await delay(Math.max(20, Math.min(elapsed, 500)), undefined, { ref:false });
    }
  }

  function warm(delay = 0) {
    if (work || queued) return;
    queued = setTimeout(() => {
      queued = null;
      work = build().catch(error => {
        console.warn('Hosted outline indexing failed:', error);
      }).finally(() => { work = null; });
    }, delay);
    queued.unref();
  }

  async function read(params, terms) {
    if (!['date-desc','date-added','name-asc','size-desc'].includes(params.get('sort')) ||
        [...params.keys()].some(key => !['sort','type','sensitive','q','where'].includes(key))) return null;
    const type = params.get('type');
    if (type && !Object.hasOwn(typeKinds, type)) return null;
    const current = state.get();
    const latest = head();
    if (current?.epoch !== journal.epoch || current.cursor !== null || current.seq > latest ||
        (current.seq < latest && current.seq < (journal.floor.get()?.seq ?? 1) - 1)) {
      warm();
      return null;
    }
    // A few edits since the background pass shouldn't trigger a full scan.
    if (current.seq < latest) {
      await catchUp(current, 16, latest);
      if (state.get()?.seq !== latest || head() !== latest) { warm(); return null; }
    }
    const kinds = type ? typeKinds[type] : [];
    const where = params.get('where');
    const sql = `SELECT CASE WHEN 1
        ${params.get('sensitive') === 'show' ? '' : 'AND sensitive=0'}
        ${kinds.length ? `AND kind IN (${kinds.map(() => '?').join(',')})` : ''}
        ${where === 'server' ? 'AND json_extract(row,\'$[10]\')=1' : ''}
        ${where === 'backup' ? 'AND json_extract(row,\'$[11]\')>0' : where === 'unbacked' ? 'AND json_extract(row,\'$[11]\')=0' : ''}
        ${terms.map(() => 'AND instr(search_text,?)>0').join(' ')}
        THEN row END AS row FROM outline_cards ORDER BY ms DESC,hash`;
    const args = [...kinds, ...terms];
    const show = params.get('sensitive') === 'show';
    async function delta(previous) {
      if (previous < (journal.floor.get()?.seq ?? 1) - 1) return null;
      if (head() !== latest) return null;
      const events = changes.all(previous, 128);
      if (events.at(-1)?.seq !== latest) return null;
      const changed = new Set(events.map(row => row.hash).filter(Boolean));
      const rows = await io('grid', 'cards', readHashes.sourceSQL, [JSON.stringify([...changed])], journal.epoch, latest);
      if (!rows) return null;
      const cards = rows.filter(row => (show || !row.sensitive) && (!kinds.length || kinds.includes(row.kind)))
        .map(row => JSON.parse(row.row));
      return { changed, cards };
    }
    const cache = !where && !terms.length && outlineCache(type, show, journal.epoch, latest, sql, args, delta);
    const open = () => io('grid', 'open', sql, args, journal.epoch, latest);
    return { cache, open, current:() => head() === latest };
  }

  return { read, cards, warm };
}
