export function exactDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, {
    year:'numeric', month:'short', day:'numeric', hour:'numeric', minute:'2-digit', second:'2-digit'
  });
}

export function ageLabel(value) {
  if (!value) return '';
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return '';
  const elapsed = Date.now() - time;
  const seconds = Math.floor(Math.abs(elapsed) / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const months = Math.floor(days / 30.44);
  const amount = seconds < 60 ? `${seconds}s` : minutes < 60 ? `${minutes}m`
    : hours < 48 ? `${hours}h` : days < 60 ? `${days}d`
    : months < 24 ? `${months}mo` : `${Math.floor(months / 12)}y`;
  return elapsed < 0 ? `in ${seconds === 0 ? '<1s' : amount}` : `${amount} ago`;
}

export function setRelativeTime(node, value) {
  node.dataset.relativeTime = value;
  node.dateTime = value;
  node.title = exactDate(value);
  const text = ageLabel(value);
  if (node.textContent !== text) node.textContent = text;
}

export function browserFolderProgress({ state, phase, scanned, transferred, total, upload }) {
  if (state === 'queued') return { label:'Queued', detail:'' };
  if (phase === 'checking-backup') return { label:'Checking backup', detail:'' };
  if (phase === 'linking-backup') return { label:'Linking existing copies', detail:'' };
  if (phase === 'uploading' && upload) return folderUploadProgress({ upload });
  if (phase === 'uploading' || phase === 'saving-previews') {
    const label = phase === 'uploading' ? 'Uploading originals' : 'Saving previews';
    return {
      label,
      detail:total > 0 ? `${transferred.toLocaleString()} / ${total.toLocaleString()}` : '',
      fraction:total > 0 ? transferred / total : null
    };
  }
  if (phase === 'saving-backup') return { label:'Saving backup', detail:'' };
  return { label:'Indexing', detail:scanned == null ? '' : scanned.toLocaleString() };
}

const backupTime = new Intl.DateTimeFormat(undefined, { month:'short', day:'numeric', hour:'numeric', minute:'2-digit' });
const olderBackupTime = new Intl.DateTimeFormat(undefined, { year:'numeric', month:'short', day:'numeric', hour:'numeric', minute:'2-digit' });
export function formatBackupTime(at) {
  return (at.getFullYear() === new Date().getFullYear() ? backupTime : olderBackupTime).format(at);
}

export function folderScanDetail(progress, duration, observedAt = Date.now()) {
  const found = Number(progress.scanned) || 0;
  const age = (observedAt - progress.updatedAt) / 1000;
  return [found ? `${found.toLocaleString()} found` : '', progress.scanReason,
    age >= 8 ? `No scan progress for ${duration(age)}` : '',
    progress.backupBlock].filter(Boolean).join(' · ');
}

function waitingForServer(progress) {
  const now = Date.now();
  return progress.serverWaitSince && now - progress.serverWaitSince >= 8000 &&
    (!progress.upload?.concurrent || now - progress.upload.lastByteAt >= 8000);
}

export function cloudBatchDetail(progress) {
  return waitingForServer(progress) ? 'Waiting for server' : '';
}

const uploadPhases = new Set(['Uploading to Cloud', 'Retrying upload', 'Checking Cloud copies',
  'Retrying Cloud check', 'Saving Cloud changes', 'Retrying Cloud changes', 'Hashing']);

function transferSize(bytes) {
  if (!bytes) return '0 MB';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) { bytes /= 1000; unit++; }
  return `${Number(bytes.toFixed(unit >= 3 ? 2 : unit ? 1 : 0))} ${units[unit]}`;
}

