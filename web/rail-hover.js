import { normalizeText } from './search-query.js';

export const nameRailLabel = name => normalizeText(name).match(/^\p{L}/u)?.[0].toLocaleUpperCase() || '#';

export function nameRailEntries(items, filename) {
  const entries = [];
  const seen = new Set();
  for (let index = 0; index < items.length; index++) {
    const label = nameRailLabel(filename(items[index]));
    if (seen.has(label)) continue;
    seen.add(label);
    const position = index / Math.max(1, items.length - 1);
    if (!entries.length || position - entries.at(-1).position >= .04) entries.push({ index, label, short:label, position, major:true });
  }
  return entries;
}

// Preview the same item-index mapping used by rail scrubbing, without scrolling.
export function installRailHover(rail, count, labelAt) {
  const preview = document.createElement('div');
  preview.className = 'rail-hover-label';
  preview.hidden = true;
  preview.setAttribute('aria-hidden', 'true');
  preview.innerHTML = '<span></span><i></i>';
  const text = preview.querySelector('span');
  const dateRail = rail.id === 'dateRail';

  function hide() {
    preview.hidden = true;
  }

  function show(event) {
    if (event.pointerType === 'touch' || rail.hidden) return hide();
    const total = count();
    if (!total) return hide();
    const rect = rail.getBoundingClientRect();
    const pointerY = event.clientY - rect.top;
    if (dateRail && (pointerY < 0 || pointerY > rect.height || event.clientX < rect.left || event.clientX > rect.right)) return hide();
    const y = Math.max(0, Math.min(rect.height, pointerY));
    const index = Math.round(y / Math.max(1, rect.height) * (total - 1));
    const label = labelAt(index);
    if (!label) return hide();
    // Rail contents can be rebuilt when the sort or filters change.
    if (preview.parentNode !== rail) rail.append(preview);
    if (text.textContent !== label) text.textContent = label;
    preview.style.top = `${y}px`;
    preview.hidden = false;
  }

  rail.addEventListener('pointerenter', show);
  rail.addEventListener('pointerleave', hide);
  rail.addEventListener('lostpointercapture', () => {
    if (!rail.matches(':hover')) hide();
  });
  rail.addEventListener('pointercancel', hide);
  // Capture before scrub handlers, which stop propagation during dragging.
  for (const type of ['pointermove', 'pointerdown']) {
    document.addEventListener(type, event => {
      if (rail.contains(event.target)) show(event);
    }, true);
  }
  window.addEventListener('blur', hide);
}
