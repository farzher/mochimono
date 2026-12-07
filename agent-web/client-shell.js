const $ = selector => document.querySelector(selector);
const tabs = [...document.querySelectorAll('[data-client-tab]')];
const filesPane = $('#filesPane');
const storagePane = $('#storagePane');
const frame = $('#filesFrame');
const connection = $('#connectionDialog');
const connectionForm = $('#connectionForm');
const connectionError = $('#connectionError');
const logoutError = $('#cloudLogoutError');
const connectButton = $('#connectSubmit');
const closeConnection = connection.querySelector('[data-close]');
const serverUrl = $('#serverUrl');
const serverUrlField = $('#serverUrlField');
const serverPreset = $('#serverPreset');
const changeServer = $('#changeServer');
const serverUsername = $('#serverUsername');
const serverPassword = $('#serverPassword');
const toggleServerPassword = $('#toggleServerPassword');
const cloudStatus = $('#cloudStatus');
const logoutButton = $('#clientLogout');
const header = document.querySelector('.client-header');
const brand = document.querySelector('.app-brand');
const manageButton = tabs.find(button => button.dataset.clientTab === 'storage');
const clientMenu = document.querySelector('.client-menu');
const TAB_KEY = 'mochimono:client-tab';
let libraryScrollY = 0;
let libraryLoaded = false;
let connectionDevice;
let connectionBusy = false;

const fileHash = value => /^[a-f0-9]{64}$/.test(String(value || '')) ? String(value) : '';
function shellFileHash() {
  return fileHash(new URL(location.href).searchParams.get('file'));
}
function syncShellFileUrl(hash = '') {
  const url = new URL(location.href);
  const next = fileHash(hash);
  if (next) url.searchParams.set('file', next);
  else url.searchParams.delete('file');
  if (url.href !== location.href) history.replaceState(history.state, '', url);
}

const initialFileHash = shellFileHash();
function loadLibrary(url = '') {
  if (!frame) return;
  if (!url && libraryLoaded) return;
  const initial = new URL('/files/', location.origin);
  initial.search = location.search;
  initial.searchParams.delete('page');
  if (!fileHash(initial.searchParams.get('file'))) initial.searchParams.delete('file');
  frame.src = url || initial.href;
  libraryLoaded = true;
}

if (brand && manageButton) {
  manageButton.textContent = 'Backup';
  manageButton.title = 'Backup';
  manageButton.setAttribute('aria-label', 'Backup');
  brand.tabIndex = 0;
  brand.setAttribute('role', 'button');
  brand.setAttribute('aria-label', 'Mochimono Library');
  brand.title = 'Library';
}

function syncHeaderScroll() {
  const height = header?.offsetHeight || 64;
  const offset = filesPane.hidden ? 0 : Math.min(height, Math.max(0, libraryScrollY));
  document.documentElement.style.setProperty('--client-header-scroll', `${offset}px`);
}

function showTab(name) {
  const files = name !== 'storage';
  if (files) loadLibrary();
  filesPane.hidden = !files;
  storagePane.hidden = files;
  document.body.classList.toggle('client-library-active', files);
  localStorage.setItem(TAB_KEY, files ? 'files' : 'storage');
  if (manageButton) {
    manageButton.classList.toggle('active', !files);
    manageButton.textContent = 'Backup';
    manageButton.title = 'Backup';
    manageButton.setAttribute('aria-current',files ? 'false' : 'page');
    const libraryButton = $('[data-library-home]');
    libraryButton?.classList.toggle('active', files);
    libraryButton?.setAttribute('aria-current', files ? 'page' : 'false');
    manageButton.setAttribute('aria-label', manageButton.title);
  }
  clientMenu?.removeAttribute('open');
  syncHeaderScroll();
}

window.mochimonoClientTabs = { show:showTab };
addEventListener('mochimono:sources-changed', () => {
  if (libraryLoaded) frame.contentWindow?.postMessage({ type:'mochimono-sources-changed' }, location.origin);
});
manageButton?.addEventListener('click', () => showTab('storage'));
document.querySelector('[data-library-home]')?.addEventListener('click',() => brand?.click());
brand?.addEventListener('click', () => showTab('files'));
brand?.addEventListener('keydown', event => {
  if (event.key !== 'Enter' && event.code !== 'Space') return;
  event.preventDefault();
  showTab('files');
});