export function folderUploadProgress(progress) {
  if (!progress?.upload) return null;
  const { displayBytes:sentBytes, totalBytes, estimatedBytes, speedBps, lastByteAt } = progress.upload;
  const total = totalBytes ?? estimatedBytes;
  const warning = progress.upload.stalledOn === 'idle' ? 'Waiting for idle'
    : progress.phase?.startsWith('Retrying') ? 'Retrying…' : cloudBatchDetail(progress);

  const rate = Date.now() - lastByteAt < 8000 ? speedBps : 0;
  const fraction = total > 0 ? Math.min(1, sentBytes / total) : null;
  const amount = `${transferSize(sentBytes)} / ${totalBytes == null ? '~' : ''}${transferSize(total)}`;
  const seconds = rate && !progress.upload.stalledOn ? Math.ceil((total - sentBytes) / rate) : 0;
  const left = seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`
    : seconds >= 60 ? `${Math.ceil(seconds / 60)}m` : `${seconds}s`;
  const eta = rate && seconds > 0 ? ` · ~${left}` : '';
  const timing = warning || `${transferSize(rate)}/s${eta}`;
  return { label:'Uploading originals', detail:`${amount} · ${timing}`, amount, timing,
    fraction };
}

export function cloudFolderActivity(progress) {
  const files = progress?.backupFiles;
  if (!files?.total || !uploadPhases.has(progress.phase) || progress.coverage) return null;
  const warning = progress.phase.startsWith('Retrying') ? 'Retrying…' : cloudBatchDetail(progress);
  if (progress.upload) return folderUploadProgress(progress);
  if (progress.phase === 'Hashing') return null;
  return { label:'Checking backups', fraction:files.known ? files.done / files.total : null,
    detail:warning || (files.known ? `${files.done.toLocaleString()} / ${files.total.toLocaleString()}` : '') };
}

export function folderThumbnailProgress(folder) {
  const active = Number(folder.previewQueueActive) || 0;
  const queued = Number(folder.previewQueueBackground) || 0;
  if (!folder.previewWarming && !active && !queued) return null;

  const offline = folder.available === false || folder.previewPhase === 'unavailable';
  const retrying = folder.previewPhase === 'waiting';
  const status = offline || retrying ? 'blocked' : folder.previewWaiting || folder.previewDriveBlocked ? 'queued' : 'running';
  const label = offline ? 'Drive offline' : retrying ? 'Waiting to retry thumbnails'
    : folder.previewDriveBlocked ? 'Waiting for drive' : folder.previewWaiting ? 'Waiting for idle'
    : 'Preparing previews';
  const total = folder.previewTotalKnown ? Number(folder.previewTotal) || 0 : 0;
  const verified = Number(folder.previewReady ?? folder.previewProcessed) || 0;
  const ready = total ? Math.min(verified, total) : verified;
  const failed = Number(folder.previewFailed) || 0;
  const detail = total ? `${ready.toLocaleString()} / ${total.toLocaleString()}`
    : ready ? `${ready.toLocaleString()} ready` : folder.previewTotalKnown ? '' : 'Counting media…';
  return { label, detail, failed, total, ready, active, queued, status, waiting:status !== 'running', fraction:total ? ready / total : null };
}

export function setFolderActivity(row, activity) {
  const bar = row.querySelector('[data-folder-progress]');
  const line = row.querySelector('.source-status-line');
  bar.hidden = !activity || (activity.waiting === true && activity.fraction == null);
  if (!activity) {
    line.removeAttribute('title');
    return false;
  }
  const { label, detail = '', fraction } = activity;
  line.title = detail ? `${label} · ${detail}` : label;
  setFolderStatus(row, activity.amount ? 'Uploading' : label, 'working');
  const coverage = row.querySelector('[data-folder-coverage]');
  const summary = activity.summary ?? activity.timing ?? detail;
  if (coverage.textContent !== summary) coverage.textContent = summary;
  coverage.hidden = !summary;
  if (!bar.hidden) {
    bar.classList.toggle('indeterminate', fraction == null);
    bar.firstElementChild.style.width = fraction == null ? '32%' : `${Math.max(0, Math.min(1, fraction)) * 100}%`;
  }
  return true;
}

export function setFolderStatus(row, label, tone = '', openMap = false) {
  let status = row.querySelector('[data-folder-status]');
  const tag = openMap ? 'button' : 'span';
  if (status.localName !== tag) {
    const next = document.createElement(tag);
    next.setAttribute('data-folder-status', '');
    if (openMap) {
      next.type = 'button';
      next.setAttribute('data-open-folder-map', '');
      next.setAttribute('aria-controls', 'storageMap');
      next.title = 'View folder in Storage map';
    }
    status.replaceWith(next);
    status = next;
  }
  status.className = tone ? `item-state ${tone}` : 'item-state';
  if (label != null && status.textContent !== label) status.textContent = label;
  return status;
}

export function setBackedUpStatus(row, confirmedAt) {
  const status = setFolderStatus(row, null, 'good', true);
  let time = status.querySelector('time');
  if (!time) {
    time = document.createElement('time');
    const label = document.createElement('span');
    label.append('Backed up ', time);
    status.replaceChildren(label);
  }
  setRelativeTime(time, confirmedAt);
}
