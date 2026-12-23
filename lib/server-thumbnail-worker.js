import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA_DIR, db, thumbnailReadsBusy, yieldToBrowse } from './server-context.js';
import { objectPath, originalInfo, originalStream } from './store.js';
import { pipeline } from 'node:stream/promises';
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
    LEFT JOIN thumbnails t ON t.object_id=o.id AND t.version=?
    LEFT JOIN thumbnail_backfill_failures f ON f.object_id=o.id
    LEFT JOIN object_integrity i ON i.object_id=o.id
    WHERE o.state='active' AND t.object_id IS NULL
      AND (o.mime LIKE 'image/%' OR o.mime LIKE 'video/%')
      AND (i.status IS NULL OR i.status='healthy')
      AND (f.retry_at IS NULL OR f.retry_at<=?)
  `;
  const urgent = db.prepare(`SELECT requested.hash FROM thumbnail_requests q JOIN objects requested ON requested.id=q.object_id
    WHERE q.requested_at >= ? AND EXISTS (${candidates} AND o.id=q.object_id)
    ORDER BY q.requested_at DESC, q.object_id LIMIT 1`);
  const retry = db.prepare('INSERT OR REPLACE INTO thumbnail_backfill_failures VALUES ((SELECT id FROM objects WHERE digest=unhex(?)), ?)');
  let timer, running = false, requested = false;
  function schedule(delay) {
    if (timer || running) return;
    timer = setTimeout(step, delay);
    timer.unref();
  }
  subscribeThumbnailDemand(() => { requested = true; schedule(250); });

  async function step() {
    timer = null;
    running = true;
    requested = false;
    let delay, hash;
    try {
      await yieldToBrowse();
      if (uploadsBusy() || thumbnailReadsBusy()) { delay = 1000; return; }
      const timestamp = Date.now();
      hash = urgent.get(timestamp - PRIORITY_WINDOW_MS, THUMB_VERSION, timestamp)?.hash;
      if (!hash) return;
      delay = 250;
      const info = await originalInfo(hash);
      const packed = info.packed || info.remote;
      const input = packed ? await originalStream(hash) : null;
      const rendering = execute(ffmpeg, [
        '-hide_banner', '-nostdin', '-loglevel', 'error', '-max_alloc', '134217728', '-threads', '1', '-filter_threads', '1',
        '-protocol_whitelist', packed ? 'pipe' : 'file', '-format_whitelist', 'image2,jpeg_pipe,png_pipe,gif,webp_pipe,tiff_pipe,bmp_pipe,avif,heif,mov,matroska,avi,mpeg,mpegvideo,mpegts,flv,asf,ogg',
        '-i', packed ? 'pipe:0' : objectPath(DATA_DIR, hash), '-map', '0:v:0', '-an', '-frames:v', '1',
        '-vf', "scale=w='min(480,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease", '-c:v', 'libwebp',
        '-threads', '1', '-quality', '76', '-f', 'image2pipe', 'pipe:1'
      ], { encoding:'buffer', maxBuffer:5 * 1024 * 1024, timeout:30_000, killSignal:'SIGKILL' });
      const [{stdout}] = await Promise.all([rendering, input && pipeline(input,rendering.child.stdin).catch(error=>{
        if (error.code !== 'EPIPE') throw error;
      })]);
      const [width, height] = dimensions(stdout);
      await ensureQuota();
      await saveThumbnail(hash, [stdout], { width, height, onlyMissing:true });
    } catch (error) {
      if (error.code === 'QUOTA_INVENTORY') {
        delay = 30_000;
        return;
      }
      if (error.code === 'ENOENT') {
        delay = 60_000;
      } else if (hash) retry.run(hash, Date.now() + 24 * 60 * 60 * 1000);
      console.warn('Cloud preview:', hash || '', String(error.message).slice(-500));
    } finally {
      running = false;
      if (delay != null || requested) schedule(delay ?? 250);
    }
  }

  schedule(5000);
}
