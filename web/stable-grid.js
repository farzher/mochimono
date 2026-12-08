import { nameRailEntries, nameRailLabel } from './rail-hover.js';

const files = document.querySelector('#files');
const commandbar = document.querySelector('.commandbar');
const fileCount = document.querySelector('#fileCount');
const rail = document.querySelector('#dateRail');
const mediaSize = document.querySelector('#mediaSize');

const ROW_GAP = 4;
const MOUNT_AHEAD = 3;
const MOUNT_BEHIND = 1.5;
const KEEP_AHEAD = 5;
const KEEP_BEHIND = 4;
const THUMB_AHEAD_SCREENS = 2.65;
const THUMB_BEHIND_SCREENS = .75;
const THUMB_PRIORITY_STEP = .18;
const RAPID_AHEAD = .65;
const RAPID_BEHIND = .30;
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday:'short', month:'short', day:'numeric' });
const monthFormat = new Intl.DateTimeFormat(undefined, { year:'numeric', month:'long' });

const worker = typeof Worker === 'function'
  ? new Worker(new URL('./grid-layout-worker.js', import.meta.url))
  : null;

let model = null;
let requestedModel = null;
let reusableCards = null;
let generation = 0;
let building = false;
let buildConfig = null;
let layout = null;
let pendingLayout = null;
const folderLayouts = new Map();
let homeLayout = null;
let owned = false;
let plane = null;
let rowLayer = null;
let headerLayer = null;
let dayLayer = null;
let renderedRows = new Map();
let renderFrame = 0;
let rowsDirty = false;
let priorityDirty = false;
let pendingTimer = 0;
let resizeTimer = 0;
let lastScrollY = scrollY;
let lastScrollAt = 0;
let scrollDirection = 1;
let viewportTop = 0;
let viewportHeight = Math.max(240, innerHeight);
let filesDocumentTop = 0;
let mountedStart = 0;
let mountedEnd = 0;
let lastThumbPriorityY = -Infinity;
let lastThumbDirection = 1;
let railScrub = false;
let lastRailMove = 0;
let lastRailTarget = -1;
let railKey = '';
let railThumb = null;
let railTicks = [];
let railIndex = -1;
let activeRailTick = null;
const dayButtons = new Map();
let observedWidth = 0;

const metrics = {
  modelBuilds:0,
  metadataOnlyModels:0,
  workerReady:0,
  layoutInstalls:0,
  rowMounts:0,
  rowUnmounts:0,
  scrollFrames:0,
  rapidScrollFrames:0,
  rapidArrowFrames:0,
  thumbPriorityUpdates:0,
  scrollCorrections:0,
  maxRenderedRows:0,
  lastWorkerBuildMs:0,
  lastMaterializeMs:0
};

const style = document.createElement('style');
style.textContent = `
html.stable-grid-owned{overflow-anchor:none}
html.stable-grid-owned #top-scroll-sentinel,html.stable-grid-owned #scroll-sentinel{display:none!important}
html.stable-grid-owned #files{position:relative!important;display:block!important;min-height:0!important;overflow:visible!important}
.stable-media-plane{position:absolute;inset:0;contain:layout style}
.stable-grid-rows,.stable-grid-headings,.stable-grid-days{position:absolute;inset:0;pointer-events:none}
.stable-grid-row{position:absolute;left:0;right:0;overflow:hidden;contain:layout paint style;pointer-events:auto}
.stable-grid-row>.file-card{position:absolute!important;top:0!important;margin:0!important;min-width:0!important;max-width:none!important;flex:none!important}
.stable-grid-row>.file-card>.thumb{height:100%!important}
.stable-grid-row>.file-card:not(.media-card)>.card-copy{display:none}
.stable-grid-heading{position:absolute;left:2px;right:0;margin:0!important;pointer-events:none}
.stable-grid-heading>.timeline-group-select{pointer-events:auto}
.stable-grid-heading.year-heading{height:31px;display:flex;align-items:center;color:#f1e9e5;font-size:19px;font-weight:760;letter-spacing:-.025em}
.stable-grid-heading.date-heading{height:27px;display:flex;align-items:flex-start;padding-top:2px;color:#cfc5c1;font-size:13px!important;font-weight:700}
.stable-grid-days>.day-group-control{position:absolute;z-index:5;pointer-events:auto}
`;
document.head.append(style);

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));

function interactionActive() {
  return Boolean(window.mochimonoGridInteraction?.active?.()) || performance.now() - lastScrollAt < 180;
}

function rapidMode() {
  return (railScrub && 'rail') || window.mochimonoGridInteraction?.rapidSource?.() || '';
}

function currentWidth() {
  return Math.round(files?.clientWidth || 0);
}

function currentTarget() {
  return Number(mediaSize?.value) || 170;
}

function measureViewport() {
  viewportTop = Math.max(0, commandbar?.getBoundingClientRect().bottom || 0);
  viewportHeight = Math.max(240, innerHeight - viewportTop);
  filesDocumentTop = files ? files.getBoundingClientRect().top + scrollY : 0;
}

function localYForScroll(scrollTop = scrollY) {
  return Math.max(0, Number(scrollTop) + viewportTop - filesDocumentTop);
}

function findFirstRow(targetLayout, y) {
  const tops = targetLayout?.rowTops;
  const heights = targetLayout?.rowHeights;
  if (!tops?.length) return 0;
  let lo = 0;
  let hi = tops.length - 1;
  let answer = hi;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tops[mid] + heights[mid] >= y) {
      answer = mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return answer;
}

function rowRange(targetLayout, startY, endY) {
  if (!targetLayout?.rowTops?.length) return [];
  const first = findFirstRow(targetLayout, Math.max(0, startY));
  const result = [];
  for (let row = first; row < targetLayout.rowTops.length && targetLayout.rowTops[row] <= endY; row++) result.push(row);
  return result;
}

