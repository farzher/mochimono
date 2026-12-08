export function browserFolderProgress({ state, phase, scanned, transferred, total }) {
  if (state === 'queued') return { label:'Queued', detail:'' };
  if (phase === 'checking-backup') return { label:'Checking backup', detail:'' };
  if (phase === 'linking-backup') return { label:'Linking existing copies', detail:'' };
  if (phase === 'uploading') return { label:'Uploading originals', detail:`${transferred.toLocaleString()} / ${total.toLocaleString()} files` };
  if (phase === 'saving-backup') return { label:'Saving backup', detail:'' };
  if (phase === 'saving-previews') return { label:'Saving previews', detail:`${transferred.toLocaleString()} / ${total.toLocaleString()} checked` };
  return { label:'Indexing', detail:scanned == null ? '' : `${scanned.toLocaleString()} found` };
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
