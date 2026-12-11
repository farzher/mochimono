import { backupRequest, sourcesChanged } from './folder-review.js';
import { cloudBatchDetail, cloudFolderActivity, formatBackupTime } from './folder-status.js';
import { storageMap, setStorageMapOpen, updateStorageMap } from './storage-map.js';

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
        <div class="backup-file-counts" data-backup-counts hidden></div>
      </div>
      <div class="backup-health-actions">
        <button type="button" class="backup-toggle" data-coverage-toggle aria-expanded="false" hidden>Protection details</button>
        <button type="button" class="backup-toggle" data-audit hidden>Check protection</button>
        <button type="button" class="backup-toggle" data-backup-toggle aria-expanded="false" aria-controls="backupDetails" hidden>Review</button>
        <button type="button" class="backup-toggle" data-map-toggle aria-expanded="false" aria-controls="storageMap" hidden>Storage map</button>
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
find('.backup-health-panel').append(storageMap);
const mapToggle = find('[data-map-toggle]');
const health = find('[data-backup-health]');
const counts = find('[data-backup-counts]');
const attention = find('[data-backup-attention]');
const more = find('#backupDetails');
const toggle = find('[data-backup-toggle]');
const coverageToggle = find('[data-coverage-toggle]');
const audit = find('[data-audit]');
const run = find('[data-backup-now]');
const placeNames = document.querySelector('#backupPlaceNames');
const runError = find('[data-backup-error]');
const control = (path, options) => backupRequest(`/api/client/protection/${path}`, options);
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const number = value => (Number(value) || 0).toLocaleString();
const pathKey = path => String(path || '').replace(/[\\/]+$/, '').toLowerCase();
let model, busy = false, timer, runningManual = false, showCoverage = false;

