import { backupRequest, sourcesChanged } from './folder-review.js';

const pane = document.querySelector('#storagePane');
const section = document.createElement('section');
section.className = 'backup-overview';
section.id = 'backupCenter';
section.hidden = true;
section.setAttribute('aria-label', 'Backup status');
section.innerHTML = `
  <div class="backup-health-panel">
    <div class="backup-health-heading">
      <div class="backup-health-copy">
        <div data-backup-health aria-live="polite"></div>
        <span class="backup-simulation" data-backup-simulation hidden title="The dev server counts as a separate drive here. No extra redundancy is created.">Dev simulation</span>
        <div class="backup-file-counts" data-backup-counts hidden></div>
      </div>
      <div class="backup-health-actions">
        <button type="button" class="backup-toggle" data-backup-toggle aria-expanded="false" aria-controls="backupDetails" hidden>Review</button>
        <button type="button" class="secondary" data-backup-now hidden disabled>Back up now</button>
      </div>
    </div>
    <div id="backupDetails" class="backup-more" hidden>
      <div class="backup-attention" data-backup-attention></div>
    </div>
  </div>
  <p class="backup-error" role="status" data-backup-error></p>`;
pane.prepend(section);

const find = selector => section.querySelector(selector);
const health = find('[data-backup-health]');
const counts = find('[data-backup-counts]');
const simulation = find('[data-backup-simulation]');
const attention = find('[data-backup-attention]');
const more = find('#backupDetails');
const toggle = find('[data-backup-toggle]');
const run = find('[data-backup-now]');
const placeNames = document.querySelector('#backupPlaceNames');
const runError = find('[data-backup-error]');
const control = (path, options) => backupRequest(`/api/client/protection/${path}`, options);
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const number = value => (Number(value) || 0).toLocaleString();
const pathKey = path => String(path || '').replace(/[\\/]+$/, '').toLowerCase();
let model, busy = false, timer, runningManual = false;

function viewFiles(mode) {
  const library = document.querySelector('#filesFrame')?.contentWindow;
  library?.mochimonoTags?.setFilter('');
  window.mochimonoNavigationShell?.open({ protection:mode });
  library?.mochimonoLibrary?.refresh({ force:false }).catch(error => console.warn('Backup view refresh failed.', error));
}

function update(node, html) {
  if (node.dataset.rendered === html) return;
  node.innerHTML = html;
  node.dataset.rendered = html;
}

function fileCount(value, label, mode, { warning = false, total = 0 } = {}) {
  if (!value && !total) return '';
  const count = total ? `${number(value)}/${number(total)}` : number(value);
  const content = `<strong>${count}</strong> ${label}`;
  const style = `backup-file-count${warning ? ' warning' : ''}`;
  return mode
    ? `<button type="button" class="${style}" data-view="${mode}" title="${mode === 'managed' ? 'View all files selected for backup' : 'View files'}">${content}</button>`
    : `<span class="${style}">${content}</span>`;
}

