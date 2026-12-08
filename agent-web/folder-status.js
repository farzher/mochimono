export function browserFolderProgress({ state, phase, scanned, transferred, total }) {
  if (state === 'queued') return { label:'Queued', detail:'' };
  if (phase === 'checking-backup') return { label:'Checking backup', detail:'' };
  if (phase === 'linking-backup') return { label:'Linking existing copies', detail:'' };
  if (phase === 'uploading' || phase === 'saving-previews') {
    const label = phase === 'uploading' ? 'Uploading originals' : 'Saving previews';
    return {
      label,
      detail:total > 0 ? `${transferred.toLocaleString()} / ${total.toLocaleString()} ${phase === 'uploading' ? 'files' : 'checked'}` : '',
      fraction:total > 0 ? transferred / total : null
    };
  }
  if (phase === 'saving-backup') return { label:'Saving backup', detail:'' };
  return { label:'Indexing', detail:scanned == null ? '' : `${scanned.toLocaleString()} found` };
}

export function folderScanDetail(progress, duration) {
  const found = Number(progress.scanned) || 0;
  const examined = Number(progress.examined) || 0;
  const age = (Date.now() - progress.updatedAt) / 1000;
  return [found ? `${found.toLocaleString()} files found` : 'Looking for files',
    examined > found ? `${examined.toLocaleString()} entries checked` : '',
    age >= 8 ? `No scan progress for ${duration(age)}` : '',
    progress.backupBlock || (progress.backupBlock === '' ? 'Cloud uploads start after indexing' : '')].filter(Boolean).join(' · ');
}

export function cloudBatchDetail(progress) {
  const waiting = ['Checking cloud connection', 'Preparing Cloud backup', 'Checking cloud copies', 'Saving backup records'].includes(progress.phase) &&
    Date.now() - progress.updatedAt >= 8000;
  const linked = progress.linkedFiles;
  return [linked > 0 ? `${linked.toLocaleString()} ${linked === 1 ? 'file' : 'files'} recorded in Cloud` : '',
    waiting ? 'Waiting for Cloud response' : ''].filter(Boolean).join(' · ');
}

export function folderUploadProgress(progress, bytes, duration) {
  const upload = progress?.upload;
  if (!upload?.active && progress?.phase !== 'Uploading to Cloud') return null;
  if (!upload) return null;
  const { active, doneBytes, totalBytes, speedBps, etaSeconds, lastByteAt, confirming } = upload;
  const age = lastByteAt ? (Date.now() - lastByteAt) / 1000 : 0;
  const fraction = totalBytes > 0 ? Math.min(1, doneBytes / totalBytes) : null;
  const label = confirming ? 'Waiting for Cloud confirmation' : active ? 'Uploading to Cloud' : 'Cloud upload so far';
  const amount = fraction == null ? `${bytes(doneBytes)} sent` : `${bytes(doneBytes)} / ${bytes(totalBytes)}`;
  const timing = active && age >= 8 ? (confirming ? `Waiting ${duration(age)}` : `No bytes sent for ${duration(age)}`)
    : active && !confirming && speedBps > 0 ? `${bytes(speedBps)}/s${etaSeconds > 0 ? ` · ~${duration(etaSeconds)} left` : ''}` : '';
  return { label, amount, timing, fraction, detail:[amount, timing].filter(Boolean).join(' · ') };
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
  line.classList.toggle('source-status-active', Boolean(activity));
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
