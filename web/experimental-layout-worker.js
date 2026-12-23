import { baseMap } from './experimental-base-map.js';
import { colorMap, loadColors } from './experimental-color-map.js';

const FAMILY_WORKER = './ai-family-engine-worker.js';
const FLOW_WORKER = './ai-global-sort-worker-v6.js';
const REV = 'shared-family-v1';

const post = (type, payload = {}) => self.postMessage({ type, ...payload });

function callWorker(path, message, prefix = '') {
  return new Promise((resolve, reject) => {
    const url = new URL(path, import.meta.url);
    url.searchParams.set('v', REV);
    const worker = new Worker(url, { type:'module' });
    const finish = (fn, value) => {
      worker.terminate();
      fn(value);
    };
    worker.onerror = event => finish(reject, new Error(event.message || 'Experimental child worker failed'));
    worker.onmessageerror = () => finish(reject, new Error('Experimental child worker returned unreadable data'));
    worker.onmessage = event => {
      const data = event.data || {};
      if (data.type === 'progress') {
        post('progress', { ...data, detail:prefix && data.detail ? `${prefix}${data.detail}` : data.detail });
        return;
      }
      if (data.type === 'error') {
        const error = new Error(data.error || 'Experimental child worker failed');
        if (data.aborted) error.name = 'AbortError';
        finish(reject, error);
        return;
      }
      if (data.type === 'result') finish(resolve, data.result || {});
    };
    worker.postMessage(message);
  });
}

function groupsFromIds(ids, count) {
  const grouped = new Map();
  if (!ids?.length) return [];
  for (let index = 0; index < Math.min(count, ids.length); index++) {
    const id = Number(ids[index]);
    if (id < 0) continue;
    let group = grouped.get(id);
    if (!group) grouped.set(id, group = []);
    group.push(index);
  }
  return [...grouped.values()].filter(group => group.length > 1);
}


function orderedIndexes(media, order) {
  const byHash = new Map(media.map((item,index) => [item.hash,index]));
  const indexes = [];
  const seen = new Uint8Array(media.length);
  for (const hash of order) {
    const index = byHash.get(hash);
    if (index == null || seen[index]) continue;
    indexes.push(index);
    seen[index] = 1;
  }
  for (let index = 0; index < media.length; index++) if (!seen[index]) indexes.push(index);
  return indexes;
}

function familyQuilt(media, {familyIds, order}) {
  const groups = new Map(), singles = [];
  for (const index of orderedIndexes(media, order)) {
    const id = familyIds[index];
    if (id < 0) singles.push(index);
    else {
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(index);
    }
  }

  const worldW = Math.max(18, Math.ceil(Math.sqrt(media.length * 1.55)));
  const x = new Float32Array(media.length), y = new Float32Array(media.length), renderW = new Float32Array(media.length), renderH = new Float32Array(media.length), labels = [];
  x.fill(-1); y.fill(-1); renderW.fill(1); renderH.fill(1);
  let px = 0, py = 0, rowH = 0;
  const place = (members, label = '') => {
    const width = Math.min(worldW, Math.max(1, Math.ceil(Math.sqrt(members.length * 1.4))));
    const height = Math.max(1, Math.ceil(members.length / width));
    if (px && px + width > worldW) { px = 0; py += rowH + 1; rowH = 0; }
    const ox = px, oy = py;
    for (let position = 0; position < members.length; position++) {
      x[members[position]] = ox + (position % width);
      y[members[position]] = oy + Math.floor(position / width);
    }
    if (label) labels.push({ x:ox, y:oy, w:width, h:height, label });
    px += width + 1;
    rowH = Math.max(rowH, height);
  };
  for (const group of groups.values()) place(group, group.length >= 3 ? `Family · ${group.length}` : '');
  if (singles.length) {
    if (px) { px = 0; py += rowH + 1; rowH = 0; }
    const height = Math.ceil(singles.length / worldW);
    for (let position = 0; position < singles.length; position++) {
      x[singles[position]] = position % worldW;
      y[singles[position]] = py + Math.floor(position / worldW);
    }
    labels.push({ x:0, y:py, w:worldW, h:height, label:'Singles' });
    py += height;
  }
  return {
    kind:'map', x, y, renderW, renderH, worldW, worldH:Math.max(1, py + rowH + 1), labels,
    detail:`Family Quilt · ${groups.size.toLocaleString()} shared families`
  };
}

function rectangleFree(used, x, y, width, height, worldW, worldH) {
  if (x < 0 || y < 0 || x + width > worldW || y + height > worldH) return false;
  for (let yy = y; yy < y + height; yy++) for (let xx = x; xx < x + width; xx++) if (used[yy * worldW + xx]) return false;
  return true;
}
function occupy(used, x, y, width, height, worldW) {
  for (let yy = y; yy < y + height; yy++) for (let xx = x; xx < x + width; xx++) used[yy * worldW + xx] = 1;
}

