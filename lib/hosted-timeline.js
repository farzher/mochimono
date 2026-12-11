import { db, json, yieldToBrowse } from './server-context.js';
import { fileKind } from '../web/search-query.js';

const pageSize = 192;
const unknown = '0000-00';
const knownKinds = new Set(['image','video','audio','application','text']);
const kindOf = file => { const kind = fileKind(file); return knownKinds.has(kind) ? kind : 'other'; };
const typeKinds = {
  media:['image','video'], 'not-media':['audio','application','text','other'],
  image:['image'], video:['video'], audio:['audio'], application:['application','text'], other:['other']
};

export function openHostedTimeline(journal, readDates, readCards) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hosted_timeline_state (
      id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL, seq INTEGER NOT NULL, cursor TEXT
    );
    CREATE TABLE IF NOT EXISTS hosted_timeline_files (
      hash TEXT PRIMARY KEY, ms INTEGER NOT NULL, month TEXT NOT NULL, kind TEXT NOT NULL, sensitive INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS hosted_timeline_order ON hosted_timeline_files(month DESC, ms DESC, hash);
    CREATE TABLE IF NOT EXISTS hosted_timeline_months (
      month TEXT NOT NULL, kind TEXT NOT NULL, sensitive INTEGER NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY(month,kind,sensitive)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS hosted_timeline_add AFTER INSERT ON hosted_timeline_files BEGIN
      INSERT INTO hosted_timeline_months VALUES(NEW.month,NEW.kind,NEW.sensitive,1)
      ON CONFLICT(month,kind,sensitive) DO UPDATE SET count=count+1;
    END;
    CREATE TRIGGER IF NOT EXISTS hosted_timeline_remove AFTER DELETE ON hosted_timeline_files BEGIN
      UPDATE hosted_timeline_months SET count=count-1 WHERE month=OLD.month AND kind=OLD.kind AND sensitive=OLD.sensitive;
      DELETE FROM hosted_timeline_months WHERE month=OLD.month AND kind=OLD.kind AND sensitive=OLD.sensitive AND count=0;
    END;
  `);
  const state = db.prepare('SELECT epoch,seq,cursor FROM hosted_timeline_state');
  const save = db.prepare('INSERT OR REPLACE INTO hosted_timeline_state VALUES(1,?,?,?)');
  const snapshot = db.prepare('SELECT hash FROM objects WHERE hash>? ORDER BY hash LIMIT ?');
  const changes = db.prepare('SELECT seq,hash FROM hosted_changes WHERE seq>? ORDER BY seq LIMIT ?');
  const previous = db.prepare('SELECT ms,kind,sensitive FROM hosted_timeline_files WHERE hash=?');
  const remove = db.prepare('DELETE FROM hosted_timeline_files WHERE hash=?');
  const insert = db.prepare('INSERT INTO hosted_timeline_files VALUES(?,?,?,?,?)');
  const monthRows = db.prepare(`SELECT month,SUM(count) AS count FROM hosted_timeline_months
    WHERE (? OR sensitive=0) AND (? IS NULL OR kind IN (SELECT value FROM json_each(?))) GROUP BY month ORDER BY month DESC`);
  const windowRows = db.prepare(`SELECT hash FROM hosted_timeline_files WHERE month<=?
    AND (? OR sensitive=0) AND (? IS NULL OR kind IN (SELECT value FROM json_each(?)))
    ORDER BY month DESC,ms DESC,hash LIMIT ?`);
  const head = () => journal.head.get()?.seq ?? 0;
  let work, retryAt = 0;

  function transaction(run) {
    db.exec('BEGIN IMMEDIATE');
    try { run(); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function update(hashes) {
    const files = new Map(readDates(hashes).map(file => [file.hash, file]));
    for (const hash of hashes) {
      const file = files.get(hash);
      const old = previous.get(hash);
      if (!file) { if (old) remove.run(hash); continue; }
      const ms = Date.parse(file.fileDate) || 0;
      const kind = kindOf(file);
      const sensitive = Number(Boolean(file.sensitive));
      if (old?.ms === ms && old.kind === kind && old.sensitive === sensitive) continue;
      if (old) remove.run(hash);
      insert.run(hash, ms, ms ? new Date(ms).toISOString().slice(0, 7) : unknown, kind, sensitive);
    }
  }

  function usable(current, latest) {
    return current?.epoch === journal.epoch && current.seq <= latest && current.seq >= (journal.floor.get()?.seq ?? 1) - 1;
  }

  async function build() {
    for (;;) {
      await yieldToBrowse();
      const latest = head();
      const current = state.get();
      if (!usable(current, latest)) {
        transaction(() => {
          db.exec('DELETE FROM hosted_timeline_files');
          save.run(journal.epoch, latest, '');
        });
      } else if (current.cursor !== null) {
        const hashes = snapshot.all(current.cursor, pageSize).map(row => row.hash);
        transaction(() => {
          update(hashes);
          save.run(journal.epoch, current.seq, hashes.length === pageSize ? hashes.at(-1) : null);
        });
      } else if (current.seq < latest) {
        const rows = changes.all(current.seq, pageSize);
        transaction(() => {
          update([...new Set(rows.map(row => row.hash).filter(Boolean))]);
          save.run(journal.epoch, rows.at(-1).seq, null);
        });
      } else return;
    }
  }

  function warm() {
    if (!work && Date.now() >= retryAt) {
      work = build().catch(error => {
        retryAt = Date.now() + 30_000;
        console.warn('Hosted timeline indexing failed:', error);
      }).finally(() => { work = null; });
    }
  }

  function serve(res, params) {
    if ([...params.keys()].some(key => !['sort','type','sensitive','month'].includes(key))) {
      return json(res, 400, { error:'Unsupported timeline filter' });
    }
    const type = params.get('type');
    const kinds = Object.hasOwn(typeKinds, type) ? JSON.stringify(typeKinds[type]) : null;
    const show = Number(params.get('sensitive') === 'show');
    const month = params.get('month');
    if (month !== null && !/^\d{4}-\d{2}$/.test(month)) return json(res, 400, { error:'Invalid timeline month' });
    const current = state.get();
    const latest = head();
    const indexed = usable(current, latest) && current.cursor === null;
    if (!indexed || current.seq !== latest) warm();
    if (!indexed) return json(res, 202, { pending:true });
    if (month === null) return json(res, 200, { months:monthRows.all(show, kinds, kinds) });
    const hashes = windowRows.all(month, show, kinds, kinds, pageSize).map(row => row.hash);
    // Recheck current visibility, sensitivity, and type before returning cards
    // while a newer catalog revision is still being indexed.
    return json(res, 200, { files:readCards(hashes).filter(file => (show || !file.sensitive) &&
      (!kinds || typeKinds[type].includes(kindOf(file)))) });
  }

  return { serve, warm };
}
