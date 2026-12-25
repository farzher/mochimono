import { destinationName } from './folder-review.js';
import { ageLabel, cloudBatchDetail, cloudFolderActivity, exactDate, folderScanDetail, folderThumbnailProgress, setBackedUpStatus, setFolderActivity, setFolderStatus, setRelativeTime } from './folder-status.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];

const activityCard = $('#activityCard');
const foldersList = $('#folders');
const storageFilesTotal = $('#storageFilesTotal');
const backupDialog = $('#backupDialog');
const restoreDialog = $('#restoreDialog');
const VERIFY_STALE_MS = 180 * 24 * 60 * 60 * 1000;

let backupPath = '';
let backupEditing = false;
let restorePath = '';
let lastFinished = '';
let foldersRenderKey = '';
let backupsRenderKey = '';
let backupLocations = [];
let backupLoading = false;
let lastBackupRefresh = 0;
let currentJob = null;
const folderStatsByPath = new Map();

async function req(path, options = {}) {
  const response = await fetch(path, { headers:{ 'content-type':'application/json' }, ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
}

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));

function bytes(number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = Number(number) || 0;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${value < 10 && unit ? value.toFixed(2) : value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

function duration(seconds) {
  seconds = Math.max(0, Math.round(Number(seconds) || 0));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function refreshRelativeTimes() {
  if (document.hidden) return;
  for (const node of document.querySelectorAll('[data-relative-time]')) {
    const text = ageLabel(node.dataset.relativeTime);
    if (!text) continue;
    const next = `${node.dataset.relativePrefix || ''}${text}${node.dataset.relativeSuffix || ''}`;
    if (node.textContent !== next) node.textContent = next;
  }
}

function pathName(path) {
  const clean = String(path || '').replace(/[\\/]+$/, '');
  return clean.split(/[\\/]+/).filter(Boolean).at(-1) || clean;
}

function samePath(a, b) {
  const clean = value => String(value || '').replace(/[\\/]+$/, '').toLowerCase();
  return clean(a) === clean(b);
}

function toast(text) {
  const element = $('#toast');
  element.textContent = text;
  element.classList.add('show');
  clearTimeout(element.timer);
  element.timer = setTimeout(() => element.classList.remove('show'), 2800);
}

async function chooseFolder(target) {
  try {
    const result = await req('/api/pick-folder');
    if (result.path) target.value = result.path;
  } catch (error) { toast(error.message); }
}

function toggleInline(element, button) {
  element.hidden = !element.hidden;
  button.classList.toggle('active', !element.hidden);
  if (!element.hidden) element.querySelector('input')?.focus();
}

function folderRow(folder) {
  const name = pathName(folder.path) || folder.path;
  const path = folder.path.replace(/[\\/]+$/, '') || folder.path;
  const parent = path.slice(0, path.length - name.length);
  return `<article class="storage-item folder-item" data-folder-path="${esc(folder.path)}" data-folder-import-id="${Number(folder.importId) || 0}" data-folder-protected="${folder.protected!==false?'1':'0'}" data-source-scope="${folder.scope==='media'?'media':'all'}">
    <a class="storage-folder-samples storage-source-link" href="#" tabindex="-1" aria-label="View ${esc(name)} in Library"></a>
    <div class="storage-copy">
      <button type="button" class="source-path" data-open-source-folder title="${esc(folder.path)}" aria-label="Open ${esc(name)} in file manager">${parent ? `<span class="source-path-parent"><bdi dir="ltr">${esc(parent)}</bdi></span>` : ''}<span class="source-path-name" dir="auto">${esc(parent ? name : folder.path)}</span></button>
      <div class="source-meta"><span class="source-stats" data-folder-stats></span><span class="source-scope">Media</span><button type="button" class="source-ignored" data-edit-ignored aria-haspopup="dialog" title="Edit ignored paths" hidden></button></div>
      <div class="source-destinations" data-folder-destinations hidden></div>
      <dl class="source-backup-times" data-backup-times hidden>
        <div><dt>Next backup</dt><dd data-next-backup></dd></div>
      </dl>
    </div>
    <div class="source-controls">
      <div><div class="source-status-line"><span class="item-state" data-folder-status>Checking…</span><span class="source-coverage" data-folder-coverage hidden></span></div><div class="progress-bar" data-folder-progress aria-hidden="true" hidden><i></i></div></div>
      <button type="button" class="action-link" data-folder-stop data-cancel-job hidden>Stop</button>
      <button type="button" class="action-link source-manage" data-source-settings aria-haspopup="dialog" aria-label="Manage ${esc(name)}">Manage</button>
    </div>
  </article>`;
}

function jobOperation(job) {
  const label = String(job?.label || '');
  if (job?.type === 'hash' || job?.kind === 'Hash' || /^Hash\b/i.test(label)) return 'Hash';
  if (job?.type === 'thumbnail' || job?.kind === 'Thumbnail') return 'Thumbnails';
  if (job?.kind === 'Index') return 'Index';
  if (job?.type === 'sync') return /^(?:Check|Update) /.test(label) || /^(?:Finding files|Checking files|Finalizing index)$/.test(job.progress?.phase || '') ? 'Index' : 'Sync';
  if (job?.type === 'verify') return 'Verify';
  if (job?.type === 'restore') return 'Restore';
  return '';
}

function progressData(job) {
  if (!job || !['running','queued','blocked'].includes(job.status)) return null;
  const p = job.progress || {};
  const totalBytes = Number(p.totalBytes) || 0;
  const doneBytes = Math.min(totalBytes, Number(p.doneBytes) || Number(p.copiedBytes) || 0);
  const total = Number(p.total) || 0;
  const checked = Math.min(total || Infinity, Number(p.checked ?? (job.type === 'hash' ? p.hashed : p.scanned) ?? p.hashed ?? p.processed) || 0);
  const directPercent = job.percent == null ? null : Math.max(0, Math.min(100, Number(job.percent) || 0));
  const percent = totalBytes
    ? Math.max(0, Math.min(100, doneBytes / totalBytes * 100))
    : total
      ? Math.max(0, Math.min(100, checked / total * 100))
      : directPercent;
  const indeterminate = Boolean(p.indeterminate) || percent == null;
  const operation = jobOperation(job);
  const meta = [];
  if (totalBytes) meta.push(`${bytes(doneBytes)} / ${bytes(totalBytes)}`);
  else if (total) {
    const unit = operation === 'Thumbnails' && p.unit ? String(p.unit) : 'files';
    meta.push(`${checked.toLocaleString()} / ${total.toLocaleString()} ${unit}`);
  } else if (p.scanned != null) {
    const unit = p.phase === 'Checking files' ? 'checked' : 'found';
    meta.push(`${Number(p.scanned).toLocaleString()} ${unit}`);
    if (p.reused > 0) meta.push(`${Number(p.reused).toLocaleString()} unchanged`);
    if (p.added > 0) meta.push(`${Number(p.added).toLocaleString()} new or changed`);
  } else if (job.remaining != null) meta.push(`${Number(job.remaining).toLocaleString()} hashes remaining`);
  else if (job.detail) {
    const phase = p.phase || job.phase;
    meta.push(phase ? String(job.detail).replace(`${phase} · `, '') : String(job.detail));
  }
  if (p.copied != null) meta.push(`${Number(p.copied).toLocaleString()} copied`);
  if (p.restored != null) meta.push(`${Number(p.restored).toLocaleString()} restored`);
  if (p.repaired) meta.push(`${Number(p.repaired).toLocaleString()} backup repaired`);
  if (p.primaryRepaired) meta.push(`${Number(p.primaryRepaired).toLocaleString()} Mochimono repaired`);
  if (p.catalogRepaired) meta.push('backup catalog repaired');
  if (p.catalogHealthy === false) meta.push('backup catalog damaged');
  if (p.bad) meta.push(`${Number(p.bad).toLocaleString()} still damaged`);
  if (p.speedBps > 0) meta.push(`${bytes(p.speedBps)}/s`);
  const staleScan = p.scanned != null && p.updatedAt && Date.now() - p.updatedAt > 5000 && job.status === 'running';
  if (staleScan) meta.push(`Last scan update ${duration((Date.now() - p.updatedAt) / 1000)} ago`);
  else if (p.filesPerSecond > 0) meta.push(`${Number(p.filesPerSecond).toLocaleString()} files/s`);
  if (p.elapsedSeconds > 0) meta.push(duration(p.elapsedSeconds));
  if (p.etaSeconds > 0) meta.push(`${duration(p.etaSeconds)} left`);
  const phase = job.cancelRequested ? 'Canceling…' : p.phase || job.phase || (job.status === 'blocked' ? 'Paused' : job.status === 'queued' ? 'Waiting' : 'Working…');
  const title = operation ? `${operation} · ${phase}` : phase;
  const cancel = job.cancelable === false || job.status !== 'running' ? '' : `<button class="action-link" data-cancel-job="${esc(job.id)}" ${job.cancelRequested ? 'disabled' : ''}>Stop</button>`;
  const side = cancel || (!indeterminate ? `<span class="inline-progress-percent">${Math.floor(percent)}%</span>` : '');
  return {
    key:JSON.stringify([title, meta, p.current || '', percent, indeterminate, job.cancelRequested, job.cancelable, job.status]),
    title, side, meta:meta.join(' · '), current:p.current || '', percent, indeterminate,
    running:job.status === 'running'
  };
}

function renderItemProgress(row, job, container = row?.querySelector('[data-item-progress]')) {
  if (!container) return;
  const data = progressData(job);
  if (!data) {
    container.hidden = true;
    container.replaceChildren();
    delete container.dataset.key;
    return;
  }
  container.hidden = false;
  if (container.dataset.key === data.key) return;
  container.dataset.key = data.key;
  if (!container.querySelector('.inline-progress-head')) container.innerHTML = '<div class="inline-progress-head"><strong></strong><span data-progress-side></span></div><div class="progress-bar"><i></i></div><div class="inline-progress-meta"><span></span></div><span class="inline-progress-current"></span>';
  container.querySelector('.inline-progress-head strong').textContent = data.title;
  const side = container.querySelector('[data-progress-side]');
  if (side.dataset.html !== data.side) { side.innerHTML = data.side; side.dataset.html = data.side; }
  const bar = container.querySelector('.progress-bar');
  bar.hidden = !data.running && data.indeterminate;
  bar.classList.toggle('indeterminate', data.running && data.indeterminate);
  bar.querySelector('i').style.width = data.indeterminate ? '32%' : `${Math.max(1,data.percent)}%`;
  container.querySelector('.inline-progress-meta span').textContent = data.meta;
  const current = container.querySelector('.inline-progress-current');
  current.hidden = !data.current;
  current.textContent = current.title = data.current;
}

function renderSourceStats(row, folder) {
  const stats = row.querySelector('[data-folder-stats]');
  const count = folder.files;
  stats.textContent = folder.lastIndexed || folder.lastSynced || count
    ? `${count.toLocaleString()} ${count === 1 ? 'file' : 'files'} · ${bytes(folder.bytes)}` : '';
}

function renderStorageFilesTotal() {
  let count = 0, size = 0, known = 0;
  for (const row of foldersList.children) {
    if (row.hasAttribute('data-browser-folder')) {
      if (!row.dataset.sourceFiles) continue;
      count += Number(row.dataset.sourceFiles);
      size += Number(row.dataset.sourceBytes) || 0;
    } else {
      const path = row.dataset.folderPath;
      if (!path) continue;
      const stats = folderStatsByPath.get(path.replace(/[\\/]+$/, '').toLowerCase());
      if (!stats || !(stats.lastIndexed || stats.lastSynced || stats.files)) continue;
      count += stats.files;
      size += Number(stats.bytes) || 0;
    }
    known++;
  }
  storageFilesTotal.hidden = !known;
  const text = known ? `${count.toLocaleString()} ${count === 1 ? 'file' : 'files'} · ${bytes(size)}` : '';
  if (storageFilesTotal.textContent !== text) storageFilesTotal.textContent = text;
}

new MutationObserver(renderStorageFilesTotal).observe(foldersList, { childList:true });

function destinationDetail(state,coverage) {
  if (state?.retryAt) {
    const seconds = Math.ceil((state.retryAt - Date.now()) / 1000);
    return [state.phase,seconds > 0 ? 'Retry in ' + duration(seconds) : 'Retry queued'].join(' · ');
  }
  if (state) {
    const count = state.total ? `${state.done.toLocaleString()} / ${state.total.toLocaleString()}`
      : state.done ? state.done.toLocaleString() + ' checked' : '';
    return [state.phase,count,state.bytes ? bytes(state.bytes) : ''].filter(Boolean).join(' · ');
  }
  if (coverage?.total) return coverage.done === coverage.total ? 'Backed up' :
    `${coverage.done.toLocaleString()} / ${coverage.total.toLocaleString()}`;
  return '';
}

function nativeFolderActivity(stats) {
  if (!stats || stats.available === false) return null;
  if (stats.cancelRequested) return { label:'Stopping…', waiting:true };
  if (!stats.backupBlock && stats.retryAt > Date.now()) return { label:`Retry in ${duration(Math.max(1, (stats.retryAt - Date.now()) / 1000))}`, detail:stats.lastError, waiting:true };
  if (stats.backupBlock && !stats.progress) return null;
  if (stats.waitingForIdle) return { label:'Waiting for idle', detail:stats.backupBlock, waiting:true };
  const thumbnails = folderThumbnailProgress(stats);
  const p = stats.progress;
  const smallUpdate = thumbnails && p?.phase === 'Updating' && p.scanned < 50;
  if (p?.destination && p.destinationStatus?.[p.destination]) {
    const state = p.destinationStatus[p.destination];
    return {label:destinationName(p.destination),detail:destinationDetail(state),
      fraction:state.total ? Math.min(1,state.done / state.total) : null};
  }
  if (p && !smallUpdate) {
    const backup = cloudFolderActivity(p);
    if (backup) return backup;
    const phase = p.phase || 'Starting…';
    const label = phase === 'Finding files' || phase === 'Scanning' ? 'Indexing' : phase;
    const batch = cloudBatchDetail(p);
    if (phase === 'Scanning') return { label, summary:p.scanned > 0 ? `${p.scanned.toLocaleString()} files` : '', detail:folderScanDetail(p, duration) };
    if (!p.indeterminate && p.totalBytes > 0 && phase === 'Hashing') {
      const done = p.doneBytes || 0;
      return { label, detail:[`${bytes(done)} / ${bytes(p.totalBytes)}`, stats.backupBlock].filter(Boolean).join(' · '), fraction:done / p.totalBytes };
    }
    const checked = phase === 'Finalizing index' ? p.checked : phase === 'Hashing content' ? p.hashed : null;
    if (!p.indeterminate && p.total > 0 && checked != null) {
      return { label, detail:[`${checked.toLocaleString()} / ${p.total.toLocaleString()}`, batch].filter(Boolean).join(' · '), fraction:checked / p.total };
    }
    const detail = p.scanned > 0 && ['Indexing', 'Checking files', 'Updating'].includes(label)
      ? p.scanned.toLocaleString() : '';
    return { label, detail:[detail, batch, stats.backupBlock].filter(Boolean).join(' · ') };
  }
  if (stats.lastError) return null;
  if (stats.pending && (!thumbnails || stats.diagnostics?.fullCheckQueued)) {
    return { label:stats.protected === false ? 'Indexing queued' : 'Backup queued', detail:stats.backupBlock, waiting:true };
  }
  if (thumbnails) return thumbnails;
  if (stats.hashPending > 0) return { label:stats.hashWaiting ? 'Waiting for idle' : 'Hashing queued', waiting:true };
  return null;
}

function backupJob(location, job) {
  if (!job || job.status !== 'running') return null;
  return [`Verify ${location.path}`, `Restore ${location.path}`].includes(job.label) ? job : null;
}

function renderFolders(folders) {
  const key = JSON.stringify(folders.map(folder => [folder.path, folder.protected !== false]));
  if (key !== foldersRenderKey) {
    foldersRenderKey = key;
    for (const node of $('#folders').querySelectorAll(':scope > :not([data-browser-folder], #showFolderAdd)')) node.remove();
    $('#folders').insertAdjacentHTML('afterbegin', folders.map(folderRow).join(''));
  }
  for (const row of $('#folders').querySelectorAll('[data-folder-path]')) {
    const folder = folders.find(item => samePath(item.path, row.dataset.folderPath));
    if (!folder) continue;
    row.dataset.folderImportId = Number(folder.importId) || 0;
    row.dataset.sourceScope = folder.scope === 'media' ? 'media' : 'all';
    row.dataset.backupSchedule = folder.backupSchedule || '';
    row.dataset.destinations = JSON.stringify(folder.destinations ?? ['primary']);
    row.dataset.parents = JSON.stringify(folder.parents || []);
    row.dataset.nextBackupAt = folder.nextBackupAt || '';
    const ignored = row.querySelector('[data-edit-ignored]');
    const count = folder.ignoredPathCount;
    const label = count ? `${count.toLocaleString()} ignored` : '';
    if (ignored.textContent !== label) ignored.textContent = label;
    ignored.hidden = !count;
  }
  renderFolderStatuses();
}

function renderBackupTime(slot, value, empty) {
  const at = new Date(value || NaN);
  if (!Number.isFinite(at.getTime())) {
    if (slot.firstElementChild || slot.textContent !== empty) slot.textContent = empty;
    return;
  }
  let time = slot.firstElementChild;
  if (!time) {
    time = document.createElement('time');
    slot.replaceChildren(time);
  }
  setRelativeTime(time, at.toISOString());
}

function renderBackupTimes(row, stats) {
  const times = row.querySelector('[data-backup-times]');
  times.hidden = row.dataset.folderProtected === '0';
  if (times.hidden) return;
  const daily = row.dataset.backupSchedule === 'daily';
  const paused = stats?.backupBlock === 'Cloud backups paused';
  const running = Boolean(stats?.progress);
  const nextAt = stats?.retryAt || (daily ? Number(row.dataset.nextBackupAt) : 0);
  const nextLabel = running ? 'In progress' : paused ? 'Paused' : stats?.backupBlock ? 'Waiting for Cloud'
    : !daily ? 'Media on change' : stats?.waitingForIdle ? 'When idle' : 'Due now';
  renderBackupTime(times.querySelector('[data-next-backup]'), !running && !paused && nextAt > Date.now() ? nextAt : null, nextLabel);
}

function renderFolderStatuses() {
  renderStorageFilesTotal();
  for(const row of $('#folders').querySelectorAll('[data-folder-path]')){
    const cached=folderStatsByPath.get(String(row.dataset.folderPath||'').replace(/[\\/]+$/,'').toLowerCase());
    let stats = cached?.protected === (row.dataset.folderProtected === '1') ? cached : null;
    // Folder inventory refreshes much less often than the live job.
    if (currentJob?.status === 'running' && samePath(currentJob.progress?.path, row.dataset.folderPath)) {
      stats = { ...stats, progress:currentJob.progress, jobId:currentJob.id, cancelRequested:currentJob.cancelRequested,
        waitingForIdle:false, retryAt:null, backupBlock:currentJob.progress.backupBlock };
    }
    if (row.dataset.stoppingBackup) continue;
    if (stats?.files != null) renderSourceStats(row, stats);
    const destinations = row.querySelector('[data-folder-destinations]');
    if (destinations && row.dataset.folderProtected === '1') {
      const states = stats?.progress?.destinationStatus || stats?.destinationStatus;
      const details = Object.create(null);
      const labels = JSON.parse(row.dataset.destinations).map(id => {
        const coverage = stats?.destinationCoverage?.[id];
        const state = states?.[id];
        details[id] = destinationDetail(state,coverage);
        if (state?.retryAt && coverage?.pending) details[id] += ' · ' + coverage.pending.toLocaleString() + ' pending';
        return destinationName(id) + (details[id] ? ' · ' + details[id] : '');
      }).join('\n');
      row.dataset.destinationStatus = JSON.stringify(details);
      destinations.hidden = false;
      if (destinations.textContent !== labels) destinations.textContent = labels;
    }
    renderBackupTimes(row, stats);
    const stop = row.querySelector('[data-folder-stop]');
    if (stop) {
      const jobId = stats?.jobId || stats?.previewJobId;
      stop.hidden = !jobId;
      stop.dataset.cancelJob = jobId || '';
      stop.disabled = Boolean(stats?.cancelRequested);
    }
    if (setFolderActivity(row, nativeFolderActivity(stats))) continue;
    const detail=row.querySelector('[data-folder-coverage]');
    detail.hidden=true;
    detail.textContent='';
    if (row.dataset.folderProtected === '0') {
      const issue = stats?.available === false ? 'Source unavailable' : stats?.lastError ? 'Scan incomplete' : '';
      setFolderStatus(row, issue || 'No backup', issue ? 'warning' : '');
      if (issue) {
        detail.textContent = 'No backup';
        detail.hidden = false;
      }
      continue;
    }
    if (stats?.available === false) {
      setFolderStatus(row, 'Source unavailable', 'warning');
      continue;
    }
    if (stats?.lastError) {
      setFolderStatus(row, 'Backup incomplete', 'warning');
      detail.textContent = stats.lastError;
      detail.hidden = false;
      continue;
    }
    const ids = JSON.parse(row.dataset.destinations);
    if (ids.some(id => stats?.destinationStatus?.[id]?.retryAt)) {
      setFolderStatus(row,'Backup incomplete','warning');
      continue;
    }
    if (ids.some(id => {
      const coverage = stats?.destinationCoverage?.[id];
      return !coverage || coverage.done < coverage.total;
    })) {
      setFolderStatus(row, stats?.backupBlock || 'Backup pending');
      continue;
    }
    if (stats?.lastSynced && stats.files > 0) setBackedUpStatus(row, stats.lastSynced);
    else setFolderStatus(row, !stats ? 'Checking…' : stats.lastSynced ? 'No selected files' : 'Backup pending');
  }
}

window.addEventListener('mochimono:destination-options',renderFolderStatuses);

async function refreshFolderStats() {
  if ($('#storagePane')?.hidden) return;
  try {
    const folders = (await req('/api/folder-stats')).folders || [];
    for (const item of folders) folderStatsByPath.set(String(item.path || '').replace(/[\\/]+$/, '').toLowerCase(), item);
    renderFolderStatuses();
  } catch {}
}

function backgroundActivity(_job, previews = {}) {
  const active = Number(previews.active) || 0;
  const queued = (Number(previews.urgent) || 0) + (Number(previews.priority) || 0) + (Number(previews.queued) || 0);
  if (!active && !queued) return void (activityCard.hidden = true);
  activityCard.hidden = false;
  const key = `${active}:${queued}`;
  if ($('#activity').dataset.key === key) return;
  $('#activity').dataset.key = key;
  $('#activity').innerHTML = `<span><strong>Thumbnails</strong>${active ? ` · ${active} generating` : ''}${queued ? ` · ${queued.toLocaleString()} queued` : ''}</span><div class="progress-bar indeterminate"><i style="width:32%"></i></div>`;
}

async function refreshLibrary(options) {
  const frame = $('#filesFrame')?.contentWindow;
  try {
    await frame?.mochimonoLibrary?.refresh?.(options);
    await frame?.mochimonoLocations?.refresh?.();
  } catch { if (frame) frame.location.reload(); }
}

function finishedToast(job) {
  if (job.status === 'canceled') return 'Canceled';
  if (job.status !== 'done') return job.error;
  if (job.type === 'sync') {
    if (job.result?.errors) return `${job.result.errors.toLocaleString()} files could not be checked`;
    if (job.result?.folders === 0) return 'Done';
    return job.result?.localOnly || /^(?:Check|Update|Index) /.test(String(job.label || '')) ? 'Indexed' : 'Synced to Cloud';
  }
  if (job.type === 'restore') {
    if (job.label !== 'Friend restore from folder') return 'Restored';
    const { restored = 0, missing = 0, catalogError, pathErrors } = job.result || {};
    return [`${restored.toLocaleString()} recovered`, missing ? `${missing.toLocaleString()} unavailable` : '', catalogError || pathErrors ? 'See recovery report' : ''].filter(Boolean).join(' · ');
  }
  if (job.type === 'verify') {
    const result = job.result || {};
    const parts = ['Verified'];
    if (result.repaired) parts.push(`${Number(result.repaired).toLocaleString()} backup repaired`);
    if (result.primaryRepaired) parts.push(`${Number(result.primaryRepaired).toLocaleString()} Mochimono repaired`);
    if (result.catalogRepaired) parts.push('backup catalog repaired');
    if (result.catalogHealthy === false) parts.push('backup catalog still damaged');
    if (result.bad) parts.push(`${Number(result.bad).toLocaleString()} still damaged`);
    return parts.join(' · ');
  }
  return 'Done';
}

function applyState(current) {
  if (!current?.settings) return;
  currentJob = current.job;
  foldersList.dataset.cloudServer = current.settings.server;
  renderFolders(current.settings.folders || []);
  renderBackupProgress(current.job);
  backgroundActivity(current.job, current.previews);

  if (current.job && current.job.status !== 'running' && lastFinished !== current.job.id) {
    lastFinished = current.job.id;
    const success = current.job.status === 'done';
    toast(finishedToast(current.job));
    if (success && ['sync', 'verify', 'restore'].includes(current.job.type) && !current.job.result?.unchanged) refreshLibrary();
    if (current.job.type === 'protection') {
      if (success) refreshLibrary({ force:false });
      window.dispatchEvent(new Event('mochimono:protection-changed'));
    }
    if (!$('#storagePane')?.hidden && ['backup', 'verify', 'restore'].includes(current.job.type)) backups(true);
  }
  if (!$('#storagePane')?.hidden && Date.now() - lastBackupRefresh > 60_000) backups();
}

function backupVerification(location) {
  const count = Number(location.local?.count) || 0;
  if (!count) return { label:'No files to verify', stale:false, catalogBad:false };
  const value = location.meta?.lastVerifiedAt || location.local?.oldestVerification || null;
  const time = value ? new Date(value).getTime() : NaN;
  const stale = !Number.isFinite(time) || Date.now() - time > VERIFY_STALE_MS;
  const bad = Number(location.meta?.lastVerifyBad) || 0;
  const repaired = Number(location.meta?.lastVerifyRepaired) || 0;
  const primaryRepaired = Number(location.meta?.lastVerifyPrimaryRepaired) || 0;
  const catalogBad = location.meta?.lastVerifyCatalogHealthy === false;
  const catalogRepaired = Boolean(location.meta?.lastVerifyCatalogRepaired);
  const extras = [
    repaired ? `${repaired} backup repaired` : '',
    primaryRepaired ? `${primaryRepaired} Mochimono repaired` : '',
    catalogRepaired ? 'catalog repaired' : '',
    catalogBad ? 'catalog damaged' : ''
  ].filter(Boolean);
  if (!value) return { label:`Never fully verified${extras.length ? ` · ${extras.join(' · ')}` : ''}`, stale:true, bad, catalogBad, value:null };
  const prefix = stale ? 'Verify recommended · last checked ' : 'Verified ';
  const suffix = extras.length ? ` · ${extras.join(' · ')}` : '';
  return { label:`${prefix}${ageLabel(value)}${suffix}`, stale, bad, catalogBad, value, prefix, suffix };
}

function backupState(location) {
  const count = Number(location.local?.count) || 0;
  const verification = backupVerification(location);
  if (verification.catalogBad) return { label:'Backup catalog damaged', className:'warning' };
  if (verification.bad) return { label:`${verification.bad.toLocaleString()} damaged`, className:'warning' };
  if (verification.stale && count) return { label:'Verify recommended', className:'warning' };
  return { label:count ? 'Stored' : 'Empty', className:count ? 'good' : '' };
}

function backupCard(location, index) {
  const localCount = Number(location.local?.count) || 0;
  const localBytes = Number(location.local?.bytes) || 0;
  const totalBytes = Number(location.totalBytes) || 0;
  const quotaBytes = Math.max(0, Number(location.meta?.quotaBytes) || 0);
  const capacityBytes = quotaBytes || totalBytes;
  const freeBytes = quotaBytes ? Math.min(Number(location.freeBytes) || 0, Math.max(0, quotaBytes - localBytes)) : Number(location.freeBytes) || 0;
  const ratio = capacityBytes ? Math.min(100, localBytes / capacityBytes * 100) : 0;
  const state = backupState(location);
  const verification = backupVerification(location);
  const verificationTitle = verification.catalogBad && location.meta?.lastVerifyCatalogError
    ? `Backup catalog problem: ${location.meta.lastVerifyCatalogError}`
    : verification.value ? `Last full SHA-256 verification: ${exactDate(verification.value)}` : 'This backup has not had a complete SHA-256 verification yet';
  const verificationTime = verification.value
    ? ` data-relative-time="${esc(verification.value)}" data-relative-prefix="${esc(verification.prefix || '')}" data-relative-suffix="${esc(verification.suffix || '')}"`
    : '';

  return `<article class="storage-item backup-item" data-backup-index="${index}">
    <div class="storage-copy">
      <div class="storage-title"><strong>${esc(location.meta?.name || pathName(location.path))}</strong><span class="item-state ${state.className}">${esc(state.label)}</span></div>
      <div class="storage-path" title="${esc(location.path)}">${esc(location.path)}</div>
      <div class="storage-meta"><span>${localCount.toLocaleString()} files</span><span>·</span><span>${bytes(localBytes)}</span><span>·</span><span>${bytes(freeBytes)} free</span><span>·</span><span title="${esc(verificationTitle)}"${verificationTime}>${esc(verification.label)}</span></div>
      <div class="storage-meter backup-meter" title="${bytes(localBytes)} stored · ${quotaBytes ? `${bytes(quotaBytes)} limit` : `${bytes(totalBytes)} drive`}"><i style="width:${localBytes ? `max(2px, ${ratio}%)` : '0'}"></i></div>
      <div class="item-progress" data-item-progress hidden></div>
    </div>
    <div class="item-actions backup-actions">
      <button class="action-link" data-restore="${index}" ${localCount ? '' : 'disabled'}>Restore</button>
      <button class="action-link ${(verification.stale || verification.catalogBad) && localCount ? 'primary-action' : ''}" data-verify="${index}" ${localCount ? `title="${verification.catalogBad ? 'Recheck and repair backup metadata' : verification.stale ? 'Full SHA-256 verification recommended' : 'Recheck every file with SHA-256'}"` : 'disabled'}>Verify</button>
      <button class="action-link" data-configure="${index}">Edit</button>
    </div>
  </article>`;
}

function wireBackupActions() {
  $$('[data-verify]').forEach(button => button.onclick = () => runBackup(backupLocations[Number(button.dataset.verify)].path, 'verify'));
  $$('[data-restore]').forEach(button => button.onclick = () => openRestoreDialog(backupLocations[Number(button.dataset.restore)].path));
  $$('[data-configure]').forEach(button => button.onclick = () => {
    const location = backupLocations[Number(button.dataset.configure)];
    openBackupDialog(location.path, location.meta);
  });
}

function renderBackupProgress(job) {
  for (const row of $('#backups').querySelectorAll('[data-backup-index]')) {
    const location = backupLocations[Number(row.dataset.backupIndex)];
    if (location) renderItemProgress(row, backupJob(location, job));
  }
}

async function backups(force = false) {
  if (backupLoading || (!force && Date.now() - lastBackupRefresh < 60_000)) return;
  backupLoading = true;
  try {
    backupLocations = (await req('/api/backups')).backups || [];
    lastBackupRefresh = Date.now();
    const key = JSON.stringify(backupLocations.map(location => [
      location.path, location.meta?.name, location.meta?.lastVerifiedAt,
      location.meta?.lastVerifyBad, location.meta?.lastVerifyRepaired,
      location.meta?.lastVerifyPrimaryRepaired, location.meta?.lastVerifyCatalogHealthy,
      location.meta?.lastVerifyCatalogRepaired, location.meta?.lastVerifyCatalogError,
      location.meta?.quotaBytes, location.local, location.totalBytes, location.freeBytes
    ]));
    if (key !== backupsRenderKey) {
      backupsRenderKey = key;
      $('#backups').innerHTML = backupLocations.length ? backupLocations.map(backupCard).join('') : '<div class="empty-state">No backups</div>';
      wireBackupActions();
    }
    renderBackupProgress(currentJob);
    refreshRelativeTimes();
  } catch (error) { $('#backups').innerHTML = `<div class="error">${esc(error.message)}</div>`; }
  finally { backupLoading = false; }
}

function openBackupDialog(path, meta = null) {
  backupPath = path;
  backupEditing = Boolean(meta);
  $('#backupPathLabel').textContent = path;
  $('#backupName').value = meta?.name || pathName(path) || '';
  $('#backupQuota').value = Number(meta?.quotaBytes) > 0 ? String(Number(meta.quotaBytes) / 1_000_000_000) : '';
  $('#removeBackup').hidden = !backupEditing;
  backupDialog.showModal();
}

async function openRestoreDialog(path) {
  restorePath = path;
  $('#restoreBackupLabel').textContent = path;
  $('#restoreSummary').textContent = 'Loading…';
  $('#restoreSources').replaceChildren();
  $('#restoreFiles').replaceChildren();
  $('#startRestore').disabled = true;
  restoreDialog.showModal();
  try {
    const backup = await req(`/api/backup/contents?path=${encodeURIComponent(path)}`);
    if (restorePath !== path || !restoreDialog.open) return;
    $('#restoreSummary').innerHTML = `<strong>${Number(backup.count).toLocaleString()} files</strong><span>${bytes(backup.bytes)}</span>`;
    $('#restoreSources').innerHTML = (backup.sources || []).map(source => `<span>${esc(source.sourceName)} · ${Number(source.files).toLocaleString()}</span>`).join('');
    $('#restoreFiles').innerHTML = (backup.sample || []).map(file => `<div class="restore-file"><strong>${esc(file.filename)}</strong><span>${esc(file.sourceName)} · ${esc(file.path)}</span></div>`).join('');
    $('#startRestore').disabled = !Number(backup.count);
  } catch (error) {
    $('#restoreSummary').innerHTML = `<span class="error">${esc(error.message)}</span>`;
  }
}

async function runBackup(path, action) {
  try { await req(`/api/backup/${action}`, { method:'POST', body:JSON.stringify({ path }) }); wakeState(); }
  catch (error) { toast(error.message); }
}

$('#showBackupAdd').onclick = () => toggleInline($('#backupAdd'), $('#showBackupAdd'));
$('#chooseBackup').onclick = () => chooseFolder($('#backupLocation'));
$('#refreshBackups').onclick = () => backups(true);
$$('[data-close]').forEach(button => button.onclick = () => button.closest('dialog').close());

$('#folders').addEventListener('click', async event => {
  const button = event.target.closest('[data-open-source-folder]');
  if (!button) return;
  const path = button.closest('[data-folder-path]').dataset.folderPath;
  try { await req('/api/open-folder', { method:'POST', body:JSON.stringify({ path }) }); }
  catch (error) { toast(error.message); }
});

document.addEventListener('click', async event => {
  const button = event.target.closest('[data-cancel-job]');
  if (!button) return;
  button.disabled = true;
  try {
    await req('/api/job/cancel', { method:'POST', body:JSON.stringify({ id:button.dataset.cancelJob }) });
    wakeState();
    refreshFolderStats();
  } catch (error) { button.disabled = false; toast(error.message); }
});

$('#addBackup').onclick = async () => {
  const path = $('#backupLocation').value.trim();
  if (!path) return toast('Choose a folder.');
  let meta = backupLocations.find(item => samePath(item.path, path))?.meta || null;
  if (!meta) { try { meta = (await req(`/api/backup/status?path=${encodeURIComponent(path)}`)).meta; } catch {} }
  openBackupDialog(path, meta);
};

$('#initializeBackup').onclick = async () => {
  const path = backupPath;
  const quotaGb = Math.max(0, Number($('#backupQuota').value) || 0);
  try {
    const result = await req('/api/backup/init', {
      method:'POST',
      body:JSON.stringify({
        path,
        name:$('#backupName').value.trim(),
        configure:backupEditing,
        quotaBytes:Math.round(quotaGb * 1_000_000_000)
      })
    });
    backupDialog.close();
    $('#backupLocation').value = '';
    $('#backupAdd').hidden = true;
    $('#showBackupAdd').classList.remove('active');
    backupsRenderKey = '';
    await backups(true);
    window.dispatchEvent(new CustomEvent('mochimono:storage-changed'));
    if (!backupEditing && !result.existing) {
      if (result.meta?.id) await req('/api/client/protection/run', { method:'POST', body:JSON.stringify({locationId:result.meta.id}) }).catch(() => {});
      toast('Added');
    } else toast('Saved');
  } catch (error) { toast(error.message); }
};

$('#removeBackup').onclick = async () => {
  if (!backupPath || !backupEditing) return;
  const name = $('#backupName').value.trim() || pathName(backupPath) || 'this backup';
  const button = $('#removeBackup');
  button.disabled = true;
  try {
    if (!confirm(`Disconnect ${name}?\n\nBackup files and their records will be kept.`)) return;
    await req('/api/backup/disconnect', { method:'POST', body:JSON.stringify({ path:backupPath }) });
    backupDialog.close();
    backupEditing = false;
    backupsRenderKey = '';
    await backups(true);
    window.dispatchEvent(new CustomEvent('mochimono:storage-changed'));
    wakeState();
    toast('Disconnected');
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
};

$('#startRestore').onclick = async () => {
  if (!restorePath) return;
  $('#startRestore').disabled = true;
  try {
    await req('/api/backup/restore', { method:'POST', body:JSON.stringify({ path:restorePath, destination:'Mochimono' }) });
    restoreDialog.close();
    wakeState();
  } catch (error) {
    $('#startRestore').disabled = false;
    toast(error.message);
  }
};

function wakeState() {
  window.dispatchEvent(new Event('mochimono:activity-refresh'));
}

const storagePane = $('#storagePane');
if (storagePane) {
  new MutationObserver(() => {
    if (storagePane.hidden) return;
    refreshFolderStats();
    backups();
  }).observe(storagePane, { attributes:true, attributeFilter:['hidden'] });
}

window.addEventListener('mochimono:sources-changed',()=>{ wakeState(); refreshFolderStats(); });

window.addEventListener('mochimono:activity-model', event => {
  for (const folder of event.detail?.folders || []) folderStatsByPath.set(String(folder.path || '').replace(/[\\/]+$/, '').toLowerCase(), folder);
  applyState(event.detail?.state);
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (!storagePane?.hidden) {
    refreshFolderStats();
    backups();
  }
  refreshRelativeTimes();
});

if (!storagePane?.hidden) {
  refreshFolderStats();
  backups(true);
}
refreshRelativeTimes();
const relativeTimer = setInterval(refreshRelativeTimes, 60_000);
addEventListener('beforeunload', () => clearInterval(relativeTimer), { once:true });
