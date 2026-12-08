export function previewUrl(hash, revision) {
  if (revision === undefined) {
    const file = window.mochimonoLibrary?.file?.(hash);
    revision = file?.localPreviewReady ? '' : file?.previewRevision;
  }
  return `/api/thumbs/${encodeURIComponent(hash)}?v=1${revision ? `&rev=${encodeURIComponent(revision)}` : ''}`;
}