// The header lives outside the Library iframe. Clicking non-control header chrome
// would otherwise leave keyboard focus in the shell, so native PageUp/PageDown,
// Home/End, and other browser scrolling keys never reach the Library.
header?.addEventListener('click', event => {
  if (filesPane.hidden || connection?.open) return;
  if (event.target?.closest?.('button,a,input,select,textarea,summary,details,[contenteditable="true"]')) return;
  queueMicrotask(() => frame?.contentWindow?.focus());
});
clientMenu?.addEventListener('click', event => {
  if (event.target.closest('button') && !event.target.closest('[data-client-tab]')) queueMicrotask(() => clientMenu.removeAttribute('open'));
});
function dismissSettings(event) {
  if (clientMenu?.open && !clientMenu.contains(event.target)) clientMenu.open = false;
}
document.addEventListener('pointerdown', dismissSettings, true);
// Library clicks stay inside the iframe and don't bubble to the shell.
frame?.addEventListener('load', () => {
  frame.contentDocument?.addEventListener('pointerdown', dismissSettings, true);
});

const libraryArrows = new Set(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown']);
addEventListener('keydown', event => {
  if (!libraryArrows.has(event.key) || filesPane.hidden || connection?.open) return;
  if (event.target?.closest?.('input,select,textarea,[contenteditable="true"]')) return;
  const keyboard = frame.contentWindow?.mochimonoGridKeyboard;
  if (!keyboard?.press?.(event.key)) return;
  frame.contentWindow.focus();
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);
addEventListener('keyup', event => {
  if (!libraryArrows.has(event.key) || filesPane.hidden) return;
  frame.contentWindow?.mochimonoGridKeyboard?.release?.();
}, true);

const savedTab = localStorage.getItem(TAB_KEY);
const initialPage = new URL(location.href).searchParams.get('page');
showTab(initialFileHash ? 'files' : initialPage === 'storage' || savedTab === 'storage' ? 'storage' : 'files');
addEventListener('resize', syncHeaderScroll, { passive: true });

async function json(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
}

function notify(text) {
  const toast = $('#toast');
  toast.textContent = text;
  toast.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => toast.classList.remove('show'), 2800);
}

function unauthorized(state) {
  return /(?:^|\b)(?:401|unauthorized)(?:\b|$)/i.test(String(state?.server?.error || ''));
}

export function openConnection(state) {
  if (connection.open) return;
  const hasToken = Boolean(state?.settings?.hasToken);
  const expired = hasToken && unauthorized(state);
  const showSession = hasToken && !expired;
  const server = state?.settings?.server || '';
  connectionDevice = state?.settings?.device;
  $('#connectionTitle').textContent = showSession ? 'Mochimono server' : expired ? 'Log in again' : 'Log in';
  $('#cloudSession').hidden = !showSession;
  cloudStatus.dataset.online = String(Boolean(state?.server?.online));
  cloudStatus.textContent = state?.server?.online ? 'Connected' : 'Server unavailable';
  $('#cloudAddress').textContent = server;
  connectionForm.hidden = showSession;
  $('#cloudLogout').hidden = !hasToken;
  serverUrl.value = server;
  const preset = serverUrl.validity.valid && /^https?:\/\//i.test(server);
  $('#serverPresetAddress').textContent = server.replace(/^https:\/\//i, '');
  serverPreset.hidden = !preset;
  serverUrlField.hidden = preset;
  connectionError.textContent = logoutError.textContent = '';
  connection.showModal();
  if (!showSession) (preset ? (serverUsername.value ? serverPassword : serverUsername) : serverUrl).focus();
}
changeServer.addEventListener('click', () => {
  serverPreset.hidden = true;
  serverUrlField.hidden = false;
  serverUrl.focus();
  serverUrl.select();
});
function showPassword(visible) {
  serverPassword.type = visible ? 'text' : 'password';
  toggleServerPassword.textContent = visible ? 'Hide' : 'Show';
  toggleServerPassword.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
}
toggleServerPassword.addEventListener('click', () => showPassword(serverPassword.type === 'password'));
connection.addEventListener('cancel', event => { if (connectionBusy) event.preventDefault(); });
connection.addEventListener('close', () => {
  serverPassword.value = '';
  showPassword(false);
});

function setConnectionBusy(busy) {
  connectionBusy = closeConnection.disabled = connectButton.disabled = logoutButton.disabled = busy;
  changeServer.disabled = toggleServerPassword.disabled = busy;
  serverUrl.readOnly = serverUsername.readOnly = serverPassword.readOnly = busy;
}

connectionForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (connectionBusy) return;
  const server = serverUrl.value.trim();
  const username = serverUsername.value.trim();
  if (!/^https?:\/\//i.test(server) || !username) {
    connectionError.textContent = !username ? 'Enter a username.' : 'Enter a server URL starting with https:// or http://.';
    (!username ? serverUsername : serverUrl).focus();
    return;
  }

  connectionError.textContent = '';
  setConnectionBusy(true);
  connectButton.textContent = 'Logging in…';
  try {
    const login = await json('/api/client/login', {
      method: 'POST',
      body: { server, username, password: serverPassword.value, device: connectionDevice }
    });
    await json('/api/settings', { method: 'POST', body: { server, token: login.token } });
    connection.close();
    libraryScrollY = 0;
    syncShellFileUrl('');
    if (libraryLoaded) loadLibrary(`/files/?connected=${Date.now()}`);
    dispatchEvent(new Event('mochimono:storage-changed'));
    notify('Connected to Mochimono server');
  } catch (error) {
    connectionError.textContent = error.message;
  } finally {
    setConnectionBusy(false);
    connectButton.textContent = 'Log in';
    if (connection.open) serverPassword.focus();
  }
});

