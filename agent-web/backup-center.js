import { backupRequest, sourcesChanged } from './folder-review.js';
import { cloudBatchDetail, cloudFolderActivity } from './folder-status.js';
import { invalidateStorageMap, storageMap, setStorageMapOpen, updateStorageMap } from './storage-map.js';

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
let model, latest, coverage, coverageRequest, busy = false, timer, runningManual = false, showCoverage = false, auditId;
let protectionLocations = [];
const cloudError = (source, status) => window.dispatchEvent(new CustomEvent('mochimono:cloud-detail-status', {detail:{source,status}}));
const failureDetails = (label, message) => `<details><summary>${label}</summary><p>${esc(message)}</p></details>`;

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

  const summary = showCoverage ? coverage?.summary : null;
  const selected = (localState.settings.folders || []).filter(folder => folder.protected !== false);
  const browserRoots = [...pane.querySelectorAll('#folders [data-browser-folder][data-source-cloud="1"]')];
  const otherDeviceFolders = summary?.sources?.some(source => source.deviceName &&
    source.deviceName !== localState.settings.device && !source.deviceName.startsWith('Browser:'));
  const hasBackupFolders = Boolean(selected.length || browserRoots.length || otherDeviceFolders);
  mapToggle.hidden = false;
  updateStorageMap({localState, stats});
  const statsByPath = new Map(stats.map(stat => [pathKey(stat.path), stat]));
  const unchecked = selected.filter(folder => {
    const stat = statsByPath.get(pathKey(folder.path));
    return !stat?.available || !stat.lastSynced || stat.lastError;
  });
  let coveragePending = summary && selected.some(folder => {
    const stat = statsByPath.get(pathKey(folder.path));
    if (!stat?.lastSynced || !stat.files) return false;
    const source = summary.sources?.find(item => item.deviceName === localState.settings.device && pathKey(item.rootPath) === pathKey(folder.path));
    return !source || source.publishing || summary.sourceRevision == null || summary.sourceRevision !== stat.sourceRevision;
  });
  for (const row of browserRoots) {
    if (row.dataset.sourceChecked !== '1' || row.dataset.sourceHealth !== 'ok') {
      unchecked.push({path:row.dataset.browserPath, browserId:row.dataset.browserFolder});
    } else if (summary && Number(row.dataset.sourceFiles) > 0) {
      const source = summary.sources?.find(item => item.importId && item.importId === Number(row.dataset.folderImportId));
      if (row.dataset.sourceChecked !== '1' || !source || source.publishing || source.publishedAt < row.dataset.sourceSynced) coveragePending = true;
    }
  }
  const places = new Map();
  for (const location of protectionLocations) {
    if (location.place) places.set(location.place.trim().toLowerCase(), location.place);
  }
  update(placeNames, [...places.values()].sort().map(place => `<option value="${esc(place)}"></option>`).join(''));
  const active = localState.job?.status === 'running' ? localState.job : null;
  const job = active && (active.type === 'backup' || (active.type === 'protection' && (showCoverage || !storageMap.hidden)) ||
    (active.type === 'sync' && selected.some(folder => pathKey(folder.path) === pathKey(active.progress?.path)))) ? active : null;
  const working = runningManual || Boolean(job);
  const progress = job?.progress;
  const workingTitle = progress?.coverage ? 'Checking protection' : cloudFolderActivity(progress)?.label || progress?.phase || 'Backing up…';
  const coverageDetail = progress?.coverage ? [
    progress.total && progress.unit ? `${number(progress.checked)} / ${number(progress.total)} ${progress.unit}`
      : progress.scanned != null && progress.unit ? `${number(progress.scanned)} ${progress.unit}` : '',
    cloudBatchDetail(progress)
  ].filter(Boolean).join(' · ') : '';
  const hasWork = Boolean(working || summary?.files || selected.length || browserRoots.length);
  coverageToggle.hidden = false;
  audit.hidden = (!showCoverage && storageMap.hidden) || !hasBackupFolders;
  audit.disabled = Boolean(active);
  run.hidden = !hasWork;
  run.disabled = runningManual || Boolean(job) || !hasWork;
  run.textContent = run.disabled && working ? 'Working…' : 'Back up now';
  const paused = model.config.background === 'paused';
  const retrying = stats.some(stat => stat.retryAt > Date.now());
  const folderProblem = unchecked.some(({path, browserId}) => browserId
    ? browserRoots.some(row => row.dataset.browserFolder === browserId && ['bad','warn'].includes(row.dataset.sourceHealth))
    : statsByPath.get(pathKey(path))?.lastError || statsByPath.get(pathKey(path))?.available === false);
  const cloudTitle = !hasBackupFolders ? 'No folders selected for backup'
    : retrying ? 'Backup retry scheduled'
    : folderProblem ? 'Folder backup needs attention'
    : paused ? 'Automatic backup paused'
    : selected.some(folder => !statsByPath.has(pathKey(folder.path))) ? 'Checking backup status…'
    : unchecked.length ? 'Cloud backup not confirmed'
    : 'Last Cloud backup confirmed';
  const cloudTone = !hasBackupFolders ? '' : cloudTitle === 'Last Cloud backup confirmed' ? 'good' : 'needs';
  const strip = (title, tone) => `<div class="backup-status-strip ${tone}"><strong>${esc(title)}</strong>${coverageDetail ? `<p>${esc(coverageDetail)}</p>` : ''}</div>`;
  if (!showCoverage) {
    section.hidden = health.hidden = false;
    counts.hidden = toggle.hidden = true;
    setDetailsOpen(false);
    update(health, strip(working ? workingTitle : cloudTitle, working ? 'working' : cloudTone));
    window.dispatchEvent(new CustomEvent('mochimono:backup-state', {detail:model}));
    return;
  }
  if (!summary) {
    const loading = coverage?.summaryPending;
    health.hidden = false;
    update(health, strip(working ? workingTitle : loading ? 'Loading protection details…' : cloudTitle, working || loading ? 'working' : cloudTone));
    const details = [coverage?.summaryError && failureDetails('Protection summary unavailable',coverage.summaryError),
      model.coverageError && failureDetails('Protection check did not finish',model.coverageError)].filter(Boolean);
    counts.hidden = true;
    toggle.hidden = !details.length;
    update(attention,details.join(''));
    if (!details.length) setDetailsOpen(false);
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
  const keys = protectionLocations.filter(location => location.encrypted && location.recoveryReady !== true);
  const needsAttention = remaining || keys.length || summary.unlinkedFiles || summary.remoteOnlyNeedsProtection;
  const title = working ? workingTitle
    : stats.some(stat => stat.retryAt > Date.now()) ? 'Backup retry scheduled'
    : unchecked.length ? 'Folder sync needs attention'
    : coveragePending || model.coverageError ? 'Protection check needed'
    : needsAttention ? 'Backup needs attention'
    : paused && hasWork ? 'Automatic backup paused'
    : !total ? cloudTitle
    : oneCopy ? 'Backup goals met' : 'Protection goals met';
  const tone = working ? 'working' : unchecked.length || coveragePending || model.coverageError ? 'needs'
    : needsAttention || paused || oneCopy ? 'needs' : total ? 'good' : '';
  health.hidden = !title;
  update(health, title ? `<div class="backup-status-strip ${tone}"><strong>${esc(title)}</strong>${coverageDetail ? `<p>${esc(coverageDetail)}</p>` : ''}</div>` : '');
  counts.hidden = !total || Boolean(unchecked.length) || coveragePending;
  update(counts, [
    backupTotal
      ? fileCount(backedUp, 'meet protection goals', 'managed', { total:backupTotal })
      : fileCount(oneCopyMet, 'one-copy goals met', 'managed', { total:oneCopy }),
    fileCount(remaining, remaining === 1 ? 'file below goal' : 'files below goal', 'needs-backup', { warning:true }),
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
  if (model.coverageError) rows.push(failureDetails('Protection check did not finish',model.coverageError));
  update(attention, rows.join(''));
  toggle.hidden = !rows.length;
  if (toggle.hidden) setDetailsOpen(false);
  section.hidden = false;
  window.dispatchEvent(new CustomEvent('mochimono:backup-state', {detail:model}));
}

function renderLatest() {
  if (model && latest) render(latest.state, latest.folders || []);
}

function stopCoverage() {
  clearTimeout(timer);
  coverageRequest?.abort();
  coverageRequest = null;
}

async function loadCoverage(polls = 12) {
  if (!showCoverage || document.hidden || pane.hidden) return;
  stopCoverage();
  const controller = coverageRequest = new AbortController();
  coverage = {summaryPending:true};
  renderLatest();
  try {
    const result = await control('state?summary=1', {signal:controller.signal});
    if (coverageRequest !== controller) return;
    coverage = result.summaryPending && !polls ? {summaryError:'Protection summary is not ready. Reopen details to check again.'} : result;
    if (coverage.summaryPending) timer = setTimeout(() => loadCoverage(polls - 1),5000);
  } catch (error) {
    if (coverageRequest !== controller) return;
    coverage = {summaryError:error.message,summaryStatus:error.status};
  }
  cloudError('summary',coverage.summaryStatus);
  renderLatest();
  if (coverage.summaryError) setDetailsOpen(true);
}

async function refresh() {
  if (busy || document.hidden || pane.hidden) return;
  busy = true;
  try {
    const [state, localState, stats] = await Promise.all([control('state'), backupRequest('/api/state?local=1'), backupRequest('/api/folder-stats')]);
    model = state;
    latest = {state:localState,folders:stats.folders};
    cloudError('coverage',showCoverage && [401,403].includes(model.coverageStatus) ? model.coverageStatus : undefined);
    renderLatest();
  } catch (failure) {
    if (!latest) { section.hidden = health.hidden = false; update(health,failureDetails('Agent status unavailable',failure.message)); }
  } finally { busy = false; }
}

function setDetailsOpen(open) {
  more.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
}
toggle.onclick = () => setDetailsOpen(more.hidden);
coverageToggle.onclick = () => {
  showCoverage = !showCoverage;
  coverageToggle.setAttribute('aria-expanded', String(showCoverage));
  if (showCoverage) void loadCoverage();
  else { stopCoverage(); coverage = null; cloudError('summary'); cloudError('coverage'); renderLatest(); }
};
audit.onclick = async () => {
  runError.textContent = '';
  try {
    const {job} = await control('audit', { method:'POST', body:{} });
    auditId = job?.id;
    await window.mochimonoBrowserFolders?.checkProtection?.();
    sourcesChanged();
  } catch (error) { runError.textContent = error.message; }
};

function setMapOpen(open, source) {
  open = open && !mapToggle.hidden;
  mapToggle.setAttribute('aria-expanded', String(open));
  setStorageMapOpen(open, source);
}
mapToggle.onclick = () => { setMapOpen(storageMap.hidden); renderLatest(); };

pane.addEventListener('click', event => {
  const link = event.target.closest('[data-open-folder-map]');
  if (link) {
    setMapOpen(true, link.closest('.folder-item').dataset);
    renderLatest();
  }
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
    latest = detail;
    const job = detail.state.job;
    const finished = auditId && [job,...(job?.recent || [])].find(item => item?.id === auditId && ['done','error','canceled'].includes(item.status));
    if (finished) {
      auditId = null;
      void refresh().then(() => {
        if (finished.status === 'done') {
          invalidateStorageMap();
          void loadCoverage();
        }
        else if (showCoverage && model?.coverageError) setDetailsOpen(true);
      });
    }
    renderLatest();
  }
});
window.addEventListener('mochimono:protection-changed', refresh);
window.addEventListener('mochimono:sources-changed', refresh);
window.addEventListener('mochimono:storage-changed', refresh);
window.addEventListener('focus', refresh);
window.addEventListener('mochimono:protection-locations', ({detail}) => { protectionLocations = detail; renderLatest(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopCoverage();
    if (coverage?.summaryPending) coverage = {summaryError:'Reopen details to load the protection summary.'};
  } else void refresh();
});
new MutationObserver(() => {
  if (pane.hidden) {
    stopCoverage();
    showCoverage = false;
    coverage = null;
    coverageToggle.setAttribute('aria-expanded', 'false');
    cloudError('summary');
    cloudError('coverage');
    setMapOpen(false);
  } else void refresh();
}).observe(pane, {attributes:true, attributeFilter:['hidden']});
refresh();
