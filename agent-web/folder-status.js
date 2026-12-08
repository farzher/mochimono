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

export function setFolderActivity(row, activity) {
  const bar = row.querySelector('[data-folder-progress]');
  bar.hidden = !activity || Boolean(activity.waiting);
  if (!activity) return false;
  const { label, detail = '', fraction } = activity;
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
