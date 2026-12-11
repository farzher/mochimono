const badges = new Map([
  ['protected', ['good', 'Backed up']],
  ['one-copy', ['good', 'One copy · no redundancy']],
  ['remote-only', ['good', 'Stored without a source']],
  ['cloud-stored', ['warn', 'Cloud copy confirmed · protection status unavailable']],
  ['copy-recorded', ['warn', 'Backup copy recorded · protection status unavailable']],
  ['needs-backup', ['warn', 'Needs backup']],
  ['unconfirmed', ['warn', 'Backup not confirmed']],
  ['unlinked', ['warn', 'Needs review']],
  ['not-backed-up', ['bad', 'Not backed up']],
  ['excluded', ['bad', 'Excluded from backup']]
]);

export function renderBackupBadge(state, viewer = false) {
  const badge = badges.get(state);
  if (!badge) return '';
  const [tone, label] = badge;
  const classes = `file-backup-badge ${tone}`;
  return viewer
    ? `<button type="button" class="${classes} viewer-backup-link" aria-controls="viewerInfo" title="${label}" aria-label="${label} · View backup locations"></button>`
    : `<span class="${classes}" role="img" title="${label}" aria-label="${label}"></span>`;
}
