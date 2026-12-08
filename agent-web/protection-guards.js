import { backupRequest } from './folder-review.js';

export async function removeNativeFolder(path, enabled) {
  const warning = enabled ? 'Originals stay in place. Stored files without another active source are kept as Remote only.' : 'Your original files won’t be deleted.';
  if (!confirm(`Remove this folder from Mochimono?\n\n${warning}`)) return false;
  await backupRequest('/api/folders/remove', { method:'POST', body:{ path } });
  return true;
}
