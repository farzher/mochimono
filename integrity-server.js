import { createHash } from 'node:crypto';
import { DATA_DIR, db, json, now, thumbnailReadsBusy, yieldToBrowse } from './lib/server-context.js';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { originalInfo, originalStream, validHash, writeVerifiedObject } from './lib/store.js';

import { handleRemoteRenditionServer } from './rendition-remote-server.js';


const AUTO_SCRUB_DAYS = Math.max(0, Number(process.env.MOCHIMONO_SCRUB_DAYS ?? 30) || 0);
const AUTO_SCRUB_MS = AUTO_SCRUB_DAYS * 24 * 60 * 60 * 1000;
const AUTO_START_DELAY_MS = 10 * 60 * 1000;
const AUTO_CHECK_MS = 6 * 60 * 60 * 1000;
let run = null;

function meta(key, fallback = '') {
  return db.prepare('SELECT value FROM integrity_meta WHERE key = ?').get(key)?.value ?? fallback;
}

function setMeta(key, value) {
  db.prepare(`
    INSERT INTO integrity_meta(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value ?? ''));
}

async function hashFile(hash, automatic) {
  const digest = createHash('sha256');
  for await (const chunk of await originalStream(hash)) {
    while (automatic && thumbnailReadsBusy()) await yieldToBrowse();
    digest.update(chunk);
  }
  return digest.digest('hex');
}

function recordResult(hash, status, error = '') {
  if (status === 'healthy') {
    // Healthy is the normal state. Only remove a previous damage record; do not
    // rewrite every healthy object during every scrub.
    db.prepare("DELETE FROM object_integrity WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?)) AND status != 'healthy'").run(hash);
    return;
  }
  const timestamp = Date.now();
  db.prepare(`
    INSERT INTO object_integrity(object_id, status, checked_at, verified_at, error)
    VALUES((SELECT id FROM objects WHERE digest=unhex(?)), ?, ?, NULL, ?)
    ON CONFLICT(object_id) DO UPDATE SET
      status = excluded.status,
      checked_at = excluded.checked_at,
      verified_at = NULL,
      error = excluded.error
  `).run(hash, status, timestamp, error || null);
}

async function checkObject(row, automatic) {
  let info;
  try { info = await originalInfo(row.hash); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { status: 'missing', error: 'Object file is missing' };
  }
  if (!info.isFile()) return { status: 'missing', error: 'Object path is not a file' };
  if (Number(info.size) !== Number(row.size)) return { status: 'corrupt', error: `Size mismatch: expected ${row.size}, got ${info.size}` };
  const actual = await hashFile(row.hash, automatic);
  if (actual !== row.hash) return { status: 'corrupt', error: `SHA-256 mismatch: got ${actual}` };
  return { status: 'healthy', error: '' };
}

function catalogCheck() {
  try {
    const rows = db.prepare('PRAGMA quick_check').all();
    const messages = rows.map(row => String(Object.values(row)[0] ?? '')).filter(Boolean);
    return { healthy: messages.length === 1 && messages[0] === 'ok', messages };
  } catch (error) {
    return { healthy: false, messages: [error.message] };
  }
}

// SQLite can count the entire B-tree without visiting each row. Only
// inactive objects need individual accounting, including pending originals.
const activeCount = db.prepare(`SELECT (SELECT COUNT(*) FROM objects) -
  (SELECT COUNT(*) FROM objects WHERE state='deleted') AS count`);
const checkedCount = db.prepare(`SELECT (SELECT COUNT(*) FROM object_integrity) -
  (SELECT COUNT(*) FROM objects o CROSS JOIN object_integrity oi ON oi.object_id=o.id
   WHERE o.state='deleted') AS count`);

async function scrub(automatic = false) {
  if (run?.running) return;
  const total = activeCount.get().count;
  const page = db.prepare("SELECT hash,size FROM objects WHERE state='active' AND digest>unhex(?) ORDER BY digest LIMIT 256");
  const startedAt = now();
  run = { running: true, startedAt, checked: 0, total, healthy: 0, bad: 0, current: '', error: '' };
  setMeta('last_scrub_started_at', startedAt);
  db.prepare("DELETE FROM object_integrity WHERE object_id IN (SELECT id FROM objects WHERE state='deleted')").run();

  try {
    const yieldDisk = automatic ? yieldToBrowse : yieldToRequests;
    let after = '';
    for (;;) {
      await yieldDisk();
      const rows = page.all(after);
      for (const row of rows) {
        await yieldDisk();
        run.current = after = row.hash;
        const result = await checkObject(row, automatic);
        recordResult(row.hash, result.status, result.error);
        run.checked++;
        if (result.status === 'healthy') run.healthy++;
        else run.bad++;
      }
      if (rows.length < 256) break;
    }

    await yieldDisk();
    const catalog = catalogCheck();
    const finishedAt = now();
    setMeta('last_scrub_at', finishedAt);
    setMeta('last_scrub_error', '');
    setMeta('catalog_integrity', catalog.healthy ? 'healthy' : 'corrupt');
    setMeta('catalog_checked_at', finishedAt);
    setMeta('catalog_error', catalog.healthy ? '' : catalog.messages.join('\n').slice(0, 4000));
    run = { ...run, running: false, finishedAt, current: '', catalog };
  } catch (error) {
    const finishedAt = now();
    run = { ...run, running: false, finishedAt, current: '', error: error.message || String(error) };
    setMeta('last_scrub_error', run.error);
  }
}

function integrityCounts() {
  const rows = db.prepare(`
    SELECT status, COUNT(*) AS count
    FROM object_integrity oi
    CROSS JOIN objects o ON o.id=oi.object_id
    WHERE oi.status IN ('missing','corrupt') AND o.state='active'
    GROUP BY status
  `).all();
  const result = { corrupt: 0, missing: 0 };
  for (const row of rows) result[row.status] = Number(row.count) || 0;
  return result;
}

function status() {
  const total = activeCount.get().count;
  const counts = integrityCounts();
  const bad = counts.corrupt + counts.missing;
  const lastScrubAt = meta('last_scrub_at') || null;
  const checked = lastScrubAt ? total : checkedCount.get().count;
  return {
    running: Boolean(run?.running),
    progress: run?.running ? run : null,
    lastRun: run && !run.running ? run : null,
    lastScrubAt,
    lastScrubStartedAt: meta('last_scrub_started_at') || null,
    lastScrubError: meta('last_scrub_error') || null,
    automaticEveryDays: AUTO_SCRUB_DAYS || null,
    catalog: {
      status: meta('catalog_integrity', 'unknown'),
      checkedAt: meta('catalog_checked_at') || null,
      error: meta('catalog_error') || null
    },
    total,
    checked,
    healthy: Math.max(0, checked - bad),
    corrupt: counts.corrupt,
    missing: counts.missing,
    bad
  };
}

function maybeAutoScrub() {
  if (!AUTO_SCRUB_MS || run?.running) return;
  const previous = meta('last_scrub_at');
  const time = previous ? new Date(previous).getTime() : 0;
  if (!time || Date.now() - time >= AUTO_SCRUB_MS) scrub(true).catch(error => console.error('Automatic integrity scrub failed', error));
}

if (AUTO_SCRUB_MS) {
  const timer = setTimeout(() => {
    maybeAutoScrub();
    setInterval(maybeAutoScrub, AUTO_CHECK_MS).unref?.();
  }, AUTO_START_DELAY_MS);
  timer.unref?.();
}

export async function handleIntegrity(req, res, url) {
  if (await handleRemoteRenditionServer(req, res, url)) return true;

  if (req.method === 'GET' && url.pathname === '/api/integrity') {
    json(res, 200, status());
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/integrity/scrub') {
    if (run?.running) json(res, 409, { error: 'Integrity scrub is already running' });
    else {
      setImmediate(() => scrub().catch(error => console.error('Integrity scrub failed', error)));
      json(res, 202, { ok: true });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/integrity/bad') {
    const after = String(url.searchParams.get('after') || '');
    const limit = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit') || 1000)));
    const rows = db.prepare(`
      SELECT o.hash, oi.status, strftime('%Y-%m-%dT%H:%M:%fZ', oi.checked_at/1000.0, 'unixepoch') AS checkedAt, oi.error, o.size
      FROM object_integrity oi JOIN objects o ON o.id=oi.object_id
      WHERE o.state = 'active' AND oi.status != 'healthy' AND o.digest>unhex(?)
      ORDER BY o.digest LIMIT ?
    `).all(after, limit);
    json(res, 200, { objects: rows, nextAfter: rows.length === limit ? rows.at(-1).hash : null });
    return true;
  }

  const repair = /^\/api\/integrity\/repair\/([a-f0-9]{64})$/.exec(url.pathname);
  if (repair && req.method === 'PUT') {
    const hash = repair[1];
    if (!validHash(hash)) return true;
    const row = db.prepare("SELECT size FROM objects WHERE digest=unhex(?) AND state = 'active'").get(hash);
    if (!row) { json(res, 404, { error: 'Object not found' }); return true; }
    const integrity = db.prepare("SELECT status FROM object_integrity WHERE object_id=(SELECT id FROM objects WHERE digest=unhex(?)) AND status != 'healthy'").get(hash);
    if (!integrity) {
      json(res, 409, { error: 'Object is not marked damaged' });
      return true;
    }
    try {
      const stored = await writeVerifiedObject({ root:DATA_DIR, hash, input:req });
      if (Number(stored.size) !== Number(row.size)) throw new Error(`Size mismatch: expected ${row.size}, got ${stored.size}`);
      recordResult(hash, 'healthy');
      json(res, 200, { ok: true, hash, size: stored.size, repairedAt: now() });
    } catch (error) {
      if (!res.destroyed) json(res, error.status || 400, { error:error.code ? 'Could not store repair' : error.message });
    }
    return true;
  }

  return false;
}