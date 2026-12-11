const viewer = document.querySelector('#viewer');
const stage = document.querySelector('#viewer-stage');
const menu = document.querySelector('#viewer-menu');

if (menu) document.addEventListener('pointerdown', event => {
  if (menu.open && !menu.contains(event.target)) menu.open = false;
}, true);

if (viewer && stage) {
  const style = document.createElement('style');
  style.textContent = `
.viewer:not(.viewer-zoomed-ui):not(.image-optimize-active):not(.video-optimize-active) .viewer-bar,
.viewer:not(.viewer-zoomed-ui):not(.image-optimize-active):not(.video-optimize-active) .viewer-collections,
.viewer.image-optimize-active .viewer-bar,
.viewer.image-optimize-active .viewer-collections,
.viewer.video-optimize-active .viewer-bar,
.viewer.video-optimize-active .viewer-collections{
  opacity:1!important;
  pointer-events:auto!important;
}
.viewer:not(.viewer-zoomed-ui):not(.image-optimize-active):not(.video-optimize-active) .viewer-bar *,
.viewer:not(.viewer-zoomed-ui):not(.image-optimize-active):not(.video-optimize-active) .viewer-collections *,
.viewer.image-optimize-active .viewer-bar *,
.viewer.image-optimize-active .viewer-collections *,
.viewer.video-optimize-active .viewer-bar *,
.viewer.video-optimize-active .viewer-collections *{
  pointer-events:auto!important;
}
.viewer.viewer-zoomed-ui:not(.image-optimize-active):not(.video-optimize-active) .viewer-bar,
.viewer.viewer-zoomed-ui:not(.image-optimize-active):not(.video-optimize-active) .viewer-collections{
  opacity:0!important;
  pointer-events:none!important;
}
.viewer.viewer-zoomed-ui:not(.image-optimize-active):not(.video-optimize-active) .viewer-bar *,
.viewer.viewer-zoomed-ui:not(.image-optimize-active):not(.video-optimize-active) .viewer-collections *{
  pointer-events:none!important;
}
`;
  document.head.append(style);

  function zoomed() {
    return Boolean(
      window.mochimonoViewerPixelZoom?.zoomed?.() ||
      stage.classList.contains('viewer-desktop-zoomed') ||
      stage.classList.contains('viewer-touch-zoomed')
    );
  }

  function optimizing() {
    return viewer.classList.contains('image-optimize-active') || viewer.classList.contains('video-optimize-active');
  }

  function syncChrome() {
    const hide = !viewer.hidden && !optimizing() && zoomed();
    viewer.classList.toggle('viewer-zoomed-ui', hide);
    if (!hide) viewer.classList.remove('viewer-controls-hidden');
  }

  // These observers cannot recurse: syncChrome changes only viewer classes,
  // while we observe only stage classes and viewer.hidden.
  new MutationObserver(syncChrome).observe(stage, {
    attributes:true,
    attributeFilter:['class']
  });
  new MutationObserver(syncChrome).observe(viewer, {
    attributes:true,
    attributeFilter:['hidden']
  });

  window.addEventListener('mochimono:optimize-open', syncChrome);
  window.addEventListener('mochimono:optimize-close', syncChrome);
  syncChrome();

  let closeHint;
  function hintSquishClose() {
    if (viewer.hidden || !optimizing()) return;
    requestAnimationFrame(() => {
      if (viewer.hidden || !optimizing()) return;
      const close = [...viewer.querySelectorAll('[data-opt-card-close], .video-optimize-close')]
        .findLast(button => button.getClientRects().length);
      if (!close) return;
      closeHint?.cancel();
      const highlight = { backgroundColor:'#c9b7ee', color:'#211b2a', boxShadow:'0 0 0 4px #c9b7ee45' };
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      closeHint = close.animate(reduced ? [highlight, highlight] : [{}, { ...highlight, offset:.22 }, {}], {
        duration:750, easing:'ease-out'
      });
    });
  }
  window.addEventListener('popstate', hintSquishClose);
  window.addEventListener('mousedown', event => {
    if (event.button === 3) hintSquishClose();
  }, true);
  window.addEventListener('keydown', event => {
    if (event.key === 'BrowserBack' || (event.altKey && event.key === 'ArrowLeft')) hintSquishClose();
  }, true);
}

if (document.documentElement.classList.contains('client-library')) {
  import('./compression-work-ui.js')
    .then(() => import('./compression-locations-ui.js'))
    .catch(error => console.error('Could not load compression controls', error));
}
import('./compact-rendition-badges.js').catch(error => console.error('Could not load compact rendition badges', error));
import('./viewer-renditions.js').catch(error => console.error('Could not load rendition viewer', error));

// Correct video dimensions from the actual loaded media rather than thumbnail
// metadata, then load one comparison controller. Playback sync, frame pairing,
// zoom and pan intentionally live together so separate controllers cannot fight.
import('./viewer-video-resolution.js').catch(error => console.error('Could not load video resolution correction', error));
import('./video-optimize.js')
  .then(() => import('./video-optimize-presets.js'))
  .then(() => import('./video-optimize-audio.js'))
  .then(() => import('./video-optimize-bitrate.js'))
  .then(() => import('./video-optimize-compact.js'))
  .then(() => import('./video-optimize-polish.js'))
  .then(() => import('./video-optimize-compare-loader.js'))
  .then(() => import('./video-optimize-live-settings.js'))
  .then(() => import('./video-optimize-transport.js'))
  .then(() => import('./compression-presets-ui.js'))
  .then(() => import('./compression-existing-rendition.js'))
  .catch(error => console.error('Could not load video compression UI', error));