// The Agent's event connection owns the focus claim, so it disappears when
// the window closes without requiring a stream of focus heartbeats.
const focusedWindows = new Set();
// Folder keys with unfinished setup or a detected bulk backlog.
export const settingUpFolders = new Set();
export const BULK_FOLDER_FILES = 64;
export const BULK_FOLDER_BYTES = 512 * 1024 * 1024;
let requestedUntil = 0;

export function holdWorkFocus() {
  const claim = Symbol();
  focusedWindows.add(claim);
  return () => focusedWindows.delete(claim);
}

export function noteWorkRequested() {
  requestedUntil = Date.now() + 5_000;
}

export function workMode() {
  return focusedWindows.size || requestedUntil > Date.now() ? 'max' : 'idle';
}
