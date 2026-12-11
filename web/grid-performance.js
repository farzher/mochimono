const viewer = document.querySelector('#viewer');
const app = document.querySelector('#app');
const CLIENT = document.documentElement.classList.contains('client-library');

// The grid owns its geometry. Browser anchoring and independent scroll repairs
// must not compete with it.
document.documentElement.style.overflowAnchor = 'none';

const PAGE_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End']);
const VERTICAL_ARROWS = new Set(['ArrowUp', 'ArrowDown']);
const RAPID_SCROLL_PAGES_PER_SECOND = 3;
const RAPID_SCROLL_SAMPLE_MS = 48;
const RAPID_SCROLL_SETTLE_MS = 95;
const RAPID_KEY_WATCHDOG_MS = 900;

let active = false;
let until = 0;
let timer = 0;
let lastThumbnailActivity = 0;
let rapid = false;
let rapidSource = '';
let rapidTimer = 0;
let keyWatchdog = 0;
let velocityUntil = 0;
let pagingUntil = 0;
let lastScrollY = scrollY;
let lastScrollAt = performance.now();
let pagesPerSecond = 0;
let pageRepeated = false;
let arrowRepeated = false;
const heldPageKeys = new Set();
const heldArrowKeys = new Set();

function noteThumbnailActivity() {
  if (!CLIENT) return;
  const now = Date.now();
  if (now - lastThumbnailActivity < 1400) return;
  lastThumbnailActivity = now;
  fetch('/api/thumbnail-activity', { method:'POST', keepalive:true }).catch(() => {});
}

function finish() {
  timer = 0;
  const wait = until - performance.now();
  if (wait > 0) {
    timer = setTimeout(finish, wait + 4);
    return;
  }
  if (!active) return;
  active = false;
  document.documentElement.classList.remove('grid-interaction-active');
  window.dispatchEvent(new CustomEvent('mochimono:grid-interaction-end'));
}

function schedule() {
  if (timer) return;
  timer = setTimeout(finish, Math.max(0, until - performance.now()) + 4);
}

function pulse(duration = 140) {
  if (viewer && !viewer.hidden) return;
  noteThumbnailActivity();
  until = Math.max(until, performance.now() + duration);
  if (!active) {
    active = true;
    document.documentElement.classList.add('grid-interaction-active');
    window.dispatchEvent(new CustomEvent('mochimono:grid-interaction-start'));
  }
  schedule();
}

// Interaction should protect an already-current grid from layout replacement,
// but it must never make startup self-blocking. During quick-cache -> full-cache
// hydration the library model can be newer/larger than the installed geometry.
// In that state the newer layout is more important than preserving the obsolete
// empty/partial one, even if PageDown is being held.
function layoutCaughtUp() {
  const gridCount = Number(window.mochimonoStableGrid?.count?.()) || 0;
  const libraryState = window.mochimonoLibrary?.state?.();
  const expected = Number(libraryState?.filtered);
  if (!gridCount) return false;
  if (!Number.isFinite(expected)) return true;
  return gridCount === expected;
}

function layoutBlockingInteraction() {
  return active && layoutCaughtUp();
}

function wantedRapidMode(now = performance.now()) {
  if (pageRepeated || now < pagingUntil) return 'page';
  if (heldArrowKeys.size && arrowRepeated) return 'arrow';
  if (now < velocityUntil) return 'scroll';
  return '';
}

function scheduleRapidCheck() {
  if (rapidTimer || pageRepeated || arrowRepeated) return;
  const wait = Math.max(velocityUntil, pagingUntil) - performance.now();
  if (wait > 0) rapidTimer = setTimeout(() => {
    rapidTimer = 0;
    syncRapid();
  }, wait + 4);
}

function syncRapid() {
  const next = wantedRapidMode();
  if (next) {
    rapidSource = next;
    if (!rapid) {
      rapid = true;
      document.documentElement.classList.add('grid-fast-scroll-active');
      window.dispatchEvent(new CustomEvent('mochimono:grid-fast-scroll-start', { detail:{ mode:next } }));
    }
    scheduleRapidCheck();
    return;
  }

  if (!rapid) return;
  rapid = false;
  rapidSource = '';
  document.documentElement.classList.remove('grid-fast-scroll-active');
  window.dispatchEvent(new CustomEvent('mochimono:grid-fast-scroll-end'));
}

function clearHeldNavigation() {
  heldPageKeys.clear();
  heldArrowKeys.clear();
  pageRepeated = arrowRepeated = false;
  clearTimeout(keyWatchdog);
  keyWatchdog = 0;
}

