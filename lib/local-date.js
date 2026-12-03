const MIN_DATE = Date.UTC(1980, 0, 1);
const YEAR_MS = 366 * 24 * 60 * 60 * 1000;

export function plausibleDate(ms) {
  return ms >= MIN_DATE && ms <= Date.now() + YEAR_MS ? Math.trunc(ms) : 0;
}

// Keep a camera's wall time when no time zone was recorded.
export function metadataDate(value, offset = '') {
  const match = /^(\d{4})[-:](\d{2})[-:](\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(String(value || '').trim());
  if (!match) return null;
  const [, y, m, d, h = '12', min = '00', s = '00', fraction = '', zone = offset] = match;
  const calendar = new Date(Date.UTC(+y, +m - 1, +d, +h, +min, +s));
  if (calendar.getUTCFullYear() !== +y || calendar.getUTCMonth() + 1 !== +m || calendar.getUTCDate() !== +d || +h > 23 || +min > 59 || +s > 59) return null;
  const suffix = /^(?:Z|[+-]\d{2}:?\d{2})$/i.test(zone) ? zone.toUpperCase().replace(/^([+-]\d{2})(\d{2})$/, '$1:$2') : '';
  const capturedAt = `${y}-${m}-${d}T${h}:${min}:${s}${fraction.slice(0, 4)}${suffix}`;
  return plausibleDate(Date.parse(capturedAt)) ? capturedAt : null;
}

function filenameDate(name) {
  const pattern = /(?:^|[^\d])((?:19|20)\d{2})([-_.]?)(\d{2})\2(\d{2})(?:[ T_.-]?(\d{2})[-_.:]?(\d{2})(?:[-_.:]?(\d{2}))?)?(?!\d)/g;
  for (const [, y, , m, d, h = '12', min = '00', s = '00'] of name.matchAll(pattern)) {
    const ms = Date.parse(metadataDate(`${y}-${m}-${d}T${h}:${min}:${s}`));
    if (ms) return ms;
  }
  return 0;
}

export function localDisplayDate(path, mtimeMs, birthtimeMs = 0, metadata) {
  const captured = plausibleDate(Date.parse(metadata?.capturedAt));
  const edited = metadata?.source === 'exif.DateTime';
  if (captured && !edited) return { ms:captured, source:metadata.source };

  const parts = String(path || '').split(/[/\\]/);
  const named = filenameDate(parts.pop());
  if (named) return { ms:named, source:'filename' };
  const archived = filenameDate(parts.at(-1) || '');
  if (archived) return { ms:archived, source:'folder.date' };
  if (captured) return { ms:captured, source:metadata.source };

  // Either can be reset by a copy or edit; the oldest plausible one is usually
  // closer to the original. Never use ctime, which tracks metadata changes.
  const modified = plausibleDate(mtimeMs);
  const created = plausibleDate(birthtimeMs);
  if (created && (!modified || created < modified)) return { ms:created, source:'filesystem.created' };
  if (modified) return { ms:modified, source:'filesystem.mtime' };
  return { ms:0, source:'filesystem.unknown' };
}

export function timelineFields(dateMs, dateSource) {
  const fileDate = dateMs ? new Date(dateMs).toISOString() : null;
  return { fileDate, dateSource, capturedAt:/^(?:exif|xmp|video)\./.test(dateSource) ? fileDate : null };
}

export function sourceTimeline({ originalPath, mtime, createdAt, capturedAt, embeddedSource }) {
  const timeline = localDisplayDate(originalPath, Date.parse(mtime), 0, { capturedAt, source:embeddedSource });
  return timeline.ms ? timelineFields(timeline.ms, timeline.source) : { fileDate:createdAt, dateSource:'imported', capturedAt:null };
}
