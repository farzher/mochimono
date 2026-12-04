import { backupRequest } from './folder-review.js';

const folders = document.querySelector('#folders');
const frame = document.querySelector('#filesFrame');
const storagePane = document.querySelector('#storagePane');
const previewCount = 5;
const nativeRows = () => [...folders.querySelectorAll(':scope > [data-folder-path]')];
const pathKey = value => String(value || '').trim().replace(/[\\/]+$/, '').toLowerCase();
const video = file => String(file.mime || '').startsWith('video/');
const image = file => String(file.mime || '').startsWith('image/');
let loading = false, loadedAt = 0, timer = 0;
const samples = new Map(), ready = new Set(), failed = new Set();

function rank(files = []) {
  const seen = new Set();
  return files.filter(file => {
    if (!/^[a-f0-9]{64}$/.test(file.hash) || (!image(file) && !video(file)) || seen.has(file.hash)) return false;
    seen.add(file.hash);
    return true;
  }).sort((a,b) => Number(video(a)) - Number(video(b)));
}

function candidates(path) {
  return (samples.get(pathKey(path)) || []).filter(file => !failed.has(file.hash))
    .sort((a,b) => Number(ready.has(b.hash)) - Number(ready.has(a.hash)));
}

function render() {
  for (const row of nativeRows()) {
    let strip = row.querySelector('.storage-folder-samples');
    if (!strip) {
      strip = document.createElement('a');
      strip.className = 'storage-folder-samples storage-source-link';
      strip.href = '#';
      row.prepend(strip);
    }
    const files = candidates(row.dataset.folderPath).filter(file => ready.has(file.hash)).slice(0,previewCount);
    const key = files.map(file => file.hash).join('|');
    if (strip.dataset.key === key) continue;
    strip.dataset.key = key;
    strip.replaceChildren(...Array.from({length:previewCount},(_,index) => {
      const cell = document.createElement('span');
      cell.className = 'storage-folder-sample';
      const file = files[index];
      if (!file) return cell;
      const img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.onload = () => cell.classList.add('thumb-ready');
      img.onerror = () => { ready.delete(file.hash); schedule(); };
      img.src = `/api/thumbs/${encodeURIComponent(file.hash)}`;
      if (video(file)) cell.classList.add('video');
      cell.append(img);
      return cell;
    }));
  }
}

function schedule(delay = 1200) {
  if (timer || storagePane.hidden) return;
  timer = setTimeout(() => { timer = 0; void refresh(true); },delay);
}

async function refresh(force = false) {
  if (loading || storagePane.hidden) return;
  const rows = nativeRows();
  if (!rows.length) return;
  if (!force && Date.now() - loadedAt < 1800) { schedule(); return; }
  loading = true;
  try {
    const data = await backupRequest('/api/client/local-catalog?limit=5');
    samples.clear();
    for (const sample of data.folderSamples || []) samples.set(pathKey(sample.path),rank(sample.files));
    await Promise.all(rows.map(async row => {
      const path = row.dataset.folderPath, key = pathKey(path);
      if ((samples.get(key) || []).filter(image).length >= previewCount) return;
      try {
        const local = await backupRequest(`/api/client/local-catalog?limit=240&path=${encodeURIComponent(path)}`);
        if (local.files?.length) samples.set(key,rank(local.files).slice(0,80));
      } catch {}
    }));
    const hashes = [...new Set(rows.flatMap(row => candidates(row.dataset.folderPath).slice(0,previewCount).map(file => file.hash)))];
    for (let i = 0; i < hashes.length; i += 500) {
      const checked = await backupRequest('/api/thumbs/check',{method:'POST',body:{ hashes:hashes.slice(i,i+500), background:false }});
      for (const item of checked.thumbnails || []) if (item.hash) ready.add(item.hash);
      for (const item of checked.failures || []) if (item.terminal) { failed.add(item.hash); ready.delete(item.hash); }
    }
    loadedAt = Date.now();
    render();
    if (hashes.some(hash => !ready.has(hash) && !failed.has(hash))) schedule();
  } catch { schedule(2500); }
  finally { loading = false; }
}

new MutationObserver(() => { render(); void refresh(); }).observe(folders,{childList:true});
new MutationObserver(() => { if (!storagePane.hidden) { render(); void refresh(true); } }).observe(storagePane,{attributes:true,attributeFilter:['hidden']});
window.addEventListener('message',event => {
  if (event.source !== frame.contentWindow || event.origin !== location.origin || event.data?.type !== 'mochimono-local-catalog-event' || storagePane.hidden) return;
  if (nativeRows().some(row => candidates(row.dataset.folderPath).filter(file => ready.has(file.hash)).length < previewCount)) schedule(600);
});