function rowsForScroll(targetLayout, scrollTop, aheadScreens, behindScreens, directional = true) {
  const top = Number(scrollTop) + viewportTop - filesDocumentTop;
  const ahead = viewportHeight * aheadScreens;
  const behind = viewportHeight * behindScreens;
  const start = directional && scrollDirection < 0 ? top - ahead : top - behind;
  const end = directional && scrollDirection < 0 ? top + viewportHeight + behind : top + viewportHeight + ahead;
  const range = {
    start:Math.max(0, start),
    end:Math.min(targetLayout?.totalHeight || 0, end)
  };
  return { range, rows:rowRange(targetLayout, range.start, range.end) };
}

function thumbnailPriorityRange(visibleOnly) {
  const top = scrollY + viewportTop - filesDocumentTop;
  const ahead = visibleOnly ? 0 : viewportHeight * THUMB_AHEAD_SCREENS;
  const behind = visibleOnly ? 0 : viewportHeight * THUMB_BEHIND_SCREENS;
  if (scrollDirection < 0) {
    return {
      top,
      start:Math.max(0, top - ahead),
      end:Math.min(layout?.totalHeight || 0, top + viewportHeight + behind)
    };
  }
  return {
    top,
    start:Math.max(0, top - behind),
    end:Math.min(layout?.totalHeight || 0, top + viewportHeight + ahead)
  };
}

function thumbnailPriorityMoved() {
  return scrollDirection !== lastThumbDirection || Math.abs(scrollY + viewportTop - filesDocumentTop - lastThumbPriorityY) >= viewportHeight * THUMB_PRIORITY_STEP;
}

function syncThumbnailPriority(refresh, visibleOnly) {
  if (!rowLayer?.isConnected) return;
  const range = thumbnailPriorityRange(visibleOnly);

  const visible = [], ahead = [], behind = [];
  const priorityRows = rowRange(layout, range.start, range.end);
  if (scrollDirection < 0) priorityRows.reverse();
  for (const rowId of priorityRows) {
    const row = renderedRows.get(rowId);
    if (!row) continue;
    const top = Number(layout.rowTops[rowId]);
    const bottom = top + Number(layout.rowHeights[rowId]);
    const onScreen = bottom > range.top && top < range.top + viewportHeight;
    const inDirection = scrollDirection < 0 ? bottom <= range.top : top >= range.top + viewportHeight;
    const cards = onScreen ? visible : inDirection ? ahead : behind;
    for (const card of row.children) if (card.classList.contains('media-card')) cards.push(card);
  }

  window.mochimonoThumbnails?.prioritize?.(visible.concat(ahead, behind), { visibleCount:visible.length, refresh });
  lastThumbPriorityY = range.top;
  lastThumbDirection = scrollDirection;
  metrics.thumbPriorityUpdates++;
}

function loadsDuringMotion(mode) {
  return !mode || mode === 'scroll' || mode === 'rail';
}

function scheduleThumbnailPriority(force = false) {
  if (!owned || !layout?.count) return;
  priorityDirty ||= force;
  if (loadsDuringMotion(rapidMode()) && !renderFrame && (priorityDirty || thumbnailPriorityMoved())) renderFrame = requestAnimationFrame(renderCurrent);
}

function itemType(item) {
  return String(item?.[2] || 'other');
}

function iconFor(type) {
  return type === 'audio' ? '♪' : type === 'application' || type === 'text' ? '▤' : '·';
}

