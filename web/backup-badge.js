const badges = new Map([
  ['protected', ['good', 'Backed up']],
  ['needs-backup', ['warn', 'Needs backup']],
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
