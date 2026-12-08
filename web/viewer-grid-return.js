const files = document.querySelector('#files');
const viewer = document.querySelector('#viewer');
const commandbar = document.querySelector('.commandbar');

window.addEventListener('mochimono-viewer-return', event => {
  const grid = window.mochimonoStableGrid;
  const hash = String(event.detail?.hash || '');
  if (!hash || !files?.classList.contains('grid') || !grid?.active?.()) return;
  const card = files.querySelector(`[data-hash="${CSS.escape(hash)}"]`);
  const rect = card?.getBoundingClientRect();
  const top = Math.max(0, commandbar?.getBoundingClientRect().bottom || 0);
  if (!rect || rect.bottom <= top || rect.top >= innerHeight) {
    const index = window.mochimonoLibrary?.filteredHashes?.()?.indexOf(hash) ?? -1;
    if (index < 0 || !grid.scrollToIndex?.(index, 'center')) card?.scrollIntoView({ block:'nearest' });
  }
});

if (viewer) {
  new MutationObserver(() => {
    if (viewer.hidden) window.mochimonoStableGrid?.syncThumbnails?.();
  }).observe(viewer, { attributes:true, attributeFilter:['hidden'] });
}