function formatBytes(bytes) {
  const units = ['B','KB','MB','GB','TB','PB'];
  let value = Number(bytes) || 0;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${value < 10 && unit ? value.toFixed(2) : value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

function backupBadge(item) {
  const state=String(item?.[7]||'');
  if(!state)return '';
  const value={
    protected:['','Backed up'],
    'backing-up':['↻','Backing up'],
    'needs-backup':['','Needs backup'],
    'remote-only':['☁','Remote only'],
    unlinked:['?','Needs review']
  }[state];
  return value?`<span class="file-backup-badge ${state}" role="img" title="${value[1]}" aria-label="${value[1]}">${value[0]}</span>`:'';
}

function dayKey(ms) {
  if (!ms) return 'unknown';
  const date = new Date(Number(ms));
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
}

function cardMarkup(index, rowHeight) {
  const item = model?.items?.[index];
  if (!item) return '';
  const [hash, filename, type, sourceWidth, sourceHeight, dateMs] = item;
  const width = Number(layout.itemW[index]) || 1;
  const x = Number(layout.itemX[index]) || 0;
  const media = type === 'image' || type === 'video';
  const video = type === 'video';
  const dataWidth = Number(sourceWidth) || Math.max(1, width);
  const dataHeight = Number(sourceHeight) || Math.max(1, rowHeight);
  const ratio = Math.max(.65, Math.min(2.1, dataWidth / dataHeight));
  const common = `data-hash="${escapeHtml(hash)}" data-local-id="${escapeHtml(item[9] || hash)}" data-filename="${escapeHtml(filename)}" data-day="${dayKey(dateMs)}" style="left:${x.toFixed(2)}px;width:${width.toFixed(2)}px;height:${Number(rowHeight).toFixed(2)}px;flex-basis:${width.toFixed(2)}px;--ratio:${ratio}" ${media ? 'aria-label' : 'title'}="${escapeHtml(filename)}"`;

  if (media) {
    return `<button class="file-card media-card ${video ? 'video-card' : ''}" ${common} data-width="${dataWidth}" data-height="${dataHeight}" data-preview-ready="${item[8] ? '1' : '0'}" data-preview-revision="${escapeHtml(item[10] || '')}"><div class="thumb media-thumb"><span class="video-thumb-pending" data-video-thumb="${escapeHtml(hash)}"></span>${video ? '<span class="play-badge">▶</span>' : ''}</div>${backupBadge(item)}</button>`;
  }
  return `<button class="file-card" ${common}><div class="thumb"><div class="file-icon ${escapeHtml(itemType(item))}">${iconFor(itemType(item))}</div></div>${backupBadge(item)}</button>`;
}

function createRow(rowId) {
  const start = Number(layout.rowStarts[rowId]);
  const count = Number(layout.rowCounts[rowId]);
  const height = Number(layout.rowHeights[rowId]) || 1;
  const row = document.createElement('div');
  row.className = 'stable-grid-row';
  row.dataset.stableRow = String(rowId);
  row.style.top = `${Number(layout.rowTops[rowId]).toFixed(2)}px`;
  row.style.height = `${height.toFixed(2)}px`;
  let html = '';
  for (let index = start; index < start + count; index++) html += cardMarkup(index, height);
  row.innerHTML = html;
  insertRow(row, rowId);
  if (reusableCards) {
    for (const placeholder of [...row.children]) {
      const card = reusableCards.get(placeholder.dataset.hash) || reusableCards.get(placeholder.dataset.localId);
      if (!card || card.classList.contains('media-card') !== placeholder.classList.contains('media-card') ||
          card.classList.contains('video-card') !== placeholder.classList.contains('video-card')) continue;
      reusableCards.delete(card.dataset.hash);
      reusableCards.delete(card.dataset.localId);
      const revision = card.dataset.previewRevision;
      const becameReady = placeholder.dataset.previewReady === '1' && card.dataset.previewReady !== '1';
      window.mochimonoThumbnails?.retarget?.(card, placeholder.dataset.hash);
      for (const attribute of placeholder.attributes) {
        if (attribute.name !== 'class') card.setAttribute(attribute.name, attribute.value);
      }
      const previousBadge = card.querySelector('.file-backup-badge');
      const nextBadge = placeholder.querySelector('.file-backup-badge');
      if (previousBadge?.outerHTML !== nextBadge?.outerHTML) {
        previousBadge?.remove();
        if (nextBadge) card.append(nextBadge);
      }
      placeholder.replaceWith(card);
      if (becameReady || revision !== card.dataset.previewRevision) window.mochimonoThumbnails?.previewChanged?.(card);
    }
  }
  return row;
}

function insertRow(row, id) {
  // During layout replacement, old rows are still in the layer. After they
  // are gone, scroll mounts nearly always extend a contiguous run of rows.
  if (!reusableCards) {
    const previous = renderedRows.get(id - 1);
    if (previous) { previous.after(row); return; }
    const next = renderedRows.get(id + 1);
    if (next) { next.before(row); return; }
  }
  for (const sibling of rowLayer.children) {
    if (Number(sibling.dataset.stableRow) > id) {
      rowLayer.insertBefore(row, sibling);
      return;
    }
  }
  rowLayer.append(row);
}

function materializeRows(rowIds, reusePreviews = false) {
  if (!layout || !rowLayer) return;
  const started = performance.now();
  const thumbnails = reusePreviews ? window.mochimonoThumbnails : null;
  let mounted = 0;
  for (const id of rowIds) {
    if (!Number.isInteger(id) || id < 0 || id >= layout.rowTops.length || renderedRows.has(id)) continue;
    const row = createRow(id);
    renderedRows.set(id, row);
    thumbnails?.restorePooledRow(row);
    mounted++;
  }
  if (mounted) {
    metrics.rowMounts += mounted;
    metrics.lastMaterializeMs = performance.now() - started;
    metrics.maxRenderedRows = Math.max(metrics.maxRenderedRows, renderedRows.size);
  }
}

function trimRows(scrollTop = scrollY) {
  if (!owned || !layout) return;
  const top = localYForScroll(scrollTop);
  const first = top - viewportHeight * (scrollDirection < 0 ? KEEP_AHEAD : KEEP_BEHIND);
  const last = top + viewportHeight * (1 + (scrollDirection < 0 ? KEEP_BEHIND : KEEP_AHEAD));
  for (const [row, element] of renderedRows) {
    if (layout.rowTops[row] <= last && layout.rowTops[row] + layout.rowHeights[row] >= first) continue;
    window.mochimonoThumbnails?.release?.(element);
    element.remove();
    renderedRows.delete(row);
    metrics.rowUnmounts++;
  }
}

function groupButton(period, key, label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'timeline-group-select';
  button.dataset.selectPeriod = period;
  button.dataset.periodKey = key;
  button.dataset.periodLabel = label;
  button.setAttribute('aria-label', `Select ${label}`);
  button.innerHTML = `<span class="timeline-check" aria-hidden="true"></span><span>${escapeHtml(label)}</span>`;
  return button;
}

function buildHeaderLayer() {
  const layer = document.createElement('div');
  layer.className = 'stable-grid-headings';
  const fragment = document.createDocumentFragment();
  for (const header of layout.headers || []) {
    const year = Number(header.year);
    const month = Number(header.month);
    const yearHeader = header.kind === 'year';
    const element = document.createElement(yearHeader ? 'h2' : 'h3');
    element.className = `stable-grid-heading ${yearHeader ? 'year-heading' : 'date-heading'}`;
    element.style.top = `${Number(header.top).toFixed(2)}px`;
    const label = yearHeader
      ? year ? String(year) : 'Unknown date'
      : new Date(year, month, 1).toLocaleDateString(undefined, { month:'long' });
    const key = yearHeader ? String(year) : `${year}-${String(month + 1).padStart(2,'0')}`;
    element.append(groupButton(yearHeader ? 'year' : 'month', key, label));
    fragment.append(element);
  }
  layer.append(fragment);
  return layer;
}

function firstDayAt(y) {
  const days = layout?.dayStarts || [];
  let lo = 0;
  let hi = days.length - 1;
  let answer = days.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (Number(days[mid].top) >= y) {
      answer = mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return Math.max(0, answer - 1);
}

function syncDayButtons(range) {
  if (!dayLayer || !layout) return;
  const wanted = new Set();
  const days = layout.dayStarts || [];
  for (let index = firstDayAt(range.start - 30); index < days.length; index++) {
    const day = days[index];
    if (day.top > range.end + 30) break;
    if (day.top < range.start - 30) continue;
    const key = `${day.year}-${String(day.month + 1).padStart(2,'0')}-${String(day.day).padStart(2,'0')}`;
    wanted.add(key);
    if (dayButtons.has(key)) continue;
    const date = new Date(Number(day.year), Number(day.month), Number(day.day));
    const button = groupButton('day', key, dayFormat.format(date));
    button.classList.add('day-group-control');
    button.style.left = `${Number(day.x).toFixed(2)}px`;
    button.style.top = `${(Number(day.top) - 19).toFixed(2)}px`;
    dayButtons.set(key, button);
    dayLayer.append(button);
  }
  for (const [key, button] of dayButtons) {
    if (wanted.has(key)) continue;
    button.remove();
    dayButtons.delete(key);
  }
}

function rowForIndex(index) {
  if (!layout || !Number.isInteger(index) || index < 0 || index >= layout.itemRows.length) return -1;
  return Number(layout.itemRows[index]);
}

function visibleIndex() {
  if (!layout?.rowStarts?.length) return 0;
  const row = findFirstRow(layout, localYForScroll());
  return Number(layout.rowStarts[Math.max(0, row)]) || 0;
}

function railLabel(index) {
  const item = model?.items?.[Math.max(0, Math.min((model?.items?.length || 1) - 1, index))];
  if (!item) return '';
  if (model.sort === 'random') return `${Math.round(index / Math.max(1, model.items.length - 1) * 100)}%`;
  if (model.sort === 'name-asc') return nameRailLabel(item[1]);
  if (model.sort === 'size-desc') return formatBytes(item[6]);
  if (!Number(item[5])) return 'Unknown date';
  const date = new Date(Number(item[5]));
  return Number.isNaN(date.getTime()) ? '' : monthFormat.format(date);
}

function railEntries() {
  const items = model?.items || [];
  if (!items.length || model?.sort === 'random') return [];
  if (model?.sort === 'size-desc') {
    const count = Math.min(18, items.length);
    const indexes = [...new Set(Array.from({ length:count }, (_, i) => Math.round(i * (items.length - 1) / Math.max(1, count - 1))))];
    return indexes.map((index, i) => ({
      index,
      label:formatBytes(items[index]?.[6]),
      short:formatBytes(items[index]?.[6]),
      position:items.length === 1 ? 0 : index / (items.length - 1),
      major:i % 3 === 0 || i === indexes.length - 1
    }));
  }

  if (model.sort === 'name-asc') return nameRailEntries(items, item => item[1]);
  const groups = [];
  let previous = '';
  for (let index = 0; index < items.length; index++) {
    const ms = Number(items[index]?.[5]) || 0;
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) continue;
    const year = ms ? date.getFullYear() : 0;
    const key = `${year}-${date.getMonth()}`;
    if (key === previous) continue;
    previous = key;
    groups.push({
      index,
      year,
      label:ms ? monthFormat.format(date) : 'Unknown date'
    });
  }
  const compact = groups.length > 18;
  let lastYear = null;
  return groups.map(group => {
    const major = !compact || group.year !== lastYear;
    lastYear = group.year;
    return {
      ...group,
      short:compact && major && group.year ? String(group.year) : group.label,
      position:items.length === 1 ? 0 : group.index / (items.length - 1),
      major
    };
  });
}

function ensureRailShell() {
  if (!rail) return;
  const showRail = Boolean(layout?.count);
  rail.hidden = !showRail;
  railIndex = -1;
  document.documentElement.classList.toggle('library-scroll', showRail);
  if (!showRail) {
    railKey = '';
    rail.replaceChildren();
    railThumb = activeRailTick = null;
    railTicks = [];
    return;
  }

  const entries = railEntries();
  const nextKey = entries.map(entry => `${entry.index}:${entry.position.toFixed(5)}:${entry.short}:${entry.major ? 1 : 0}`).join('|');
  if (nextKey !== railKey || !rail.querySelector('#railThumb')) {
    railKey = nextKey;
    rail.innerHTML = `<div class="rail-track"></div>${entries.map(entry => `<button data-index="${entry.index}" class="rail-tick ${entry.major ? 'major' : ''}" style="top:${(entry.position * 100).toFixed(3)}%" title="${escapeHtml(entry.label)}"><span>${escapeHtml(entry.short)}</span></button>`).join('')}<div id="railThumb" class="rail-thumb"><span></span><i></i></div>`;
    railThumb = rail.querySelector('#railThumb');
    railTicks = Array.from(rail.querySelectorAll('.rail-tick'), (element, i) => ({ element, index:entries[i].index }));
    activeRailTick = null;
  }
}

function updateRail() {
  if (!owned || !layout?.count || !rail || rail.hidden) return;
  let index = visibleIndex();
  if (scrollY <= 1) index = 0;
  else if (scrollY + innerHeight >= filesDocumentTop + layout.totalHeight - 1) {
    const page = document.scrollingElement;
    if (scrollY >= page.scrollHeight - page.clientHeight - 1) index = layout.count - 1;
  }
  if (index === railIndex) return;
  railIndex = index;
  if (railThumb) {
    railThumb.style.top = `${(layout.count === 1 ? 0 : index / (layout.count - 1)) * 100}%`;
    const label = railLabel(index);
    if (railThumb.firstElementChild.textContent !== label) railThumb.firstElementChild.textContent = label;
  }
  let lo = 0, hi = railTicks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (railTicks[mid].index < index) lo = mid + 1;
    else hi = mid;
  }
  const after = railTicks[lo], before = railTicks[lo - 1];
  const active = (!after || (before && index - before.index <= after.index - index) ? before : after)?.element;
  if (active !== activeRailTick) {
    activeRailTick?.classList.remove('active');
    active?.classList.add('active');
    activeRailTick = active;
  }
}

function renderCurrent() {
  renderFrame = 0;
  if (!owned || !layout?.count || !plane?.isConnected) return;
  metrics.scrollFrames++;
  const rapid = rapidMode();
  if (rapid) metrics.rapidScrollFrames++;
  if (rapid === 'arrow') metrics.rapidArrowFrames++;

  const needsRows = rowsDirty || rowWindowMoved(rapid);
  if (needsRows) {
    const windowRows = rowsForScroll(layout, scrollY, rapid ? RAPID_AHEAD : MOUNT_AHEAD, rapid ? RAPID_BEHIND : MOUNT_BEHIND);
    materializeRows(windowRows.rows, true);
    mountedStart = windowRows.range.start;
    mountedEnd = windowRows.range.end;
    trimRows();
    if (!rapid) syncDayButtons(windowRows.range);
  }
  if (loadsDuringMotion(rapid) && (needsRows || priorityDirty || thumbnailPriorityMoved())) {
    syncThumbnailPriority(priorityDirty, Boolean(rapid));
    priorityDirty = false;
  }
  rowsDirty = false;
  updateRail();
}

function rowWindowMoved(rapid = rapidMode()) {
  const top = scrollY + viewportTop - filesDocumentTop;
  const ahead = viewportHeight * (rapid ? .5 : THUMB_AHEAD_SCREENS);
  const behind = viewportHeight * (rapid ? .2 : THUMB_BEHIND_SCREENS);
  const start = Math.max(0, top - (scrollDirection < 0 ? ahead : behind));
  const end = Math.min(layout.totalHeight, top + viewportHeight + (scrollDirection < 0 ? behind : ahead));
  return start < mountedStart || end > mountedEnd;
}

function scheduleRows(force = false) {
  if (!owned || !layout?.count) return;
  rowsDirty ||= force;
  if (!renderFrame && (rowsDirty || rowWindowMoved())) renderFrame = requestAnimationFrame(renderCurrent);
}

function makePlane() {
  const nextPlane = document.createElement('div');
  nextPlane.className = 'stable-media-plane';
  const nextRows = document.createElement('div');
  nextRows.className = 'stable-grid-rows';
  const nextHeaders = buildHeaderLayer();
  const nextDays = document.createElement('div');
  nextDays.className = 'stable-grid-days';
  nextPlane.append(nextRows, nextHeaders, nextDays);
  return { plane:nextPlane, rows:nextRows, headers:nextHeaders, days:nextDays };
}

function installEmpty() {
  owned = true;
  layout = { count:0, totalHeight:1, rowTops:new Float32Array(), rowHeights:new Float32Array(), rowStarts:new Uint32Array(), itemRows:new Uint32Array(), headers:[], dayStarts:[] };
  window.mochimonoThumbnails?.clearPriority?.();
  for (const row of renderedRows.values()) window.mochimonoThumbnails?.release?.(row);
  renderedRows.clear();
  dayButtons.clear();
  document.documentElement.classList.add('stable-grid-owned');
  files.className = 'files grid stable-grid-files';
  const exactFolder = model?.exactFolder;
  const folderState = document.documentElement.dataset.exactFolderState;
  const failed = exactFolder && folderState === 'error';
  const sourceStatus = model?.sourceFolderStatus;
  const loading = exactFolder ? folderState === 'loading' : sourceStatus ? sourceStatus === 'loading' :
    document.documentElement.classList.contains('mochimono-library-booting') ||
    (window.mochimonoLocalCatalogLoading === true && !document.querySelector('#search')?.value);
  if ((exactFolder || sourceStatus) && loading) files.setAttribute('aria-busy', 'true');
  else files.removeAttribute('aria-busy');
  files.style.height = loading ? 'auto' : exactFolder && !failed ? '40vh' : '1px';
  if (failed) files.replaceChildren();
  else if (loading && window.mochimonoLibraryLoading) {
    if (!files.querySelector(':scope > .library-skeleton')) files.innerHTML = window.mochimonoLibraryLoading.skeleton();
  } else {
    const empty = document.createElement('div');
    empty.className = loading ? 'empty loading' : 'empty';
    empty.textContent = sourceStatus === 'loading' ? 'Loading folder…' : sourceStatus === 'error' ? 'Couldn’t load this folder.' :
      loading ? 'Loading…' : !exactFolder ? 'No photos or videos match these filters.' :
      folderState === 'ignored' ? 'Folder ignored.' :
      folderState === 'unavailable' ? 'The source is unavailable and there are no indexed photos or videos to show.' :
      folderState === 'no-server-records' ? 'No matching folder records on the Mochimono server.' :
      'No photos or videos to show.';
    files.replaceChildren(empty);
  }
  ensureRailShell();
}

function installLayout(nextLayout) {
  if (!model || nextLayout.generation !== generation) return;
  if (currentWidth() !== buildConfig.width || currentTarget() !== buildConfig.target) {
    build();
    return;
  }
  // Navigation should not wait for the scroll-to-top debounce.
  if (owned && model?.home === buildConfig.model.home && model?.exactFolder === buildConfig.model.exactFolder &&
      !files.hasAttribute('aria-busy') && interactionActive()) {
    pendingLayout = nextLayout;
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(applyPendingLayout, 220);
    return;
  }

  const oldRows = renderedRows;
  const cards = [...oldRows.values()].flatMap(row => [...row.querySelectorAll(':scope > .file-card')]);
  const anchorCard = buildConfig.model.preserveAnchor ? cards.find(card => {
    const rect = card.getBoundingClientRect();
    return rect.bottom > viewportTop && rect.top < innerHeight;
  }) : null;
  const anchor = anchorCard ? { hash:anchorCard.dataset.hash, localId:anchorCard.dataset.localId, top:anchorCard.getBoundingClientRect().top } : null;
  reusableCards = new Map();
  for (const card of cards) {
    reusableCards.set(card.dataset.hash, card);
    if (card.dataset.localId) reusableCards.set(card.dataset.localId, card);
  }
  model = buildConfig.model;
  layout = nextLayout;
  dayButtons.clear();
  dayLayer?.replaceChildren();
  pendingLayout = null;
  renderedRows = new Map();
  owned = true;
  metrics.layoutInstalls++;
  document.documentElement.classList.add('stable-grid-owned');
  files.className = 'files grid stable-grid-files';
  files.style.height = `${Math.ceil(layout.totalHeight)}px`;
  files.removeAttribute('aria-busy');

  if (plane?.isConnected) {
    // Keep the live plane mounted. Reconcile cards into connected rows instead
    // of detaching every decoded image on each import/geometry update.
    const nextHeaders = buildHeaderLayer();
    headerLayer.replaceWith(nextHeaders);
    headerLayer = nextHeaders;
  } else {
    const built = makePlane();
    plane = built.plane;
    rowLayer = built.rows;
    headerLayer = built.headers;
    dayLayer = built.days;
    files.replaceChildren(plane);
  }
  measureViewport();
  let targetScroll = scrollY;
  if (anchor) {
    const index = model.items.findIndex(item => item[0] === anchor.hash || (anchor.localId && item[9] === anchor.localId));
    if (index >= 0) targetScroll = Math.max(0, filesDocumentTop + Number(layout.rowTops[layout.itemRows[index]]) - anchor.top);
  }
  // Recover decoded previews before outgoing rows can evict them from the pool.
  materializeRows(rowsForScroll(layout, targetScroll, MOUNT_AHEAD, MOUNT_BEHIND).rows, true);
  for (const row of oldRows.values()) {
    window.mochimonoThumbnails?.release?.(row);
    row.remove();
  }
  reusableCards = null;
  if (Math.abs(scrollY - targetScroll) > 1) window.scrollTo({ top:targetScroll, behavior:'instant' });
  document.querySelector('#top-scroll-sentinel')?.setAttribute('hidden','');
  document.querySelector('#scroll-sentinel')?.setAttribute('hidden','');
  mountedStart = 0;
  mountedEnd = 0;
  lastThumbPriorityY = -Infinity;
  ensureRailShell();
  if (renderFrame) cancelAnimationFrame(renderFrame);
  rowsDirty = priorityDirty = true;
  renderCurrent();
  window.dispatchEvent(new CustomEvent('mochimono:stable-grid-installed'));
}

function applyPendingLayout() {
  pendingTimer = 0;
  if (!pendingLayout) return;
  if (interactionActive()) {
    pendingTimer = setTimeout(applyPendingLayout, 120);
    return;
  }
  const next = pendingLayout;
  pendingLayout = null;
  installLayout(next);
}

function build() {
  const snapshot = requestedModel || model;
  if (!worker || !snapshot) return;
  if (!snapshot.items.length) {
    model = snapshot;
    generation++;
    building = false;
    pendingLayout = null;
    installEmpty();
    return;
  }
  const width = currentWidth();
  if (width < 200) {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(build, 60);
    return;
  }
  const target = currentTarget();
  if (buildConfig?.generation === generation && buildConfig.model === snapshot &&
      buildConfig.width === width && buildConfig.target === target &&
      (building || pendingLayout || layout?.generation === generation)) return;
  const nextGeneration = ++generation;
  buildConfig = { generation:nextGeneration, width, target, sort:snapshot.sort, gap:ROW_GAP, model:snapshot };
  pendingLayout = null;
  const cached = snapshot.home ? homeLayout : folderLayouts.get(snapshot.exactFolder);
  if (cached && cached.layout.width === width && cached.layout.target === target && sameGeometrySequence(cached.model, snapshot)) {
    if (snapshot.exactFolder) {
      folderLayouts.delete(snapshot.exactFolder);
      folderLayouts.set(snapshot.exactFolder, cached);
    }
    building = true;
    requestAnimationFrame(() => {
      if (generation !== nextGeneration) return;
      building = false;
      installLayout({ ...cached.layout, generation:nextGeneration });
    });
    return;
  }
  building = true;
  metrics.modelBuilds++;
  performance.mark?.(`mochimono-grid-build-${nextGeneration}-start`);
  // Only geometry crosses the thread boundary, not filenames, hashes or badges.
  const geometry = new Float64Array(snapshot.items.length * 2);
  const groups = String(snapshot.sort || '').startsWith('similarity-groups') ? new Int32Array(snapshot.items.length) : null;
  for (let index = 0; index < snapshot.items.length; index++) {
    const item = snapshot.items[index];
    geometry[index * 2] = item[2] === 'image' || item[2] === 'video' ? geometryRatio(item) : 4 / 3;
    geometry[index * 2 + 1] = Number(item[5]) || 0;
    if (groups) groups[index] = Number.isInteger(Number(item[8])) ? Number(item[8]) : -1;
  }
  worker.postMessage({
    type:'build', generation:nextGeneration, geometry, groups,
    config:{ width, target, sort:snapshot.sort, gap:ROW_GAP }
  }, groups ? [geometry.buffer, groups.buffer] : [geometry.buffer]);
}

function geometryRatio(item) {
  const type = String(item?.[2] || '');
  if (type !== 'image' && type !== 'video') return 0;
  const width = Number(item?.[3]) || 0;
  const height = Number(item?.[4]) || 0;
  return width > 0 && height > 0 ? width / height : 0;
}

function sameGeometrySequence(previous, next) {
  if (!previous || !next || previous.sort !== next.sort) return false;
  const before = previous.items;
  const after = next.items;
  if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) return false;
  for (let index = 0; index < before.length; index++) {
    const left = before[index];
    const right = after[index];
    if (String(left?.[9] || left?.[0] || '') !== String(right?.[9] || right?.[0] || '') ||
        String(left?.[1] || '') !== String(right?.[1] || '') ||
        String(left?.[2] || '') !== String(right?.[2] || '') ||
        Math.abs(geometryRatio(left) - geometryRatio(right)) > 1e-6 ||
        Number(left?.[5] || 0) !== Number(right?.[5] || 0) ||
        Number(left?.[6] || 0) !== Number(right?.[6] || 0)) return false;
  }
  return true;
}

