const files = document.querySelector('#files');

if (files) {
  const style = document.createElement('style');
  style.textContent = `
.compact-rendition-badge{position:absolute;z-index:5;right:6px;bottom:6px;display:flex;width:18px;height:18px;align-items:center;justify-content:center;border:1px solid rgba(255,255,255,.18);border-radius:6px;background:rgba(17,16,17,.82);color:#e7e1dd;font-size:8px;font-weight:800;line-height:1;box-shadow:0 1px 5px rgba(0,0,0,.3);pointer-events:none}.file-row .compact-rendition-badge{position:static;width:17px;height:17px;margin-left:5px;flex:0 0 auto}.file-card:not(.media-card) .compact-rendition-badge{top:6px;bottom:auto}
`;
  document.head.append(style);

  const itemSelector = '[data-hash]';
  let frame = 0;
  function decorate() {
    frame = 0;
    for (const item of files.querySelectorAll(itemSelector)) {
      const status = item.querySelector(':scope > .file-row-status') || item;
      const badge = status.querySelector(':scope > .compact-rendition-badge');
      if (!window.mochimonoLibrary?.file(item.dataset.hash)?.compactHash) {
        badge?.remove();
      } else if (!badge) {
        const node = document.createElement('span');
        node.className = 'compact-rendition-badge';
        node.textContent = 'S';
        node.title = 'Squished version available';
        status.append(node);
      }
    }
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(decorate);
  }

  new MutationObserver(records => {
    if (records.some(record => record.type === 'attributes' || [...record.addedNodes].some(node =>
      node instanceof Element && (node.matches(itemSelector) || node.querySelector(itemSelector))))) schedule();
  }).observe(files, { childList:true, subtree:true, attributes:true, attributeFilter:['data-hash'] });
  window.addEventListener('mochimono:grid-model', schedule);
  window.addEventListener('mochimono:browse-results', schedule);
  window.addEventListener('mochimono:catalog-updated', schedule);
  schedule();
}
