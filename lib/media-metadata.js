import { setPriority } from 'node:os';
import { spawn } from 'node:child_process';
import { mimeFor } from './mime.js';
import { metadataDate } from '../web/local-date.js';

let sharpPromise;
let ffmpegPromise;

function exifFields(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return new Map();
  let start = buffer.subarray(0, 6).toString('ascii') === 'Exif\0\0' ? 6 : -1;
  if (start < 0) {
    for (let i = 0; i <= Math.min(buffer.length - 4, 64); i++) {
      const mark = buffer.subarray(i, i + 4);
      if (mark.equals(Buffer.from([0x49, 0x49, 0x2a, 0x00])) || mark.equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))) {
        start = i;
        break;
      }
    }
  }
  if (start < 0 || start + 8 > buffer.length) return new Map();
  const little = buffer.toString('ascii', start, start + 2) === 'II';
  const u16 = offset => little ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
  const u32 = offset => little ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
  const within = (offset, bytes = 1) => offset >= 0 && offset + bytes <= buffer.length;
  const ascii = (entry, type, count) => {
    if (type !== 2 || count < 1 || count > 256) return '';
    const dataOffset = count <= 4 ? entry + 8 : start + u32(entry + 8);
    if (!within(dataOffset, count)) return '';
    return buffer.toString('ascii', dataOffset, dataOffset + count).replace(/\0.*$/, '').trim();
  };
  const result = new Map();
  const visited = new Set();
  const readIfd = offset => {
    if (visited.has(offset) || visited.size >= 16) return;
    visited.add(offset);
    const location = start + offset;
    if (!within(location, 2)) return;
    const count = Math.min(u16(location), 256);
    for (let i = 0; i < count; i++) {
      const entry = location + 2 + i * 12;
      if (!within(entry, 12)) break;
      const tag = u16(entry);
      const type = u16(entry + 2);
      const values = u32(entry + 4);
      if ([0x0132, 0x9003, 0x9004, 0x9010, 0x9011, 0x9012].includes(tag)) result.set(tag, ascii(entry, type, values));
      if (tag === 0x8769 && type === 4 && values === 1) readIfd(u32(entry + 8));
    }
  };
  if (u16(start + 2) !== 42) return result;
  readIfd(u32(start + 4));
  return result;
}

async function sharpLibrary() {
  if (!sharpPromise) sharpPromise = import('sharp').then(module => module.default || module);
  return sharpPromise;
}

function displayDimensions(metadata) {
  let width = Number(metadata?.width) || 0;
  let height = Number(metadata?.height) || 0;
  const orientation = Number(metadata?.orientation) || 1;
  if (orientation >= 5 && orientation <= 8) [width, height] = [height, width];
  return {
    width: width > 0 ? Math.round(width) : 0,
    height: height > 0 ? Math.round(height) : 0
  };
}

function xmpDate(text, key) {
  const value = new RegExp(`(?:\\b${key}\\s*=\\s*["']([^"']+)["']|<${key}>([^<]+)</${key}>)`).exec(text);
  return metadataDate(value?.[1] || value?.[2]);
}

async function imageMetadata(path) {
  const sharp = await sharpLibrary();
  const metadata = await sharp(path).metadata();
  const dimensions = displayDimensions(metadata);
  const fields = exifFields(metadata.exif);
  const xmp = String(metadata.xmpAsString || metadata.xmp || '');
  const candidates = [
    ['exif.DateTimeOriginal', metadataDate(fields.get(0x9003), fields.get(0x9011))],
    ['xmp.DateTimeOriginal', xmpDate(xmp, 'exif:DateTimeOriginal')],
    ['xmp.DateCreated', xmpDate(xmp, 'photoshop:DateCreated')],
    ['exif.DateTimeDigitized', metadataDate(fields.get(0x9004), fields.get(0x9012))],
    ['xmp.CreateDate', xmpDate(xmp, 'xmp:CreateDate')],
    ['exif.DateTime', metadataDate(fields.get(0x0132), fields.get(0x9010))]
  ];
  const [source, capturedAt] = candidates.find(([, date]) => date) || ['none', null];
  return { capturedAt, source, ...dimensions };
}

async function ffmpegBinary() {
  if (!ffmpegPromise) {
    ffmpegPromise = (async () => {
      if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
      try {
        const module = await import('ffmpeg-static');
        if (module.default) return module.default;
      } catch {}
      return 'ffmpeg';
    })();
  }
  return ffmpegPromise;
}

function videoDateFromText(text) {
  for (const [source, pattern] of [
    ['video.creationdate', /^\s*com\.apple\.quicktime\.creationdate\s*:\s*(.+)$/gim],
    ['video.creation_time', /^\s*creation_time\s*:\s*(.+)$/gim],
    ['video.date', /^\s*date\s*:\s*(.+)$/gim]
  ]) {
    for (const [, value] of text.matchAll(pattern)) {
      const capturedAt = metadataDate(value);
      if (capturedAt) return { capturedAt, source };
    }
  }
  return { capturedAt: null, source: 'none' };
}

function videoDimensionsFromText(text) {
  const value = String(text || '');
  const videoLine = value.split(/\r?\n/).find(line => /\bVideo:/.test(line)) || '';
  const match = /(?:^|[,\s])(\d{2,5})x(\d{2,5})(?=[\s,\[]|$)/.exec(videoLine);
  let width = Number(match?.[1]) || 0;
  let height = Number(match?.[2]) || 0;
  const rotationText = /rotation of\s+(-?\d+(?:\.\d+)?)\s+degrees/i.exec(value)?.[1]
    ?? /\brotate\s*:\s*(-?\d+(?:\.\d+)?)/i.exec(value)?.[1];
  const rotation = ((Number(rotationText) || 0) % 360 + 360) % 360;
  if (rotation > 45 && rotation < 135 || rotation > 225 && rotation < 315) [width, height] = [height, width];
  return {
    width: width > 0 ? Math.round(width) : 0,
    height: height > 0 ? Math.round(height) : 0
  };
}

async function videoMetadata(path) {
  const binary = await ffmpegBinary();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, ['-nostdin', '-hide_banner', '-protocol_whitelist', 'file', '-probesize', '1048576', '-analyzeduration', '1000000', '-i', path], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    try { setPriority(child.pid, 10); } catch {}
    let stderr = '';
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      const metadata = { ...videoDateFromText(stderr), ...videoDimensionsFromText(stderr) };
      if (error) reject(error);
      else resolvePromise(metadata);
    };
    const timeout = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(new Error('Metadata extraction timed out'));
    }, 8000);
    child.stderr.on('data', chunk => { if (stderr.length < 256 * 1024) stderr += chunk.toString(); });
    child.on('error', finish);
    child.on('close', () => finish());
  });
}

export async function extractMetadata(path, file = {}) {
  const kind = mimeFor(file.sources?.[0]?.filename || path).split('/')[0];
  if (kind === 'image' || file.mime?.startsWith('image/')) return imageMetadata(path);
  if (kind === 'video' || file.mime?.startsWith('video/')) return videoMetadata(path);
  return { capturedAt: null, source: 'none', width: 0, height: 0 };
}

