import { defaultFileType } from './search-query.js';

const toolbar = document.querySelector('.commandbar');
const search = document.querySelector('#search');

const filters = document.createElement('div');
filters.className = 'agent-active-filters';
filters.setAttribute('aria-label', 'Active filters');
filters.hidden = true;
document.querySelector('.library-meta').prepend(filters);
const filterMenu = toolbar.querySelector('.library-filter-menu');

let browserSources = [];
let lastGridSources;
function publishBrowseSources() {
  const local = (window.mochimonoClientCatalog?.sources() || []).filter(source => source.path);
  const paths = new Set(local.map(source => source.path));
  const browser = browserSources.filter(source => !paths.has(source.root));
  const gridSources = [...local.map(source => ({ root:source.path, files:source.files })), ...browser];
  const key = JSON.stringify(gridSources);
  if (key !== lastGridSources) {
    lastGridSources = key;
    dispatchEvent(new CustomEvent('mochimono:browse-sources', { detail:gridSources }));
  }
}

function renderFilters() {
  const chips = [];
  const view = document.querySelector('#views [data-view].active')?.dataset.view;
  for (const select of filterMenu.querySelectorAll('#collectionFilter,#locationFilter,#protectionFilter,#typeFilter,#tagFilter')) {
    const defaultValue = select.id === 'typeFilter' ? defaultFileType(view) : '';
    if (select.hidden || select.value === defaultValue) continue;
    const clear = document.createElement('button');
    clear.type = 'button';
    const name = select.selectedOptions[0]?.text || select.value;
    clear.textContent = `${name} ×`;
    clear.setAttribute('aria-label', `Remove filter: ${name}`);
    clear.onclick = () => {
      select.value = defaultValue;
      select.dispatchEvent(new Event('change', { bubbles:true }));
      (filters.children[0] || filterMenu.querySelector('summary')).focus();
    };
    chips.push(clear);
  }
  const text = search.value.trim();
  if (text) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = 'Clear search ×';
    clear.onclick = () => {
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles:true }));
      search.focus();
    };
    chips.push(clear);
  }
  const key = JSON.stringify(chips.map(chip => chip.textContent));
  if (key === filters.dataset.key) return;
  filters.dataset.key = key;
  filters.replaceChildren(...chips);
  filters.hidden = !chips.length;
}

async function refreshBrowserFolders() {
  try {
    const sources = await window.mochimonoBrowserFolders?.names();
    if (!sources) return;
    browserSources = sources.map(source => ({ root:source.rootPath || source.name, browserId:source.id, files:source.files })).filter(source => source.root);
    window.mochimonoLibrary?.setSourceScopes(sources.map(source => ({path:source.rootPath || source.name, scope:source.scope})), { browser:true });
    publishBrowseSources();
  } catch {}
}
for (const event of ['mochimono:browser-folders-ready','mochimono:browser-folders-changed','mochimono:browser-catalog-ready']) addEventListener(event, refreshBrowserFolders);
void refreshBrowserFolders();

function sync() { publishBrowseSources(); renderFilters(); }
addEventListener('message', async event => {
  if (event.source !== window.parent || event.origin !== location.origin || event.data?.type !== 'mochimono-sources-changed') return;
  try {
    const response = await fetch('/api/client/local-catalog/version', { cache:'no-store' });
    if (!response.ok) return;
    const { sources } = await response.json();
    window.mochimonoClientCatalog?.setSources(sources);
  } catch {}
});
for (const event of ['mochimono:filters-changed','mochimono:local-sources','mochimono:catalog-updated','popstate']) addEventListener(event, () => queueMicrotask(sync));
filterMenu.addEventListener('change', renderFilters);
search.addEventListener('input', renderFilters);
addEventListener('mochimono:view-changed', () => queueMicrotask(sync));
new MutationObserver(renderFilters).observe(document.querySelector('#fileCount'), { childList:true });
sync();
