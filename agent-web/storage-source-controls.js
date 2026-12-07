import { backupRequest, reviewFolders, setFolderGoal, sourcesChanged } from './folder-review.js';
import { removeNativeFolder } from './protection-guards.js';
import { openExclusions } from './source-exclusions.js';

const folders = document.querySelector('#folders');
const labels = {browse:'No backup',normal:'Back up',important:'Off-site backup',disposable:'One copy',checking:'Unavailable'};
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
    <label><span>Backup plan</span><select data-source-goal aria-describedby="sourceGoalDetail"></select></label>
    <label><span data-scope-label>Include</span><select data-source-selection><option value="all">All files</option><option value="media">Media</option></select></label>
    <p id="sourceGoalDetail" data-source-goal-detail></p>
  </div>
  <div class="source-tool-actions"><button type="button" class="secondary" data-source-refresh></button><button type="button" class="secondary" data-source-exclusions>Ignored paths</button></div>
  <p class="backup-error" role="status" data-source-error></p>
  <div class="dialog-actions">
    <button type="button" class="action-link source-remove" data-source-remove>Remove folder</button>
    <div class="source-save-actions"><button type="button" class="secondary" data-source-dismiss data-close-source>Done</button><button type="button" class="primary" data-source-save hidden>Save changes</button></div>
  </div>`;
document.body.append(dialog);
const find = selector => dialog.querySelector(selector);
const plan = find('[data-source-goal]');
const scope = find('[data-source-selection]');
const save = find('[data-source-save]');
const error = find('[data-source-error]');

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
  find('[data-source-goal-detail]').textContent = descriptions[plan.value] || '';
  const starting = !current.enabled && plan.value !== 'browse';
  const changed = plan.value !== current.goal || scope.value !== current.scope;
  find('[data-scope-label]').textContent = plan.value === 'browse' ? 'Library includes' : 'Backup includes';
  const dismiss = find('[data-source-dismiss]');
  dismiss.textContent = changed ? 'Cancel' : 'Done';
  dismiss.className = changed ? 'secondary' : 'primary';
  save.textContent = starting ? (current.browserId ? 'Start backup' : 'Review backup') : 'Save changes';
  save.hidden = !changed;
  save.disabled = saving || current.goal === 'checking';
}

function openSettings(row) {
  const {folderPath:path,browserFolder:browserId,folderImportId,folderProtected,sourceCloud,sourceScope,protectionLevel,sourceHealth} = row.dataset;
  const enabled = browserId ? sourceCloud === '1' : folderProtected === '1';
  const importId = Number(folderImportId);
  const rule = model?.rules?.find(rule => Number(rule.scopeId) === importId);
  let goal = !enabled ? 'browse' : browserId ? 'normal' : rule?.level || protectionLevel || (importId && !model?.summary ? 'checking' : 'normal');
  if (goal === 'critical') goal = 'important';
  current = {row,path,browserId,importId,enabled,goal,scope:sourceScope,needsAccess:sourceHealth === 'warn'};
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
  plan.replaceChildren(...['browse','normal',...(!browserId ? ['important'] : []),...(['disposable','checking'].includes(goal) ? [goal] : [])].map(value => new Option(labels[value],value)));
  plan.value = goal;
  scope.value = sourceScope;
  plan.disabled = scope.disabled = goal === 'checking';
  error.textContent = '';
  find('[data-source-refresh]').textContent = current.needsAccess ? 'Allow folder access' : enabled ? 'Back up now' : 'Scan now';
  updateEditor();
  dialog.showModal();
}

async function perform(work, close = true) {
  if (saving) return;
  saving = true;
  error.textContent = '';
  dialog.querySelectorAll('button,select').forEach(node => node.disabled = true);
  try {
    if (await work() === false) return;
    if (close && dialog.open) dialog.close();
    if (close) sourcesChanged();
  } catch (failure) { error.textContent = failure.message; }
  finally {
    saving = false;
    dialog.querySelectorAll('button,select').forEach(node => node.disabled = false);
    plan.disabled = scope.disabled = current.goal === 'checking';
    updateEditor();
  }
}

folders.addEventListener('click',event => {
  const button = event.target.closest('[data-source-settings]');
  if (button) openSettings(button.closest('.folder-item'));
});
dialog.querySelectorAll('[data-close-source]').forEach(button => button.onclick = () => dialog.close());
dialog.addEventListener('cancel',event => { if (saving) event.preventDefault(); });
dialog.addEventListener('change',updateEditor);
save.onclick = () => {
  const {row,path,browserId,enabled,scope:oldScope} = current;
  const goal = plan.value, selection = scope.value;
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
