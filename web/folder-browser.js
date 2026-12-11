import { ignoreFolderMenu } from './source-ignore.js';
import { fileKind, isVisualMedia } from './search-query.js';
import { previewUrl } from './preview-url.js';

const bar = document.querySelector('#browseFolders');
const trail = bar.querySelector('.folder-location');
const cards = bar.querySelector('.folder-cards');
const status = bar.querySelector('.browse-folder-status');
const message = status.querySelector('span');
const retryButton = status.querySelector('button');
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
const divider = '<span class="folder-divider" aria-hidden="true"></span>';
const collator = new Intl.Collator(undefined, { numeric:true, sensitivity:'base' });
let trailHtml = '';
let cardsHtml = '';
let crumbActions = [];
let cardActions = new Map();

function updateVisibility() {
  bar.hidden = trail.hidden && cards.hidden && status.hidden;
}

export function renderFolderTrail(crumbs = [], indexedOnly = false) {
  crumbActions = crumbs;
  trail.hidden = !crumbs.length;
  const html = crumbs.length ? `<button type="button" class="folder-home-crumb" aria-label="Library" title="Library"><span class="mini" aria-hidden="true"></span></button>${divider}<div class="folder-trail"><div>${crumbs.map((crumb, index) => {
    const name = escapeHtml(crumb.name);
    const title = escapeHtml(crumb.title || crumb.name);
    const current = index === crumbs.length - 1 ? ' aria-current="location"' : '';
    return crumb.open
      ? `<button type="button" data-crumb="${index}"${current} title="${title}">${name}</button>`
      : `<strong data-crumb="${index}"${current} tabindex="-1" title="${title}">${name}</strong>`;
  }).join(divider)}</div></div>${indexedOnly ? '<span class="folder-index-status" title="Showing the last indexed contents">Indexed only</span>' : ''}` : '';
  if (html !== trailHtml) trail.innerHTML = trailHtml = html;
  updateVisibility();
}

export function focusFolderLocation() {
  (trail.querySelector('[aria-current]') || cards.querySelector('button') || document.querySelector('#search')).focus({ preventScroll:true });
}

export function renderFolderCards(entries = [], text = '', retry) {
  cardActions = new Map(entries.map(entry => [entry.key, entry]));
  cards.hidden = !entries.length;
  status.hidden = !text;
  if (message.textContent !== text) message.textContent = text;
  retryButton.hidden = !retry;
  retryButton.onclick = retry || null;
  const html = entries.map(({ key, name, hashes, preview, title = name }) => {
    const image = preview ? `<img src="${escapeHtml(previewUrl(preview))}" data-preview="${escapeHtml(preview)}" alt="" loading="lazy" decoding="async" fetchpriority="low">` : '';
    const count = hashes?.size;
    const number = count?.toLocaleString();
    const label = count == null ? name : `${name}, ${number} ${count === 1 ? 'file' : 'files'}`;
    return `<button type="button" class="browse-folder-card" data-folder-card="${escapeHtml(key)}" title="${escapeHtml(title)}" aria-label="${escapeHtml(label)}"><span class="browse-folder-preview" aria-hidden="true">${image}</span><span class="browse-folder-copy"><strong>${escapeHtml(name)}</strong>${count == null ? '' : `<small>${number}</small>`}</span></button>`;
  }).join('');
  if (html !== cardsHtml) {
    const focused = cards.contains(document.activeElement) ? document.activeElement.dataset.folderCard : null;
    cards.innerHTML = cardsHtml = html;
    updateVisibility();
    if (focused) {
      const replacement = cards.querySelector(`[data-folder-card="${CSS.escape(focused)}"]`);
      if (replacement) replacement.focus({ preventScroll:true });
      else focusFolderLocation();
    }
  } else updateVisibility();
}

bar.addEventListener('click', event => {
  if (event.target.closest('.folder-home-crumb')) {
    window.mochimonoHome?.();
    requestAnimationFrame(focusFolderLocation);
    return;
  }
  const crumb = event.target.closest('[data-crumb]');
  if (crumb) crumbActions[crumb.dataset.crumb]?.open?.();
  const card = event.target.closest('[data-folder-card]');
  if (card) cardActions.get(card.dataset.folderCard)?.open();
});

bar.addEventListener('contextmenu', event => {
  const crumb = event.target.closest('[data-crumb]');
  const card = event.target.closest('[data-folder-card]');
  const target = crumb ? crumbActions[crumb.dataset.crumb]?.ignore : cardActions.get(card?.dataset.folderCard)?.ignore;
  if (target) ignoreFolderMenu(event, target);
});

cards.addEventListener('load', event => {
  if (event.target.matches('img[data-preview]')) event.target.classList.add('ready');
}, true);

cards.addEventListener('error', async event => {
  const image = event.target;
  const hash = image.dataset.preview;
  if (!hash || image.dataset.retried) return;
  image.dataset.retried = '1';
  try {
    const result = await window.mochimonoThumbnails?.ensureHashes([hash], { background:true });
    if (image.isConnected && result?.ready.includes(hash)) image.src += '&cover=1';
  } catch {}
}, true);

export const sortFolderNames = (a, b) => collator.compare(a.name, b.name);

export function collectFolder(map, key, name, file) {
  let folder = map.get(key);
  if (!folder) map.set(key, folder = { name, hashes:new Set(), preview:'', ready:false });
  if (folder.hashes.has(file.hash)) return;
  folder.hashes.add(file.hash);
  if (!folder.ready && isVisualMedia(fileKind(file)) && (!folder.preview || file.previewReady)) {
    folder.preview = file.hash;
    folder.ready = file.previewReady;
  }
}

export function childFolders(files, rows, path) {
  if (!rows?.length || !files.length) return [];
  const visible = new Map(files.map(file => [file.hash, file]));
  const folders = new Map();
  const prefix = path ? `${path}/` : '';
  for (const row of rows) {
    const file = visible.get(row.hash);
    const full = row.virtualPath || row.originalPath;
    if (!file || !full?.startsWith(prefix)) continue;
    const slash = full.indexOf('/', prefix.length);
    if (slash <= prefix.length) continue;
    const name = full.slice(prefix.length, slash);
    collectFolder(folders, name, name, file);
  }
  return [...folders.values()].sort(sortFolderNames);
}
