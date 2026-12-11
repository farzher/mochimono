export function previewUrl(hash, revision, local) {
  if (revision === undefined) {
    const file = window.mochimonoLibrary?.file?.(hash);
    revision = file?.previewRevision;
    local ??= file?.localPreviewReady;
  }
  return `/api/thumbs/${encodeURIComponent(hash)}?v=1${local ? '&local=1' : revision ? `&rev=${encodeURIComponent(revision)}` : ''}`;
}
