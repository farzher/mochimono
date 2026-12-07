import { backupRequest, sourcesChanged } from './folder-review.js';
import { openExclusions } from './source-exclusions.js';

const dialog = document.querySelector('#settingsDialog');
const find = selector => dialog.querySelector(selector);
const form = find('form');
const fields = find('fieldset');
const save = find('#saveSettingsChanges');
const close = find('[data-close]');
const status = find('#settingsStatus');
const automatic = find('#automaticBackup');
const name = find('#deviceName');
const place = find('#devicePlace');
const uploads = find('#uploadWorkers');
const lan = find('#lanAccess');
const lanUrls = find('#lanUrls');
const backupPath = '/api/client/protection/settings';
let device, backup, opening = 0, saving = false;

function showLan() {
  lanUrls.hidden = !lan.checked && !device.lanAccessLocked;
  const urls = device.lanAccess && lan.checked ? (device.lanUrls || []).map(url => {
    const code = document.createElement('code');
    code.textContent = url;
    return code;
  }) : [];
  lanUrls.replaceChildren(...urls, device.lanAccessLocked ? 'Controlled by MOCHIMONO_AGENT_HOST.' : 'Anyone on this network can access Mochimono.');
}

function setStatus(message, error = false) {
  status.textContent = message;
  status.classList.toggle('backup-error', error);
}

document.querySelector('#deviceButton').onclick = async () => {
  const request = ++opening;
  save.disabled = fields.disabled = fields.hidden = true;
  find('details').open = false;
  setStatus('Loading settings…');
  dialog.showModal();
  try {
    const [state, config] = await Promise.all([backupRequest('/api/state'), backupRequest(backupPath)]);
    if (!dialog.open || request !== opening) return;
    device = state.settings;
    backup = config;
    automatic.value = backup.background;
    name.value = device.device;
    place.value = backup.place;
    uploads.value = String(device.uploadWorkers);
    lan.checked = device.lanAccess;
    lan.disabled = device.lanAccessLocked;
    showLan();
    save.disabled = fields.disabled = fields.hidden = false;
    setStatus('');
  } catch (error) {
    if (dialog.open && request === opening) setStatus(`Couldn’t load settings: ${error.message}`, true);
  }
};

lan.onchange = showLan;
find('#settingsIgnoredFolders').onclick = () => openExclusions();
dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
dialog.addEventListener('close', () => document.querySelector('.client-menu summary').focus());
form.onsubmit = async event => {
  event.preventDefault();
  if (save.disabled) return;
  const deviceName = name.value.trim();
  if (!deviceName) {
    setStatus('Enter a device name.', true);
    name.focus();
    return;
  }
  const backupChanges = {};
  if (automatic.value !== backup.background) backupChanges.background = automatic.value;
  if (place.value.trim() !== backup.place) backupChanges.place = place.value.trim();
  const deviceChanges = {};
  if (deviceName !== device.device) deviceChanges.device = deviceName;
  if (Number(uploads.value) !== device.uploadWorkers) deviceChanges.uploadWorkers = Number(uploads.value);
  if (!device.lanAccessLocked && lan.checked !== device.lanAccess) deviceChanges.lanAccess = lan.checked;
  saving = close.disabled = save.disabled = fields.disabled = true;
  setStatus('');
  let backupSaved = false, deviceSaved = false;
  try {
    if (Object.keys(backupChanges).length) {
      backup = await backupRequest(backupPath, {method:'POST', body:backupChanges});
      backupSaved = true;
      if (backupChanges.background) window.dispatchEvent(new CustomEvent('mochimono:backup-mode-changed', {detail:backup.background}));
    }
    if (Object.keys(deviceChanges).length) {
      await backupRequest('/api/settings', {method:'POST', body:deviceChanges});
      deviceSaved = true;
    }
    dialog.close();
  } catch (error) {
    setStatus(backupSaved ? `Backup settings saved. Device settings couldn’t be saved: ${error.message}` : error.message, true);
  } finally {
    saving = close.disabled = save.disabled = fields.disabled = false;
    if (backupSaved || deviceSaved) sourcesChanged();
  }
};
