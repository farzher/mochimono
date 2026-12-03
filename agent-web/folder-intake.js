const dialog = document.createElement('dialog');
dialog.className = 'small-dialog folder-intake';
dialog.setAttribute('aria-labelledby', 'folderIntakeTitle');
dialog.innerHTML = `
  <div class="dialog-head"><h3 id="folderIntakeTitle"></h3></div>
  <ul class="intake-folders"></ul>
  <p class="intake-note">Files stay where they are. This won’t start a backup.</p>
  <p class="intake-warning" role="status" hidden></p>
  <div class="intake-actions"><button type="button" class="secondary" data-intake-cancel>Cancel</button><button type="button" class="primary" data-intake-add>Add to library</button></div>`;
document.body.append(dialog);

const heading = dialog.querySelector('h3');
const list = dialog.querySelector('ul');
const warning = dialog.querySelector('.intake-warning');
const cancel = dialog.querySelector('[data-intake-cancel]');
const add = dialog.querySelector('[data-intake-add]');
const browserApi = () => window.mochimonoBrowserFolderShell.activate();
let pending = [];
let saving = false;

function notify(text) {
  const toast = document.querySelector('#toast');
  toast.textContent = text;
  toast.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => toast.classList.remove('show'), 3500);
}

function showWarning(text) {
  warning.textContent = text;
  warning.hidden = !text;
}

function showFolders(folders) {
  pending = folders;
  heading.textContent = folders.length === 1 ? 'Add folder' : `Add ${folders.length} folders`;
  list.replaceChildren(...folders.map(folder => {
    const row = document.createElement('li');
    row.textContent = folder.name;
    return row;
  }));
}

export function reviewIntake(folders, { inaccessible = 0, looseFiles = 0 } = {}) {
  if (saving || !folders.length) return;
  showFolders(folders);
  const notes = [];
  if (inaccessible) notes.push(inaccessible === 1 ? 'One folder couldn’t be opened.' : `${inaccessible} folders couldn’t be opened.`);
  if (looseFiles) notes.push('Loose files weren’t included.');
  showWarning(notes.join(' '));
  if (!dialog.open) dialog.showModal();
  // Load the folder API before confirmation so it can request permission on click.
  void browserApi().catch(() => {});
}

export async function chooseLibraryFolder(fallback) {
  if (!window.showDirectoryPicker) return fallback();
  try {
    reviewIntake([await window.showDirectoryPicker({ mode:'read' })]);
  } catch (error) {
    if (error.name !== 'AbortError') fallback();
  }
}

cancel.onclick = () => dialog.close();
dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
dialog.addEventListener('close', () => { pending = []; });
add.onclick = async () => {
  if (saving || !pending.length) return;
  saving = cancel.disabled = add.disabled = true;
  add.textContent = 'Adding…';
  try {
    const results = await (await browserApi()).addBrowseHandles(pending);
    const blocked = results.filter(result => result.status === 'blocked');
    const added = results.filter(result => result.status === 'added');
    if (blocked.length) {
      showFolders(blocked.map(result => result.handle));
      showWarning(`${added.length ? `${added.length} added. ` : ''}Allow folder access to continue.`);
      return;
    }
    dialog.close();
    window.mochimonoNavigationShell?.open({});
    if (added.length === 1) notify(`${added[0].handle.name} added · indexing`);
    else if (added.length) notify(`${added.length} folders added · indexing`);
    else notify(results.length === 1 ? 'Folder already in your library' : 'Folders already in your library');
  } catch (error) {
    showWarning(error.message || 'Could not add folder.');
  } finally {
    saving = cancel.disabled = add.disabled = false;
    add.textContent = 'Add to library';
  }
};