function viewFiles(mode) {
  const library = document.querySelector('#filesFrame')?.contentWindow;
  library?.mochimonoTags?.setFilter('');
  window.mochimonoNavigationShell?.open({ protection:mode, type:'all' });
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
    section.hidden = mapToggle.hidden = true;
    runError.textContent = '';
    setDetailsOpen(false);
    setMapOpen(false);
    window.dispatchEvent(new CustomEvent('mochimono:backup-state', {detail:model}));
    return;
  }

  const summary = showCoverage ? model.summary : null;
  const selected = (localState.settings.folders || []).filter(folder => folder.protected !== false);
  const browserRoots = [...pane.querySelectorAll('#folders [data-browser-folder][data-source-cloud="1"]')];
  const otherDeviceFolders = summary?.sources?.some(source => source.deviceName &&
    source.deviceName !== localState.settings.device && !source.deviceName.startsWith('Browser:'));
  const hasBackupFolders = Boolean(selected.length || browserRoots.length || otherDeviceFolders);
  mapToggle.hidden = !hasBackupFolders;
  if (mapToggle.hidden) setMapOpen(false);
  else updateStorageMap({model, localState, stats});
  const statsByPath = new Map(stats.map(stat => [pathKey(stat.path), stat]));
  const unchecked = selected.filter(folder => {
    const stat = statsByPath.get(pathKey(folder.path));
    return !stat?.available || !stat.lastSynced || stat.lastError || stat.pending;
  });
  const coveragePending = summary && selected.some(folder => {
    const stat = statsByPath.get(pathKey(folder.path));
    if (!stat?.lastSynced || !stat.files) return false;
    const source = summary.sources?.find(item => item.deviceName === localState.settings.device && pathKey(item.rootPath) === pathKey(folder.path));
    return !source || source.publishing || summary.sourceRevision == null || summary.sourceRevision !== stat.sourceRevision;
  });
  for (const row of browserRoots) {
    const source = summary?.sources?.find(item => item.importId && item.importId === Number(row.dataset.folderImportId));
    if (row.dataset.sourceChecked !== '1' || row.dataset.sourceHealth !== 'ok' || row.matches('.source-busy,.source-queued') || source?.publishing ||
        (summary && Number(row.dataset.sourceFiles) > 0 && (!source || source.publishedAt < row.dataset.sourceSynced))) {
      unchecked.push({path:row.dataset.browserPath, browserId:row.dataset.browserFolder});
    }
  }
  const places = new Map();
  for (const location of model.locations || []) {
    if (location.place) places.set(location.place.trim().toLowerCase(), location.place);
  }
  update(placeNames, [...places.values()].sort().map(place => `<option value="${esc(place)}"></option>`).join(''));
  const active = localState.job?.status === 'running' ? localState.job : null;
  const job = active && (['protection', 'backup'].includes(active.type) || selected.some(folder => pathKey(folder.path) === pathKey(active.progress?.path))) ? active : null;
  const working = runningManual || Boolean(job);
  const progress = job?.progress;
  const workingTitle = cloudFolderActivity(progress)?.label || progress?.phase || 'Backing up…';
  const retryAt = !working && model.coverageRetryAt;
  const coverageDetail = retryAt ? [
    retryAt > Date.now() ? `Next retry: ${formatBackupTime(new Date(retryAt))}` : 'Waiting to retry',
    model.coverageError
  ].filter(Boolean).join(' · ') : progress?.coverage ? [
    progress.total && progress.unit ? `${number(progress.checked)} / ${number(progress.total)} ${progress.unit}`
      : progress.scanned != null && progress.unit ? `${number(progress.scanned)} ${progress.unit}` : '',
    cloudBatchDetail(progress)
  ].filter(Boolean).join(' · ') : '';
  const hasWork = Boolean(working || summary?.files || selected.length || browserRoots.length);
  coverageToggle.hidden = false;
  audit.hidden = !showCoverage || !hasBackupFolders;
  audit.disabled = Boolean(active);
  run.hidden = !hasWork;
  run.disabled = runningManual || Boolean(job) || !hasWork;
  run.textContent = run.disabled && working ? 'Working…' : 'Back up now';
  if (!showCoverage) {
    section.hidden = false;
    counts.hidden = toggle.hidden = true;
    setDetailsOpen(false);
    health.hidden = !working;
    update(health, working ? `<div class="backup-status-strip working"><strong>${esc(workingTitle)}</strong></div>` : '');
    window.dispatchEvent(new CustomEvent('mochimono:backup-state', {detail:model}));
    return;
  }
  if (!summary) {
    const reconnect = model.summaryStatus === 401 || model.summaryStatus === 403;
    const slow = model.summaryStatus === 504;
    unavailable(reconnect || slow || retryAt ? '' : model.summaryError,
      working ? workingTitle : '', reconnect, model.summaryPending, slow, coverageDetail, Boolean(retryAt));
    window.dispatchEvent(new CustomEvent('mochimono:backup-state', {detail:model}));
    return;
  }

  const sources = summary.sources || [];
  const total = sources.reduce((sum, source) => sum + source.files, 0);
  const met = sources.reduce((sum, source) => sum + source.protectedFiles, 0);
  const remaining = total - met;
  const oneCopy = sources.reduce((sum, source) => sum + source.oneCopyFiles, 0);
  const oneCopyMet = sources.reduce((sum, source) => sum + (source.oneCopyProtectedFiles || 0), 0);
  const backedUp = met - oneCopyMet;
  const backupTotal = total - oneCopy;
  const keys = (model.locations || []).filter(location => location.encrypted && location.recoveryReady !== true);
  const paused = model.config.background === 'paused';
  const needsAttention = remaining || keys.length || summary.unlinkedFiles || summary.remoteOnlyNeedsProtection;
  const title = working ? workingTitle
    : retryAt ? 'Coverage retry scheduled'
    : stats.some(stat => stat.retryAt) ? 'Backup retry scheduled'
    : unchecked.length ? 'Folder checks incomplete'
    : coveragePending ? 'Protection check needed'
    : needsAttention ? 'Backup needs attention'
    : paused && hasWork ? 'Automatic backup paused'
    : !total ? ''
    : oneCopy ? 'Backup goals met' : 'Backups up to date';
  const tone = working ? 'working' : retryAt || unchecked.length || coveragePending ? 'needs'
    : needsAttention || paused || oneCopy ? 'needs' : total ? 'good' : '';
  health.hidden = !title;
  update(health, title ? `<div class="backup-status-strip ${tone}"><strong>${esc(title)}</strong>${coverageDetail ? `<p>${esc(coverageDetail)}</p>` : ''}</div>` : '');
  counts.hidden = !total || Boolean(unchecked.length) || coveragePending;
  update(counts, [
    backupTotal
      ? (backedUp ? fileCount(backedUp, 'backed up', 'managed', { total:backupTotal }) : '')
      : fileCount(oneCopyMet, 'one-copy goals met', 'managed', { total:oneCopy }),
    fileCount(remaining, remaining === 1 ? 'file needs backup' : 'files need backup', 'needs-backup', { warning:true }),
    backupTotal ? fileCount(oneCopyMet, 'one-copy goal met') : ''
  ].join(''));

  const rows = [];
  if (unchecked.length) {
    const folders = unchecked.map(({path, browserId}) => `<li><button type="button" class="action-link" data-review-source="${esc(path)}" data-browser-id="${esc(browserId)}">${esc(path)}</button></li>`);
    rows.push(`<details><summary>${number(unchecked.length)} ${unchecked.length === 1 ? 'folder check' : 'folder checks'} incomplete</summary><ul>${folders.join('')}</ul></details>`);
  }
  if (keys.length) rows.push(`<a href="#backupLocationsTitle">Save recovery ${keys.length === 1 ? 'key' : 'keys'}: ${keys.map(location => esc(location.name)).join(', ')} <span aria-hidden="true">↓</span></a>`);
  if (summary.unlinkedFiles) rows.push(`<button type="button" class="action-link" data-view="unlinked">Review ${number(summary.unlinkedFiles)} unlinked ${Number(summary.unlinkedFiles) === 1 ? 'file' : 'files'} <span aria-hidden="true">↗</span></button>`);
  if (summary.remoteOnlyFiles) rows.push(`<button type="button" class="action-link" data-view="remote-only">${number(summary.remoteOnlyFiles)} stored without an active source${summary.remoteOnlyNeedsProtection ? ` · ${number(summary.remoteOnlyNeedsProtection)} need backup` : ''} <span aria-hidden="true">↗</span></button>`);
  if (hasBackupFolders && summary.ignoredSourceFiles) rows.push(`<p>${number(summary.ignoredSourceFiles)} source files excluded (trashed or ignored)</p>`);
  if (paused && hasWork && title !== 'Automatic backup paused') rows.push('<p>Automatic backup paused</p>');
  update(attention, rows.join(''));
  toggle.hidden = !rows.length;
  if (toggle.hidden) setDetailsOpen(false);
  section.hidden = false;
  window.dispatchEvent(new CustomEvent('mochimono:backup-state', {detail:model}));
}

