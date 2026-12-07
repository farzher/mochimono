import { backupRequest, reviewFolders, setFolderGoal, sourcesChanged } from './folder-review.js';
import { removeNativeFolder } from './protection-guards.js';
import { openExclusions } from './source-exclusions.js';

const folders = document.querySelector('#folders');
const labels = {browse:'Off',normal:'Standard',important:'Off-site',disposable:'One copy',checking:'Unavailable'};
const descriptions = {normal:'2 original copies on separate drives.',important:'3 original copies, including an off-site copy.',disposable:'1 original copy · no redundancy.',checking:'Backup settings could not be loaded.'};
let model, current, saving = false;

const dialog = document.createElement('dialog');
dialog.className = 'small-dialog source-settings-dialog';
dialog.setAttribute('aria-labelledby', 'sourceSettingsTitle');
dialog.innerHTML = `<div class="dialog-head">
    <div class="source-dialog-thumb" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg><img data-source-thumb alt="" hidden></div>
    <div class="source-dialog-identity"><h3 id="sourceSettingsTitle"></h3><div class="source-settings-health"><span data-source-health></span><span data-source-coverage hidden></span><span data-source-size hidden></span></div></div>
    <button type="button" class="icon source-dialog-close" data-close-source aria-label="Close" autofocus>×</button>
  </div>
  <div class="source-settings-fields">
    <div class="source-setting">
      <span id="sourceGoalLabel" class="source-setting-label">Backup</span>
      <div>
        <fieldset class="source-options" name="source-goal" data-source-goal aria-labelledby="sourceGoalLabel" aria-describedby="sourceGoalDetail"></fieldset>
        <p id="sourceGoalDetail" data-source-goal-detail></p>
      </div>
    </div>
    <div class="source-setting">
      <span id="sourceScopeLabel" class="source-setting-label" data-scope-label>Library includes</span>
      <fieldset class="source-options" name="source-scope" data-source-selection aria-labelledby="sourceScopeLabel"></fieldset>
    </div>
  </div>
  <div class="source-tool-actions">
    <button type="button" class="action-link" data-source-refresh><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16 8a6 6 0 1 0 0 4m0-8v4h-4"/></svg><span></span></button>
    <button type="button" class="action-link" data-source-exclusions><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 5.5h12m-12 4.5h9m-9 4.5h6"/></svg>Ignored paths</button>
    <button type="button" class="action-link source-remove" data-source-remove>Remove folder</button>
  </div>
  <p class="backup-error" role="status" data-source-error></p>
  <div class="dialog-actions source-save-actions" hidden><button type="button" class="secondary" data-close-source>Cancel</button><button type="button" class="primary" data-source-save>Save changes</button></div>`;
document.body.append(dialog);
const find = selector => dialog.querySelector(selector);
const plan = find('[data-source-goal]');
const scope = find('[data-source-selection]');
const save = find('[data-source-save]');
const saveActions = find('.source-save-actions');
const error = find('[data-source-error]');
const choice = group => group.querySelector(':checked').value;

function setChoices(group, options, selected) {
  group.replaceChildren(...options.map(([value, text]) => {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.className = 'storage-visually-hidden';
    input.name = group.name;
    input.value = value;
    input.checked = value === selected;
    label.append(input, text);
    return label;
  }));
}

function decorate() {
  for (const row of folders.querySelectorAll('[data-browser-folder]')) {
    const enabled = row.dataset.sourceCloud === '1';
    const health = row.querySelector('[data-folder-status]');
    const detail = row.querySelector('[data-folder-coverage]');
    const coverage = model?.summary?.imports?.find(item => item.importId && Number(item.importId) === Number(row.dataset.folderImportId));
    const issue = {warn:'Folder access needed',bad:'Scan incomplete'}[row.dataset.sourceHealth];
    const checking = row.dataset.sourceChecked !== '1' || row.dataset.sourceHealth !== 'ok' || row.matches('.source-busy,.source-queued');
    const files = Number(coverage?.files) || 0;
    const protectedFiles = Number(coverage?.protectedFiles) || 0;
    const showCoverage = enabled && !checking && files > 0;
    const backedUp = showCoverage && protectedFiles === files;
    health.textContent = issue || (!enabled ? 'No backup' : checking ? 'Checking contents' : !showCoverage ? 'Coverage unconfirmed' : backedUp ? 'Backed up' : 'Needs backup');
    health.className = `item-state${backedUp ? ' good' : issue || (enabled && !checking) ? ' warning' : enabled ? ' working' : ''}`;
    detail.textContent = showCoverage && !backedUp ? `${protectedFiles.toLocaleString()} of ${files.toLocaleString()} meet goal` : issue && !enabled ? 'No backup' : '';
    detail.hidden = !detail.textContent;
  }
}

function updateEditor() {
  const goal = choice(plan);
  find('[data-source-goal-detail]').textContent = descriptions[goal] || '';
  const starting = !current.enabled && goal !== 'browse';
  find('[data-scope-label]').textContent = goal === 'browse' ? 'Library includes' : 'Backup includes';
  save.textContent = starting ? (current.browserId ? 'Start backup' : 'Review backup') : 'Save changes';
  saveActions.hidden = goal === current.goal && choice(scope) === current.scope;
  save.disabled = saving || current.goal === 'checking';
}

