const toolbar = document.querySelector('.commandbar');
const origin = document.querySelector('#source');
const search = document.querySelector('#search');
const views = document.querySelector('#views');
const scope = document.createElement('select');
scope.className = 'agent-origin';
scope.setAttribute('aria-label', 'Browse by source folder');
search.closest('label').after(scope);

const filters = document.createElement('div');
filters.className = 'agent-active-filters';
filters.setAttribute('aria-label', 'Active filters');
filters.hidden = true;
document.querySelector('.library-meta').prepend(filters);
const filterMenu = toolbar.querySelector('.library-filter-menu');

let configuredPaths;
let browserSources = [];
let lastGridSources;
function renderOrigin() {
  const current = window.mochimonoSourceFolder?.current() || '';
  const paths = new Set((configuredPaths || window.mochimonoClientCatalog?.sources() || []).filter(Boolean));
  const browser = browserSources.filter(source => !paths.has(source.root));
  const gridSources = [...Array.from(paths, root => ({root})), ...browser];
  const key = JSON.stringify(gridSources);
  if (key !== lastGridSources) {
    lastGridSources = key;
    dispatchEvent(new CustomEvent('mochimono:grid-sources', { detail:gridSources }));
  }
  const browsed = new Set(browser.map(source => source.root));
  if (current && !browsed.has(current)) paths.add(current);
  const folders = document.createElement('optgroup');
  folders.label = 'On this device';
  for (const path of [...paths].sort((a, b) => a.localeCompare(b))) {
    const name = path.split(/[\\/]/).filter(Boolean).at(-1) || path;
    const duplicate = [...paths].some(other => other !== path && other.split(/[\\/]/).filter(Boolean).at(-1) === name);
    folders.append(new Option(duplicate ? path : name, `folder:${path}`));
  }
  const browserGroup = document.createElement('optgroup');
  browserGroup.label = 'Added through this browser';
  for (const path of [...browsed].sort((a, b) => a.localeCompare(b))) browserGroup.append(new Option(path, `folder:${path}`));
  const origins = document.createElement('optgroup');
  origins.label = 'Recorded origins';
  for (const option of origin.options) if (option.value) origins.append(new Option(option.text, `origin:${option.value}`));
  scope.replaceChildren(new Option('All files', ''), ...[folders,browserGroup,origins].filter(group => group.children.length));
  scope.value = current ? `folder:${current}` : origin.value ? `origin:${origin.value}` : '';
  scope.title = current || scope.selectedOptions[0]?.text || 'All files';
  scope.hidden = views.querySelector('[data-view="folders"]').classList.contains('active');
}

scope.addEventListener('change', async () => {
  const value = scope.value;
  const folder = window.mochimonoSourceFolder;
  if (value.startsWith('folder:')) return folder?.open(value.slice(7));
  folder?.clear();
  origin.value = value.startsWith('origin:') ? value.slice(7) : '';
  origin.dispatchEvent(new Event('change', { bubbles:true }));
  renderOrigin();
});

function renderFilters() {
  const chips = [];
  for (const select of filterMenu.querySelectorAll('#collectionFilter,#locationFilter,#protectionFilter,#typeFilter,#tagFilter')) {
    if (select.hidden || !select.value) continue;
    const clear = document.createElement('button');
    clear.type = 'button';
    const name = select.selectedOptions[0]?.text || select.value;
    clear.textContent = `${name} ×`;
    clear.setAttribute('aria-label', `Remove filter: ${name}`);
    clear.onclick = () => {
      select.value = '';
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
    browserSources = sources.map(source => ({root:source.rootPath || source.name,browserId:source.id})).filter(source => source.root);
    window.mochimonoLibrary?.setSourceScopes(sources.map(source => ({path:source.rootPath || source.name, scope:source.scope})), { browser:true });
    renderOrigin();
  } catch {}
}
for (const event of ['mochimono:browser-folders-ready','mochimono:browser-folders-changed']) addEventListener(event, refreshBrowserFolders);
void refreshBrowserFolders();

function sync() { renderOrigin(); renderFilters(); }
addEventListener('message', async event => {
  if (event.source !== window.parent || event.origin !== location.origin || event.data?.type !== 'mochimono-sources-changed') return;
  try {
    const response = await fetch('/api/client/local-catalog/version', { cache:'no-store' });
    if (!response.ok) return;
    const { sources } = await response.json();
    configuredPaths = sources.map(source => source.path);
    window.mochimonoLibrary?.setSourceScopes(sources);
    renderOrigin();
  } catch {}
});
for (const event of ['mochimono:filters-changed','mochimono:local-catalog-ready','mochimono:catalog-updated','popstate']) addEventListener(event, () => queueMicrotask(sync));
filterMenu.addEventListener('change', renderFilters);
search.addEventListener('input', renderFilters);
addEventListener('mochimono:view-changed', () => queueMicrotask(sync));
new MutationObserver(renderOrigin).observe(origin, { childList:true });
new MutationObserver(renderFilters).observe(document.querySelector('#fileCount'), { childList:true });
sync();
