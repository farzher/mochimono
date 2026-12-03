const toolbar = document.querySelector('.commandbar');
const origin = document.querySelector('#source');
const search = document.querySelector('#search');
const views = document.querySelector('#views');
const scope = document.createElement('select');
scope.className = 'agent-origin';
scope.setAttribute('aria-label', 'Browse by source folder');
search.closest('label').before(scope);

const filters = document.createElement('div');
filters.className = 'agent-active-filters';
filters.setAttribute('aria-label', 'Active filters');
filters.hidden = true;
toolbar.after(filters);
const filterMenu = toolbar.querySelector('.library-filter-menu');
const sizeSummary = toolbar.querySelector('.library-size-menu > summary');
sizeSummary.setAttribute('aria-label', 'Grid options');
sizeSummary.title = 'Grid options';

let configuredPaths;
let browserPaths = [];
function renderOrigin() {
  const current = window.mochimonoSourceFolder?.current() || '';
  const paths = new Set((configuredPaths || window.mochimonoClientCatalog?.sources() || []).filter(Boolean));
  const browsed = new Set(browserPaths.filter(path => !paths.has(path)));
  if (current && !browsed.has(current)) paths.add(current);
  const folders = document.createElement('optgroup');
  folders.label = 'On this device';
  for (const path of [...paths].sort((a, b) => a.localeCompare(b))) {
    const name = path.split(/[\\/]/).filter(Boolean).at(-1) || path;
    const duplicate = [...paths].some(other => other !== path && other.split(/[\\/]/).filter(Boolean).at(-1) === name);
    folders.append(new Option(duplicate ? path : name, `folder:${path}`));
  }
  const browser = document.createElement('optgroup');
  browser.label = 'Added through this browser';
  for (const path of [...browsed].sort((a, b) => a.localeCompare(b))) browser.append(new Option(path, `folder:${path}`));
  const origins = document.createElement('optgroup');
  origins.label = 'Recorded origins';
  for (const option of origin.options) if (option.value) origins.append(new Option(option.text, `origin:${option.value}`));
  scope.replaceChildren(new Option('All files', ''), ...[folders,browser,origins].filter(group => group.children.length));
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
    browserPaths = (sources || []).map(source => source.rootPath || source.name).filter(Boolean);
    renderOrigin();
  } catch {}
}
for (const event of ['mochimono:browser-folders-ready','mochimono:browser-folders-changed']) addEventListener(event, refreshBrowserFolders);
void refreshBrowserFolders();

function sync() { renderOrigin(); renderFilters(); }
addEventListener('message', async event => {
  if (event.source !== window.parent || event.origin !== location.origin || event.data?.type !== 'mochimono-sources-changed') return;
  try {
    const response = await fetch('/api/client/local-catalog/version');
    if (!response.ok) return;
    configuredPaths = (await response.json()).sources.map(source => source.path);
    renderOrigin();
  } catch {}
});
for (const event of ['mochimono:filters-changed','mochimono:local-catalog-ready','mochimono:catalog-updated','popstate']) addEventListener(event, () => queueMicrotask(sync));
filterMenu.addEventListener('change', renderFilters);
search.addEventListener('input', renderFilters);
views.addEventListener('click', () => queueMicrotask(sync));
new MutationObserver(renderOrigin).observe(origin, { childList:true });
new MutationObserver(renderFilters).observe(document.querySelector('#fileCount'), { childList:true });
sync();
