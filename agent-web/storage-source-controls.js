import { backupRequest, reviewFolders, setFolderGoal, sourcesChanged } from './folder-review.js';
import { removeNativeFolder } from './protection-guards.js';
import { openExclusions } from './source-exclusions.js';
import { setFolderStatus } from './folder-status.js';

const folders = document.querySelector('#folders');
const labels = {browse:'Don’t back up',normal:'Back up',important:'Back up off-site',critical:'Back up off-site',disposable:'Keep current storage setting',checking:'Unavailable'};
const descriptions = {normal:'Protect against drive loss.',important:'Also protect against loss of a physical site.',critical:'Also protect against loss of a physical site.',disposable:'Stored without redundancy.',checking:'Backup settings could not be loaded.'};
let model, current, saving = false;
const refreshing = new Set();

const dialog = document.createElement('dialog');
dialog.className = 'small-dialog source-settings-dialog';
dialog.setAttribute('aria-labelledby', 'sourceSettingsTitle');
dialog.innerHTML = `<div class="dialog-head">
    <div class="source-dialog-thumb" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg><img data-source-thumb alt="" hidden></div>
    <div class="source-dialog-identity"><h3 id="sourceSettingsTitle" tabindex="-1" autofocus></h3><div class="source-settings-health"><span data-source-health></span><span data-source-coverage hidden></span><span data-source-size hidden></span></div><div data-source-backup-times></div></div>
    <button type="button" class="icon" data-source-dismiss aria-label="Close">×</button>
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
    <div class="source-setting" data-schedule-setting hidden>
      <span id="sourceScheduleLabel" class="source-setting-label">Automatic backup</span>
      <div>
        <fieldset class="source-options" name="source-schedule" data-source-schedule aria-labelledby="sourceScheduleLabel" aria-describedby="sourceScheduleDetail"></fieldset>
        <p id="sourceScheduleDetail" data-source-schedule-detail></p>
      </div>
    </div>
  </div>
  <details data-subfolder-controls hidden><summary>Subfolder protection</summary>
    <ul data-subfolder-rules></ul>
    <div class="backup-fields"><label>Subfolder path<input data-subfolder-path placeholder="e.g. Tax"></label>
      <label>Backup<select data-subfolder-level></select></label></div>
    <button type="button" class="secondary" data-save-subfolder>Save subfolder protection</button>
  </details>
  <div class="source-tool-actions">
    <button type="button" class="action-link" data-source-refresh><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16 8a6 6 0 1 0 0 4m0-8v4h-4"/></svg><span></span></button>
    <button type="button" class="action-link" data-source-exclusions><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 5.5h12m-12 4.5h9m-9 4.5h6"/></svg>Ignored paths</button>
    <button type="button" class="action-link" data-source-link hidden>Switch to local folder…</button>
    <button type="button" class="action-link source-remove" data-source-remove>Remove folder</button>
  </div>
  <p class="backup-error" role="status" data-source-error></p>
  <div class="dialog-actions source-save-actions" hidden><button type="button" class="secondary" data-close-source>Cancel</button><button type="button" class="primary" data-source-save>Save changes</button></div>`;
document.body.append(dialog);
const find = selector => dialog.querySelector(selector);
const plan = find('[data-source-goal]');
const scope = find('[data-source-selection]');
const schedule = find('[data-source-schedule]');
const scheduleSetting = find('[data-schedule-setting]');
const save = find('[data-source-save]');
const saveActions = find('.source-save-actions');
const refresh = find('[data-source-refresh]');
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

