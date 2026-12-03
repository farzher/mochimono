import { chooseFolder } from './exact-folder.js';

const files = document.querySelector('#files');
const shortcut = document.createElement('button');
shortcut.type = 'button';
shortcut.className = 'grid-source-shortcut';
shortcut.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6h5l1.5-2h3l1.5 2h3v9H3z"/></svg><span></span>';
let activeCard;
let generation = 0;
let timer;

function clear() {
  generation++;
  clearTimeout(timer);
  activeCard = null;
  shortcut.remove();
}

function enter(card, delay) {
  if (!card || card === activeCard || !card.parentElement?.matches('.stable-grid-row')) return;
  clear();
  activeCard = card;
  const hash = card.dataset.hash;
  const mine = generation;
  timer = setTimeout(async () => {
    const folders = await window.mochimonoFileInfo?.foldersFor(hash).catch(() => []) || [];
    if (mine !== generation || !folders.length || !card.isConnected || card.dataset.hash !== hash) return;
    shortcut.querySelector('span').textContent = folders.length > 1 ? `${folders[0].name} +${folders.length - 1}` : folders[0].name;
    shortcut.title = folders.length > 1 ? 'Browse source folders' : `Browse folder: ${folders[0].label}`;
    shortcut.setAttribute('aria-label', shortcut.title);
    shortcut.style.left = `calc(${card.style.left} + 6px)`;
    shortcut.style.maxWidth = `calc(${card.style.width} - 12px)`;
    shortcut.onclick = () => chooseFolder(shortcut, folders, hash);
    card.after(shortcut);
  }, delay);
}

function leave(event) {
  if (!activeCard || (!activeCard.contains(event.target) && !shortcut.contains(event.target))) return;
  const next = event.relatedTarget;
  if (next && (activeCard.contains(next) || shortcut.contains(next))) return;
  if (shortcut.matches(':focus')) return;
  clear();
}

files.addEventListener('pointerover', event => {
  if (event.pointerType !== 'touch') enter(event.target.closest('.media-card[data-hash]'), 220);
});
files.addEventListener('pointerout', leave);
files.addEventListener('focusin', event => enter(event.target.closest('.media-card[data-hash]'), 0));
files.addEventListener('focusout', event => {
  if (event.target === shortcut && event.relatedTarget?.closest('.source-folder-picker')) return;
  leave(event);
});
window.addEventListener('mochimono:stable-grid-installed', clear);
