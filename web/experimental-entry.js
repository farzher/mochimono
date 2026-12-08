const viewer = document.querySelector('#viewer');
let imageTools = null;
let sensitiveTools = null;

async function loadImageTools() {
  if (imageTools) return imageTools;
  imageTools = (async () => {
    for (const path of [
      './image-optimize-cloud-fallback.js',
      './image-optimize.js',
      './image-optimize-dual.js',
      './image-optimize-dual-polish.js',
      './image-optimize-zoom.js',
      './image-optimize-compact.js'
    ]) await import(path);
  })().catch(error => {
    imageTools = null;
    console.warn('Experimental image tools unavailable', error);
  });
  return imageTools;
}

async function loadSensitiveTools() {
  if (sensitiveTools) return sensitiveTools;
  sensitiveTools = (async () => {
    await import('./sensitive-scan.js');
    await import('./sensitive-ui.js');
    if (new URL(location.href).searchParams.has('debug')) await import('./sensitive-debug.js');
  })().catch(error => {
    sensitiveTools = null;
    console.warn('Sensitive media tools unavailable', error);
  });
  return sensitiveTools;
}

if (viewer && document.documentElement.classList.contains('client-library')) {
  const loadForViewer = () => { if (!viewer.hidden) void loadImageTools(); };
  new MutationObserver(loadForViewer).observe(viewer, { attributes:true, attributeFilter:['hidden'] });
  loadForViewer();
}

function watchTagManager() {
  const manager = document.querySelector('.tag-manager');
  if (!manager) return false;
  const maybeLoad = () => { if (manager.open) void loadSensitiveTools(); };
  new MutationObserver(maybeLoad).observe(manager, { attributes:true, attributeFilter:['open'] });
  maybeLoad();
  return true;
}

if (document.documentElement.classList.contains('client-library') && !watchTagManager()) {
  const observer = new MutationObserver(() => {
    if (!watchTagManager()) return;
    observer.disconnect();
  });
  observer.observe(document.body, { childList:true, subtree:true });
}

window.mochimonoExperimental = {
  loadImageTools,
  loadSensitiveTools
};
