const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
const basename = path => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
let dialog, files = [], loadId = 0;

async function request(url, body) {
  const response = await fetch(url, body ? {
    method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(body)
  } : { cache:'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
}

function reason(file) {
  if (!file.size) return 'Empty file (0 bytes)';
  if (/source unavailable or changed|no such file/i.test(file.error)) return 'Original unavailable or changed';
  if (/moov atom not found|no video frame|does not contain any stream/i.test(file.error)) return 'No readable video';
  if (/libpng read error|corrupt|damaged|premature end/i.test(file.error)) return 'Image or video could not be decoded';
  if (/invalid data found|unsupported|could not find codec/i.test(file.error)) return 'Unrecognized or unsupported media';
  return 'Couldn’t create a preview';
}

function ensureDialog() {
  if (dialog) return dialog;
  const style = document.createElement('style');
  style.textContent = `
    dialog.thumbnail-failures{width:min(640px,calc(100vw - 24px))}
    .thumbnail-note{margin:0 0 16px;color:var(--muted);font-size:13px;line-height:1.5}
    .thumbnail-failure-list h4{margin:16px 0 6px;color:var(--text);font-size:13px;overflow-wrap:anywhere}
    .thumbnail-failure{display:grid;gap:5px;padding:10px 0;border-top:1px solid var(--line)}
    .thumbnail-failure strong{font-size:13px;overflow-wrap:anywhere}
    .thumbnail-failure :is(small,summary){color:var(--muted);font-size:12px}
    .thumbnail-failure summary{width:fit-content;cursor:pointer}
    .thumbnail-failure-actions{display:flex;flex-wrap:wrap;gap:6px}
    .thumbnail-failure-actions button{padding:7px;color:var(--text)}
    .thumbnail-failure pre{margin:6px 0 0;padding:10px;max-height:140px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;border-radius:8px;background:var(--bg);color:var(--muted);font-size:11px}
    .thumbnail-failures [data-status]{margin:0;color:var(--muted);font-size:12px}
    .thumbnail-failures [data-status]:not(:empty){margin-top:12px}
    .thumbnail-failures [data-status].error{padding:0;color:var(--red)}
  `;
  document.head.append(style);
  dialog = document.createElement('dialog');
  dialog.className = 'thumbnail-failures';
  dialog.setAttribute('aria-labelledby','missingPreviewsTitle');
  dialog.innerHTML = '<div class="dialog-head"><h3 id="missingPreviewsTitle">Missing previews</h3><button class="icon" data-close aria-label="Close">×</button></div><p class="thumbnail-note">A missing thumbnail isn’t a backup failure. You can leave the file as is or check the original.</p><div class="thumbnail-failure-list"></div><p data-status role="status"></p>';
  document.body.append(dialog);
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.addEventListener('click', async event => {
    const button = event.target.closest('[data-preview-action]');
    if (!button) return;
    const file = files[Number(button.closest('[data-preview-index]').dataset.previewIndex)];
    if (!file) return;
    button.disabled = true;
    const status = dialog.querySelector('[data-status]');
    status.className = '';
    status.textContent = '';
    const mine = loadId;
    try {
      if (button.dataset.previewAction === 'reveal') {
        await request('/api/open-folder', { path:`${file.root}/${file.path}`, select:true });
      } else {
        await request('/api/browse-folders/thumbnails/retry', { root:file.root, path:file.path, hash:file.hash });
        if (mine === loadId) {
          button.textContent = 'Retry queued';
          button.removeAttribute('data-preview-action');
        }
        window.dispatchEvent(new CustomEvent('mochimono:storage-changed'));
      }
    } catch (error) {
      if (mine === loadId) {
        status.className = 'error';
        status.textContent = error.message;
      }
    } finally {
      button.disabled = !button.hasAttribute('data-preview-action');
    }
  });
  return dialog;
}

export async function showThumbnailFailures() {
  const box = ensureDialog();
  if (box.open) return;
  const list = box.querySelector('.thumbnail-failure-list');
  const status = box.querySelector('[data-status]');
  status.className = '';
  status.textContent = '';
  list.textContent = 'Loading…';
  box.showModal();
  const mine = ++loadId;
  try {
    const { failures } = await request('/api/browse-folders/thumbnail-failures');
    if (mine !== loadId || !box.open) return;
    files = failures;
    const groups = new Map();
    files.forEach((file, index) => {
      if (!groups.has(file.root)) groups.set(file.root, []);
      groups.get(file.root).push(`<article class="thumbnail-failure" data-preview-index="${index}">
        <strong title="${esc(file.path)}">${esc(basename(file.path))}</strong>
        <small>${esc(reason(file))}${file.terminal ? '' : ' · Will retry automatically'}</small>
        <div class="thumbnail-failure-actions"><button type="button" class="action-link" data-preview-action="reveal">Show original</button>${file.size && file.terminal ? '<button type="button" class="action-link" data-preview-action="retry">Retry preview</button>' : ''}</div>
        <details><summary>Technical details</summary><pre>${esc(file.error)}</pre></details>
      </article>`);
    });
    list.innerHTML = [...groups].map(([root, rows]) => `<section><h4 title="${esc(root)}">${esc(basename(root))}</h4>${rows.join('')}</section>`).join('') || '<p class="thumbnail-note">No missing previews.</p>';
  } catch (error) {
    if (mine === loadId && box.open) {
      list.textContent = '';
      status.className = 'error';
      status.textContent = error.message;
    }
  }
}
