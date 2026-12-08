import { chooseFolder, sourceFolders } from './exact-folder.js';

const files = document.querySelector('#files');
const shortcut = document.createElement('button');
shortcut.type = 'button';
shortcut.className = 'grid-source-shortcut';
shortcut.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6h5l1.5-2h3l1.5 2h3v9H3z"/></svg><span class="grid-source-name"></span><span class="grid-source-count" aria-hidden="true"></span>';
const label = shortcut.querySelector('.grid-source-name');
const count = shortcut.querySelector('.grid-source-count');
const tile = '.stable-grid-row > .media-card[data-hash]';
let active;

function clear() {
  clearTimeout(active?.timer);
  active = null;
  shortcut.remove();
}

function setLabel(name, description = name, extra = 0) {
  label.textContent = name;
  count.textContent = extra ? `+${extra}` : '';
  shortcut.title = description;
  shortcut.setAttribute('aria-label', description);
}

function nameFromCatalog(hash) {
  const file = window.mochimonoLibrary?.file(hash);
  const path = value => String(value || '').split(/[\\/]/).filter(Boolean);
  return path(file?.originalPath).at(-2) || path(file?.rootPath).at(-1) || '';
}

function isCurrent(entry) {
  return active === entry && entry.card.isConnected && entry.card.dataset.hash === entry.hash;
}

function enter(card) {
  if (!card?.matches(tile) || (active?.card === card && active.hash === card.dataset.hash)) return;
  const hash = card.dataset.hash;
  clearTimeout(active?.timer);
  const entry = active = {card,hash};
  shortcut.removeAttribute('aria-busy');
  shortcut.hidden = false;
  const browser = sourceFolders(hash)[0];
  const name = browser?.name || nameFromCatalog(hash);
  setLabel(name || 'Source folder', name ? `Open source folder: ${browser?.label || name}` : 'Open source folder');
  shortcut.style.left = `calc(${card.style.left} + ${card.style.width} - 4px)`;
  shortcut.style.maxWidth = `min(180px, calc(${card.style.width} - 8px - var(--backup-offset, 0px)))`;
  card.after(shortcut);
  entry.timer = setTimeout(async () => {
    if (!isCurrent(entry)) return;
    const folders = await foldersFor(entry);
    if (!name && folders && isCurrent(entry) && !folders.length && !shortcut.matches(':focus')) shortcut.hidden = true;
  }, 200);
}

async function foldersFor(entry) {
  try {
    entry.lookup ||= window.mochimonoFileInfo.foldersFor(entry.hash);
    const folders = await entry.lookup;
    if (isCurrent(entry) && folders.length) {
      const first = folders[0];
      const extra = folders.length - 1;
      setLabel(first.name,
        extra ? `Choose from ${folders.length} source folders` : `Open source folder: ${first.label}`, extra);
    }
    return folders;
  } catch {
    entry.lookup = null;
    return null;
  }
}

shortcut.onclick = async () => {
  const entry = active;
  if (!entry || shortcut.hasAttribute('aria-busy')) return;
  shortcut.setAttribute('aria-busy','true');
  clearTimeout(entry.timer);
  const folders = await foldersFor(entry);
  if (!isCurrent(entry)) return;
  shortcut.removeAttribute('aria-busy');
  if (folders?.length) chooseFolder(shortcut,folders,entry.hash,clear);
  else setLabel(folders ? 'No source folder' : 'Source unavailable');
};

function within(node) {
  return node instanceof Node && (active?.card.contains(node) || shortcut.contains(node));
}

files.addEventListener('pointerover', event => {
  if (event.pointerType !== 'touch') enter(event.target.closest(tile));
});
files.addEventListener('pointerout', event => {
  if (active && within(event.target) && !within(event.relatedTarget) && document.activeElement !== shortcut) clear();
});
files.addEventListener('focusin', event => enter(event.target.closest(tile)));
files.addEventListener('focusout', event => {
  if (!active || !within(event.target) || within(event.relatedTarget) || event.relatedTarget?.closest?.('.source-folder-picker')) return;
  if (!active.card.matches(':hover')) clear();
});
window.addEventListener('mochimono:stable-grid-installed', clear);
