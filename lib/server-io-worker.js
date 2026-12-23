import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { openFormatted } from './sqlite-format.js';
import { join } from 'node:path';
import { hostedFileDate, packOutline } from '../web/hosted-outline.js';
import { fileKind } from '../web/search-query.js';

const { dir } = workerData;
const readonly = name => new DatabaseSync(join(dir, name), { readOnly:true, timeout:3000 });
let catalog, projection, writer, checkpointer;
const knownKinds = new Set(['image','video','audio','application','text']);
const scans = new Map();
let seq = 0;
const operations = {
  checkpoint() {
    if (!checkpointer) {
      const db = openFormatted(join(dir, 'catalog.sqlite'), 201, false);
      db.exec('PRAGMA synchronous=NORMAL');
      checkpointer = db;
    }
    checkpointer.exec('PRAGMA wal_checkpoint(PASSIVE)');
  },
  rows(sql, args) {
    catalog ??= readonly('catalog.sqlite');
    return catalog.prepare(sql).all(...args);
  },
  cards(sql, args, epoch, seq) {
    projection ??= readonly('browse-index.sqlite');
    projection.exec('BEGIN');
    try {
      const state = projection.prepare('SELECT * FROM outline_state').get();
      if (state?.epoch !== epoch || state.seq !== seq || state.cursor !== null) return null;
      return projection.prepare(sql).all(...args);
    } finally { projection.exec('ROLLBACK'); }
  },
  update(hashes, records, epoch, seq, cursor) {
    if (!writer) {
      const db = openFormatted(join(dir, 'browse-index.sqlite'), 202, false);
      db.exec('PRAGMA synchronous=NORMAL');
      writer = {
        db, remove:db.prepare('DELETE FROM outline_cards WHERE hash=unhex(?)'),
        save:db.prepare('INSERT OR REPLACE INTO outline_state VALUES(1,?,?,?)'),
        upsert:db.prepare(`INSERT INTO outline_cards VALUES(?,unhex(?),?,?,?,?)
          ON CONFLICT(hash) DO UPDATE SET ms=excluded.ms, kind=excluded.kind, sensitive=excluded.sensitive, row=excluded.row, search_text=excluded.search_text
          WHERE (ms,kind,sensitive,row,search_text) IS NOT (excluded.ms,excluded.kind,excluded.sensitive,excluded.row,excluded.search_text)`)
      };
    }
    const { db, remove, upsert, save } = writer;
    const files = new Map(records.map(file => [file.hash, file]));
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!hashes) db.exec('DELETE FROM outline_cards');
      for (const hash of hashes || []) {
        const file = files.get(hash);
        if (!file) { remove.run(hash); continue; }
        const kind = fileKind(file);
        upsert.run(Date.parse(hostedFileDate(file)) || 0, hash, knownKinds.has(kind) ? kind : 'other',
          Number(Boolean(file.sensitive)), JSON.stringify(packOutline(file)), file.searchText);
      }
      save.run(epoch, seq, cursor);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  },
  open(sql, args, epoch, expected) {
    const db = readonly('browse-index.sqlite');
    let opened = false;
    try {
      db.exec('BEGIN');
      const state = db.prepare('SELECT * FROM outline_state').get();
      if (state?.epoch !== epoch || state.seq !== expected || state.cursor !== null) return null;
      const rows = db.prepare(sql).iterate(...args);
      scans.set(++seq, { db, rows });
      opened = true;
      return seq;
    } finally { if (!opened) db.close(); }
  },
  next(id) {
    const { rows } = scans.get(id);
    const batch = [];
    const until = performance.now() + 80;
    // Include empty chunks for sparse searches. Pull only on demand, so a
    // slow client cannot queue a whole library in the parent process.
    for (let i = 0; i < 768; i++) {
      const item = rows.next();
      if (item.done) return { batch, done:true };
      if (item.value.row !== null) batch.push(item.value.row);
      if ((i & 7) === 7 && performance.now() >= until) break;
    }
    return { batch, done:false };
  },
  close(id) {
    const scan = scans.get(id);
    if (!scan) return;
    scans.delete(id);
    try { scan.rows.return?.(); } finally { scan.db.close(); }
  }
};
const handlers = workerData.lane === 'ledger' ? await import('./server-ledger.js') : operations;
// Serialize even async recovery and seed operations with the durable writes.
let queue = Promise.resolve();
parentPort.on('message', ({ id, op, args }) => {
  queue = queue.then(async () => {
    try { parentPort.postMessage({ id, value:await handlers[op](...args) }); }
    catch (error) { parentPort.postMessage({ id, error:{ message:error.message, code:error.code } }); }
  });
});
