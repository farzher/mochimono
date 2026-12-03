// Capture every handle during the drop event, before yielding to the browser.
export async function readDropItems(transfer) {
  const entries = Array.from(transfer.items || []).filter(item => item.kind === 'file').map(item => {
    const entry = item.webkitGetAsEntry?.();
    return {
      directory:entry?.isDirectory,
      handle:entry?.isFile ? null : item.getAsFileSystemHandle?.().catch(() => null),
      file:item.getAsFile()
    };
  });
  const files = entries.length ? [] : Array.from(transfer.files || []);
  const folders = [];
  let inaccessible = 0;
  for (const entry of entries) {
    const handle = await entry.handle;
    if (handle?.kind === 'directory') folders.push(handle);
    else if (entry.directory) inaccessible++;
    else if (entry.file) files.push(entry.file);
  }
  return { folders, inaccessible, files };
}
