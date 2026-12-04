import { backupRequest } from './folder-review.js';

export async function removeNativeFolder(path, importId, enabled) {
  let warning = 'Your original files won’t be deleted.';
  const cleanupPath = `/api/protection/imports/${importId}/cleanup`;
  if (enabled && importId) {
    const cleanup = await backupRequest(cleanupPath);
    const count = Number(cleanup.exclusiveFiles || 0);
    warning += ` Existing backup copies are kept.${count ? ` ${count.toLocaleString()} stored files may need review.` : ''}`;
  }
  if (!confirm(`Remove this folder from Mochimono?\n\n${warning}`)) return false;
  if (enabled && importId) await backupRequest(cleanupPath, { method:'POST', body:{ trashExclusive:false } });
  await backupRequest('/api/folders/remove', { method:'POST', body:{ path } });
  return true;
}