function decorate(onlyRow) {
  for (const row of onlyRow instanceof HTMLElement ? [onlyRow] : folders.querySelectorAll('[data-browser-folder]')) {
    if (row.matches('.source-busy,.source-queued')) continue;
    const enabled = row.dataset.sourceCloud === '1';
    const detail = row.querySelector('[data-folder-coverage]');
    const coverage = model?.summary?.sources?.find(item => item.importId && Number(item.importId) === Number(row.dataset.folderImportId));
    const issue = {warn:'Folder access needed',bad:enabled ? 'Backup incomplete' : 'Scan incomplete'}[row.dataset.sourceHealth];
    const checked = row.dataset.sourceChecked === '1' && row.dataset.sourceHealth === 'ok';
    const stale = coverage?.publishing || (coverage && coverage.publishedAt < row.dataset.sourceSynced);
    const files = Number(coverage?.files) || 0;
    const protectedFiles = Number(coverage?.protectedFiles) || 0;
    const showCoverage = enabled && checked && !stale && files > 0;
    const backedUp = showCoverage && protectedFiles === files;
    const label = issue || (!enabled ? 'No backup'
      : !model?.summary ? model?.summaryPending ? 'Checking backup records…' : 'Backup status unavailable'
      : checked && !files && row.dataset.sourceFiles === '0' ? 'No selected files'
      : showCoverage ? backedUp ? 'Backed up' : 'Needs backup'
      : model.config.background === 'paused' ? 'Backup paused'
      : stale ? 'Updating backup records…'
      : 'No backup recorded');
    const tone = backedUp ? 'good' : !issue && enabled && (stale || model?.summaryPending) ? 'working'
      : issue || (enabled && label !== 'No selected files') ? 'warning' : '';
    setFolderStatus(row, label, tone, showCoverage && !backedUp);
    detail.textContent = issue && row.dataset.sourceHealth === 'bad' ? row.dataset.sourceError
      : row.dataset.previewError || (showCoverage && !backedUp ? `${protectedFiles.toLocaleString()} of ${files.toLocaleString()} meet goal` : '');
    detail.hidden = !detail.textContent;
  }
}

function updateEditor() {
  const goal = choice(plan);
  find('[data-source-goal-detail]').textContent = descriptions[goal] || '';
  const starting = !current.enabled && goal !== 'browse';
  find('[data-scope-label]').textContent = goal === 'browse' ? 'Library includes' : 'Backup includes';
  save.textContent = starting ? (current.browserId ? 'Start backup' : 'Review backup') : 'Save changes';
  scheduleSetting.hidden = Boolean(current.browserId) || goal === 'browse';
  const daily = !scheduleSetting.hidden && choice(schedule) === 'daily';
  find('[data-source-schedule-detail]').textContent = daily && current.backupSchedule !== 'daily'
    ? 'Backs up once a day while the Agent is running.' : '';
  const scheduleChanged = !scheduleSetting.hidden && choice(schedule) !== current.backupSchedule;
  saveActions.hidden = !scheduleChanged && goal === current.goal && choice(scope) === current.scope;
  save.disabled = saving;
  updateRefresh();
}

function updateRefresh() {
  const {browserId,path,needsAccess,enabled} = current;
  const working = refreshing.has(browserId || path);
  refresh.disabled = saving || working;
  refresh.querySelector('span').textContent = working ? 'Working…' : needsAccess ? 'Allow folder access' : enabled ? 'Back up now' : 'Scan now';
}

function openSettings(row) {
  const {folderPath:path,browserFolder:browserId,folderImportId,folderProtected,sourceCloud,sourceScope,protectionLevel,sourceHealth} = row.dataset;
  const enabled = browserId ? sourceCloud === '1' : folderProtected === '1';
  const importId = Number(folderImportId);
  const rule = model?.rules?.find(rule => Number(rule.scopeId) === importId);
  let goal = !enabled ? 'browse' : rule?.level || protectionLevel || (importId && !model?.summary ? 'checking' : 'normal');
  current = {row,path,browserId,importId,enabled,goal,scope:sourceScope === 'all' ? 'all' : 'media',needsAccess:sourceHealth === 'warn',
    backupSchedule:row.dataset.backupSchedule === 'daily' ? 'daily' : 'on-change'};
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
  const times = row.querySelector('[data-backup-times]:not([hidden])');
  find('[data-source-backup-times]').replaceChildren(...(times ? [times.cloneNode(true)] : []));
  const goals = goal === 'checking' ? [goal] : ['browse','normal',goal === 'critical' ? goal : 'important',...(goal === 'disposable' ? [goal] : [])];
  setChoices(plan, goals.map(value => [value, labels[value]]), goal);
  setChoices(scope, [['media', 'Media'], ['all', 'All files']], current.scope);
  setChoices(schedule, [['on-change', 'On change'], ['daily', 'Daily']], current.backupSchedule);
  plan.disabled = scope.disabled = goal === 'checking';
  error.textContent = '';
  find('[data-source-link]').hidden = !browserId || enabled;
  updateEditor();
  const subfolders = find('[data-subfolder-controls]');
  subfolders.open = false;
  subfolders.hidden = !enabled || !importId || goal === 'checking';
  find('[data-subfolder-path]').value = '';
  renderSubfolders(model?.subfolders || []);
  dialog.showModal();
}

