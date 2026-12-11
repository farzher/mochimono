import { hostedDb, hostedFetch, hostedLibrary, idbDone, idbResult } from './hosted-cache.js';

export function supportsOpeningTimeline(params) {
  return params.get('sort') === 'date-desc' && [...params.keys()].every(key => ['sort','type','sensitive'].includes(key));
}

const base = '/api/browse/timeline';
const dateFormat = new Intl.DateTimeFormat(undefined, { year:'numeric', month:'short', timeZone:'UTC' });
const label = month => month === '0000-00' ? 'Unknown date' : dateFormat.format(new Date(`${month}-01T00:00:00Z`));

async function get(library, params, signal, timeout) {
  const response = await hostedFetch(`${base}?${params}`, library, { signal:AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
  return response.status === 200 ? response.json() : null;
}

async function cachedMonths(library, key) {
  const db = await hostedDb(library);
  if (!db) return null;
  const value = await idbResult(db.transaction('state').objectStore('state').get(key));
  return hostedLibrary() === library && Date.now() - value?.at < 86_400_000 ? value.months : null;
}

async function saveMonths(library, key, months) {
  const db = await hostedDb(library);
  if (!db || hostedLibrary() !== library) return;
  const tx = db.transaction('state', 'readwrite');
  tx.objectStore('state').put({ at:Date.now(), months }, key);
  await idbDone(tx);
}

export async function openHostedTimeline(library, params, signal, paint) {
  if (!library || !supportsOpeningTimeline(params)) return null;
  const key = `opening-timeline:${params}`;
  const live = get(library, params, signal, 2000).catch(() => null).then(data => {
    if (!signal.aborted && data?.months) void saveMonths(library, key, data.months).catch(() => {});
    return data?.months;
  });
  const months = await cachedMonths(library, key).catch(() => null) ?? await live;
  if (signal.aborted || hostedLibrary() !== library || !months?.length) return null;

  let total = 0, previousYear;
  const entries = months.map(({month, count}) => {
    const start = total;
    total += count;
    return { month, start, count };
  });
  const rail = document.createElement('nav');
  rail.id = 'openingDateRail';
  rail.className = 'date-rail';
  rail.tabIndex = 0;
  rail.setAttribute('role', 'slider');
  rail.setAttribute('aria-label', 'Browse timeline');
  rail.setAttribute('aria-orientation', 'vertical');
  rail.setAttribute('aria-valuemin', '0');
  rail.setAttribute('aria-valuemax', String(entries.length - 1));
  const track = document.createElement('div');
  track.className = 'rail-track';
  rail.append(track);
  const position = entry => `${entry.start / Math.max(1, total - 1) * 100}%`;
  for (const entry of entries) {
    const year = entry.month.slice(0, 4);
    if (year === previousYear) continue;
    previousYear = year;
    const tick = document.createElement('div');
    tick.className = 'rail-tick major';
    tick.style.top = position(entry);
    const text = document.createElement('span');
    text.textContent = year === '0000' ? 'Unknown' : year;
    tick.append(text);
    rail.append(tick);
  }
  const thumb = document.createElement('div');
  thumb.className = 'rail-thumb';
  const text = document.createElement('span');
  thumb.append(text, document.createElement('i'));
  rail.append(thumb);
  document.querySelector('#dateRail').before(rail);

  let selected = -1, request, timer, pointer;
  let pending, resolvePending, resolveFirst;
  const first = new Promise(resolve => { resolveFirst = resolve; });
  function select(index, delay = 90) {
    if (index === selected) return;
    selected = index;
    const entry = entries[index];
    const name = label(entry.month);
    text.textContent = name;
    thumb.style.top = position(entry);
    rail.setAttribute('aria-valuenow', String(index));
    rail.setAttribute('aria-valuetext', `${name}, ${entry.count.toLocaleString()} files`);
    request?.abort();
    clearTimeout(timer);
    resolvePending?.();
    pending = new Promise(resolve => { resolvePending = resolve; });
    const finish = resolvePending;
    timer = setTimeout(async () => {
      const controller = new AbortController();
      request = controller;
      const query = new URLSearchParams(params);
      query.set('month', entry.month);
      try {
        const data = await get(library, query, controller.signal, 4500);
        if (!controller.signal.aborted && !signal.aborted && hostedLibrary() === library && data?.files?.length) {
          paint(data.files);
        }
      } catch {} finally {
        finish();
        if (!controller.signal.aborted) resolveFirst();
      }
    }, delay);
  }
  function scrub(event) {
    const {top,height} = rail.getBoundingClientRect();
    const rank = Math.round(Math.min(1, Math.max(0, (event.clientY - top) / Math.max(1,height))) * (total - 1));
    let lo = 0, hi = entries.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (entries[mid].start <= rank) lo = mid;
      else hi = mid;
    }
    select(lo);
  }
  rail.onpointerdown = event => {
    if (event.button !== 0 || pointer !== undefined) return;
    pointer = event.pointerId;
    rail.setPointerCapture(pointer);
    scrub(event);
  };
  rail.onpointermove = event => { if (event.pointerId === pointer) scrub(event); };
  rail.onpointerup = event => { if (event.pointerId === pointer) scrub(event); };
  rail.onlostpointercapture = () => { pointer = undefined; };
  rail.onkeydown = event => {
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1 :
      event.key === 'ArrowDown' ? Math.min(entries.length - 1, selected + 1) : event.key === 'ArrowUp' ? Math.max(0, selected - 1) : null;
    if (index !== null) { event.preventDefault(); select(index); }
  };
  function close() {
    request?.abort();
    clearTimeout(timer);
    rail.remove();
    signal.removeEventListener('abort', close);
    resolvePending?.();
    resolveFirst();
  }
  signal.addEventListener('abort', close, { once:true });
  select(0);
  async function settle() {
    let requestDone;
    do { requestDone = pending; await requestDone; } while (requestDone !== pending && !signal.aborted);
  }
  return { first, settle, close };
}