function syncRenderedMetadata() {
  if(!layout||!model)return;
  for(const [rowId,row] of renderedRows){
    const start=Number(layout.rowStarts[rowId]);
    const count=Number(layout.rowCounts[rowId]);
    const cards = row.querySelectorAll(':scope > .file-card');
    for(let offset=0;offset<count;offset++){
      const item=model.items[start+offset];
      const card=cards[offset];
      if(!item||!card)continue;
      window.mochimonoThumbnails?.retarget?.(card, item[0]);
      card.dataset.localId = item[9] || item[0];
      const becameReady = item[8] && card.dataset.previewReady !== '1';
      card.dataset.previewReady = item[8] ? '1' : '0';
      const revision = item[10] || '';
      if (becameReady || revision !== (card.dataset.previewRevision || '')) {
        card.dataset.previewRevision = revision;
        window.mochimonoThumbnails?.previewChanged?.(card);
      }
      if (item[3] > 0 && item[4] > 0) {
        card.dataset.width = item[3];
        card.dataset.height = item[4];
      }
      const badge = card.querySelector('.file-backup-badge');
      const html = backupBadge(item);
      if ((badge?.outerHTML || '') !== html) {
        badge?.remove();
        if (html) card.insertAdjacentHTML('beforeend', html);
      }
    }
  }
}