function renderSubfolders(rules) {
  const list = find('[data-subfolder-rules]');
  list.replaceChildren(...rules.filter(rule => rule.importId === current.importId).map(rule => {
    const row = document.createElement('li');
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'action-link';
    remove.textContent = 'Inherit';
    remove.onclick = () => saveSubfolder(rule.path,'inherit');
    row.append(`${rule.path} · ${labels[rule.level]} `, remove);
    return row;
  }));
  const want = find('[data-subfolder-level]');
  want.replaceChildren(...(current.goal === 'disposable' ? ['normal','important'] : current.goal === 'normal' ? ['important'] : []).map(level => new Option(labels[level],level)));
  find('[data-save-subfolder]').hidden = want.parentElement.parentElement.hidden = !want.options.length;
}

function saveSubfolder(path,level) {
  return perform(async () => {
    await backupRequest(`/api/protection/rules/import/${current.importId}/subfolder`,{method:'POST',body:{path,level}});
    const {subfolders} = await backupRequest('/api/protection/rules');
    renderSubfolders(subfolders);
    find('[data-subfolder-path]').value = '';
    sourcesChanged();
  },false);
}
find('[data-save-subfolder]').onclick = () => saveSubfolder(find('[data-subfolder-path]').value,find('[data-subfolder-level]').value);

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
find('[data-source-dismiss]').onclick = find('[data-close-source]').onclick = () => dialog.close();
dialog.addEventListener('cancel',event => { if (saving) event.preventDefault(); });
dialog.addEventListener('change',updateEditor);
save.onclick = () => {
  const {row,path,browserId,enabled,scope:oldScope} = current;
  const goal = choice(plan), selection = choice(scope), backupSchedule = choice(schedule);
  if (!browserId && !enabled && goal !== 'browse') {
    dialog.close();
    void reviewFolders([path],{goal,scope:selection,backupSchedule});
    return;
  }
  void perform(async () => {
    if (goal === 'browse' && enabled && !confirm('Stop automatic backup? Existing backup copies and original files are kept.')) return false;
    if (goal !== 'browse' && selection === 'media' && oldScope !== 'media' && enabled && !confirm('Exclude documents and other files from backup? Existing copies are kept.')) return false;
    if (browserId) {
      const shell = window.mochimonoBrowserFolderShell;
      if (selection !== oldScope) await shell.setScope(browserId,selection);
      if (goal !== current.goal) await shell.setCloud(browserId,goal !== 'browse',goal);
    } else if (goal === current.goal && selection === oldScope) {
      await backupRequest('/api/folders',{method:'POST',body:{path,backupSchedule}});
    } else await setFolderGoal(path,selection,goal,backupSchedule);
    row.dataset.sourceScope = selection;
  });
};
refresh.onclick = async () => {
  const source = current;
  const {browserId,path} = source;
  const key = browserId || path;
  refreshing.add(key);
  error.textContent = '';
  updateRefresh();
  try {
    const result = await (browserId
      ? window.mochimonoBrowserFolderShell.sync(browserId)
      : backupRequest('/api/folders/sync',{method:'POST',body:{path}}));
    if (result !== false) {
      if (dialog.open && current === source && !saving && saveActions.hidden) dialog.close();
      sourcesChanged();
    }
  } catch (failure) {
    if (dialog.open && current === source) error.textContent = failure.message;
  } finally {
    refreshing.delete(key);
    updateRefresh();
  }
};
find('[data-source-exclusions]').onclick = () => openExclusions(current.path, current.browserId);
const link = find('[data-source-link]');
link.onclick = () => perform(async () => {
  const { path } = await backupRequest('/api/pick-folder');
  if (!path) return false;
  link.textContent = 'Matching folder…';
  try {
    const api = await window.mochimonoBrowserFolderShell.activate();
    await api.linkNativeFolder(current.browserId, path);
  } finally {
    link.textContent = 'Switch to local folder…';
  }
});
find('[data-source-remove]').onclick = () => perform(async () => {
  const {path,browserId,enabled} = current;
  if (!browserId) return removeNativeFolder(path,enabled);
  if (!confirm(`Remove this folder from Mochimono? Originals stay in place.${enabled ? ' Stored files without another active source are kept as Remote only.' : ''}`)) return false;
  await window.mochimonoBrowserFolderShell.remove(browserId);
});
new MutationObserver(decorate).observe(folders,{childList:true});
window.addEventListener('mochimono:backup-state',event => { model = event.detail; decorate(); });
window.addEventListener('mochimono:sources-changed',decorate);
window.mochimonoSourceControls = {refresh:decorate};
