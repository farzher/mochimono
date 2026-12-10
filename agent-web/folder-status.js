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

const backupTime = new Intl.DateTimeFormat(undefined, { weekday:'short', hour:'numeric', minute:'2-digit' });
export const formatBackupTime = at => backupTime.format(at);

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
    (!progress.upload?.active || now - progress.upload.lastByteAt >= 8000);
}

export function cloudBatchDetail(progress) {
  return waitingForServer(progress) ? 'Waiting for server' : '';
}

export function previewUploadProgress(progress) {
  const previews = progress?.phase === 'Uploading previews' && progress.previewUpload;
  if (!previews) return null;
  const { active, uploaded, deferred, total, speedBps } = previews;
  return { active, label:'Preparing previews', fraction:uploaded / total, moving:active && speedBps > 0,
    rate:speedBps > 0 ? `${(speedBps / 1_000_000).toFixed(2)} MB/s` : '',
    detail:`${uploaded.toLocaleString()} / ${total.toLocaleString()}`,
    warning:deferred ? `${deferred.toLocaleString()} deferred` : '' };
}

export function cloudFolderActivity(progress) {
  const preview = previewUploadProgress(progress);
  if (preview) return { ...preview, detail:[preview.detail, preview.warning].filter(Boolean).join(' · ') };
  const files = progress?.backupFiles;
  if (!files?.total) return null;
  const { phase } = progress;
  if (phase !== 'Uploading to Cloud' && !['Publishing Cloud catalog', 'Retrying Cloud catalog'].includes(phase)) return null;
  const uploading = phase === 'Uploading to Cloud';
  const label = uploading ? 'Uploading originals' : phase;
  const done = uploading ? files.done : progress.checked;
  const count = done == null ? '' : `${done.toLocaleString()} / ${files.total.toLocaleString()} ${uploading ? 'files' : 'paths'}`;
  return { label, fraction:done == null ? null : done / files.total, detail:[count, cloudBatchDetail(progress)].filter(Boolean).join(' · ') };
}

export function folderUploadProgress(progress, bytes, duration) {
  const upload = progress?.upload;
  if (!upload || (!upload.active && !upload.doneBytes)) return null;
  const { active, doneBytes, totalBytes, speedBps, etaSeconds, lastByteAt, stalledOn } = upload;
  const age = lastByteAt ? (Date.now() - lastByteAt) / 1000 : Infinity;
  const waitingOnResponse = stalledOn === 'response';
  const confirming = waitingOnResponse && (doneBytes >= totalBytes || age >= 3);
  const fraction = totalBytes > 0 ? Math.min(1, doneBytes / totalBytes) : null;
  const amount = fraction == null ? bytes(doneBytes) : `${bytes(doneBytes)} / ${bytes(totalBytes)}`;
  const waitLabel = waitingOnResponse ? (age >= 3 ? 'Waiting for server' : '') :
    { idle:'Waiting for idle', source:'Waiting for source drive', request:'Waiting on upload stream' }[stalledOn];
  const warning = active ? waitLabel || (lastByteAt && age >= 15 ? `No upload for ${duration(age)}` : '') : '';
  const moving = active && age < 2 && !warning && speedBps > 0;
  const rate = active && !warning && !waitingOnResponse ? (moving ? `${bytes(speedBps)}/s` : '0 MB/s') : '';
  const eta = moving && fraction != null && etaSeconds >= 10 ? `~${duration(etaSeconds)} left` : '';
  return { amount, rate, eta, warning, moving, confirming, fraction, timing:warning || [rate, eta].filter(Boolean).join(' · ') };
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
  if (status.textContent !== label) status.textContent = label;
}
