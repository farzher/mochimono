import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR, db, catalogVersion } from './server-context.js';
import { objectPath } from './store.js';
import { saveThumbnail, subscribeThumbnailDemand, THUMB_VERSION, PRIORITY_WINDOW_MS } from '../thumbnail-server.js';

const execute = promisify(execFile);
const ffmpeg = process.env.MOCHIMONO_THUMB_FFMPEG;

function dimensions(webp) {
  if (webp.length < 30 || webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error('No WebP preview');
  }
  const chunk = webp.toString('ascii', 12, 16);
  if (chunk === 'VP8X') return [webp.readUIntLE(24, 3) + 1, webp.readUIntLE(27, 3) + 1];
  if (chunk === 'VP8 ') return [webp.readUInt16LE(26) & 0x3fff, webp.readUInt16LE(28) & 0x3fff];
  if (chunk === 'VP8L') {
    const size = webp.readUInt32LE(21);
    return [(size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1];
  }
  throw new Error('Unknown WebP format');
}

export function startServerThumbnailWorker(uploadsBusy, ensureQuota) {
  if (!ffmpeg) return;
  const candidates = `
    SELECT o.hash FROM objects o
    LEFT JOIN thumbnails t ON t.object_hash=o.hash AND t.version=?
    LEFT JOIN thumbnail_backfill_failures f ON f.object_hash=o.hash
    LEFT JOIN object_integrity i ON i.hash=o.hash
    WHERE o.state='active' AND t.object_hash IS NULL
      AND (o.mime LIKE 'image/%' OR o.mime LIKE 'video/%')
      AND (i.status IS NULL OR i.status='healthy')
      AND (f.retry_at IS NULL OR f.retry_at<=?)
  `;
  const windowEnd = db.prepare("SELECT MAX(hash) AS hash FROM (SELECT hash FROM objects WHERE state='active' AND hash>? ORDER BY hash LIMIT 96)");
  const next = db.prepare(`${candidates} AND o.hash>? AND o.hash<=? ORDER BY o.hash LIMIT 1`);
  const urgent = db.prepare(`SELECT q.object_hash AS hash FROM thumbnail_requests q
    WHERE q.requested_at >= ? AND EXISTS (${candidates} AND o.hash=q.object_hash)
    ORDER BY q.requested_at DESC, q.object_hash LIMIT 1`);
  const retry = db.prepare('INSERT OR REPLACE INTO thumbnail_backfill_failures VALUES (?, ?)');
  let after = '';
  let pausedUntil = 0;
  let lastEmptyVersion = '', sweepVersion = '';
  let nextRescan = 0;
  let timer;
  let running = false;
  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(step, delay);
    timer.unref();
  }
  subscribeThumbnailDemand(() => {
    if (!running && pausedUntil <= Date.now()) schedule(0);
  });

  async function step() {
    running = true;
    let delay = 50;
    let hash, priority, quotaFailed = false;
    try {
      if (pausedUntil > Date.now()) {
        delay = pausedUntil - Date.now();
        return;
      }
      const version = catalogVersion();
      const timestamp = Date.now();
      priority = urgent.get(new Date(timestamp - PRIORITY_WINDOW_MS).toISOString(), THUMB_VERSION, timestamp)?.hash;
      if (!priority && uploadsBusy()) {
        delay = 1000;
        return;
      }
      if (!priority && !after && version === lastEmptyVersion && timestamp < nextRescan) {
        delay = 15_000;
        return;
      }
      if (!priority && !after) sweepVersion = version;
      const end = !priority && windowEnd.get(after).hash;
      hash = priority || (end && next.get(THUMB_VERSION, timestamp, after, end)?.hash);
      if (!hash) {
        after = end || '';
        if (!end) {
          lastEmptyVersion = sweepVersion;
          nextRescan = timestamp + 60 * 60 * 1000;
        }
        delay = end ? 1000 : 15_000;
        return;
      }
      const { stdout } = await execute(ffmpeg, [
        '-hide_banner', '-nostdin', '-loglevel', 'error', '-max_alloc', '134217728', '-threads', '1', '-filter_threads', '1',
        '-protocol_whitelist', 'file', '-format_whitelist', 'image2,jpeg_pipe,png_pipe,gif,webp_pipe,tiff_pipe,bmp_pipe,avif,heif,mov,matroska,avi,mpeg,mpegvideo,mpegts,flv,asf,ogg',
        '-i', objectPath(DATA_DIR, hash), '-map', '0:v:0', '-an', '-frames:v', '1',
        '-vf', "scale=w='min(480,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease", '-c:v', 'libwebp',
        '-threads', '1', '-quality', '76', '-f', 'image2pipe', 'pipe:1'
      ], { encoding:'buffer', maxBuffer:5 * 1024 * 1024, timeout:30_000, killSignal:'SIGKILL' });
      const [width, height] = dimensions(stdout);
      await ensureQuota();
      await saveThumbnail(hash, [stdout], { width, height, onlyMissing:true });
      if (priority) delay = 0;
    } catch (error) {
      if (error.code === 'QUOTA_INVENTORY') {
        quotaFailed = true;
        pausedUntil = Date.now() + 30_000;
        delay = 30_000;
        return;
      }
      if (error.code === 'ENOENT') {
        pausedUntil = Date.now() + 60_000;
        delay = 60_000;
      } else if (hash) retry.run(hash, Date.now() + 24 * 60 * 60 * 1000);
      console.warn('Cloud preview:', hash || '', String(error.message).slice(-500));
    } finally {
      if (hash && !priority && !quotaFailed) after = hash;
      running = false;
      schedule(delay);
    }
  }

  schedule(5000);
}
