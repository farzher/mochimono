// Heavy indexing and catalog writes wait until the full-screen view closes.
export let active = false;
let closed, resume;
let lastInteraction = 0;
const indexes = new Map();
let indexQueue = Promise.resolve();

function markInteraction() {
  if (active) lastInteraction = performance.now();
}

export function setActive(value) {
  if (value === active) return;
  active = value;
  document.documentElement.classList.toggle('experimental-view-active', active);
  for (const type of ['wheel','pointerdown','pointermove']) {
    if (active) window.addEventListener(type, markInteraction, {capture:true, passive:true});
    else window.removeEventListener(type, markInteraction, true);
  }
  if (active) {
    markInteraction();
    closed = new Promise(resolve => { resume = resolve; });
    window.mochimonoStableGrid?.release();
  } else {
    resume();
  }
}

export function recentInteraction(ms = 1500) {
  return active && performance.now() - lastInteraction < ms;
}

export async function waitForQuiet(ms = 1500) {
  while (recentInteraction(ms)) {
    const delay = Math.ceil(ms - (performance.now() - lastInteraction));
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, delay))]);
  }
}

export async function waitForClose() {
  while (active) await closed;
}

export function deferIndex(model, options, run) {
  if (!active) return run();
  let key;
  try { key = JSON.stringify([model, options]); }
  catch { key = options; }
  if (indexes.has(key)) return indexes.get(key);
  const job = indexQueue.then(async () => {
    await waitForClose();
    indexes.delete(key);
    return run();
  });
  indexes.set(key, job);
  indexQueue = job.catch(() => {});
  return job;
}
