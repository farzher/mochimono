const storagePane = document.querySelector('#storagePane');
const toastNode = document.querySelector('#toast');

if (storagePane) {
  const host = location.hostname.includes(':') ? `[${location.hostname}]` : location.hostname;
  const friendOrigin = `http://${host}:8644`;

  const style = document.createElement('style');
  style.textContent = `
    .friend-dialog .field-stack{gap:10px;grid-template-columns:minmax(0,1fr)}
    .friend-inline{display:flex;gap:7px}.friend-inline input{min-width:0;flex:1}
    .friend-secret-dialog .dialog-head{align-items:center}
    .friend-secret-dialog h3{min-width:0;overflow-wrap:anywhere}
    .friend-secret-body{display:grid;grid-template-columns:minmax(0,1fr);gap:10px}
    .friend-secret{display:block;padding:12px;border:1px solid var(--line,#302b30);border-radius:9px;background:var(--bg);color:var(--text);font:13px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;overflow-wrap:anywhere;white-space:pre-wrap;user-select:all}
    .friend-secret-note,.friend-copy-status{margin:0;color:var(--muted);font-size:13px;line-height:1.4}
    .friend-copy-status:empty{display:none}
    .friend-secret-dialog .dialog-actions{justify-content:flex-end;flex-wrap:wrap}
    .friend-secret-dialog [data-saved-key]{justify-self:start;text-align:left}
  `;
  document.head.append(style);

  const addDialog = document.createElement('dialog');
  addDialog.className = 'small-dialog friend-dialog';
  addDialog.innerHTML = `
    <div class="dialog-head"><h3>Add Friend Drive</h3><button class="icon" data-friend-close aria-label="Close">×</button></div>
    <div class="field-stack">
      <input data-friend-invite autocomplete="off" spellcheck="false" placeholder="Invite code">
      <input data-friend-name placeholder="Name (optional)">
      <input data-friend-recovery type="password" autocomplete="off" spellcheck="false" placeholder="Recovery key (if reconnecting)">
      <p class="backup-error" data-error role="status" hidden></p>
    </div>
    <div class="dialog-actions"><button data-use-folder class="secondary">Restore from folder</button><div class="spacer"></div><button data-friend-save class="primary">Connect</button></div>`;
  document.body.append(addDialog);

  const offerDialog = document.createElement('dialog');
  offerDialog.className = 'small-dialog friend-dialog';
  offerDialog.innerHTML = `
    <div class="dialog-head"><h3>Offer storage</h3><button class="icon" data-offer-close>×</button></div>
    <div class="field-stack">
      <input data-offer-name placeholder="Name">
      <div class="friend-inline"><input data-offer-path placeholder="Folder or drive" aria-label="Folder or drive" readonly><button data-offer-choose class="secondary">Choose</button></div>
      <select data-offer-directory aria-label="Share" hidden></select>
      <input data-offer-quota type="number" min="0" step="1" placeholder="Limit in GB (optional)">
      <p class="backup-error" data-error role="status" hidden></p>
    </div>
    <div class="dialog-actions"><div class="spacer"></div><button data-offer-close class="secondary">Cancel</button><button data-offer-save class="primary" disabled>Share folder</button></div>`;
  document.body.append(offerDialog);

  const filesDialog = document.createElement('dialog');
  filesDialog.className = 'small-dialog friend-dialog';
  filesDialog.setAttribute('aria-labelledby', 'recoverFriendFilesTitle');
  filesDialog.innerHTML = `
    <div class="dialog-head"><h3 id="recoverFriendFilesTitle">Recover Friend Drive files</h3><button class="icon" data-close aria-label="Close">×</button></div>
    <div class="field-stack">
      <label class="field-label" for="friendRecoverySource">Backup folder</label>
      <div class="friend-inline"><input id="friendRecoverySource"><button class="secondary" data-pick="friendRecoverySource">Choose</button></div>
      <label class="field-label" for="friendRecoveryDestination">Destination</label>
      <div class="friend-inline"><input id="friendRecoveryDestination"><button class="secondary" data-pick="friendRecoveryDestination">Choose</button></div>
      <label class="field-label" for="friendRecoveryKey">Recovery key</label>
      <input id="friendRecoveryKey" type="password" autocomplete="off" spellcheck="false">
      <p class="backup-error" data-error role="status" hidden></p>
    </div>
    <div class="dialog-actions"><div class="spacer"></div><button class="secondary" data-close>Cancel</button><button class="primary" data-recover>Restore files</button></div>`;
  document.body.append(filesDialog);

  const secretDialog = document.createElement('dialog');
  secretDialog.className = 'small-dialog friend-dialog friend-secret-dialog';
  secretDialog.setAttribute('aria-labelledby', 'friendSecretTitle');
  secretDialog.innerHTML = `
    <div class="dialog-head"><h3 id="friendSecretTitle"></h3><button class="icon" data-secret-close aria-label="Close">×</button></div>
    <div class="friend-secret-body">
      <code class="friend-secret"></code>
      <p class="friend-secret-note"></p>
      <button class="secondary" data-saved-key hidden>I saved this key outside this PC</button>
      <p class="friend-copy-status" role="status"></p>
    </div>
    <div class="dialog-actions">
      <button data-secret-close class="secondary">Done</button>
      <button data-copy-secret class="primary" autofocus>Copy code</button>
    </div>`;
  document.body.append(secretDialog);
  const secretValue = secretDialog.querySelector('.friend-secret');
  const copySecret = secretDialog.querySelector('[data-copy-secret]');
  const copyStatus = secretDialog.querySelector('.friend-copy-status');
  const savedKey = secretDialog.querySelector('[data-saved-key]');

  const restoreDialog = document.createElement('dialog');
  restoreDialog.className = 'small-dialog friend-dialog';
  restoreDialog.innerHTML = '<div class="dialog-head"><h3>Restore friend backup</h3><button class="icon" data-friend-restore-close>×</button></div><div data-friend-restore-summary class="restore-summary">Loading…</div><div class="dialog-actions"><div class="spacer"></div><button data-friend-restore-close class="secondary">Cancel</button><button data-friend-restore-start class="primary">Restore</button></div>';
  document.body.append(restoreDialog);

  let friendBackups = [];
  let shares = [];
  let restoreId = '';
  let refreshPromise = null;

  function toast(text) {
    if (!toastNode) return;
    toastNode.textContent = text;
    toastNode.classList.add('show');
    clearTimeout(toastNode.timer);
    toastNode.timer = setTimeout(() => toastNode.classList.remove('show'), 2400);
  }
  function bytes(number) {
    const units = ['B','KB','MB','GB','TB','PB'];
    let value = Math.max(0, Number(number) || 0), unit = 0;
    while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
    return `${value < 10 && unit ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
  }
  async function request(origin, path, options = {}) {
    const response = await fetch(`${origin}${path}`, {
      ...options,
      headers:{ 'content-type':'application/json', ...(options.headers || {}) },
      body:options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || response.statusText);
    return data;
  }
  const local = (path, options) => request(friendOrigin, path, options);
  const main = (path, options) => request('', path, options);
  const backupById = id => friendBackups.find(item => String(item.id) === String(id));
  const shareById = id => shares.find(item => String(item.id) === String(id));

  async function refresh() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = Promise.all([
      local('/local/friend-backups').catch(() => ({ backups:[] })),
      local('/local/friend-shares').catch(() => ({ shares:[] }))
    ]).then(([backupData, shareData]) => {
      friendBackups = backupData.backups || [];
      shares = shareData.shares || [];
      dispatchEvent(new CustomEvent('mochimono:friend-storage-changed'));
      return { friendBackups, shares };
    }).finally(() => { refreshPromise = null; });
    return refreshPromise;
  }

  function showSecret({ title, value, note, label, target }) {
    secretDialog.querySelector('#friendSecretTitle').textContent = title;
    secretDialog.querySelector('.friend-secret-note').textContent = note;
    secretValue.textContent = value;
    copySecret.textContent = label;
    copyStatus.textContent = '';
    savedKey.dataset.savedKey = target?.id || '';
    savedKey.hidden = !target;
    savedKey.disabled = target?.keySaved === true;
    savedKey.textContent = target?.keySaved ? 'Key saved outside this PC' : 'I saved this key outside this PC';
    if (!secretDialog.open) secretDialog.showModal();
  }

  function showRecovery(target) {
    showSecret({
      title:`${target.name || 'Friend backup'} recovery key`,
      value:target.recoveryKey,
      label:'Copy key',
      note:'Save this key outside this PC. You’ll need it to recover your files if this PC is lost.',
      target
    });
  }

  async function showShareInvite(share) {
    const { code } = await local(`/local/friend-shares/${encodeURIComponent(share.id)}/invite`, { method:'POST' });
    showSecret({ title:'Friend storage invite', value:code, label:'Copy code', note:'Single use · No expiration' });
    refresh().catch(() => {});
  }

  async function action(id, verb) {
    try {
      await local(`/local/friend-backups/${encodeURIComponent(id)}/${verb}`, { method:'POST' });
      toast(verb === 'update' ? 'Backup started' : `${verb[0].toUpperCase()}${verb.slice(1)} started`);
      dispatchEvent(new CustomEvent('mochimono:friend-storage-changed'));
    } catch (error) { toast(error.message); }
  }

  async function backupAction(id, verb) {
    let target = backupById(id);
    if (!target) {
      await refresh();
      target = backupById(id);
    }
    if (!target) return false;
    if (verb === 'update' || verb === 'verify') {
      await action(target.id, verb);
      return true;
    }
    if (verb === 'key') {
      showRecovery(target);
      return true;
    }
    if (verb === 'restore') {
      restoreId = target.id;
      const summary = restoreDialog.querySelector('[data-friend-restore-summary]');
      const start = restoreDialog.querySelector('[data-friend-restore-start]');
      summary.textContent = 'Loading…';
      start.disabled = true;
      restoreDialog.showModal();
      try {
        const contents = await local(`/local/friend-backups/${encodeURIComponent(target.id)}/contents`);
        summary.innerHTML = `<strong>${Number(contents.count).toLocaleString()} files</strong><span>${bytes(contents.bytes)}</span>`;
        start.disabled = !Number(contents.count);
      } catch (error) { summary.textContent = error.message; }
      return true;
    }
    return false;
  }

  async function shareAction(id, verb) {
    let share = shareById(id);
    if (!share) {
      await refresh();
      share = shareById(id);
    }
    if (!share) return false;
    try {
      if (verb === 'invite') {
        await showShareInvite(share);
        return true;
      }
      if (verb === 'revoke' || verb === 'pause' || verb === 'resume') {
        await local(`/local/friend-shares/${encodeURIComponent(share.id)}/${verb}`, { method:'POST' });
        await refresh();
        toast({ revoke:'Invite revoked', pause:'Sharing paused', resume:'Sharing resumed' }[verb]);
        return true;
      }
    } catch (error) {
      toast(error.message);
      return true;
    }
    return false;
  }

  savedKey.onclick = async () => {
    const id = savedKey.dataset.savedKey;
    savedKey.disabled = true;
    try {
      await local(`/local/friend-backups/${encodeURIComponent(id)}/key-saved`, { method:'POST', body:{ confirm:true } });
      await refresh();
      if (savedKey.dataset.savedKey === id) secretDialog.close();
      dispatchEvent(new CustomEvent('mochimono:protection-changed'));
      toast('Recovery key saved · ready for backup');
    } catch (error) {
      if (savedKey.dataset.savedKey !== id) return;
      copyStatus.textContent = error.message;
      savedKey.disabled = false;
    }
  };

  addDialog.querySelectorAll('[data-friend-close]').forEach(button => button.onclick = () => addDialog.close());
  offerDialog.querySelectorAll('[data-offer-close]').forEach(button => button.onclick = () => offerDialog.close());
  secretDialog.querySelectorAll('[data-secret-close]').forEach(button => button.onclick = () => secretDialog.close());
  restoreDialog.querySelectorAll('[data-friend-restore-close]').forEach(button => button.onclick = () => restoreDialog.close());

  addDialog.querySelector('[data-use-folder]').onclick = () => {
    addDialog.close();
    recoveryError(filesDialog);
    filesDialog.showModal();
  };
  addDialog.querySelector('[data-friend-save]').onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    recoveryError(addDialog);
    try {
      const target = await local('/local/friend-backups', {
        method:'POST',
        body:{
          inviteCode:addDialog.querySelector('[data-friend-invite]').value.trim(),
          name:addDialog.querySelector('[data-friend-name]').value.trim(),
          recoveryKey:addDialog.querySelector('[data-friend-recovery]').value.trim()
        }
      });
      addDialog.close();
      addDialog.querySelectorAll('input').forEach(input => { input.value = ''; });
      await refresh();
      if (target.keySaved) toast('Friend Drive connected');
      else showRecovery(backupById(target.id) || target);
    } catch (error) { recoveryError(addDialog, error.message); }
    finally { button.disabled = false; }
  };

  const offerPath = offerDialog.querySelector('[data-offer-path]');
  const offerDirectory = offerDialog.querySelector('[data-offer-directory]');
  const offerSave = offerDialog.querySelector('[data-offer-save]');
  function updateOfferAction() {
    offerSave.textContent = offerDirectory.value ? 'Recover share' : 'Share folder';
    offerSave.disabled = !offerPath.value || !offerDirectory.selectedOptions[0] || offerDirectory.selectedOptions[0].disabled;
  }
  offerDirectory.onchange = updateOfferAction;
  offerDialog.querySelector('[data-offer-choose]').onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    recoveryError(offerDialog);
    try {
      const { path } = await main('/api/pick-folder');
      if (!path) return;
      offerPath.value = path;
      offerDirectory.replaceChildren();
      offerDirectory.hidden = true;
      updateOfferAction();
      const { directories } = await local('/local/friend-shares/discover', { method:'POST', body:{ path } });
      if (directories.length > 1) {
        const prompt = new Option('Choose a share', '', true, true);
        prompt.disabled = true;
        offerDirectory.add(prompt);
      }
      for (const directory of directories) {
        offerDirectory.add(new Option(`Recover ${directory.split(/[\\/]/).at(-1)}`, directory));
      }
      offerDirectory.add(new Option('Create a new share', ''));
      offerDirectory.hidden = !directories.length;
      updateOfferAction();
    } catch (error) { recoveryError(offerDialog, error.message); }
    finally { button.disabled = false; }
  };
  offerSave.onclick = async () => {
    offerSave.disabled = true;
    recoveryError(offerDialog);
    try {
      const directory = offerDirectory.value;
      const share = await local(directory ? '/local/friend-shares/recover' : '/local/friend-shares', {
        method:'POST', body:{
          name:offerDialog.querySelector('[data-offer-name]').value.trim(), path:offerPath.value, directory,
          quotaBytes:Math.round((Number(offerDialog.querySelector('[data-offer-quota]').value) || 0) * 1_000_000_000)
        }
      });
      offerDialog.close();
      offerDialog.querySelectorAll('input').forEach(input => { input.value = ''; });
      await refresh();
      try { await showShareInvite(share); }
      catch (error) { toast(`Share saved. ${error.message}`); }
    } catch (error) { recoveryError(offerDialog, error.message); }
    finally { updateOfferAction(); }
  };

  function recoveryError(dialog, text = '') {
    const status = dialog.querySelector('[data-error]');
    status.textContent = text;
    status.hidden = !text;
  }

  filesDialog.querySelectorAll('[data-close]').forEach(button => { button.onclick = () => filesDialog.close(); });
  filesDialog.querySelectorAll('[data-pick]').forEach(button => {
    button.onclick = async () => {
      try {
        const { path } = await main('/api/pick-folder');
        if (path) filesDialog.querySelector(`#${button.dataset.pick}`).value = path;
      } catch (error) { recoveryError(filesDialog, error.message); }
    };
  });
  const filesKey = filesDialog.querySelector('#friendRecoveryKey');
  filesDialog.addEventListener('close', () => { filesKey.value = ''; });
  filesDialog.querySelector('[data-recover]').onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    recoveryError(filesDialog);
    try {
      await local('/local/friend-backups/recover-files', { method:'POST', body:{
        path:filesDialog.querySelector('#friendRecoverySource').value.trim(),
        destination:filesDialog.querySelector('#friendRecoveryDestination').value.trim(),
        recoveryKey:filesKey.value.trim()
      } });
      filesDialog.close();
      toast('Recovery queued');
      dispatchEvent(new CustomEvent('mochimono:friend-storage-changed'));
    } catch (error) { recoveryError(filesDialog, error.message); }
    finally { button.disabled = false; }
  };

  copySecret.onclick = async () => {
    const value = secretValue.textContent;
    let message;
    try {
      await navigator.clipboard.writeText(value);
      message = 'Copied';
    } catch {
      message = 'Could not copy. Select and copy the text above.';
    }
    if (secretDialog.open && secretValue.textContent === value) copyStatus.textContent = message;
  };
  secretDialog.addEventListener('close', () => {
    if (secretDialog.open) return;
    secretValue.textContent = '';
    savedKey.dataset.savedKey = '';
    copyStatus.textContent = '';
  });
  restoreDialog.querySelector('[data-friend-restore-start]').onclick = async () => {
    if (!restoreId) return;
    const button = restoreDialog.querySelector('[data-friend-restore-start]');
    button.disabled = true;
    try { await action(restoreId, 'restore'); restoreDialog.close(); }
    finally { button.disabled = false; }
  };

  window.mochimonoFriendStorage = {
    refresh,
    openAdd:() => {
      recoveryError(addDialog);
      addDialog.showModal();
    },
    openOffer:() => {
      recoveryError(offerDialog);
      offerDialog.showModal();
    },
    backup:backupAction,
    share:shareAction
  };
  refresh().catch(() => {});
  window.addEventListener('focus', () => { if (!storagePane.hidden) refresh().catch(() => {}); });
}