function openSettings(row) {
  const {folderPath:path,browserFolder:browserId,folderImportId,folderProtected,sourceCloud,sourceScope,protectionLevel,sourceHealth} = row.dataset;
  const enabled = browserId ? sourceCloud === '1' : folderProtected === '1';
  const importId = Number(folderImportId);
  const rule = model?.rules?.find(rule => Number(rule.scopeId) === importId);
  let goal = !enabled ? 'browse' : browserId ? 'normal' : rule?.level || protectionLevel || (importId && !model?.summary ? 'checking' : 'normal');
  if (goal === 'critical') goal = 'important';
  current = {row,path,browserId,importId,enabled,goal,scope:sourceScope === 'all' ? 'all' : 'media',needsAccess:sourceHealth === 'warn'};
  const title = document.createElement(browserId ? 'span' : 'button');
  title.className = 'source-path';
  title.append(...row.querySelector('.source-path').cloneNode(true).children);
  title.title = browserId ? row.dataset.browserPath : `Open ${path} in file manager`;
  if (!browserId) {
    title.type = 'button';
    title.onclick = () => perform(() => backupRequest('/api/open-folder',{method:'POST',body:{path}}),false);
  }
  find('h3').replaceChildren(title);
  const thumb = find('[data-source-thumb]');
  const preview = row.querySelector('.thumb-ready img');
  thumb.hidden = !preview;
  if (preview) thumb.src = preview.currentSrc || preview.src;
  else thumb.removeAttribute('src');
  const size = find('[data-source-size]');
  size.textContent = row.querySelector('.source-stats')?.textContent || '';
  size.hidden = !size.textContent;
  const health = row.querySelector('[data-folder-status]');
  const healthLabel = find('[data-source-health]');
  healthLabel.textContent = health.textContent;
  healthLabel.className = health.className;
  const coverage = find('[data-source-coverage]');
  coverage.textContent = row.querySelector('[data-folder-coverage]:not([hidden])')?.textContent || '';
  coverage.hidden = !coverage.textContent;
  const goals = goal === 'checking' ? [goal] : ['browse','normal',...(!browserId ? ['important'] : []),...(goal === 'disposable' ? [goal] : [])];
  setChoices(plan, goals.map(value => [value, labels[value]]), goal);
  setChoices(scope, [['media', 'Media'], ['all', 'All files']], current.scope);
  plan.disabled = scope.disabled = goal === 'checking';
  error.textContent = '';
  find('[data-source-refresh] span').textContent = current.needsAccess ? 'Allow folder access' : enabled ? 'Back up now' : 'Scan now';
  updateEditor();
  dialog.showModal();
}

async function perform(work, close = true) {
  if (saving) return;
  saving = true;
  error.textContent = '';
  dialog.querySelectorAll('button,fieldset').forEach(node => node.disabled = true);
  try {
    if (await work() === false) return;
    if (close && dialog.open) dialog.close();
    if (close) sourcesChanged();
  } catch (failure) { error.textContent = failure.message; }
  finally {
    saving = false;
    dialog.querySelectorAll('button,fieldset').forEach(node => node.disabled = false);
    plan.disabled = scope.disabled = current.goal === 'checking';
    updateEditor();
  }
}

folders.addEventListener('click',event => {
  const button = event.target.closest('[data-source-settings],[data-edit-ignored]');
  if (!button) return;
  const row = button.closest('.folder-item');
  if (button.hasAttribute('data-edit-ignored')) {
    const { folderPath, browserPath, browserFolder } = row.dataset;
    void openExclusions(folderPath || browserPath, browserFolder);
  } else openSettings(row);
});
dialog.querySelectorAll('[data-close-source]').forEach(button => button.onclick = () => dialog.close());
dialog.addEventListener('cancel',event => { if (saving) event.preventDefault(); });
dialog.addEventListener('change',updateEditor);
save.onclick = () => {
  const {row,path,browserId,enabled,scope:oldScope} = current;
  const goal = choice(plan), selection = choice(scope);
  if (!browserId && !enabled && goal !== 'browse') {
    dialog.close();
    void reviewFolders([path],{goal,scope:selection});
    return;
  }
  void perform(async () => {
    if (goal === 'browse' && enabled && !confirm('Stop automatic backup? Existing backup copies and original files are kept.')) return false;
    if (goal !== 'browse' && selection === 'media' && oldScope !== 'media' && enabled && !confirm('Exclude documents and other files from backup? Existing copies are kept.')) return false;
    if (browserId) {
      const shell = window.mochimonoBrowserFolderShell;
      if (selection !== oldScope) await shell.setScope(browserId,selection);
      if ((goal !== 'browse') !== enabled) await shell.setCloud(browserId,goal !== 'browse');
    } else await setFolderGoal(path,selection,goal);
    row.dataset.sourceScope = selection;
  });
};
find('[data-source-refresh]').onclick = () => perform(() => current.browserId
  ? window.mochimonoBrowserFolderShell.sync(current.browserId)
  : backupRequest('/api/folders/sync',{method:'POST',body:{path:current.path}}));
find('[data-source-exclusions]').onclick = () => openExclusions(current.path, current.browserId);
find('[data-source-remove]').onclick = () => perform(async () => {
  const {path,browserId,importId,enabled} = current;
  if (!browserId) return removeNativeFolder(path,importId,enabled);
  if (!confirm('Remove this folder from Mochimono? Your original files and existing backup copies are kept.')) return false;
  await window.mochimonoBrowserFolderShell.remove(browserId);
});
new MutationObserver(decorate).observe(folders,{childList:true});
window.addEventListener('mochimono:backup-state',event => { model = event.detail; decorate(); });
window.addEventListener('mochimono:sources-changed',decorate);
window.mochimonoSourceControls = {refresh:decorate};
