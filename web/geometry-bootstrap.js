// Thumbnail discovery is the only source of dimensions missing from the catalog.
export const dimensions = new Map();
const missing = new Set();
const viewer = document.querySelector('#viewer');
let current;
let timer = 0;
let pending = false;

export function clearGeometryRefresh() {
  clearTimeout(timer);
  timer = 0;
  pending = false;
  current = null;
  missing.clear();
}

export function enrichGeometry(snapshot) {
  clearGeometryRefresh();
  if (!snapshot?.items) return snapshot;
  if (!window.mochimonoCatalogCache) {
    window.mochimonoGridModel = snapshot;
    return snapshot;
  }
  let items;
  for (let i = 0; i < snapshot.items.length; i++) {
    const item = snapshot.items[i];
    if (item[3] > 0 && item[4] > 0) continue;
    const known = dimensions.get(item[0]);
    if (known) {
      items ||= snapshot.items.slice();
      items[i] = [...item];
      items[i][3] = known.width;
      items[i][4] = known.height;
    } else if (item[2] === 'image' || item[2] === 'video') missing.add(item[0]);
  }
  current = items ? { ...snapshot, items } : snapshot;
  window.mochimonoGridModel = current;
  return current;
}

function refresh() {
  timer = 0;
  if (!pending || window.mochimonoGridModel !== current) return;
  if (window.mochimonoGridInteraction?.active?.() || viewer?.hidden === false) return;
  const snapshot = enrichGeometry({ ...current, preserveAnchor:true });
  window.mochimonoStableGrid.setBaseModel(snapshot);
}

export function rememberDimensions(hash, width, height) {
  const previous = dimensions.get(hash);
  if (previous?.width === width && previous?.height === height) return false;
  dimensions.set(hash, { width, height });
  if (missing.delete(hash)) {
    pending = true;
    if (!timer) timer = setTimeout(refresh, 1000);
  }
  window.mochimonoCatalogCache?.rememberDimensions(hash, width, height);
  return true;
}

function resume() {
  if (pending && !timer) timer = setTimeout(refresh, 500);
}
window.addEventListener('mochimono:grid-interaction-end', resume);
if (viewer) new MutationObserver(() => {
  if (viewer.hidden) resume();
}).observe(viewer, { attributes:true, attributeFilter:['hidden'] });
window.mochimonoGeometryBootstrap = { state:() => ({ known:dimensions.size, unresolved:missing.size, pending }) };
