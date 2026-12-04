const MIN_DATE = Date.UTC(1980, 0, 1);
const YEAR_MS = 366 * 24 * 60 * 60 * 1000;

function plausibleDate(ms) {
  return Number.isFinite(ms) && ms >= MIN_DATE && ms <= Date.now() + YEAR_MS ? Math.trunc(ms) : 0;
}

// Keep a camera's wall time when no time zone was recorded.
export function metadataDate(value, offset = '') {
  const match = /^(\d{4})([-:])(\d{2})\2(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(String(value || '').trim());
  if (!match) return null;
  const [, y, , m, d, h = '12', min = '00', s = '00', fraction = '', zone = String(offset || '').trim()] = match;
  const calendar = new Date(Date.UTC(+y, +m - 1, +d, +h, +min, +s));
  if (calendar.getUTCFullYear() !== +y || calendar.getUTCMonth() + 1 !== +m || calendar.getUTCDate() !== +d || +h > 23 || +min > 59 || +s > 59) return null;
  const suffix = /^(?:Z|[+-]\d{2}:?\d{2})$/i.test(zone) ? zone.toUpperCase().replace(/^([+-]\d{2})(\d{2})$/, '$1:$2') : '';
  const capturedAt = `${y}-${m}-${d}T${h}:${min}:${s}${fraction.slice(0, 4)}${suffix}`;
  return plausibleDate(Date.parse(capturedAt)) ? capturedAt : null;
}

// Accept year-first calendar dates, not locale-dependent dates or digit fragments.
const pathDates = /(?<![a-z0-9])(?<y>(?:19|20)\d{2})(?<daySeparator>[-_.]?)(?<m>\d{2})\k<daySeparator>(?<d>\d{2})(?:(?<joiner>[T _.-]?)(?<h>\d{2})(?<timeSeparator>[-_.:]?)(?<min>\d{2})(?:\k<timeSeparator>(?<s>\d{2})(?<fraction>\.\d{1,9})?)?(?<zone>Z|[+-]\d{2}:\d{2})?)?(?![a-z0-9])/gi;

function pathDate(name, whole = false) {
  let date = 0;
  for (const match of name.matchAll(pathDates)) {
    const [text] = match;
    const { y, daySeparator, m, d, joiner, h, timeSeparator, min, s, fraction, zone } = match.groups;
    if (whole && text !== name) continue;
    if (h && !joiner && daySeparator) continue;
    // A standalone four-digit suffix could be a sequence number, not a time.
    const hasTime = h && (s || timeSeparator || /^t$/i.test(joiner));
    if (h && !hasTime && (whole || !joiner)) continue;
    const value = hasTime ? `${y}-${m}-${d}T${h}:${min}:${s || '00'}${fraction || ''}${zone || ''}` : `${y}-${m}-${d}`;
    const ms = Date.parse(metadataDate(value));
    if (!ms) continue;
    if (date && date !== ms) return 0;
    date = ms;
  }
  return date;
}

// Capture-specific tags are distinct from creation of a digitized file or container.
export function dateRank(source) {
  switch (source) {
    case 'exif.DateTimeOriginal':
    case 'xmp.DateTimeOriginal':
    case 'xmp.DateCreated':
    case 'video.creationdate': return 6;
    case 'filename': return 5;
    case 'folder.date': return 4;
    case 'exif.DateTimeDigitized':
    case 'xmp.CreateDate':
    case 'video.creation_time':
    case 'video.date': return 3;
    case 'exif.DateTime': return 2;
    case 'filesystem.created':
    case 'filesystem.mtime': return 1;
    default: return 0;
  }
}

const pathParts = path => String(path || '').split(/[/\\]/).filter(Boolean);

export function localDisplayDate(path, mtimeMs, birthtimeMs = 0, metadata, rootPath) {
  const embedded = Date.parse(metadataDate(metadata?.capturedAt));
  const embeddedRank = dateRank(metadata?.source);
  const parts = pathParts(path);
  const name = (parts.pop() || '').replace(/\.[a-z][a-z0-9]*$/i, '');
  if (embedded && embeddedRank > dateRank('filename')) return { ms:embedded, source:metadata.source };
  const named = pathDate(name);
  if (named) return { ms:named, source:'filename' };
  parts.unshift(pathParts(rootPath).at(-1) || '');
  for (const folder of parts.reverse()) {
    const archived = pathDate(folder, true);
    if (archived) return { ms:archived, source:'folder.date' };
  }
  if (embedded && embeddedRank) return { ms:embedded, source:metadata.source };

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

export function preferDate(current, incoming) {
  return incoming?.fileDate && (!current?.fileDate || dateRank(incoming.dateSource) > dateRank(current.dateSource));
}

export function sourceTimeline({ originalPath, filename, rootPath, mtime, createdAt, capturedAt, embeddedSource }) {
  const timeline = localDisplayDate(originalPath || filename, Date.parse(mtime), 0, { capturedAt, source:embeddedSource }, rootPath);
  return timeline.ms ? timelineFields(timeline.ms, timeline.source) : { fileDate:createdAt, dateSource:'imported', capturedAt:null };
}
