import { clientMetadata, hostedViewerDetails, invalidateHostedViewerDetails, viewerSignal } from './library-app.js';

const CLIENT = document.documentElement.classList.contains('client-library');
const app = document.querySelector('#app');
const source = document.querySelector('#source');
const filter = document.querySelector('#collectionFilter');
const search = document.querySelector('#search');
const typeFilter = document.querySelector('#typeFilter');
const sort = document.querySelector('#sort');
const strip = document.querySelector('#collectionStrip');
const viewer = document.querySelector('#viewer');
const viewerOpen = document.querySelector('#viewer-open');
const viewerCollections = document.querySelector('#viewerCollections');
const viewerClose = document.querySelector('#viewer-close');
const RECENT_KEY = 'mochimono-recent-collections';

let collections = [];
let smartCollections = [];
let activeKey = '';
let activeHashes = null;
let loaded = false;
let collectionsRequest;
let applyingSmart = false;
let viewerGeneration = 0;
let viewerMembership;
export const viewerGroups = hash => viewerMembership && viewerMembership.hash === hash ? viewerMembership.groups : [];
let pickerHashes = [];

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
}

async function json(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try { message = (await response.json()).error || message; } catch {}
    throw new Error(message);
  }
  return response.json();
}

const smartKey = id => `s${id}`;
const isSmartKey = key => /^s\d+$/.test(String(key || ''));
const smartId = key => Number(String(key).slice(1));

function itemForKey(key) {
  if (isSmartKey(key)) return smartCollections.find(item => Number(item.id) === smartId(key));
  return collections.find(item => String(item.id) === String(key));
}

function currentHash() {
  const match = viewerOpen.getAttribute('href')?.match(/\/api\/objects\/([a-f0-9]{64})/);
  return match?.[1] || '';
}

function rawSearch() {
  return window.mochimonoSearch?.raw?.() ?? search.value;
}

function selectedSourceName() {
  return source.value ? source.selectedOptions[0]?.textContent?.trim() || '' : '';
}

function currentSpec() {
  return {
    query: rawSearch().trim(),
    type: typeFilter.value,
    sourceName: selectedSourceName(),
    sort: sort.value
  };
}

function saveableView() {
  if (activeKey) return false;
  const spec = currentSpec();
  return Boolean(spec.query || spec.type || spec.sourceName);
}