function setModel(snapshot) {
  if (document.documentElement.dataset.exactFolder && !snapshot?.exactFolder) return false;
  if (!snapshot || !Array.isArray(snapshot.items)) {
    release();
    return false;
  }
  if (!files.classList.contains('grid')) {
    files.className = 'files grid';
    files.replaceChildren();
  }
  requestedModel = snapshot;
  if (fileCount) {
    const count = snapshot.items.length;
    const bytes = snapshot.items.reduce((sum, item) => sum + (Number(item[6]) || 0), 0);
    const label = snapshot.countLabel || (count === 1 ? 'file' : 'files');
    const summary = snapshot.sourceFolderStatus ? '' : `${count.toLocaleString()} ${label} · ${formatBytes(bytes)}`;
    if (fileCount.textContent !== summary) fileCount.textContent = summary;
    fileCount.title = snapshot.countTitle || (snapshot.exactFolder
      ? 'Photos and videos in this folder and its subfolders'
      : 'Files in this view');
  }
  if (owned && layout && (!snapshot.items.length || (layout.width === currentWidth() && layout.target === currentTarget())) &&
      sameGeometrySequence(model, snapshot)) {
    generation++;
    building = false;
    pendingLayout = null;
    model = snapshot;
    syncRenderedMetadata();
    scheduleThumbnailPriority(true);
    if (!snapshot.items.length && !layout.count) installEmpty();
    metrics.metadataOnlyModels++;
    return true;
  }
  if (!owned) model = snapshot;
  build();
  return true;
}