function unavailable(message = '', phase = '', reconnect = false, pending = false, slow = false, detail = '', retrying = false) {
  section.hidden = mapToggle.hidden && run.hidden && !phase;
  health.hidden = false;
  const status = reconnect ? 'Reconnect to Cloud' : retrying ? 'Coverage retry scheduled' : pending ? 'Loading protection details…' : slow ? 'Cloud is slow to respond' : 'Protection details unavailable';
  const note = [detail, message || (phase && (reconnect || slow) ? status : '')].filter(Boolean).join(' · ');
  update(health, `<div class="backup-status-strip ${phase || (pending && !retrying) ? 'working' : 'needs'}"><strong>${esc(phase || status)}</strong>${note ? `<p>${esc(note)}</p>` : ''}</div>`);
  counts.hidden = toggle.hidden = true;
  setDetailsOpen(false);
}

async function refresh() {
  clearTimeout(timer);
  if (busy || document.hidden || pane.hidden) return;
  busy = true;
  const requestedCoverage = showCoverage;
  try {
    const [state, localState, stats] = await Promise.all([control(requestedCoverage ? 'state?summary=1' : 'state'), backupRequest('/api/state?local=1'), backupRequest('/api/folder-stats')]);
    model = state;
    render(localState, stats.folders || []);
  } catch (failure) {
    unavailable(failure.message);
    window.dispatchEvent(new CustomEvent('mochimono:backup-state', {detail:null}));
  } finally {
    busy = false;
    if (!document.hidden && !pane.hidden) {
      if (requestedCoverage !== showCoverage) void refresh();
      else if (showCoverage && model?.summaryPending && !model.coverageProgress) timer = setTimeout(refresh, 5000);
    }
  }
}

function setDetailsOpen(open) {
  more.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
}
toggle.onclick = () => setDetailsOpen(more.hidden);
coverageToggle.onclick = () => {
  showCoverage = !showCoverage;
  coverageToggle.setAttribute('aria-expanded', String(showCoverage));
  void refresh();
};
audit.onclick = async () => {
  runError.textContent = '';
  try {
    await window.mochimonoBrowserFolders?.checkProtection?.();
    await control('audit', { method:'POST', body:{} });
    sourcesChanged();
  } catch (error) { runError.textContent = error.message; }
};

function setMapOpen(open, source) {
  open = open && !mapToggle.hidden;
  mapToggle.setAttribute('aria-expanded', String(open));
  setStorageMapOpen(open, source);
}
mapToggle.onclick = () => setMapOpen(storageMap.hidden);

pane.addEventListener('click', event => {
  const link = event.target.closest('[data-open-folder-map]');
  if (link) setMapOpen(true, link.closest('.folder-item').dataset);
});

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
window.addEventListener('mochimono:activity-model', ({ detail }) => {
  if (!document.hidden && !pane.hidden && model && detail?.state?.settings) {
    render(detail.state, detail.folders || []);
  }
});
window.addEventListener('mochimono:protection-changed', refresh);
window.addEventListener('mochimono:sources-changed', refresh);
window.addEventListener('mochimono:storage-changed', refresh);
window.addEventListener('focus', refresh);
document.addEventListener('visibilitychange', refresh);
new MutationObserver(refresh).observe(pane, {attributes:true, attributeFilter:['hidden']});
refresh();