logoutButton.addEventListener('click', async () => {
  setConnectionBusy(true);
  logoutError.textContent = '';
  logoutButton.textContent = 'Logging out…';
  try {
    await json('/api/auth/revoke-self', { method: 'POST' });
    connection.close();
    libraryScrollY = 0;
    syncHeaderScroll();
    syncShellFileUrl('');
    if (libraryLoaded) loadLibrary(`/files/?offline=${Date.now()}`);
    dispatchEvent(new Event('mochimono:storage-changed'));
    notify('Logged out');
  } catch (error) {
    logoutError.textContent = `Couldn’t log out: ${error.message}`;
  } finally {
    setConnectionBusy(false);
    logoutButton.textContent = 'Log out';
    if (connection.open) logoutButton.focus();
  }
});

function refreshLibraryFrame() {
  if (!libraryLoaded) return;
  frame.contentWindow?.mochimonoLibrary?.refresh?.().catch?.(() => {});
  frame.contentWindow?.mochimonoLocations?.refresh?.().catch?.(() => {});
}

function droppedFolderName(value) {
  return String(value || '').trim().split(/[\\/]/).filter(Boolean).at(-1) || '';
}

async function chooseLocalFolder(mode, hint = '') {
  const normalized = mode === 'browse' ? 'browse' : 'protect';
  const name = droppedFolderName(hint);
  const action = normalized === 'browse' ? 'browse locally' : 'protect';
  notify(name ? `Select “${name}” once to ${action}` : `Select the folder to ${action}`);
  try {
    const title = name
      ? `Select “${name}” to ${normalized === 'browse' ? 'browse in Mochimono' : 'protect with Mochimono'}`
      : normalized === 'browse' ? 'Select the folder to browse in Mochimono' : 'Select the folder to protect with Mochimono';
    const picked = await json(`/api/pick-folder?title=${encodeURIComponent(title)}`);
    const path = String(picked.path || '').trim();
    if (!path) return;

    if (normalized === 'browse') {
      await json('/api/browse-folders', { method: 'POST', body: { path } });
    } else {
      await json('/api/folders', { method: 'POST', body: { path } });
    }

    showTab('files');
    refreshLibraryFrame();
    setTimeout(refreshLibraryFrame, 500);
    notify(normalized === 'browse' ? 'Browsing local folder' : 'Protecting local folder');
  } catch (error) {
    notify(error.message);
  }
}

async function openFolderHelp({ server, path, browserId }) {
  manageButton.click();
  if (server === true) {
    try {
      const state = await json('/api/state');
      if (!storagePane.hidden) openConnection(state);
    } catch { notify('Couldn’t open server connection settings.'); }
    return;
  }

  const list = $('#folders');
  let source;
  if (typeof browserId === 'string' && browserId) {
    source = list.querySelector(`[data-browser-folder="${CSS.escape(browserId)}"]`);
  } else if (typeof path === 'string') {
    let longest = 0;
    for (const row of list.querySelectorAll('[data-folder-path]')) {
      const raw = row.dataset.folderPath.replaceAll('\\', '/');
      const parts = raw.split('/').filter(Boolean);
      if (raw.startsWith('/')) parts.unshift('Root');
      const prefix = parts.join('/');
      const windows = /^[a-z]:\//i.test(raw) || raw.startsWith('//');
      const root = windows ? prefix.toLowerCase() : prefix;
      const wanted = windows ? path.toLowerCase() : path;
      if (root.length > longest && (wanted === root || wanted.startsWith(`${root}/`))) {
        longest = root.length;
        source = row;
      }
    }
  }
  (source || list).scrollIntoView({ block:'nearest' });
  const settings = source?.querySelector('[data-source-settings]');
  settings?.focus();
  settings?.click();
}

window.addEventListener('message', event => {
  if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
  if (event.data?.type === 'mochimono-folder-help') {
    void openFolderHelp(event.data);
    return;
  }
  if (event.data?.type === 'mochimono-folder-intent') {
    chooseLocalFolder(event.data.mode, event.data.hint);
    return;
  }
  if (event.data?.type === 'mochimono-viewer-state') {
    document.body.classList.toggle('library-viewer-open', Boolean(event.data.open));
    if (!event.data.pending) syncShellFileUrl(event.data.open ? event.data.hash : '');
    return;
  }
  if (event.data?.type === 'mochimono-library-scroll') {
    libraryScrollY = Number(event.data.y) || 0;
    syncHeaderScroll();
  }
});

