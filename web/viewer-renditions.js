import { previewUrl } from './preview-url.js';
import { clientMetadata, hostedViewerDetails, invalidateHostedViewerDetails, viewerSignal, watchViewerImage } from './library-app.js';

const CLIENT = document.documentElement.classList.contains('client-library');
const viewer = document.querySelector('#viewer');
const viewerOpen = document.querySelector('#viewer-open');
const viewerMedia = document.querySelector('#viewer-media');
const viewerMeta = document.querySelector('#viewer-meta');
const actions = viewer?.querySelector('.viewer-actions');
const menuActions = document.querySelector('#viewer-menu > div');

if (viewer && viewerOpen && viewerMedia && viewerMeta && actions) {
  const style = document.createElement('style');
  style.textContent = `
.viewer-renditions{display:inline-flex;flex:none;align-items:center;gap:2px;height:30px;padding:2px;border:1px solid #ffffff26;border-radius:7px;background:#ffffff08}
.viewer-renditions[hidden],.viewer-renditions button[hidden]{display:none!important}
.viewer-renditions button{height:24px;padding:0 8px;border:0;border-radius:4px;background:transparent;color:var(--viewer-secondary-text);font-size:11px;font-weight:550}
.viewer-renditions button.active{background:#ffffff2b;color:#fff;box-shadow:inset 0 0 0 1px #ffffff16}
.viewer-renditions button:not(.active):hover{background:#ffffff14;color:#fff}
@media(max-width:700px){.viewer-renditions button{padding:0 6px}}
`;
  document.head.append(style);

  const switcher = document.createElement('div');
  switcher.className = 'viewer-renditions';
  switcher.setAttribute('role', 'group');
  switcher.setAttribute('aria-label', 'Media version');
  switcher.hidden = true;
  switcher.innerHTML = '<button type="button" data-rendition="thumbnail" aria-pressed="false">Thumbnail</button><button type="button" data-rendition="original" class="active" aria-pressed="true">Original</button><button type="button" data-rendition="compact" aria-pressed="false" hidden>Squished</button>';
  (actions.querySelector('.viewer-optimize-trigger') || viewerOpen).before(switcher);

  const thumbnailButton = switcher.querySelector('[data-rendition="thumbnail"]');
  const compactButton = switcher.querySelector('[data-rendition="compact"]');

  const removeCompact = document.createElement('button');
  removeCompact.type = 'button';
  removeCompact.className = 'viewer-menu-action';
  removeCompact.textContent = 'Remove squished';
  removeCompact.hidden = true;
  menuActions?.querySelector('#delete')?.before(removeCompact);

  let generation = 0;
  let currentHash = '';
  let rendition = null;
  let mode = 'original';
  let originalMeta = '';
  let originalImageFull = '';
  let originalThumbnail = '';
  let requestedHash = '', requestedSignal;

  const hash = () => viewerOpen.getAttribute('href')?.match(/\/api\/objects\/([a-f0-9]{64})/)?.[1] || '';
  const bytes = value => {
    const units = ['B','KB','MB','GB','TB'];
    let amount = Math.max(0, Number(value) || 0);
    let unit = 0;
    while (amount >= 1000 && unit < units.length - 1) { amount /= 1000; unit++; }
    return `${amount < 10 && unit ? amount.toFixed(1) : Math.round(amount)} ${units[unit]}`;
  };

  async function readJson(path, signal) {
    const response = await fetch(path, { cache:'no-store', signal, priority:'low' });
    if (!response.ok) return null;
    return response.json().catch(() => null);
  }

  async function readRendition(originalHash, signal) {
    if (!CLIENT) return (await hostedViewerDetails(originalHash, signal)).rendition;
    const local = await readJson(`/api/renditions/${encodeURIComponent(originalHash)}`, signal);
    if (local?.rendition) return { ...local.rendition, remote:false };
    const remote = await clientMetadata(signal => readJson(`/api/representations/${encodeURIComponent(originalHash)}/rendition`, signal), { signal });
    return remote?.rendition ? { ...remote.rendition, remote:true } : null;
  }

  function compactUrl() {
    if (!rendition || !currentHash) return '';
    return rendition.remote
      ? `/api/representations/${encodeURIComponent(currentHash)}/compact?v=${encodeURIComponent(rendition.hash)}`
      : `/api/renditions/file?original=${encodeURIComponent(currentHash)}&v=${encodeURIComponent(rendition.hash)}`;
  }

  function thumbnailUrl() {
    if (!currentHash) return '';
    return originalThumbnail || previewUrl(currentHash);
  }

  function currentMediaMode() {
    const image = viewerMedia.querySelector(':scope > img');
    if (image) {
      const src = image.currentSrc || image.src || '';
      if (image.hasAttribute('data-full-src') || src.includes('/api/thumbs/')) return 'thumbnail';
      if (src.includes('/api/renditions/') || /\/api\/representations\/[^/]+\/compact(?:\?|$)/.test(src)) return 'compact';
      if (src.includes('/api/objects/')) return 'original';
    }
    const video = viewerMedia.querySelector(':scope > video');
    if (video) {
      const src = video.currentSrc || video.src || '';
      if (src.includes('/api/renditions/') || /\/api\/representations\/[^/]+\/compact(?:\?|$)/.test(src)) return 'compact';
      if (src.includes('/api/objects/')) return 'original';
    }
    return '';
  }

  function setButtons() {
    const hasImage = Boolean(viewerMedia.querySelector(':scope > img'));
    thumbnailButton.hidden = !hasImage;
    compactButton.hidden = !rendition;
    for (const button of switcher.querySelectorAll('[data-rendition]')) {
      const active = button.dataset.rendition === mode;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    const choices = Number(hasImage) + 1 + Number(Boolean(rendition));
    switcher.hidden = viewer.hidden || !currentHash || choices < 2;
    removeCompact.hidden = !rendition;
  }

  function originalDate() {
    const parts = String(originalMeta || '').split('·').map(part => part.trim()).filter(Boolean);
    const last = parts.at(-1) || '';
    if (/^\d[\d,]*×\d[\d,]*$/.test(last) || /^\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB)$/i.test(last)) return '';
    return last;
  }

  function compactMeta() {
    if (!rendition) return originalMeta;
    const resolution = rendition.width && rendition.height ? `${Number(rendition.width).toLocaleString()}×${Number(rendition.height).toLocaleString()}` : '';
    return [bytes(rendition.size), resolution, originalDate()].filter(Boolean).join(' · ');
  }

  function rememberOriginalImage(image) {
    if (!image) return;
    const src = image.currentSrc || image.src || '';
    if (!originalThumbnail && src.includes('/api/thumbs/')) originalThumbnail = src;
    if (!originalImageFull) originalImageFull = image.dataset.fullSrc || `/api/objects/${encodeURIComponent(currentHash)}`;
  }

  function replaceImage(image, src) {
    const next = image.cloneNode(false);
    next.removeAttribute('src');
    next.removeAttribute('data-full-src');
    next.removeAttribute('data-viewer-full-failed');
    next.removeAttribute('data-viewer-preview-pending');
    viewerMedia.querySelector('.viewer-image-placeholder')?.remove();
    image.replaceWith(next);
    watchViewerImage(next);
    next.src = src;
    return next;
  }

  async function swapVideo(video, nextSrc) {
    const time = Number(video.currentTime) || 0;
    const paused = video.paused;
    const volume = video.volume;
    const muted = video.muted;
    const rate = video.playbackRate;
    video.src = nextSrc;
    video.load();
    await new Promise(resolve => {
      if (video.readyState >= 1) return resolve();
      video.addEventListener('loadedmetadata', resolve, { once:true });
      setTimeout(resolve, 1500);
    });
    try { video.currentTime = Math.min(time, Number(video.duration) || time); } catch {}
    video.volume = volume;
    video.muted = muted;
    video.playbackRate = rate;
    if (!paused) video.play().catch(() => {});
  }

  async function show(next) {
    if (!currentHash || !['thumbnail','original','compact'].includes(next)) return;
    if (next === 'compact' && !rendition) return;
    const image = viewerMedia.querySelector(':scope > img');
    const video = viewerMedia.querySelector(':scope > video');
    if (next === 'thumbnail' && !image) return;

    mode = next;
    setButtons();

    if (image) {
      rememberOriginalImage(image);
      const src = next === 'thumbnail'
        ? thumbnailUrl()
        : next === 'compact'
          ? compactUrl()
          : originalImageFull || `/api/objects/${encodeURIComponent(currentHash)}`;
      replaceImage(image, src);
    } else if (video) {
      await swapVideo(video, next === 'compact'
        ? compactUrl()
        : `/api/objects/${encodeURIComponent(currentHash)}`);
    }
    viewerMeta.textContent = next === 'compact' ? compactMeta() : originalMeta;
    setButtons();
  }

  async function removeCurrentCompact() {
    const originalHash = currentHash;
    if (!originalHash || !rendition) return;
    if (mode === 'compact') await show('original');
    if (CLIENT) await fetch(`/api/renditions/${encodeURIComponent(originalHash)}`, { method:'DELETE' }).catch(() => {});
    const removed = await fetch(`/api/representations/${encodeURIComponent(originalHash)}/rendition`, { method:'DELETE' }).catch(() => null);
    rendition = null;
    if (mode === 'compact') mode = 'original';
    setButtons();
    if (removed?.ok) {
      if (CLIENT) {
        if (window.mochimonoLibrary?.file(originalHash)) window.mochimonoLibrary.upsert({ hash:originalHash, compactHash:null });
      } else void window.mochimonoLibrary?.refresh?.().catch(() => {});
    }
    window.dispatchEvent(new CustomEvent('mochimono:work-changed', { detail:{ originalHash, removedCompact:true } }));
  }

  async function sync() {
    if (!viewer.hidden && window.mochimonoViewerPerformance?.defer?.(sync)) return;
    const nextHash = hash();
    const signal = viewerSignal();
    if (CLIENT && !viewer.hidden && nextHash && requestedHash === nextHash && requestedSignal === signal) return;
    const serial = ++generation;
    if (viewer.hidden || !nextHash) {
      switcher.hidden = true;
      removeCompact.hidden = true;
      currentHash = requestedHash = '';
      rendition = null;
      return;
    }
    if (nextHash !== currentHash) {
      currentHash = nextHash;
      rendition = null;
      originalImageFull = '';
      originalThumbnail = '';
      originalMeta = viewerMeta.textContent;
      const image = viewerMedia.querySelector(':scope > img');
      if (image) rememberOriginalImage(image);
      mode = currentMediaMode() || 'original';
      setButtons();
    } else if (mode === 'original') {
      originalMeta = viewerMeta.textContent;
    }
    requestedHash = nextHash;
    requestedSignal = signal;
    const found = await readRendition(nextHash, signal).catch(() => null);
    if (signal?.aborted || serial !== generation || nextHash !== hash()) return;
    rendition = found;
    if (!rendition && mode === 'compact') {
      mode = 'original';
      viewerMeta.textContent = originalMeta;
    }
    if (!CLIENT) syncMediaMode();
    setButtons();
  }

  function syncMediaMode() {
    if (!currentHash || currentHash !== hash()) return;
    const detected = currentMediaMode();
    if (!detected) return;
    mode = detected;
    if (detected === 'original' && CLIENT) originalMeta = viewerMeta.textContent;
    else if (detected === 'original') viewerMeta.textContent = originalMeta;
    else if (detected === 'compact' && rendition && !CLIENT) viewerMeta.textContent = compactMeta();
    setButtons();
  }
  viewerMedia.addEventListener('load', event => {
    if (event.target instanceof HTMLImageElement) syncMediaMode();
  }, true);
  viewerMedia.addEventListener('loadedmetadata', event => {
    if (!CLIENT && event.target instanceof HTMLVideoElement) syncMediaMode();
  }, true);

  switcher.addEventListener('click', event => {
    const button = event.target.closest('[data-rendition]');
    if (button && button.dataset.rendition !== mode) show(button.dataset.rendition).catch(error => console.warn('Could not switch rendition', error));
  });
  removeCompact.addEventListener('click', () => removeCurrentCompact().catch(error => console.warn('Could not remove squished rendition', error)));

  document.addEventListener('click', event => {
    const trigger = event.target.closest('.viewer-optimize-trigger');
    if (!trigger || mode === 'original') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    show('original').then(() => requestAnimationFrame(() => trigger.click())).catch(() => {});
  }, true);

  const viewerRenditionChanges = new MutationObserver(() => requestAnimationFrame(() => sync().catch(() => {})));
  viewerRenditionChanges.observe(viewerOpen, { attributes:true, attributeFilter:['href'] });
  viewerRenditionChanges.observe(viewer, { attributes:true, attributeFilter:['hidden'] });
  window.addEventListener('mochimono:work-changed', () => {
    requestedHash = '';
    if (!CLIENT) invalidateHostedViewerDetails();
    sync().catch(() => {});
  });
  if (!CLIENT) window.addEventListener('mochimono:catalog-updated', () => sync().catch(() => {}));
  sync().catch(() => {});
}