function release() {
  generation++;
  building = false;
  model = null;
  requestedModel = null;
  reusableCards = null;
  layout = null;
  pendingLayout = null;
  clearTimeout(pendingTimer);
  pendingTimer = 0;
  if (renderFrame) cancelAnimationFrame(renderFrame);
  renderFrame = 0;
  rowsDirty = priorityDirty = false;
  owned = false;
  plane = null;
  rowLayer = null;
  headerLayer = null;
  dayLayer = null;
  dayButtons.clear();
  window.mochimonoThumbnails?.clearPriority?.();
  for (const element of renderedRows.values()) window.mochimonoThumbnails?.release?.(element);
  renderedRows.clear();
  railKey = '';
  railThumb = activeRailTick = null;
  railTicks = [];
  lastThumbPriorityY = -Infinity;
  document.documentElement.classList.remove('stable-grid-owned');
  files?.style.removeProperty('height');
  files?.removeAttribute('aria-busy');
  railScrub = false;
}

function ensureIndex(index) {
  if (!owned || !layout) return false;
  const row = rowForIndex(Number(index));
  if (row < 0) return false;
  materializeRows([row]);
  return true;
}

function scrollToIndex(index, block = 'center') {
  if (!owned || !layout) return false;
  index = Number(index);
  const row = rowForIndex(index);
  if (row < 0) return false;
  const top = filesDocumentTop + Number(layout.rowTops[row] || 0);
  const height = Number(layout.rowHeights[row] || 0);
  let target = top - viewportTop;
  if (block === 'rail' && index === 0) target = 0;
  else if (block === 'rail' && index === layout.count - 1) {
    const page = document.scrollingElement;
    target = page.scrollHeight - page.clientHeight;
  } else if (block === 'center' || block === 'rail') target -= Math.max(0, (viewportHeight - height) / 2);
  else if (block === 'end') target -= Math.max(0, viewportHeight - height);
  target = Math.max(0, target);
  // Mount only the landing viewport synchronously. The frame fills overscan.
  materializeRows(rowsForScroll(layout, target, 0, 0, false).rows, true);
  window.scrollTo({ top:target, left:0, behavior:'auto' });
  scheduleRows(true);
  return true;
}