function armKeyWatchdog() {
  clearTimeout(keyWatchdog);
  keyWatchdog = setTimeout(() => {
    keyWatchdog = 0;
    clearHeldNavigation();
    velocityUntil = Math.max(velocityUntil, performance.now() + 40);
    syncRapid();
  }, RAPID_KEY_WATCHDOG_MS);
}

function release() {
  if (active) {
    until = Math.min(until, performance.now() + 40);
    clearTimeout(timer);
    timer = 0;
    schedule();
  }
  clearHeldNavigation();
  velocityUntil = pagingUntil = 0;
  clearTimeout(rapidTimer);
  rapidTimer = 0;
  syncRapid();
}

function holdPageKey(event) {
  heldPageKeys.add(event.key);
  if (event.repeat) pageRepeated = true;
  if (CLIENT && (event.key === 'PageUp' || event.key === 'PageDown')) pagingUntil = performance.now() + RAPID_SCROLL_SETTLE_MS;
  armKeyWatchdog();
  pulse(180);
  syncRapid();
}

function handlePageScrollKey(event) {
  if (!PAGE_KEYS.has(event.key)) return;
  if (event.type === 'keyup') return releaseNavigationKey(event);
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      app.hidden || !viewer.hidden || document.querySelector('dialog[open]') ||
      event.target?.isContentEditable || event.target?.closest?.('input,select,textarea')) return;

  event.preventDefault();
  holdPageKey(event);
  // Always scroll the library document, not the focused control or timeline.
  if (event.key === 'Home' || event.key === 'End') {
    window.scrollTo({ top: event.key === 'Home' ? 0 : document.scrollingElement.scrollHeight, behavior: 'instant' });
  } else {
    window.scrollBy({ top: innerHeight * 0.875 * (event.key === 'PageUp' ? -1 : 1), behavior: 'instant' });
  }
}

window.mochimonoGridInteraction = {
  pageKey: handlePageScrollKey,
  active:() => layoutBlockingInteraction(),
  rapid:() => rapid,
  rapidSource:() => rapid ? rapidSource : '',
  pulse,
  release,
  state:() => ({
    active,
    layoutBlocking:layoutBlockingInteraction(),
    layoutCaughtUp:layoutCaughtUp(),
    rapid,
    rapidSource:rapid ? rapidSource : '',
    pagesPerSecond
  })
};

window.addEventListener('scroll', () => {
  const now = performance.now();
  const y = scrollY;
  const elapsed = now - lastScrollAt;
  if (elapsed >= RAPID_SCROLL_SAMPLE_MS) {
    const pages = Math.abs(y - lastScrollY) / Math.max(1, innerHeight);
    pagesPerSecond = pages * 1000 / elapsed;
    lastScrollY = y;
    lastScrollAt = now;
    if (pagesPerSecond >= RAPID_SCROLL_PAGES_PER_SECOND) {
      velocityUntil = Math.max(velocityUntil, now + RAPID_SCROLL_SETTLE_MS);
      syncRapid();
    }
  }
  pulse(150);
}, { passive:true });

window.addEventListener('wheel', () => pulse(170), { passive:true, capture:true });

document.addEventListener('keydown', handlePageScrollKey);

document.addEventListener('keydown', event => {
  if (viewer && !viewer.hidden) return;
  if (event.target?.closest?.('input,select,textarea,[contenteditable="true"]')) return;

  if (VERTICAL_ARROWS.has(event.key)) {
    heldArrowKeys.add(event.key);
    if (event.repeat) arrowRepeated = true;
    armKeyWatchdog();
    pulse(180);
    syncRapid();
  }
}, true);

function releaseNavigationKey(event) {
  const now = performance.now();
  if (PAGE_KEYS.has(event.key)) {
    heldPageKeys.delete(event.key);
    if (!heldPageKeys.size) pageRepeated = false;
  }
  if (VERTICAL_ARROWS.has(event.key)) {
    heldArrowKeys.delete(event.key);
    if (!heldArrowKeys.size) arrowRepeated = false;
  }
  if (PAGE_KEYS.has(event.key) || VERTICAL_ARROWS.has(event.key)) {
    if (!heldPageKeys.size && !heldArrowKeys.size) {
      clearTimeout(keyWatchdog);
      keyWatchdog = 0;
    }
    if (rapid) velocityUntil = Math.max(velocityUntil, now + 55);
    syncRapid();
  }
}

document.addEventListener('keyup', releaseNavigationKey, true);
window.addEventListener('blur', release);
noteThumbnailActivity();