function compactMap(result, familyResult, media) {
  if (!result?.x?.length || !result?.y?.length) return result;
  const groups = groupsFromIds(familyResult?.familyIds, media.length);
  const grouped = new Uint8Array(media.length);
  for (const group of groups) for (const index of group) grouped[index] = 1;
  const units = [...groups, ...Array.from({ length:media.length }, (_, index) => index).filter(index => !grouped[index]).map(index => [index])];

  let worldW = Math.max(1, Math.ceil(Number(result.worldW) || 1));
  let worldH = Math.max(1, Math.ceil(Number(result.worldH) || 1));
  const metas = units.map((group) => {
    let x = 0, y = 0, count = 0;
    for (const index of group) {
      const px = Number(result.x[index]), py = Number(result.y[index]);
      if (Number.isFinite(px) && Number.isFinite(py) && px >= 0 && py >= 0) { x += px; y += py; count++; }
    }
    return { group, cx:count ? x / count : worldW / 2, cy:count ? y / count : worldH / 2 };
  }).sort((a, b) => b.group.length - a.group.length || a.cy - b.cy || a.cx - b.cx);

  const extra = Math.max(8, Math.ceil(Math.sqrt(media.length) * .08));
  worldW += extra; worldH += extra;
  let used = new Uint8Array(worldW * worldH);

  const rows = [];
  for (const meta of metas) {
    const size = meta.group.length;
    const width = size === 1 ? 1 : Math.ceil(Math.sqrt(size * 1.3));
    const height = Math.max(1, Math.ceil(size / width));
    const wantedX = Math.round(meta.cx - width / 2), wantedY = Math.round(meta.cy - height / 2);
    let found = null;
    for (let radius = 0; radius <= Math.max(worldW, worldH) && !found; radius++) {
      const tests = radius === 0 ? [[wantedX, wantedY]] : [[wantedX-radius,wantedY-radius],[wantedX,wantedY-radius],[wantedX+radius,wantedY-radius],[wantedX+radius,wantedY],[wantedX+radius,wantedY+radius],[wantedX,wantedY+radius],[wantedX-radius,wantedY+radius],[wantedX-radius,wantedY]];
      for (const [x, y] of tests) if (rectangleFree(used, x, y, width, height, worldW, worldH)) { found = [x, y]; break; }
    }
    if (!found) {
      const oldHeight = worldH;
      worldH += height + 2;
      const next = new Uint8Array(worldW * worldH); next.set(used); used = next;
      found = [0, oldHeight + 1];
    }
    const [x, y] = found;
    occupy(used, x, y, width, height, worldW);

    meta.group.sort((a,b) => result.y[a] - result.y[b] || result.x[a] - result.x[b] || a - b);
    for (let p = 0; p < size; p++) {
      const row = rows[y + Math.floor(p / width)] ??= [];
      row[x + p % width] = meta.group[p];
    }
  }
  const detail = `${result.detail} · ${groups.length.toLocaleString()} shared families locked`;
  return packRows(rows, media, detail);
}

function packRows(rows, media, detail) {
  const gap = .018;
  const ratios = media.map(item => Math.max(1, item.width) / Math.max(1, item.height));
  const widths = ratios.map(ratio => Math.max(.5, Math.min(2, ratio)));
  const packed = [];
  let innerWidth = 12;
  for (const row of rows) {
    if (!row) continue;
    const indexes = row.filter(Number.isInteger);
    const sum = indexes.reduce((value,index) => value + widths[index], 0);
    const gaps = gap * (indexes.length - 1);
    innerWidth = Math.max(innerWidth, sum + gaps);
    packed.push({indexes, sum, gaps});
  }
  const x = new Float32Array(media.length), y = new Float32Array(media.length);
  const renderW = new Float32Array(media.length), renderH = new Float32Array(media.length);
  let top = .5;
  for (const {indexes, sum, gaps} of packed) {
    const height = Math.min(1.08, (innerWidth - gaps) / sum);
    let left = .5 + Math.max(0, (innerWidth - sum * height - gaps) / 2);
    for (const index of indexes) {
      const boxW = widths[index] * height;
      x[index] = left + boxW / 2 - .5;
      y[index] = top + height / 2 - .5;
      renderW[index] = Math.min(boxW, height * ratios[index]);
      renderH[index] = Math.min(height, boxW / ratios[index]);
      left += boxW + gap;
    }
    top += height + gap;
  }
  return { kind:'map', x, y, renderW, renderH, worldW:innerWidth+1, worldH:top-gap+.5,
    labels:[], detail:`${detail} · tight aspect packing` };
}

async function mosaic(media, familyIds) {
  const flow = await callWorker(FLOW_WORKER, { action:'sort', payload:{ mode:'flow', media } }, 'Mosaic · ');
  const groups = new Map(), blocks = [];
  for (const index of orderedIndexes(media, flow.order)) {
    const id = familyIds[index];
    if (id < 0) { blocks.push(index); continue; }
    if (!groups.has(id)) {
      const group = [];
      groups.set(id, group);
      blocks.push(group);
    }
    groups.get(id).push(index);
  }
  const detail = groups.size ? `${groups.size.toLocaleString()} shared families locked` : 'shared families ready';
  return { kind:'grid', order:Uint32Array.from(blocks.flat()), detail };
}

async function build({mode, media}) {
  const families = callWorker(FAMILY_WORKER, { action:'build', payload:{ media } }, 'Families · ');
  if (mode === 'color-map') {
    const [colors, result] = await Promise.all([loadColors(media), families]);
    return colorMap(media, colors, result, groupsFromIds(result.hardIds, media.length));
  }
  const result = await families;
  post('progress', { done:media.length, total:media.length, detail:`Building ${mode.replaceAll('-', ' ')} with shared families…`, stage:'layout' });
  if (mode === 'mosaic') return mosaic(media, result.familyIds);
  if (mode === 'family-quilt') return familyQuilt(media, result);
  if (mode === 'atlas' || mode === 'time-appearance') return compactMap(await baseMap(mode, media), result, media);
  throw new Error(`Unknown experimental layout: ${mode}`);
}

self.onmessage = async ({data}) => {
  if (data.action !== 'build') return;
  try {
    const result = await build(data.payload);
    const transfer = result.kind === 'grid' ? [result.order] : [result.x, result.y, result.renderW, result.renderH];
    self.postMessage({ type:'result', result }, transfer.map(array => array.buffer));
  } catch (error) {
    post('error', { error:String(error.message || error) });
  }
};