function installRail() {
  if (!rail || rail.dataset.stableRail === '1') return;
  rail.dataset.stableRail = '1';
  const indexFromEvent = event => {
    if (!layout?.count) return 0;
    const rect = rail.getBoundingClientRect();
    return Math.round(Math.max(0, Math.min(1, (event.clientY - rect.top) / Math.max(1, rect.height))) * (layout.count - 1));
  };
  const move = (event, final = false) => {
    if (!layout?.count) return;
    const index = indexFromEvent(event);
    const endpoint = index === 0 || index === layout.count - 1;
    const now = performance.now();
    if (!final && (index === lastRailTarget || (!endpoint && now - lastRailMove < 32))) return;
    lastRailMove = now;
    lastRailTarget = index;
    scrollToIndex(index, 'rail');
  };
  rail.addEventListener('pointerdown', event => {
    if (!owned || rail.hidden || event.button !== 0) return;
    railScrub = true;
    rail.classList.add('dragging');
    try { rail.setPointerCapture(event.pointerId); } catch {}
    move(event, true);
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  rail.addEventListener('pointermove', event => {
    if (!owned || !railScrub) return;
    move(event);
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  rail.addEventListener('pointerup', event => {
    if (!owned || !railScrub) return;
    railScrub = false;
    rail.classList.remove('dragging');
    move(event, true);
    priorityDirty = true;
    window.mochimonoThumbnails?.resume?.();
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  const cancelScrub = () => {
    if (!railScrub) return;
    railScrub = false;
    rail.classList.remove('dragging');
    priorityDirty = true;
    scheduleRows(true);
    window.mochimonoThumbnails?.resume?.();
  };
  rail.addEventListener('pointercancel', cancelScrub, true);
  rail.addEventListener('lostpointercapture', cancelScrub, true);
  window.addEventListener('blur', cancelScrub);
}

worker?.addEventListener('message', event => {
  const message = event.data || {};
  if (Number(message.generation) !== generation) return;
  building = false;
  if (message.type === 'error') {
    console.error('Grid geometry build failed.', message.message || 'unknown error');
    return;
  }
  if (message.type !== 'ready' || !model || !buildConfig) return;
  metrics.workerReady++;
  metrics.lastWorkerBuildMs = Number(message.buildMs) || 0;
  try {
    performance.mark?.(`mochimono-grid-build-${generation}-ready`);
    performance.measure?.(`mochimono-grid-build-${generation}`, `mochimono-grid-build-${generation}-start`, `mochimono-grid-build-${generation}-ready`);
  } catch {}
  const nextLayout = {
    generation,
    width:buildConfig.width,
    target:buildConfig.target,
    count:Number(message.count) || 0,
    totalHeight:Number(message.totalHeight) || 1,
    rowStarts:message.rowStarts,
    rowCounts:message.rowCounts,
    rowTops:message.rowTops,
    rowHeights:message.rowHeights,
    itemRows:message.itemRows,
    itemX:message.itemX,
    itemW:message.itemW,
    headers:message.headers || [],
    dayStarts:message.dayStarts || []
  };
  const snapshot = buildConfig.model;
  if (snapshot.home) homeLayout = { model:snapshot, layout:nextLayout };
  else if (snapshot.exactFolder && snapshot.items.length <= 30_000) {
    folderLayouts.delete(snapshot.exactFolder);
    folderLayouts.set(snapshot.exactFolder, { model:snapshot, layout:nextLayout });
    if (folderLayouts.size > 4) folderLayouts.delete(folderLayouts.keys().next().value);
  }
  installLayout(nextLayout);
});

worker?.addEventListener('error', event => {
  building = false;
  console.error('Grid worker failed to load.', event.message || event);
});

window.addEventListener('scroll', () => {
  if (!owned) return;
  const y = scrollY;
  if (Math.abs(y - lastScrollY) > 1) scrollDirection = y > lastScrollY ? 1 : -1;
  lastScrollY = y;
  lastScrollAt = performance.now();
  if (!renderFrame) {
    scheduleRows();
    scheduleThumbnailPriority();
  }
}, { passive:true });

window.addEventListener('resize', () => {
  measureViewport();
  if (!model) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(build, 100);
}, { passive:true });

window.addEventListener('mochimono:media-size', () => {
  if (!model) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(build, 40);
});

window.addEventListener('mochimono:grid-fast-scroll-end', () => scheduleRows(true));

window.addEventListener('mochimono:grid-interaction-end', () => {
  if (pendingLayout) {
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(applyPendingLayout, 30);
  }
  lastThumbPriorityY = -Infinity;
  scheduleRows();
  scheduleThumbnailPriority();
});

if (typeof ResizeObserver === 'function' && files) {
  new ResizeObserver(() => {
    measureViewport();
    scheduleRows(true);
  }).observe(document.querySelector('#browseFolders'));
  new ResizeObserver(entries => {
    const width = Math.round(entries[0]?.contentRect?.width || currentWidth());
    if (!width || width === observedWidth) return;
    observedWidth = width;
    measureViewport();
    if (!model) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(build, 20);
  }).observe(files);
}

window.mochimonoStableGrid = {
  setModel,
  setBaseModel:setModel,
  currentModel:() => model,
  release,
  active:() => owned,
  hasModel:snapshot => owned && !building && model === snapshot,
  owns:() => owned,
  count:() => layout?.count || 0,
  ensureIndex,
  scrollToIndex,
  visibleIndex,
  railLabel,
  syncThumbnails:() => scheduleThumbnailPriority(true),
  scrubbing:() => railScrub,
  state:() => ({
    active:owned,
    building,
    generation,
    rows:layout?.rowTops?.length || 0,
    rendered:renderedRows.size,
    totalHeight:layout?.totalHeight || 0,
    width:buildConfig?.width || 0,
    rapidMode:rapidMode(),
    metrics:{ ...metrics }
  })
};

installRail();
measureViewport();
observedWidth = currentWidth();
