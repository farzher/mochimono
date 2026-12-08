const CLIENT = document.documentElement.classList.contains('client-library');

export function previewUrl(hash, revision = window.mochimonoLibrary?.file?.(hash)?.previewRevision) {
  return `/api/thumbs/${encodeURIComponent(hash)}?v=1${!CLIENT && revision ? `&rev=${encodeURIComponent(revision)}` : ''}`;
}
