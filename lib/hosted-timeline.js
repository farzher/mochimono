import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { DATA_DIR, db, thumbnailReadsBusy, yieldToBrowse } from './server-context.js';
import { hostedFileDate, packOutline, unpackOutline } from '../web/hosted-outline.js';
import { fileKind } from '../web/search-query.js';

const pageSize = 64;
const typeKinds = {
  media:['image','video'], 'not-media':['audio','application','text','other'],
  image:['image'], video:['video'], audio:['audio'], application:['application','text'], other:['other']
};
const knownKinds = new Set(['image','video','audio','application','text']);

export function openHostedTimeline(journal, readCards) {
  const path = join(DATA_DIR, 'browse-index.sqlite');
  const outline = new DatabaseSync(path);
  outline.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS outline_state (
      id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL, seq INTEGER NOT NULL, cursor TEXT
    );
    CREATE TABLE IF NOT EXISTS outline_cards (
      ms INTEGER NOT NULL, hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, sensitive INTEGER NOT NULL, row TEXT NOT NULL,
      search_text TEXT NOT NULL,
      PRIMARY KEY(ms DESC, hash)
    ) WITHOUT ROWID;
  `);
  const stateSql = 'SELECT epoch,seq,cursor FROM outline_state';
  const state = outline.prepare(stateSql);
  const save = outline.prepare('INSERT OR REPLACE INTO outline_state VALUES(1,?,?,?)');
  const snapshot = db.prepare('SELECT hash FROM objects WHERE hash>? ORDER BY hash LIMIT ?');
  const changes = db.prepare('SELECT seq,hash FROM hosted_changes WHERE seq>? ORDER BY seq LIMIT ?');
  const remove = outline.prepare('DELETE FROM outline_cards WHERE hash=?');
  const upsert = outline.prepare(`INSERT INTO outline_cards VALUES(?,?,?,?,?,?)
    ON CONFLICT(hash) DO UPDATE SET ms=excluded.ms, kind=excluded.kind, sensitive=excluded.sensitive, row=excluded.row, search_text=excluded.search_text
    WHERE (ms,kind,sensitive,row,search_text) IS NOT (excluded.ms,excluded.kind,excluded.sensitive,excluded.row,excluded.search_text)`);
  const head = () => journal.head.get()?.seq ?? 0;
  const readHashes = outline.prepare(`SELECT card.row,card.sensitive FROM json_each(?) hashes
    CROSS JOIN outline_cards card ON card.hash=hashes.value`);

  function cards(hashes) {
    const current = state.get();
    if (current?.epoch !== journal.epoch || current.cursor !== null || current.seq !== head()) return null;
    return readHashes.all(JSON.stringify(hashes)).map(({ row, sensitive }) => ({ ...unpackOutline(JSON.parse(row)), sensitive }));
  }
  let work, queued;

  function transaction(run) {
    outline.exec('BEGIN IMMEDIATE');
    try { run(); outline.exec('COMMIT'); }
    catch (error) { outline.exec('ROLLBACK'); throw error; }
  }

  function update(hashes) {
    const files = new Map(readCards(hashes).map(file => [file.hash, file]));
    for (const hash of hashes) {
      const file = files.get(hash);
      if (!file) { remove.run(hash); continue; }
      const kind = fileKind(file);
      upsert.run(Date.parse(hostedFileDate(file)) || 0, hash, knownKinds.has(kind) ? kind : 'other',
        Number(Boolean(file.sensitive)), JSON.stringify(packOutline(file)), file.searchText);
    }
  }

  function catchUp(current, limit) {
    const rows = changes.all(current.seq, limit);
    transaction(() => {
      update([...new Set(rows.map(row => row.hash).filter(Boolean))]);
      save.run(journal.epoch, rows.at(-1).seq, null);
    });
  }

  async function build() {
    for (;;) {
      await yieldToBrowse();
      if (thumbnailReadsBusy()) continue;
      const started = Date.now();
      const latest = head();
      const current = state.get();
      if (current?.epoch !== journal.epoch || current.seq > latest || current.seq < (journal.floor.get()?.seq ?? 1) - 1) {
        transaction(() => {
          outline.exec('DELETE FROM outline_cards');
          save.run(journal.epoch, latest, '');
        });
      } else if (current.cursor !== null) {
        const hashes = snapshot.all(current.cursor, pageSize).map(row => row.hash);
        transaction(() => {
          update(hashes);
          save.run(journal.epoch, current.seq, hashes.length === pageSize ? hashes.at(-1) : null);
        });
      } else if (current.seq < latest) catchUp(current, pageSize);
      else return;
      const elapsed = Date.now() - started;
      if (elapsed >= 500) console.warn(`Hosted outline index slice blocked the worker for ${elapsed} ms`);
      // Yield disk time as well as the event loop. Back off further when the
      // previous synchronous slice hit a slow volume.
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

  function read(params, terms) {
    if (!['date-desc','date-added','name-asc','size-desc'].includes(params.get('sort')) ||
        [...params.keys()].some(key => !['sort','type','sensitive','q','where'].includes(key))) return null;
    const type = params.get('type');
    if (type && !Object.hasOwn(typeKinds, type)) return null;
    const current = state.get();
    const latest = head();
    if (current?.epoch !== journal.epoch || current.cursor !== null || current.seq > latest || latest - current.seq > 16 ||
        (current.seq < latest && current.seq < (journal.floor.get()?.seq ?? 1) - 1)) {
      warm();
      return null;
    }
    // A few edits since the background pass shouldn't trigger a full scan.
    if (current.seq < latest) catchUp(current, 16);
    // Pin the complete projection while the response yields to uploads and
    // newer revisions are indexed. The projection stays out of catalog exports.
    const snapshot = new DatabaseSync(path, { readOnly:true });
    let opened = false;
    try {
      snapshot.exec('BEGIN');
      snapshot.prepare(stateSql).get();
      const kinds = type ? typeKinds[type] : [];
      const where = params.get('where');
      // Return a row even for a miss so the caller can yield during sparse searches.
      const rows = snapshot.prepare(`SELECT CASE WHEN 1
        ${params.get('sensitive') === 'show' ? '' : 'AND sensitive=0'}
        ${kinds.length ? `AND kind IN (${kinds.map(() => '?').join(',')})` : ''}
        ${where === 'server' ? 'AND json_extract(row,\'$[10]\')=1' : ''}
        ${where === 'backup' ? 'AND json_extract(row,\'$[11]\')>0' : where === 'unbacked' ? 'AND json_extract(row,\'$[11]\')=0' : ''}
        ${terms.map(() => 'AND instr(search_text,?)>0').join(' ')}
        THEN row END AS row FROM outline_cards ORDER BY ms DESC,hash`);
      opened = true;
      return { rows:() => rows.iterate(...kinds, ...terms), close:() => snapshot.close() };
    } finally { if (!opened) snapshot.close(); }
  }

  return { read, cards, warm };
}
