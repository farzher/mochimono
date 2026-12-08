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

export function folderScanDetail(progress, duration, observedAt = Date.now()) {
  const found = Number(progress.scanned) || 0;
  const age = (observedAt - progress.updatedAt) / 1000;
  return [found ? found.toLocaleString() : '',
    age >= 8 ? `No scan progress for ${duration(age)}` : '',
    progress.backupBlock].filter(Boolean).join(' · ');
}

function waitingForServer(progress) {
  const now = Date.now();
  return progress.serverWaitSince && now - progress.serverWaitSince >= 8000 &&
    (!progress.upload?.active || now - progress.upload.lastByteAt >= 8000);
}

export function cloudBatchDetail(progress) {
  const saved = progress.phase === 'Saving backup records' ? progress.linkedFiles : 0;
  return [saved > 0 ? saved.toLocaleString() : '', waitingForServer(progress) ? 'Waiting for server' : ''].filter(Boolean).join(' · ');
}

export function cloudFolderActivity(progress) {
  const files = progress?.backupFiles;
  if (!files?.total) return null;
  const retrying = progress.phase === 'Retrying cloud copy check';
  const upload = progress.upload;
  // Collapse brief gaps between uploads without calling a check-only run a backup.
  const transferring = upload?.active || (upload?.doneBytes > 0 && Date.now() - upload.lastByteAt < 3000);
  const label = retrying ? 'Retrying cloud check' : transferring ? 'Backing up' : 'Checking backup';
  const detail = `${files.done.toLocaleString()} / ${files.total.toLocaleString()}`;
  return { label, fraction:files.done / files.total,
    detail:waitingForServer(progress) ? `${detail} · Waiting for server` : detail };
}

export function folderUploadProgress(progress, bytes, duration) {
  const upload = progress?.upload;
  if (!upload || (!upload.active && !upload.doneBytes)) return null;
  const { active, doneBytes, totalBytes, speedBps, etaSeconds, lastByteAt, stalledOn } = upload;
  const confirming = stalledOn ? stalledOn === 'response' : upload.confirming;
  const age = lastByteAt ? (Date.now() - lastByteAt) / 1000 : 0;
  const fraction = totalBytes > 0 ? Math.min(1, doneBytes / totalBytes) : null;
  const amount = fraction == null ? bytes(doneBytes) : `${bytes(doneBytes)} / ${bytes(totalBytes)}`;
  const waitLabel = { idle:'Waiting for idle', source:'Waiting for source drive', request:'Upload stream stalled', response:'Waiting for server' }[stalledOn];
  const warning = active && (stalledOn === 'idle' || age >= 15) ? (waitLabel || (confirming ? 'Waiting for server' : `No upload for ${duration(age)}`)) : '';
  const moving = doneBytes > 0 && age < 4 && !confirming && !warning;
  // Keep the recent rate through short gaps while upload requests are still active.
  const rate = !warning && !confirming && speedBps > 0 && (moving || (active && age < 15)) ? `${bytes(speedBps)}/s` : '';
  const eta = rate && active && fraction != null && etaSeconds >= 10 ? `~${duration(etaSeconds)} left` : '';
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