function readRecent() {
  try {
    const value = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
}

function rememberRecent(key) {
  if (!key || !itemForKey(key)) return;
  const next = [String(key), ...readRecent().filter(item => item !== String(key))].slice(0, 5);
  localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  renderStrip();
}

function forgetRecent(key) {
  localStorage.setItem(RECENT_KEY, JSON.stringify(readRecent().filter(item => item !== String(key))));
}

function renderStrip() {
  if (!strip) return;
  const recent = readRecent().map(key => [key, itemForKey(key)]).filter(([, item]) => item).slice(0, 5);
  const buttons = recent.map(([key, item]) => {
    const active = String(activeKey) === String(key);
    return `<button type="button" data-recent-collection="${escapeHtml(key)}" class="${active ? 'active' : ''} ${isSmartKey(key) ? 'smart' : ''}">${isSmartKey(key) ? '<span>✦</span>' : ''}${escapeHtml(item.name)}</button>${active ? `<button type="button" class="delete-active-collection" data-delete-active-collection="${escapeHtml(key)}" title="Delete group" aria-label="Delete ${escapeHtml(item.name)}">×</button>` : ''}`;
  });
  if (saveableView()) buttons.push('<button type="button" class="save-view" data-save-view>Save as smart group</button>');
  strip.innerHTML = buttons.join('');
  strip.hidden = !buttons.length;
}

function renderFilter() {
  const manual = collections.length
    ? `<optgroup label="Groups">${collections.map(item => `<option value="${item.id}">${escapeHtml(item.name)}${item.count ? ` · ${Number(item.count).toLocaleString()}` : ''}</option>`).join('')}</optgroup>`
    : '';
  const smart = smartCollections.length
    ? `<optgroup label="Smart groups">${smartCollections.map(item => `<option value="${smartKey(item.id)}">${escapeHtml(item.name)}</option>`).join('')}</optgroup>`
    : '';
  filter.innerHTML = `<option value="">Groups</option>${manual}${smart}`;
  filter.value = itemForKey(activeKey) ? String(activeKey) : '';
  renderStrip();
}

function refreshCollections() {
  collectionsRequest ||= Promise.all([
    clientMetadata(signal => json('/api/collections', { signal })),
    clientMetadata(signal => json('/api/smart-collections', { signal }))
  ]).then(([manual, smart]) => {
    collections = manual.collections || [];
    smartCollections = smart.collections || [];
    loaded = true;
    if (activeKey && !itemForKey(activeKey)) activeKey = '';
    renderFilter();
    renderPickerOptions();
  }).finally(() => { collectionsRequest = null; });
  return collectionsRequest;
}

function updateCollectionUrl(key) {
  const url = new URL(location.href);
  if (key) {
    url.searchParams.set('collection', key);
  } else {
    url.searchParams.delete('collection');
  }
  history.replaceState(history.state, '', url);
}

function clearSmartControls() {
  applyingSmart = true;
  source.value = '';
  source.dispatchEvent(new Event('change', { bubbles: true }));
  typeFilter.value = '';
  typeFilter.dispatchEvent(new Event('change', { bubbles: true }));
  sort.value = 'date-desc';
  sort.dispatchEvent(new Event('change', { bubbles: true }));
  window.mochimonoSearch?.setRaw?.('', true);
  applyingSmart = false;
}

function applySmartSpec(spec = {}) {
  applyingSmart = true;
  window.mochimonoSetCollectionHashes?.(null);
  source.value = '';
  source.dispatchEvent(new Event('change', { bubbles: true }));
  typeFilter.value = ['', 'media', 'image', 'video', 'audio', 'application', 'other'].includes(spec.type) ? spec.type : '';
  typeFilter.dispatchEvent(new Event('change', { bubbles: true }));
  sort.value = ['date-desc', 'size-desc', 'name-asc'].includes(spec.sort) ? spec.sort : 'date-desc';
  sort.dispatchEvent(new Event('change', { bubbles: true }));

  const sourceName = String(spec.sourceName || '').replace(/["']/g, ' ').replace(/\s+/g, ' ').trim();
  const query = [spec.query || '', sourceName ? `source:"${sourceName}"` : ''].filter(Boolean).join(' ').trim();
  window.mochimonoSearch?.setRaw?.(query, true);
  applyingSmart = false;
}

function clearActiveIndicator(updateUrl = true) {
  activeKey = '';
  activeHashes = null;
  filter.value = '';
  window.mochimonoSetCollectionHashes?.(null);
  if (updateUrl) updateCollectionUrl('');
  if (!CLIENT) window.mochimonoLibrary.browseChanged();
  renderStrip();
}

async function setActiveCollection(key, updateUrl = true) {
  const next = String(key || '');
  const previousWasSmart = isSmartKey(activeKey);

  if (!next) {
    if (previousWasSmart) clearSmartControls();
    clearActiveIndicator(updateUrl);
    return;
  }

  const item = itemForKey(next);
  if (!item) return;

  if (isSmartKey(next)) {
    activeKey = next;
    activeHashes = null;
    filter.value = next;
    applySmartSpec(item.spec || {});
  } else {
    if (previousWasSmart) clearSmartControls();
    activeKey = next;
    filter.value = next;
    if (CLIENT) {
      const data = await json(`/api/collections/${encodeURIComponent(next)}/hashes`);
      if (activeKey !== next) return;
      activeHashes = new Set(data.hashes || []);
      window.mochimonoSetCollectionHashes?.(activeHashes);
    }
  }

  rememberRecent(next);
  if (updateUrl) updateCollectionUrl(next);
  if (!CLIENT) window.mochimonoLibrary.browseChanged();
  renderStrip();
}

async function deleteCollection(key) {
  key = String(key || '');
  const item = itemForKey(key);
  if (!item || key !== String(activeKey)) return;
  if (!confirm(`Delete group “${item.name}”?\n\nThe files themselves will not be deleted.`)) return;
  const id = isSmartKey(key) ? smartId(key) : key;
  const path = isSmartKey(key) ? `/api/smart-collections/${encodeURIComponent(id)}` : `/api/collections/${encodeURIComponent(id)}`;
  await json(path, { method: 'DELETE' });
  forgetRecent(key);
  const url = new URL(location.href);
  url.searchParams.delete('collection');
  location.replace(url);
}

async function switchFromViewer(key) {
  if (!CLIENT) await bootCollections();
  const next = String(key);
  if (!viewer.hidden && history.state?.mochimonoViewer) {
    const apply = () => setActiveCollection(next).catch(console.error);
    window.addEventListener('popstate', apply, { once: true });
    viewerClose.click();
    return;
  }
  if (!viewer.hidden) viewerClose.click();
  await setActiveCollection(next);
}

filter.addEventListener('change', () => setActiveCollection(filter.value).catch(console.error));
source.addEventListener('change', () => {
  if (applyingSmart) return renderStrip();
  if (activeKey) clearActiveIndicator();
  renderStrip();
});
for (const control of [typeFilter, sort]) control.addEventListener('change', () => {
  if (!applyingSmart && isSmartKey(activeKey)) clearActiveIndicator();
  renderStrip();
});
search.addEventListener('input', () => {
  if (!applyingSmart && isSmartKey(activeKey)) clearActiveIndicator();
  renderStrip();
});

async function fileCollections(hash, signal) {
  const manual = (await (CLIENT
    ? clientMetadata(signal => json(`/api/collections/file/${hash}`, { signal }), { signal })
    : hostedViewerDetails(hash, signal))).collections || [];
  if (!smartCollections.length || !window.mochimonoSearch?.matchesSmart) return { manual, smart: [] };
  let details;
  try { details = await clientMetadata(signal => json(`/api/files/${hash}/details`, { signal }), { signal }); }
  catch { return { manual, smart: [] }; }
  const smart = smartCollections.filter(item => window.mochimonoSearch.matchesSmart(details, item.spec || {}));
  return { manual, smart };
}

async function renderViewerMemberships() {
  if (!viewer.hidden && window.mochimonoViewerPerformance?.defer?.(renderViewerMemberships)) return;
  const hash = currentHash();
  const generation = ++viewerGeneration;
  if (!hash || viewer.hidden) {
    viewerMembership = undefined;
    viewerCollections.replaceChildren();
    return;
  }
  const signal = viewerSignal();
  try {
    const memberships = await fileCollections(hash, signal);
    if (generation !== viewerGeneration || hash !== currentHash() || viewer.hidden) return;
    const manual = memberships.manual.map(item => `
      <span class="viewer-collection-chip">
        <button data-open-collection="${item.id}">${escapeHtml(item.name)}</button>
        <button data-remove-collection="${item.id}" aria-label="Remove from ${escapeHtml(item.name)}">×</button>
      </span>`).join('');
    const smart = memberships.smart.map(item => `
      <span class="viewer-collection-chip smart">
        <button data-open-collection="${smartKey(item.id)}"><span>✦</span>${escapeHtml(item.name)}</button>
      </span>`).join('');
    viewerCollections.innerHTML = manual + smart + '<button class="viewer-collection-add" data-add-collection>+ Group</button>';
    viewerMembership = { hash, groups:memberships.manual };
    window.dispatchEvent(new CustomEvent('mochimono:viewer-groups', { detail:viewerMembership }));
  } catch (error) {
    if (!signal?.aborted) console.warn(error);
  }
}

const viewerMembershipChanges = new MutationObserver(renderViewerMemberships);
viewerMembershipChanges.observe(viewerOpen, { attributes:true, attributeFilter:['href'] });
viewerMembershipChanges.observe(viewer, { attributes:true, attributeFilter:['hidden'] });

viewerCollections.addEventListener('click', async event => {
  const open = event.target.closest('[data-open-collection]');
  if (open) {
    await switchFromViewer(open.dataset.openCollection);
    return;
  }
  const remove = event.target.closest('[data-remove-collection]');
  if (remove) {
    const hash = currentHash();
    const id = remove.dataset.removeCollection;
    if (!hash) return;
    await json(`/api/collections/${encodeURIComponent(id)}/items/${hash}`, { method: 'DELETE' });
    if (!CLIENT) invalidateHostedViewerDetails();
    if (String(activeKey) === String(id) && (!CLIENT || activeHashes)) {
      if (CLIENT) {
        activeHashes.delete(hash);
        window.mochimonoSetCollectionHashes?.(activeHashes);
      } else void window.mochimonoLibrary.refresh();
      viewerClose.click();
    } else {
      await renderViewerMemberships();
    }
    await refreshCollections();
    return;
  }
  if (event.target.closest('[data-add-collection]')) {
    const hash = currentHash();
    if (hash) openPicker([hash]);
  }
});

const picker = document.createElement('dialog');
picker.className = 'collection-picker';
picker.innerHTML = `
  <div class="collection-picker-card">
    <div class="collection-picker-head"><strong>Add to group</strong><button type="button" data-picker-close aria-label="Close">×</button></div>
    <input data-picker-input type="text" maxlength="80" autocomplete="off" placeholder="Find or create a group">
    <div class="collection-picker-options"></div>
    <button type="button" class="collection-create" data-create-collection hidden></button>
  </div>`;
document.body.append(picker);
const pickerInput = picker.querySelector('[data-picker-input]');
const pickerOptions = picker.querySelector('.collection-picker-options');
const createButton = picker.querySelector('[data-create-collection]');

function renderPickerOptions() {
  if (!pickerOptions) return;
  const query = pickerInput.value.trim().toLowerCase();
  const matches = collections.filter(item => !query || item.name.toLowerCase().includes(query));
  pickerOptions.innerHTML = matches.map(item => `<button type="button" data-pick-collection="${item.id}"><span>${escapeHtml(item.name)}</span><small>${Number(item.count || 0).toLocaleString()}</small></button>`).join('');
  const exact = query && collections.some(item => item.name.toLowerCase() === query);
  createButton.hidden = !query || exact;
  if (!createButton.hidden) createButton.textContent = `Create “${pickerInput.value.trim()}”`;
}

function openPicker(hashes) {
  pickerHashes = [...new Set(hashes)].filter(hash => /^[a-f0-9]{64}$/.test(hash));
  if (!pickerHashes.length) return;
  pickerInput.value = '';
  renderPickerOptions();
  if (!picker.open) picker.showModal();
  requestAnimationFrame(() => pickerInput.focus());
  if (!loaded) void refreshCollections().catch(console.warn);
}

function closePicker() {
  if (picker.open) picker.close();
}

picker.querySelector('[data-picker-close]').addEventListener('click', closePicker);
picker.addEventListener('close', () => { if (!picker.open) pickerHashes = []; });
pickerInput.addEventListener('input', renderPickerOptions);

async function addHashes(id, hashes) {
  for (let index = 0; index < hashes.length; index += 1000) {
    await json(`/api/collections/${encodeURIComponent(id)}/items`, {
      method: 'POST',
      body: { hashes: hashes.slice(index, index + 1000) }
    });
  }
  if (String(activeKey) === String(id)) {
    if (!CLIENT) void window.mochimonoLibrary.refresh();
    else {
      if (!activeHashes) activeHashes = new Set();
      hashes.forEach(hash => activeHashes.add(hash));
      window.mochimonoSetCollectionHashes?.(activeHashes);
    }
  }
}

async function chooseCollection(id) {
  const hashes = [...pickerHashes];
  if (!hashes.length) return;
  await addHashes(id, hashes);
  closePicker();
  await refreshCollections();
  if (!viewer.hidden && hashes.includes(currentHash())) {
    if (!CLIENT) invalidateHostedViewerDetails();
    await renderViewerMemberships();
  }
}

pickerOptions.addEventListener('click', event => {
  const button = event.target.closest('[data-pick-collection]');
  if (button) chooseCollection(button.dataset.pickCollection).catch(error => alert(error.message));
});

async function createAndChoose() {
  const name = pickerInput.value.trim();
  if (!name) return;
  const item = await json('/api/collections', { method: 'POST', body: { name } });
  await chooseCollection(item.id);
}

createButton.addEventListener('click', () => createAndChoose().catch(error => alert(error.message)));
pickerInput.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  const query = pickerInput.value.trim().toLowerCase();
  const exact = collections.find(item => item.name.toLowerCase() === query);
  (exact ? chooseCollection(exact.id) : createAndChoose()).catch(error => alert(error.message));
});

const saveDialog = document.createElement('dialog');
saveDialog.className = 'collection-picker save-view-dialog';
saveDialog.innerHTML = `
  <form method="dialog" class="collection-picker-card" data-save-form>
    <div class="collection-picker-head"><strong>Save smart group</strong><button type="button" data-save-close aria-label="Close">×</button></div>
    <input data-save-name type="text" maxlength="80" autocomplete="off" placeholder="Group name" required>
    <div class="save-view-summary" data-save-summary></div>
    <button type="submit" class="collection-create">Save smart group</button>
  </form>`;
document.body.append(saveDialog);
const saveName = saveDialog.querySelector('[data-save-name]');
const saveSummary = saveDialog.querySelector('[data-save-summary]');

function smartSummary(spec) {
  const parts = [];
  if (spec.query) parts.push(spec.query);
  if (spec.type) parts.push(typeFilter.querySelector(`option[value="${CSS.escape(spec.type)}"]`)?.textContent || spec.type);
  if (spec.sourceName) parts.push(spec.sourceName);
  return parts.join(' · ');
}

function suggestedSmartName(spec) {
  if (spec.query) return spec.query.replace(/\b(name|path|source|type|ext|year):/gi, '').replace(/["']/g, '').trim().slice(0, 80);
  if (spec.type) return typeFilter.querySelector(`option[value="${CSS.escape(spec.type)}"]`)?.textContent?.trim() || spec.type;
  return spec.sourceName.slice(0, 80);
}

function openSaveDialog() {
  if (!saveableView()) return;
  const spec = currentSpec();
  saveName.value = suggestedSmartName(spec);
  saveSummary.textContent = smartSummary(spec);
  saveDialog.showModal();
  requestAnimationFrame(() => {
    saveName.focus();
    saveName.select();
  });
}

saveDialog.querySelector('[data-save-close]').addEventListener('click', () => saveDialog.close());
saveDialog.addEventListener('click', event => { if (event.target === saveDialog) saveDialog.close(); });
saveDialog.querySelector('[data-save-form]').addEventListener('submit', async event => {
  event.preventDefault();
  const name = saveName.value.trim();
  if (!name) return;
  try {
    const item = await json('/api/smart-collections', { method: 'POST', body: { name, spec: currentSpec() } });
    saveDialog.close();
    await refreshCollections();
    await setActiveCollection(smartKey(item.id));
  } catch (error) {
    alert(error.message);
  }
});

strip?.addEventListener('click', event => {
  const remove = event.target.closest('[data-delete-active-collection]');
  if (remove) return deleteCollection(remove.dataset.deleteActiveCollection).catch(error => alert(error.message));
  const recent = event.target.closest('[data-recent-collection]');
  if (recent) return setActiveCollection(recent.dataset.recentCollection).catch(console.error);
  if (event.target.closest('[data-save-view]')) openSaveDialog();
});

window.addEventListener('mochimono:add-to-collection', event => openPicker(event.detail?.hashes || []));

async function bootCollections() {
  if (loaded || app.hidden) return;
  try {
    await refreshCollections();
    const wanted = new URL(location.href).searchParams.get('collection');
    if (wanted && itemForKey(wanted)) await setActiveCollection(wanted, false);
    else if (wanted) updateCollectionUrl('');
    renderStrip();
  } catch (error) {
    console.warn(error);
  }
}

if (readRecent().length || new URLSearchParams(location.search).has('collection')) {
  new MutationObserver(bootCollections).observe(app, { attributes: true, attributeFilter: ['hidden'] });
  void bootCollections();
}
filter.closest('details')?.addEventListener('toggle', event => {
  if (event.currentTarget.open && !loaded) void bootCollections();
});
renderStrip();
