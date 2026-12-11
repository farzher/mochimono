import { openConnection } from './client-shell.js';
import { folderUploadProgress } from './folder-status.js';

const storagePane = document.querySelector('#storagePane');
const sourceSection = document.querySelector('.storage-folders-section');
const backupSection = document.querySelector('.storage-backups-section');
const toastNode = document.querySelector('#toast');

if (storagePane && sourceSection && backupSection) {
  const host = location.hostname.includes(':') ? `[${location.hostname}]` : location.hostname;
  const friendOrigin = `http://${host}:8644`;
  let locations = [];
  let rawLocations = [];
  let cloudState;
  let localSettings;
  let cloudStatusFailed = false;
  let nextUsageAt = 0, usageFailedAt = 0, locationsRequested = false, locationError;
  const cloudDetails = new Map();
  let transferJob;
  let backups = [];
  let friendBackups = [];
  let shares = [];
  const inviteCodes = new Map();
  const pendingShareActions = new Set();
  let addedShareId;
  let shareRevision = 0;
  let remembered = [];
  let timer = 0;
  let busy = false;

  backupSection.style.display = 'none';
  document.querySelector('.managed-storage-section')?.remove();

  const style = document.createElement('style');
  style.textContent = `
    .storage-location-dialog.small-dialog{width:min(460px,calc(100vw - 28px))}
    .storage-location-inspect{display:grid;gap:16px}
    .storage-inspect-title{display:flex;align-items:center;gap:12px}
    .storage-inspect-title>div{min-width:0}
    .storage-inspect-title [data-inspect-subtitle]{display:block;margin-top:3px;color:var(--muted);font-size:12px;overflow-wrap:anywhere}
    .storage-location-inspect-icon{width:38px;height:38px;display:grid;place-items:center;border:1px solid var(--line);border-radius:11px;background:var(--accent-soft);color:var(--lilac)}
    .storage-location-inspect-icon svg{display:block;width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
    .storage-location-capacity{display:grid;gap:7px}.storage-location-capacity-head{display:flex;justify-content:space-between;gap:12px;color:#9a918e;font-size:12px}.storage-location-capacity-head strong{color:#d9d0cc;font-size:13px}.storage-location-capacity-track{height:6px;overflow:hidden;border-radius:999px;background:#292529}.storage-location-capacity-track i{display:block;height:100%;border-radius:inherit;background:#dc9690}.storage-location-detail-list{display:grid;margin:0}.storage-location-detail{display:grid;grid-template-columns:90px minmax(0,1fr);gap:12px;padding:9px 0;border-top:1px solid #242124;font-size:13px}.storage-location-detail:first-child{border-top:0}.storage-location-detail dt{color:#817976}.storage-location-detail dd{margin:0;min-width:0;overflow-wrap:anywhere;color:#c9c0bc}.storage-location-actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding-top:14px;border-top:1px solid var(--line)}
    .storage-location-actions button{padding-inline:14px}
    @media(max-width:700px){.storage-location-detail{grid-template-columns:76px minmax(0,1fr)}}
  `;
  document.head.append(style);

  const section = document.createElement('section');
  section.className = 'managed-storage-section';
  section.setAttribute('aria-labelledby', 'backupLocationsTitle');
  section.innerHTML = `<div class="storage-section-heading"><h3 id="backupLocationsTitle">Backup locations</h3></div>
    <div class="managed-storage-grid"><div class="managed-storage-cards" data-storage-list></div>
      ${addCard('backup', 'Add backup drive', 'backup')}${addCard('friend', 'Add Friend Drive', 'friend')}
    </div>
    <section class="managed-storage-shares" aria-labelledby="sharedStorageTitle"><h4 id="sharedStorageTitle">Shared with friends</h4>
      <div class="managed-storage-grid"><div class="managed-storage-cards" data-share-list></div>${addCard('offer', 'Offer space', 'friend')}</div>
    </section>`;
  sourceSection.after(section);
  const list = section.querySelector('[data-storage-list]');
  const shareList = section.querySelector('[data-share-list]');
  const shareDialog = document.createElement('dialog');
  shareDialog.className = 'small-dialog storage-location-dialog shared-storage-dialog';
  shareDialog.setAttribute('aria-labelledby', 'manageShareTitle');
  shareDialog.innerHTML = `<div class="dialog-head"><div class="storage-inspect-title">${icon('friend', true)}<div>
      <h3 id="manageShareTitle" tabindex="-1" autofocus></h3><span data-inspect-subtitle></span>
    </div></div><button type="button" class="icon" data-share-action="close" aria-label="Close">×</button></div>
    <div class="storage-location-inspect">
      <div data-share-usage class="managed-storage-usage"></div>
      <div class="shared-storage-folder"><span data-share-path></span><div class="shared-storage-actions">
        <button type="button" class="secondary" data-share-action="folder">Open folder</button>
        <button type="button" class="secondary" data-share-action="relink">Relink folder…</button>
      </div><p class="backup-note" data-share-transfer hidden>Wait for the transfer to finish before moving the folder.</p></div>
      <form class="shared-storage-settings"><div class="backup-fields">
        <label>Name<input name="shareName" required maxlength="120"></label>
        <label>Limit (GB)<input name="limit" type="number" min="0" step="any" placeholder="No limit"></label>
      </div><button type="submit" class="primary">Save changes</button></form>
      <div class="shared-storage-sharing">
        <div class="shared-storage-invite" hidden><code aria-label="Invite code"></code><button type="button" class="secondary" data-share-action="copy">Copy code</button></div>
        <div class="shared-storage-actions">
          <button type="button" class="secondary" data-share-action="invite"></button>
          <button type="button" class="secondary" data-share-action="revoke">Revoke invite</button>
          <button type="button" class="secondary" data-share-action="pause">Pause sharing</button>
          <button type="button" class="secondary" data-share-action="resume">Resume sharing</button>
        </div>
      </div>
      <p class="backup-error" role="status"></p>
    </div>`;
  document.body.append(shareDialog);
  const shareForm = shareDialog.querySelector('form');
  const shareName = shareForm.elements.shareName;
  const shareLimit = shareForm.elements.limit;
  const shareError = shareDialog.querySelector('[role="status"]');

  const inspectDialog = document.createElement('dialog');
  inspectDialog.className = 'small-dialog storage-location-dialog';
  inspectDialog.setAttribute('aria-labelledby', 'storageLocationTitle');
  inspectDialog.innerHTML = '<div class="dialog-head"><div class="storage-inspect-title"><span data-inspect-icon></span><div><h3 id="storageLocationTitle" data-inspect-title tabindex="-1" autofocus>Storage</h3><span data-inspect-subtitle></span></div></div></div><div data-inspect-body></div>';
  document.body.append(inspectDialog);

  inspectDialog.addEventListener('close', () => {
    [...list.querySelectorAll('[data-location-id]')].find(node => node.dataset.locationId === inspectDialog.dataset.locationId)?.focus({ preventScroll:true });
  });

  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
  const pathKey = value => String(value || '').trim().replace(/[\\/]+$/, '').toLowerCase();
  const pathName = value => String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) || String(value || '');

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
  function duration(seconds) {
    seconds = Math.round(seconds);
    const minutes = Math.floor(seconds / 60);
    if (!minutes) return `${seconds}s`;
    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  }
  function age(value) {
    const time = new Date(value || 0).getTime();
    if (!time) return '';
    const minutes = Math.max(0, Math.floor((Date.now() - time) / 60_000));
    if (minutes < 1) return 'now';
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60); if (hours < 48) return `${hours}h`;
    return `${Math.floor(hours / 24)}d`;
  }
  async function request(origin, path, options = {}) {
    const response = await fetch(`${origin}${path}`, {
      cache:'no-store', ...options,
      headers:{ 'content-type':'application/json', ...(options.headers || {}) },
      body:options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.error || response.statusText), {status:response.status});
    return data;
  }
  const local = (path, options) => request(friendOrigin, path, options);
  const main = (path, options) => request('', path, options);

  function icon(type, inspect = false) {
    const cls = inspect ? 'storage-location-inspect-icon' : 'managed-storage-icon';
    if (type === 'cloud') return `<span class="${cls} mochimono" aria-hidden="true"><span class="mini"></span></span>`;
    const svg = type === 'friend'
      ? '<svg viewBox="0 0 32 32"><circle cx="11" cy="11" r="5"/><circle cx="23" cy="12" r="4"/><path d="M3.5 26c.8-5 3-7.5 7.5-7.5s6.7 2.5 7.5 7.5M21 19.5c4.2-.8 6.7 1.5 7.5 5.5"/></svg>'
      : '<svg viewBox="0 0 32 32"><rect x="5" y="7" width="22" height="18" rx="4"/><path d="M5 17h22m-7 4h3"/><circle cx="10" cy="21" r=".7"/></svg>';
    return `<span class="${cls}" aria-hidden="true">${svg}</span>`;
  }

  function addCard(kind, label, type) {
    return `<button class="managed-storage-add" type="button" data-add-kind="${kind}" aria-haspopup="dialog">
      <span class="managed-storage-add-art" aria-hidden="true">${icon(type)}<span>+</span></span><strong>${label}</strong>
    </button>`;
  }

  function title(location) {
    if (location.type === 'cloud') return 'Mochimono server';
    if (location.type === 'local') return location.name || 'Local cache';
    return location.name || (location.type === 'friend' ? 'Friend drive' : 'Backup');
  }
  function secondary(location) {
    if (location.paused) return 'Paused by friend';
    if (!location.online) return 'Offline';
    if (location.type === 'cloud') {
      try {
        const url=new URL(location.server || '');
        const local=['127.0.0.1','localhost','::1'].includes(url.hostname.toLowerCase());
        return local ? `This PC · ${url.host}` : url.host || 'Connected';
      } catch { return 'Connected'; }
    }
    if (location.type === 'local' || location.type === 'backup') return location.path || 'This device';
    if (location.type === 'friend') return [location.peerName || 'Friend', location.connection === 'relayed' ? 'Relayed' : location.connection === 'direct' ? 'Direct' : ''].filter(Boolean).join(' · ');
    return '';
  }
  function usage(location) {
    const used = Math.max(0, Number(location.mochimonoBytes) || 0);
    const free = Math.max(0, Number(location.freeBytes) || 0);
    const basis = Number(location.quotaBytes) || used + free;
    return { used, free, percent:basis ? Math.min(100, used / basis * 100) : 0 };
  }
  function cardHeading(type, name, caption) {
    return `<span class="managed-storage-head">${icon(type)}<span class="managed-storage-copy"><strong>${esc(name)}</strong>${caption ? `<span class="managed-storage-meta" title="${esc(caption)}">${esc(caption)}</span>` : ''}</span></span>`;
  }
  function cloudWarning() {
    if ((cloudState?.settings || localSettings)?.hasToken === false) return '';
    const server = cloudState?.server;
    const recent = ({status,at}) => status === 401 || status === 403 || Date.now() - at < 60_000;
    const statuses = [server?.status, recent({status:server?.statsStatus,at:usageFailedAt}) ? server?.statsStatus : undefined,
      ...[...cloudDetails.values()].filter(recent).map(detail => detail.status)];
    if (statuses.some(status => status === 401 || status === 403)) return 'Reconnect to Cloud';
    if (statuses.includes(504)) return 'Cloud is slow to respond';
    if (cloudStatusFailed || (server && !server.online) || statuses.some(status => [502,503].includes(status))) return 'Cloud unavailable';
    return '';
  }
  function locationStatus(location) {
    return location.type === 'cloud' && (cloudState?.settings || localSettings)?.hasToken === false ? 'Not connected'
      : location.type === 'cloud' && !cloudState?.server ? 'Checking connection…'
      : location.paused ? 'Paused' : location.online ? 'Online' : 'Offline';
  }
  function card(location) {
    const u = usage(location);
    const id=location.type==='cloud'?'primary':location.protectionId || location.backup?.meta?.id || location.targetId;
    const protection = remembered.find(item => item.id === id);
    const kind = { cloud:'Cloud storage', backup:'Backup drive', friend:'Friend drive', local:'Local cache' }[location.type];
    const caption = [protection?.place, location.online ? secondary(location) : location.path || location.server || location.peerName].filter(Boolean).join(' · ') || kind;
    const keyNeeded = location.target?.keySaved === false || (protection?.encrypted && protection.recoveryReady !== true);
    const cloud = location.type === 'cloud';
    const warning = cloud ? cloudWarning() : '';
    const warnings = [warning, location.damagedOriginals && 'Originals need repair', keyNeeded && 'Save recovery key', protection?.reliability === 'low' && 'Does not count toward goals'].filter(Boolean);
    const hasSpace = (location.online || location.statsStale) && location.freeBytes != null && (cloud || u.free > 0 || Number(location.capacityBytes) > 0);
    const showUsage = cloud ? location.mochimonoBytes != null : hasSpace || u.used > 0;
    const cloudLimit = cloud && location.quotaBytes ? bytes(location.quotaBytes) : '';
    const free = bytes(u.free);
    const status = locationStatus(location);
    const used = `${bytes(u.used)} ${location.estimated ? 'cataloged originals' : 'used'}`;
    const meter = hasSpace && (!cloud || (!location.estimated && location.quotaBytes));
    return `<button class="managed-storage-card" type="button" data-location-id="${esc(location.id)}" data-location-type="${location.type}" aria-haspopup="dialog">
      ${cardHeading(location.type, title(location), caption)}
      ${showUsage ? `<span class="managed-storage-usage"><span><strong>${used}${cloudLimit ? ` · ${cloudLimit} limit` : ''}</strong>${hasSpace ? `<span>${free} ${cloud ? cloudLimit ? 'available' : 'free on server disk' : 'free'}</span>` : ''}</span>
        ${location.statsStale || location.usageStale ? '<small>Last known usage</small>' : ''}${meter ? `<span class="managed-storage-meter" aria-hidden="true"><i style="width:${u.percent}%"></i></span>` : ''}</span>` : location.usagePending ? '<span class="managed-storage-meta">Checking usage…</span>' : ''}
      ${location.type === 'cloud' ? `<span class="managed-upload" data-cloud-transfer hidden>
        <span class="managed-upload-head">
          <strong><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3m-4 4 4-4 4 4"/></svg><span data-transfer-label>Uploading</span></strong>
          <span class="managed-upload-detail" data-transfer-detail></span>
        </span>
        <span class="managed-upload-track" data-transfer-meter aria-hidden="true"><i></i></span>
        <span class="managed-upload-note" data-transfer-note></span>
      </span>` : ''}
      <span class="managed-storage-footer"><span class="managed-storage-status">${!warning || location.online ? `<span class="${location.online ? 'online' : 'offline'}">${status}</span>` : ''}${warnings.map(warning => `<span class="warning">${warning}</span>`).join('')}</span><span class="storage-chevron" aria-hidden="true">›</span></span>
    </button>`;
  }
  function renderCloudTransfer() {
    const node = list.querySelector('[data-cloud-transfer]');
    if (!node) return;
    const progress = transferJob?.status === 'running' ? transferJob.progress : null;
    const transfer = folderUploadProgress(progress, bytes, duration);
    node.hidden = !transfer || (!progress.upload.active && !transfer.moving);
    if (node.hidden) return;
    for (const [field, text] of [['label', transfer.confirming ? 'Confirming' : 'Uploading'],
      ['detail', [transfer.amount, transfer.rate].filter(Boolean).join(' · ')],
      ['note', transfer.warning]]) {
      const element = node.querySelector(`[data-transfer-${field}]`);
      if (element.textContent !== text) element.textContent = text;
    }
    node.toggleAttribute('data-moving', Boolean(transfer.moving));
    node.toggleAttribute('data-indeterminate', transfer.fraction == null);
    const meter = node.querySelector('[data-transfer-meter]');
    if (transfer.fraction != null) meter.style.setProperty('--transfer-progress', `${transfer.fraction * 100}%`);
    else meter.style.removeProperty('--transfer-progress');
  }
  function render() {
    const cards = locations.map(card).join('');
    if (cards !== list.dataset.rendered) {
      const focusedId = list.contains(document.activeElement) && document.activeElement.dataset.locationId;
      list.innerHTML = cards;
      list.dataset.rendered = cards;
      if (focusedId) [...list.querySelectorAll('[data-location-id]')].find(node => node.dataset.locationId === focusedId)?.focus({ preventScroll:true });
    }
    renderCloudTransfer();
    const sharedCards = shares.map(shareCard).join('');
    if (sharedCards !== shareList.dataset.rendered) {
      const focusedId = shareList.contains(document.activeElement) && document.activeElement.dataset.shareId;
      shareList.innerHTML = sharedCards;
      shareList.dataset.rendered = sharedCards;
      if (focusedId) shareCardById(focusedId)?.focus({ preventScroll:true });
    }
    if (shareDialog.open) renderShareDialog();
    if (inspectDialog.open && inspectDialog.dataset.locationId === 'cloud') {
      const rows = inspectDialog.querySelector('.storage-location-detail-list');
      const html = cloudRows(locations[0]);
      if (rows && rows.dataset.rendered !== html) { rows.innerHTML = html; rows.dataset.rendered = html; }
    }
  }
  function shareStatus(share) {
    return [share.paired ? share.peerName || 'Paired' : 'Not paired', share.paused ? 'Paused' : share.invitePending ? 'Invite pending' : ''].filter(Boolean);
  }
  function shareUsage(share) {
    const used = Math.max(0, Number(share.storage?.usedBytes) || 0);
    const limit = Math.max(0, Number(share.quotaBytes) || 0);
    return `<span><strong>${bytes(used)} used</strong><span>${limit ? `${bytes(limit)} limit` : 'No limit'}</span></span>
      ${limit ? `<span class="managed-storage-meter" aria-hidden="true"><i style="width:${Math.min(100, used / limit * 100)}%"></i></span>` : ''}`;
  }
  function shareCard(share) {
    return `<button type="button" class="managed-storage-card shared-storage-card" data-share-id="${esc(share.id)}" data-location-type="friend" aria-haspopup="dialog">
      <span class="managed-storage-head">${icon('friend')}<span class="managed-storage-copy">
        <span class="shared-storage-title"><strong>${esc(share.name || 'Shared space')}</strong>${shareStatus(share).map(label => `<span class="shared-storage-state" title="${esc(label)}">${esc(label)}</span>`).join('')}</span>
        ${share.path ? `<span class="managed-storage-meta" title="${esc(share.path)}">${esc(share.path)}</span>` : ''}
      </span></span>
      <span class="managed-storage-usage">${shareUsage(share)}</span>
    </button>`;
  }
  function shareCardById(id) {
    return shareList.querySelector(`[data-share-id="${CSS.escape(id)}"]`);
  }
  const currentShare = () => shares.find(item => item.id === shareDialog.dataset.shareId);
  const shareButton = action => shareDialog.querySelector(`[data-share-action="${action}"]`);
  function setShareFields(share) {
    shareName.defaultValue = share.name || 'Shared space';
    shareLimit.defaultValue = share.quotaBytes ? share.quotaBytes / 1_000_000_000 : '';
    shareForm.reset();
  }
  function openShare(share) {
    shareDialog.dataset.shareId = share.id;
    setShareFields(share);
    shareError.textContent = '';
    renderShareDialog();
    shareDialog.showModal();
  }
  function renderShareDialog() {
    const share = currentShare();
    if (!share) return;
    const code = !share.paused && share.invitePending ? inviteCodes.get(share.id) : '';
    const working = pendingShareActions.has(share.id);
    shareDialog.querySelector('h3').textContent = share.name || 'Shared space';
    shareDialog.querySelector('[data-inspect-subtitle]').textContent = shareStatus(share).join(' · ');
    shareDialog.querySelector('[data-share-path]').textContent = share.path;
    shareDialog.querySelector('[data-share-usage]').innerHTML = shareUsage(share);
    shareDialog.querySelector('code').textContent = code || '';
    shareDialog.querySelector('.shared-storage-invite').hidden = !code;
    shareButton('invite').textContent = share.invitePending ? 'Replace invite' : share.paired ? 'Re-pair' : 'Create invite';
    shareButton('invite').hidden = shareButton('pause').hidden = share.paused;
    shareButton('revoke').hidden = share.paused || !share.invitePending;
    shareButton('resume').hidden = !share.paused;
    for (const button of shareDialog.querySelectorAll('.shared-storage-sharing button')) button.disabled = working;
    const draining = share.paused && share.transferring;
    shareDialog.querySelector('[data-share-transfer]').hidden = !draining;
    shareButton('relink').disabled = working || draining;
    shareName.readOnly = shareLimit.readOnly = working;
    shareForm.querySelector('[type="submit"]').disabled = working || (shareName.value === shareName.defaultValue && shareLimit.value === shareLimit.defaultValue);
  }
  async function handleShareAction(action, body) {
    const share = currentShare();
    if (!share) return;
    const { id } = share;
    shareError.textContent = '';
    if (action === 'folder') return main('/api/open-folder', { method:'POST', body:{ path:share.path } });
    if (action === 'copy') {
      try {
        await navigator.clipboard.writeText(inviteCodes.get(id));
        toast('Invite code copied');
      } catch { shareError.textContent = 'Could not copy. Select and copy the invite code.'; }
      return;
    }
    if (pendingShareActions.has(id)) return;
    if (action === 'relink' && !share.paused) {
      shareError.textContent = 'Pause sharing before moving the folder in Explorer.';
      return;
    }
    pendingShareActions.add(id);
    renderShareDialog();
    try {
      if (action === 'relink') {
        const { path } = await main('/api/pick-folder');
        if (!path) return;
        body = { path };
      }
      const data = await local(`/local/friend-shares/${encodeURIComponent(id)}/${action}`, { method:'POST', body });
      const current = shares.find(item => item.id === id);
      if (action === 'settings') {
        if (current) Object.assign(current, data);
        if (shareDialog.open && currentShare()?.id === id) setShareFields(data);
        toast('Changes saved');
      } else if (action === 'relink') {
        if (current) {
          current.path = data.path;
          current.storage = { ...current.storage, usedBytes:data.usedBytes };
        }
        toast('Folder relinked');
      } else if (action === 'invite') {
        inviteCodes.set(id, data.code);
        if (current) current.invitePending = true;
      } else {
        if (current) Object.assign(current, { paused:data.paused, transferring:data.transferring });
        if (action !== 'resume') {
          inviteCodes.delete(id);
          if (current) current.invitePending = false;
        }
      }
      shareRevision++;
      schedule();
    } catch (error) {
      if (shareDialog.open && currentShare()?.id === id) shareError.textContent = error.message;
    } finally {
      pendingShareActions.delete(id);
      render();
    }
  }
  function row(label, value) {
    if (value == null || value === '') return '';
    return `<div class="storage-location-detail"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
  }

  function hiddenBackupButton(location, selector) {
    return document.querySelector(`#backups [data-backup-index="${Number(location.backupIndex)}"] ${selector}`);
  }

  function inspectHeading(type, name, subtitle) {
    inspectDialog.querySelector('[data-inspect-icon]').innerHTML = icon(type, true);
    inspectDialog.querySelector('[data-inspect-title]').textContent = name;
    inspectDialog.querySelector('[data-inspect-subtitle]').textContent = subtitle;
  }

  function cloudRows(location) {
    const pending = location.usagePending ? 'Checking…' : 'Unavailable';
    const stale = location.statsStale || location.usageStale;
    return [row('Server', location.server || localSettings?.server), row('Status', locationStatus(location)),
      row('Storage limit', location.quotaBytes ? bytes(location.quotaBytes) : ''),
      row('Usage', location.mochimonoBytes == null ? pending : `${bytes(location.mochimonoBytes)} ${location.estimated ? 'cataloged originals (estimate)' : 'stored media'}${stale ? ' · last known' : ''}`),
      row(location.quotaBytes ? 'Available' : 'Disk free', location.freeBytes == null ? (location.diskPending ? 'Checking…' : 'Unavailable') : `${bytes(location.freeBytes)}${location.statsStale ? ' · last known' : ''}`),
      row('Integrity', location.damagedOriginals ? `${location.damagedOriginals.toLocaleString()} originals missing or corrupt${stale ? ' · last known' : ''}` : ''),
      row('Health check', cloudState?.server?.error), row('Usage request', cloudState?.server?.statsError), row('Location list', locationError)].join('');
  }

  function openLocation(location) {
    const u = usage(location);
    const protectionId = location.type === 'cloud' ? 'primary' : location.type === 'backup' ? location.protectionId || location.backup?.meta?.id : location.type === 'friend' ? location.targetId : '';
    const details = [];
    let actions = '';
    if (location.type === 'cloud') {
      details.push(cloudRows(location));
      actions = '<button class="secondary" data-action="cloud">Connection</button>';
    } else if (location.type === 'local') {
      details.push(row('Path', location.path || ''), row('Contains', 'Thumbnails · local metadata'), row('Status', location.online ? 'Online' : 'Offline'));
    } else if (location.type === 'backup') {
      const backup = location.backup || {};
      details.push(
        row('Path', backup.path || location.path),
        row('Limit', Number(backup.meta?.quotaBytes) ? bytes(backup.meta.quotaBytes) : 'Available space'),
        row('Updated', backup.meta?.lastBackupAt ? age(backup.meta.lastBackupAt) : 'Never'),
        row('Verified', backup.meta?.lastVerifiedAt ? age(backup.meta.lastVerifiedAt) : 'Never')
      );
      const hasFiles = Number(backup.local?.count || 0) > 0;
      if(location.remembered){
        details.push(row('Status','Offline · remembered backup'),row('Last seen',location.lastSeen?age(location.lastSeen):'Unknown'));
        actions='<button class="secondary" data-action="forget-backup">Forget location</button>';
      }else actions = `<button class="primary" data-action="backup-verify" ${hasFiles && location.online ? '' : 'disabled'}>Verify</button><button class="secondary" data-action="backup-restore" ${hasFiles ? '' : 'disabled'}>Restore</button><button class="secondary" data-action="backup-edit">Edit</button>`;
    } else if (location.type === 'friend') {
      const target = location.target || {};
      details.push(row('Friend', target.peerName || location.peerName || 'Friend'), row('Link', location.online ? (location.connection === 'relayed' ? 'Relayed' : 'Direct') : 'Offline'), row('Updated', target.lastBackupAt ? age(target.lastBackupAt) : 'Never'), row('Verified', target.lastVerifiedAt ? age(target.lastVerifiedAt) : 'Never'));
      const hasFiles = Boolean(target.lastBackupAt || Number(target.coverage?.protectedBytes));
      actions = `<button class="primary" data-action="friend-update" ${location.online ? '' : 'disabled'}>Update</button><button class="secondary" data-action="friend-verify" ${hasFiles && location.online ? '' : 'disabled'}>Verify</button><button class="secondary" data-action="friend-restore" ${hasFiles ? '' : 'disabled'}>Restore</button><button class="secondary" data-action="friend-key">Key</button>`;
    }
    inspectDialog.dataset.locationId = location.id;
    const kind = {cloud:'Cloud storage', friend:'Friend Drive', local:'Local cache', backup:'Backup drive'}[location.type];
    inspectHeading(location.type, title(location), location.paused ? `${kind} · Paused by friend` : kind);
    const settings = protectionId ? `<details class="location-settings" data-protection-id="${esc(protectionId)}"><summary>Backup settings</summary><div data-location-settings></div></details>` : '';
    const body = inspectDialog.querySelector('[data-inspect-body]');
    body.innerHTML = `<div class="storage-location-inspect">${location.type !== 'cloud' && (u.used || u.free) ? `<div class="storage-location-capacity"><div class="storage-location-capacity-head"><strong>${u.used ? `${bytes(u.used)} used` : ''}</strong><span>${u.free ? `${bytes(u.free)} free` : ''}</span></div>${u.used && u.free ? `<div class="storage-location-capacity-track"><i style="width:${u.percent}%"></i></div>` : ''}</div>` : ''}<dl class="storage-location-detail-list">${details.join('')}</dl>${actions ? `<div class="storage-location-actions">${actions}</div>` : ''}${settings}</div>`;
    const box = body.querySelector('[data-protection-id]');
    box?.addEventListener('toggle', () => {
      if (box.open && !box.dataset.loaded) void loadLocationSettings(box, location.type);
    });
    if (!inspectDialog.open) inspectDialog.showModal();
  }

  async function loadLocationSettings(box, type) {
    if (box.getAttribute('aria-busy') === 'true') return;
    const protectionId = box.dataset.protectionId;
    const content = box.querySelector('[data-location-settings]');
    const options = { signal:AbortSignal.timeout(10_000) };
    box.setAttribute('aria-busy', 'true');
    content.innerHTML = '<p class="backup-note" role="status">Loading settings…</p>';
    try {
      const data = await main('/api/protection/locations', options);
      if (!box.isConnected || !inspectDialog.open) return;
      const protection = data.locations?.find(item => item.id === protectionId);
      if (!protection) {
        content.innerHTML = '<p class="backup-note">Backup settings unavailable.</p>';
        return;
      }
      const snapshot = type === 'backup' ? await main('/api/compression/storage-snapshot', options) : null;
      if (!box.isConnected || !inspectDialog.open) return;
      renderLocationSettings(box, content, type, protection, snapshot, data.locations);
      box.dataset.loaded = '1';
    } catch {
      content.innerHTML = '<p class="backup-error" role="status">Couldn’t load backup settings. <button class="action-link" type="button">Retry</button></p>';
      content.querySelector('button').onclick = () => void loadLocationSettings(box, type);
    } finally {
      box.removeAttribute('aria-busy');
    }
  }

  function renderLocationSettings(box, content, type, protection, snapshot, allLocations) {
    const protectionId = box.dataset.protectionId;
    const sharedWith = protection.failureDomain ? allLocations.filter(item => item.id !== protectionId && item.failureDomain === protection.failureDomain).map(item => item.name) : [];
    const mode = media => {
      const id=`backup:${protectionId}`;
      if (!snapshot?.policies?.some(item=>item.locationId===id&&item.mediaType===media&&item.representation==='compact')) return 'original';
      return snapshot.retention?.some(item=>item.locationId===id&&item.mediaType===media&&item.allowOriginalRemoval) ? 'compact-only' : 'compact';
    };
    const mediaControls = type === 'backup' ? `<details><summary>Smaller media copies</summary><p class="backup-note">Extra smaller copies do not satisfy Original backup goals. Restore currently restores Originals.</p><div class="backup-fields">${['image','video'].map(media=>`<label>${media==='image'?'Images':'Videos'}<select data-location-media="${media}"><option value="original">Originals</option><option value="compact">Originals + smaller copies</option>${mode(media)==='compact-only'?'<option value="compact-only" disabled>Smaller only · Original missing</option>':''}</select></label>`).join('')}</div></details>` : '';
    const keyWarning = protection?.encrypted && protection.recoveryReady!==true ? '<p class="backup-error">Save the recovery key outside this PC before this location can count toward backup.</p>' : '';
    content.innerHTML = `${keyWarning}<div class="backup-fields"><label>Backup site (optional)<input data-location-place list="backupPlaceNames" placeholder="e.g. Home" maxlength="120" value="${esc(protection.place || '')}"></label><label>Protection<select data-location-reliance><option value="normal">Counts toward backup</option><option value="low">Do not rely on</option></select></label></div><p class="backup-note">For off-site backup, use the same site name for devices and drives kept together. ${sharedWith.length ? `Same physical disk as ${esc(sharedWith.join(', '))}; not an independent extra copy.` : !protection.failureDomain ? 'Disk identity unknown; no additional independent copies are assumed at the same place.' : ''}</p>${mediaControls}<button class="secondary" data-action="save-protection">Save backup settings</button><p class="backup-error" data-location-error role="status"></p>`;
    content.querySelector('[data-location-reliance]').value = protection.reliability === 'low' ? 'low' : 'normal';
    for (const select of content.querySelectorAll('[data-location-media]')) select.value = mode(select.dataset.locationMedia);
  }

  async function addBackup(button) {
    button.disabled = true;
    try {
      const picked = await main('/api/pick-folder');
      const path = String(picked.path || '').trim();
      if (!path) return;
      const input = document.querySelector('#backupLocation');
      if (input) input.value = path;
      document.querySelector('#addBackup')?.click();
    } catch (error) { toast(error.message); }
    finally { button.disabled = false; }
  }

  async function handleAction(action) {
    const current = locations.find(item => item.id === inspectDialog.dataset.locationId);
    if(action==='forget-backup'&&current?.remembered){
      const id=current.protectionId;
      const impact=await main(`/api/protection/locations/${encodeURIComponent(id)}/impact`);
      if(!confirm(`Forget ${current.name}? ${Number(impact.newlyUnderProtected || 0).toLocaleString()} files will fall below their Original goal. Files on the physical drive are not erased.`))return;
      await request('','/api/client/protection/backup/forget',{method:'POST',body:{id}});
      inspectDialog.close();await refresh();window.dispatchEvent(new CustomEvent('mochimono:protection-changed'));
      return;
    }
    if (action === 'save-protection') {
      const box=inspectDialog.querySelector('[data-protection-id]');
      const id=box?.dataset.protectionId;
      if(!id)return;
      const error=box.querySelector('[data-location-error]');
      const button=box.querySelector('[data-action="save-protection"]');
      button.disabled=true;error.textContent='';
      try {
        const reliability=box.querySelector('[data-location-reliance]').value;
        if(reliability==='low'){
          const impact=await main(`/api/protection/locations/${encodeURIComponent(id)}/impact`);
          if(impact.newlyUnderProtected&&!confirm(`${Number(impact.newlyUnderProtected).toLocaleString()} files will no longer meet their Original backup goal. Stop relying on this location? No copies are deleted.`))return;
        }
        await request('','/api/client/protection/location',{method:'POST',body:{id,place:box.querySelector('[data-location-place]').value,reliability}});
        for(const select of box.querySelectorAll('[data-location-media]')){
          if(select.value==='compact-only')continue;
          const locationId=`backup:${id}`,mediaType=select.dataset.locationMedia;
          // Disable destructive retention before changing representation preference.
          await main('/api/compression/retention',{method:'POST',body:{locationId,mediaType,allowOriginalRemoval:false}});
          await main('/api/compression/storage-policy',{method:'POST',body:{locationId,mediaType,representation:select.value}});
        }
        window.dispatchEvent(new CustomEvent('mochimono:protection-changed'));
        toast('Backup settings saved');
      }catch(failure){error.textContent=failure.message;}
      finally{button.disabled=false;}
      return;
    }
    if (action === 'cloud') {
      const button = inspectDialog.querySelector('[data-action="cloud"]');
      button.disabled = true;
      try {
        const state = cloudState?.settings ? cloudState : localSettings ? { settings:localSettings }
          : await main('/api/state?local=1', { signal:AbortSignal.timeout(5000) });
        if (!inspectDialog.open) return;
        inspectDialog.close();
        openConnection(state);
      } finally { button.disabled = false; }
      return;
    }
    if (action?.startsWith('backup-') && current) {
      const selector = action === 'backup-verify' ? '[data-verify]' : action === 'backup-restore' ? '[data-restore]' : '[data-configure]';
      const button = hiddenBackupButton(current, selector);
      if (!button) return toast('Still loading');
      inspectDialog.close();
      button.click();
      return;
    }
    if (action?.startsWith('friend-') && current) {
      const api = window.mochimonoFriendStorage;
      const id = current.targetId || String(current.id || '').replace(/^friend:/, '');
      if (!api?.backup) return toast('Still loading');
      inspectDialog.close();
      if (!await api.backup(id, action.slice(7))) toast('Still loading');
      return;
    }
  }

  function cloudLocation(state) {
    const stats = state?.server?.stats;
    const location = { id:'cloud', type:'cloud', name:'Cloud', online:Boolean(!cloudStatusFailed && state?.server?.online),
      statsStale:Boolean(stats && (cloudStatusFailed || state.server.statsStale)), server:state?.settings?.server || localSettings?.server || '' };
    return stats ? { ...location, capacityBytes:stats.capacityBytes, freeBytes:stats.freeBytes,
      quotaBytes:stats.quotaBytes, mochimonoBytes:stats.storedMediaBytes ?? stats.bytes, estimated:stats.storedMediaBytes == null,
      damagedOriginals:stats.damagedOriginals, usagePending:location.online && stats.catalogPending,
      diskPending:location.online && stats.diskPending, usageStale:stats.usageStale } : location;
  }

  function mergeLocations(raw, state) {
    const output = [cloudLocation(state)];
    for (let index = 0; index < backups.length; index++) {
      const backup = backups[index];
      const rawBackup = raw.find(item => item.type === 'backup' && pathKey(item.path) === pathKey(backup.path));
      const usedBytes = Number(backup.local?.bytes) || 0;
      const quotaBytes = Math.max(0, Number(backup.meta?.quotaBytes) || 0);
      const diskFreeBytes = Number(rawBackup?.freeBytes) || Number(backup.freeBytes) || 0;
      output.push({
        ...(rawBackup || {}),
        id:`backup:${index}:${pathKey(backup.path)}`,
        type:'backup',
        name:backup.meta?.name || pathName(backup.path) || 'Backup',
        path:backup.path,
        online:rawBackup ? rawBackup.online : Number(backup.totalBytes) > 0,
        capacityBytes:quotaBytes || Number(rawBackup?.capacityBytes) || Number(backup.totalBytes) || 0,
        freeBytes:quotaBytes ? Math.min(diskFreeBytes, Math.max(0, quotaBytes - usedBytes)) : diskFreeBytes,
        mochimonoBytes:usedBytes,
        quotaBytes,
        backupIndex:index,
        backup
      });
    }
    for (const rawFriend of raw.filter(item => item.type === 'friend')) {
      const targetId = String(rawFriend.id || '').replace(/^friend:/, '');
      const target = friendBackups.find(item => String(item.id) === targetId);
      output.push({ ...rawFriend, targetId, target, peerName:target?.peerName || '', name:target?.name || rawFriend.name || 'Friend drive' });
    }
    return output.sort((a, b) => ({ cloud:0, backup:1, friend:2 }[a.type] ?? 9) - ({ cloud:0, backup:1, friend:2 }[b.type] ?? 9) || title(a).localeCompare(title(b)));
  }

  function renderLocations() {
    locations = mergeLocations(rawLocations, cloudState);
    const attached = new Set(backups.map(backup => backup.meta?.id));
    for (const location of remembered.filter(item => item.kind === 'backup' && !attached.has(item.id))) {
      locations.push({ id:`remembered:${location.id}`, protectionId:location.id, type:'backup', name:location.name, online:false, remembered:true, lastSeen:location.lastSeen });
    }
    render();
  }

  async function refresh() {
    clearTimeout(timer);
    timer = 0;
    if (busy) return;
    if (storagePane.hidden || document.hidden) return;
    busy = true;
    const revision = shareRevision;
    const options = { signal:AbortSignal.timeout(25_000) };
    const update = (pending, apply) => pending.then(data => {
      apply(data);
      renderLocations();
    });
    try {
      await Promise.allSettled([
        (async () => {
          const health = await main('/api/state?health=1', options).catch(() => null);
          cloudStatusFailed = !health;
          if (health) {
            const previous = cloudState?.settings?.server === health.settings.server && health.settings.hasToken &&
              ![401,403].includes(health.server.status) ? cloudState.server : null;
            if (!previous?.online && health.server.online) nextUsageAt = 0;
            cloudState = { ...health, server:{ ...health.server, stats:previous?.stats,
              statsError:previous?.statsError, statsStatus:previous?.statsStatus,
              statsStale:Boolean(previous?.stats && (!health.server.online || previous.statsStale)) } };
          }
          renderLocations();
          if (!health?.server.online) return;
          const checked = cloudState;
          await Promise.all([
            (async () => {
              if (Date.now() < nextUsageAt) return;
              const state = await main('/api/state?usage=1', {signal:AbortSignal.timeout(25_000)}).catch(error => ({server:{statsStatus:error.status,statsError:error.message}}));
              if (cloudState !== checked) return;
              usageFailedAt = state.server.statsError ? Date.now() : 0;
              // Poll the inexpensive snapshot, not a new scan. Back off on a failed request.
              nextUsageAt = Date.now() + (!usageFailedAt && state.server.stats?.usagePending ? 10_000 : 60_000);
              if (usageFailedAt) Object.assign(checked.server, {statsStale:Boolean(checked.server.stats), ...state.server});
              else cloudState = state;
              renderLocations();
            })(),
            (async () => {
              if (locationsRequested) return;
              locationsRequested = true;
              try {
                const data = await main('/api/protection/locations', {signal:AbortSignal.timeout(25_000)});
                if (health.settings.server !== cloudState?.settings.server) return;
                remembered = data.locations || [];
                window.dispatchEvent(new CustomEvent('mochimono:protection-locations', {detail:remembered}));
                locationError = undefined;
                cloudDetails.delete('locations');
              } catch (error) {
                locationError = error.message;
                cloudDetails.set('locations',{status:error.status || (error.name === 'TimeoutError' ? 504 : 503),at:Date.now()});
              }
              renderLocations();
            })()
          ]);
        })(),
        update(main('/api/backups', options), data => { backups = data.backups || []; }),
        update(local('/local/storage-locations', options), data => { rawLocations = data.locations || []; }),
        update(local('/local/friend-backups', options), data => { friendBackups = data.backups || []; }),
        update(local('/local/friend-shares', options), data => {
          if (revision !== shareRevision) return;
          const next = data.shares || [];
          for (const share of shares) {
            if (share.invitePending && !next.some(item => item.id === share.id && item.invitePending)) inviteCodes.delete(share.id);
          }
          shares = next;
        }).then(() => {
          const added = addedShareId && shares.find(item => item.id === addedShareId);
          if (!added) return;
          addedShareId = undefined;
          if (!document.querySelector('dialog[open]')) openShare(added);
        })
      ]);
      window.dispatchEvent(new CustomEvent('mochimono:storage-map-locations', { detail:locations }));
    } finally {
      busy = false;
      const active = shares.some(share => share.paused && share.transferring);
      schedule(revision !== shareRevision ? 0 : active ? 2000 : 10000);
    }
  }
  function schedule(delay = 0) {
    clearTimeout(timer);
    timer = setTimeout(() => refresh().catch(() => {}), Math.max(0, delay));
  }

  section.addEventListener('click', event => {
    const add = event.target.closest('[data-add-kind]');
    if (add?.dataset.addKind === 'backup') return void addBackup(add);
    if (add?.dataset.addKind === 'friend') return window.mochimonoFriendStorage?.openAdd?.();
    if (add?.dataset.addKind === 'offer') return window.mochimonoFriendStorage?.openOffer?.();
    const node = event.target.closest('[data-location-id]');
    const item = node && locations.find(location => location.id === node.dataset.locationId);
    if (item) return openLocation(item);
    const shared = event.target.closest('[data-share-id]');
    const share = shared && shares.find(item => item.id === shared.dataset.shareId);
    if (share) openShare(share);
  });
  shareDialog.addEventListener('click', event => {
    const action = event.target.closest('[data-share-action]')?.dataset.shareAction;
    if (action === 'close') shareDialog.close();
    else if (action) handleShareAction(action).catch(error => toast(error.message));
  });
  shareDialog.addEventListener('close', () => {
    if (!shareDialog.open) shareCardById(shareDialog.dataset.shareId)?.focus({ preventScroll:true });
  });
  shareForm.oninput = renderShareDialog;
  shareForm.onsubmit = event => {
    event.preventDefault();
    const quotaBytes = Math.round(Number(shareLimit.value) * 1_000_000_000);
    if (Number(shareLimit.value) > 0 && !quotaBytes) {
      shareError.textContent = 'Enter a limit of at least 1 byte';
      return;
    }
    void handleShareAction('settings', { name:shareName.value.trim(), quotaBytes });
  };
  inspectDialog.addEventListener('click', event => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action) handleAction(action).catch(error => toast(error.message));
  });

  window.addEventListener('mochimono:activity-model', event => {
    const settings = event.detail?.state?.settings;
    const connectionChanged = settings && (settings.server !== localSettings?.server || settings.hasToken !== localSettings?.hasToken);
    if (settings) localSettings = settings;
    transferJob = event.detail?.state?.job;
    if (storagePane.hidden) return;
    if (connectionChanged && (settings.server !== cloudState?.settings?.server || settings.hasToken !== cloudState?.settings?.hasToken)) {
      cloudState = null;
      cloudStatusFailed = false;
      cloudDetails.clear();
      remembered = [];
      window.dispatchEvent(new CustomEvent('mochimono:protection-locations', {detail:remembered}));
      locationError = undefined;
      locationsRequested = false;
      nextUsageAt = 0;
      renderLocations();
      schedule(0);
    } else renderCloudTransfer();
  });
  window.addEventListener('mochimono:cloud-detail-status', ({detail:{source,status}}) => {
    if (status) cloudDetails.set(source,{status,at:Date.now()});
    else cloudDetails.delete(source);
    if (!storagePane.hidden) renderLocations();
  });
  new MutationObserver(() => {
    if (!storagePane.hidden) {
      nextUsageAt = 0;
      locationsRequested = false;
      schedule(0);
    }
  }).observe(storagePane, { attributes:true, attributeFilter:['hidden'] });
  window.addEventListener('mochimono:friend-storage-changed', () => { if (!storagePane.hidden) schedule(100); });
  window.addEventListener('mochimono:friend-share-added', event => {
    const { id, code } = event.detail;
    addedShareId = id;
    if (code) inviteCodes.set(id, code);
    shareRevision++;
    if (!storagePane.hidden) schedule();
  });
  window.addEventListener('mochimono:storage-changed', () => { locationsRequested = false; if (!storagePane.hidden) schedule(0); });
  window.addEventListener('mochimono:protection-changed', () => { if (!storagePane.hidden) schedule(0); });
  window.addEventListener('focus', () => { if (!storagePane.hidden) schedule(0); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !storagePane.hidden) schedule(0); });
  renderLocations();
  if (!storagePane.hidden) schedule(40);
}
