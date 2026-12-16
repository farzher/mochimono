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

export function browserFolderProgress({ state, phase, scanned, transferred, total }) {
  if (state === 'queued') return { label:'Queued', detail:'' };
  if (phase === 'checking-backup') return { label:'Checking backup', detail:'' };
  if (phase === 'linking-backup') return { label:'Linking existing copies', detail:'' };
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

export function cloudFolderActivity(progress) {
  const files = progress?.backupFiles;
  if (!files?.total) return null;
  const { phase } = progress;
  if (!['Uploading to Cloud', 'Retrying upload', 'Checking Cloud copies', 'Retrying Cloud check', 'Saving Cloud changes', 'Retrying Cloud changes'].includes(phase) && !(phase === 'Hashing' && progress.upload)) return null;
  const label = phase === 'Uploading to Cloud' ? 'Uploading originals' : phase;
  return { label, fraction:files.known ? files.done / files.total : null,
    detail:[fileCount(files), cloudBatchDetail(progress)].filter(Boolean).join(' · ') };
}

function fileCount(files) {
  return files.known ? `${files.done.toLocaleString()} / ${files.total.toLocaleString()} files` :
    `${files.done.toLocaleString()} files backed up`;
}

export function folderUploadProgress(progress, bytes, duration) {
  const upload = progress?.upload;
  if (!upload) return null;
  const { doneBytes, sentBytes, totalBytes, speedBps, etaSeconds, lastByteAt, stalledOn, current, concurrent } = upload;
  const files = progress.backupFiles;
  const age = (Date.now() - lastByteAt) / 1000;
  const confirming = stalledOn === 'response' && (sentBytes === totalBytes || age >= 2);
  const label = confirming ? 'Confirming' : progress.phase === 'Uploading to Cloud' ? 'Uploading' : progress.phase;
  // The bar always tracks confirmed paths. Byte totals become known later;
  // switching units at that point would move the bar backwards for videos.
  const fraction = files.known && files.total ? files.done / files.total : null;
  const amount = `${bytes(doneBytes)}${totalBytes == null ? '' : ` / ${bytes(totalBytes)}`} confirmed`;
  const warning = cloudBatchDetail(progress) || ({ idle:'Waiting for idle', source:'Waiting for source drive',
    request:'Waiting on upload stream' }[stalledOn]);
  const moving = concurrent > 0 && age < 2 && !warning;
  const rate = speedBps > 0 ? `${bytes(speedBps)}/s` : '';
  const eta = moving && !confirming && etaSeconds >= 10 ? `~${duration(etaSeconds)} left` : '';
  const pending = sentBytes > doneBytes ? `${bytes(sentBytes - doneBytes)} sent, awaiting confirmation` : '';
  const source = concurrent > 1 ? `${concurrent} uploads` : current;
  return { label, amount, files:fileCount(files), moving, fraction, source, pending,
    timing:[rate, eta, warning].filter(Boolean).join(' · ') };
}

export function folderThumbnailProgress(folder) {
  const active = Number(folder.previewQueueActive) || 0;
  const queued = Number(folder.previewQueueBackground) || 0;
  if (!folder.previewWarming && !active && !queued) return null;

  const offline = folder.available === false || folder.previewPhase === 'unavailable';
  const retrying = folder.previewPhase === 'waiting';
  const status = offline || retrying ? 'blocked' : folder.previewWaiting || folder.previewDriveBlocked ? 'queued' : 'running';
  const checking = ['checking', 'discovering'].includes(folder.previewPhase) && !active && !queued;
  const label = offline ? 'Drive offline' : retrying ? 'Waiting to retry thumbnails'
    : folder.previewDriveBlocked ? 'Waiting for drive' : folder.previewWaiting ? 'Waiting for idle'
    : checking ? 'Checking thumbnails' : 'Generating thumbnails';
  const total = folder.previewTotalKnown ? Number(folder.previewTotal) || 0 : 0;
  const verified = Number(folder.previewReady ?? folder.previewProcessed) || 0;
  const ready = total ? Math.min(verified, total) : verified;
  const generated = Number(folder.previewGenerated) || 0;
  const failed = Number(folder.previewFailed) || 0;
  const detail = total ? `${ready.toLocaleString()} / ${total.toLocaleString()}`
    : ready ? `${ready.toLocaleString()} ready` : generated ? `${generated.toLocaleString()} generated` : '';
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
  setFolderStatus(row, label, 'working');
  const coverage = row.querySelector('[data-folder-coverage]');
  if (coverage.textContent !== detail) coverage.textContent = detail;
  coverage.hidden = !detail;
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