function render(localState, stats) {
  if (!localState.settings.hasToken) {
    section.hidden = true;
    runError.textContent = '';
    setDetailsOpen(false);
    window.dispatchEvent(new CustomEvent('mochimono:protection-summary', {detail:null}));
    window.dispatchEvent(new CustomEvent('mochimono:backup-state', {detail:model}));
    return;
  }

  const summary = model.summary;
  const folders = localState.settings.folders || [];
  const selected = folders.filter(folder => folder.protected !== false);
  const browserRoots = [...pane.querySelectorAll('#folders [data-browser-folder][data-source-cloud="1"]')];
  const statsByPath = new Map(stats.map(stat => [pathKey(stat.path), stat]));
  const unchecked = selected.filter(folder => {
    const stat = statsByPath.get(pathKey(folder.path));
    return !stat?.available || !stat.lastSynced || stat.lastError || stat.pending;
  });
  for (const row of browserRoots) {
    if (row.dataset.sourceChecked !== '1' || row.dataset.sourceHealth !== 'ok' || row.matches('.source-busy,.source-queued')) {
      unchecked.push({path:row.dataset.browserPath, browserId:row.dataset.browserFolder});
    }
  }
  const places = new Map();
  for (const location of model.locations || []) {
    if (location.place) places.set(location.place.trim().toLowerCase(), location.place);
  }
  update(placeNames, [...places.values()].sort().map(place => `<option value="${esc(place)}"></option>`).join(''));
  const active = model.job?.status === 'running' ? model.job : null;
  const job = active && (['protection', 'backup'].includes(active.type) || selected.some(folder => pathKey(folder.path) === pathKey(active.progress?.path))) ? active : null;
  const working = runningManual || Boolean(job);
  const hasWork = Boolean(working || summary?.files || selected.length || browserRoots.length);
  run.hidden = !hasWork;
  run.disabled = working || !hasWork;
  run.textContent = working ? 'Working…' : 'Back up now';
  if (!summary) {
    unavailable();
    window.dispatchEvent(new CustomEvent('mochimono:backup-state', {detail:model}));
    return;
  }

  const total = Number(summary.files) || 0;
  const met = Number(summary.protectedFiles) || 0;
  const remaining = Math.max(0, total - met);
  const oneCopy = Number(summary.levels?.disposable?.files) || 0;
  const oneCopyMet = Number(summary.levels?.disposable?.protectedFiles) || 0;
  const backedUp = Math.max(0, met - oneCopyMet);
  const backupTotal = Math.max(0, total - oneCopy);
  const keys = (model.locations || []).filter(location => location.encrypted && location.recoveryReady !== true);
  const paused = model.config.background === 'paused';
  const needsAttention = remaining || keys.length || summary.unlinkedFiles;
  const title = working ? job?.progress?.phase || 'Backing up…'
    : needsAttention ? 'Backup needs attention'
    : unchecked.length ? 'Folder checks incomplete'
    : paused && hasWork ? 'Automatic backup paused'
    : !total ? ''
    : oneCopy ? 'Backup goals met' : 'Backups up to date';
  const tone = working ? 'working' : needsAttention || unchecked.length || paused || oneCopy ? 'needs' : total ? 'good' : '';
  health.hidden = !title;
  update(health, title ? `<div class="backup-status-strip ${tone}"><strong>${esc(title)}</strong></div>` : '');
  simulation.hidden = !summary.simulatedRemoteBackup;
  counts.hidden = !total;
  update(counts, [
    backupTotal
      ? fileCount(backedUp, 'backed up', 'managed', { total:backupTotal })
      : fileCount(oneCopyMet, 'one-copy goals met', 'managed', { total:oneCopy }),
    fileCount(remaining, remaining === 1 ? 'needs backup' : 'need backup', simulation.hidden ? 'needs-backup' : '', { warning:true }),
    backupTotal ? fileCount(oneCopyMet, 'one-copy goal met') : ''
  ].join(''));

  const rows = [];
  if (unchecked.length) {
    const folders = unchecked.map(({path, browserId}) => `<li><button type="button" class="action-link" data-review-source="${esc(path)}" data-browser-id="${esc(browserId)}">${esc(path)}</button></li>`);
    rows.push(`<details><summary>${number(unchecked.length)} ${unchecked.length === 1 ? 'folder check' : 'folder checks'} incomplete</summary><ul>${folders.join('')}</ul></details>`);
  }
  if (keys.length) rows.push(`<a href="#backupLocationsTitle">Save recovery ${keys.length === 1 ? 'key' : 'keys'}: ${keys.map(location => esc(location.name)).join(', ')} <span aria-hidden="true">↓</span></a>`);
  if (summary.unlinkedFiles) rows.push(`<button type="button" class="action-link" data-view="unlinked">Review ${number(summary.unlinkedFiles)} unlinked ${Number(summary.unlinkedFiles) === 1 ? 'file' : 'files'} <span aria-hidden="true">↗</span></button>`);
  if (summary.remoteOnlyFiles) rows.push(`<button type="button" class="action-link" data-view="remote-only">${number(summary.remoteOnlyFiles)} stored without an active source <span aria-hidden="true">↗</span></button>`);
  if (summary.ignoredSourceFiles) rows.push(`<p>${number(summary.ignoredSourceFiles)} source files excluded (trashed or ignored)</p>`);
  if (paused && title !== 'Automatic backup paused') rows.push('<p>Automatic backup paused</p>');
  update(attention, rows.join(''));
  toggle.hidden = !rows.length;
  if (toggle.hidden) setDetailsOpen(false);
  section.hidden = !title && simulation.hidden && run.hidden && toggle.hidden && !runError.textContent;
  window.dispatchEvent(new CustomEvent('mochimono:protection-summary', {detail:summary}));
  window.dispatchEvent(new CustomEvent('mochimono:backup-state', {detail:model}));
}

function unavailable(message = '') {
  section.hidden = health.hidden = false;
  update(health, `<div class="backup-status-strip needs"><strong>Backup status unavailable</strong>${message ? `<p>${esc(message)}</p>` : ''}</div>`);
  simulation.hidden = counts.hidden = toggle.hidden = true;
  setDetailsOpen(false);
  window.dispatchEvent(new CustomEvent('mochimono:protection-summary', {detail:null}));
}

async function refresh() {
  clearTimeout(timer);
  if (busy || document.hidden || pane.hidden) { timer = setTimeout(refresh, 5000); return; }
  busy = true;
  try {
    const [state, localState, stats] = await Promise.all([control('state'), backupRequest('/api/state'), backupRequest('/api/folder-stats')]);
    model = state;
    render(localState, stats.folders || []);
  } catch (failure) {
    unavailable(failure.message);
    window.dispatchEvent(new CustomEvent('mochimono:backup-state', {detail:null}));
  } finally {
    busy = false;
    timer = setTimeout(refresh, 10000);
  }
}

function setDetailsOpen(open) {
  more.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
}
toggle.onclick = () => setDetailsOpen(more.hidden);

section.addEventListener('click', event => {
  const mode = event.target.closest('[data-view]')?.dataset.view;
  if (mode) viewFiles(mode);
  const source = event.target.closest('[data-review-source]');
  if (source) {
    const {browserId, reviewSource} = source.dataset;
    const row = [...pane.querySelectorAll('#folders .folder-item')].find(({dataset}) => browserId
      ? dataset.browserFolder === browserId
      : dataset.folderPath && pathKey(dataset.folderPath) === pathKey(reviewSource));
    row?.querySelector('[data-source-settings]')?.click();
  }
});
run.onclick = async () => {
  runError.textContent = '';
  runningManual = run.disabled = true;
  run.textContent = 'Working…';
  try {
    await window.mochimonoBrowserFolders?.syncAll?.();
    await control('run', {method:'POST', body:{}});
    sourcesChanged();
  } catch (failure) { runError.textContent = failure.message; }
  finally {
    runningManual = false;
    run.textContent = 'Back up now';
    run.disabled = false;
    await refresh();
  }
};
document.querySelector('#clientProtection')?.remove();
window.addEventListener('mochimono:protection-changed', refresh);
window.addEventListener('mochimono:sources-changed', refresh);
window.addEventListener('mochimono:storage-changed', refresh);
window.addEventListener('focus', refresh);
document.addEventListener('visibilitychange', refresh);
new MutationObserver(refresh).observe(pane, {attributes:true, attributeFilter:['hidden']});
refresh();
