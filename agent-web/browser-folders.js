import './storage-source-controls.js';
import { browserFolderProgress, setFolderActivity } from './folder-status.js';

const folders = document.querySelector('#folders');
const frame = document.querySelector('#filesFrame');

if (folders) {
  const DB_NAME = 'mochimono-browser-folders';
  const DB_VERSION = 1;
  const SOURCES = 'sources';
  const FILES = 'files';
  let refreshTimer = 0;
  let enriching = false;
  let renderedKey = '';
  let apiPromise = null;
  let writingRows = false;
  let lastSources = [];
  const detailCache = new Map();
  const liveSyncs = new Map();

  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[char]));
  const normalize = source => source ? { ...source, scope:source.scope === 'all' ? 'all' : 'media', cloud:source.cloud === true } : source;

  function bytes(number) {
    const units=['B','KB','MB','GB','TB'];
    let value=Math.max(0,Number(number)||0),unit=0;
    while(value>=1000&&unit<units.length-1){value/=1000;unit++;}
    return `${value<10&&unit?value.toFixed(1):Math.round(value)} ${units[unit]}`;
  }

  function openDb() {
    return new Promise((resolve,reject)=>{
      const request=indexedDB.open(DB_NAME,DB_VERSION);
      request.onupgradeneeded=()=>{
        const db=request.result;
        if(!db.objectStoreNames.contains(SOURCES))db.createObjectStore(SOURCES,{keyPath:'id'});
        if(!db.objectStoreNames.contains(FILES))db.createObjectStore(FILES,{keyPath:'key'});
      };
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(request.error);
    });
  }

  function getAll(store) {
    return new Promise((resolve,reject)=>{
      const request=store.getAll();
      request.onsuccess=()=>resolve(request.result||[]);
      request.onerror=()=>reject(request.error);
    });
  }

  async function readSources() {
    const db=await openDb();
    try{return (await getAll(db.transaction(SOURCES,'readonly').objectStore(SOURCES))).map(normalize);}
    finally{db.close();}
  }

  async function permission(handle) {
    if(!handle)return 'denied';
    if(!handle.queryPermission)return 'granted';
    return handle.queryPermission({mode:'read'}).catch(()=> 'prompt');
  }

  async function readDetails(sources) {
    const db=await openDb();
    let rows=[];
    try{rows=await getAll(db.transaction(FILES,'readonly').objectStore(FILES));}
    finally{db.close();}
    const groups=new Map(sources.map(source=>[String(source.id),[]]));
    for(const row of rows){
      const key=String(row?.key||''),split=key.indexOf('\u0000');
      if(split>0)groups.get(key.slice(0,split))?.push(row);
    }
    return Promise.all(sources.map(async source=>{
      const manifest=groups.get(String(source.id))||[];
      const previews = [...new Map(manifest.filter(row => /^[a-f0-9]{64}$/.test(row.hash) && /^(image|video)\//.test(row.mime || ''))
        .map(row => [row.hash, row])).values()]
        .sort((a,b) => Number(a.mime.startsWith('video/')) - Number(b.mime.startsWith('video/')) || Number(b.lastModified || 0) - Number(a.lastModified || 0)).slice(0,5);
      return {...source,permission:await permission(source.handle),files:manifest.length,bytes:manifest.reduce((sum,row)=>sum+(Number(row.size)||0),0),previews};
    }));
  }

  function card(source) {
    const detail=detailCache.get(String(source.id))||source;
    const hasStats=Number.isFinite(detail.files);
    const meta=hasStats&&(source.lastSynced||detail.files)?`${Number(detail.files||0).toLocaleString()} ${detail.files===1?'file':'files'} · ${bytes(detail.bytes)}`:'';
    const previews=(detail.previews || []).map(({hash,mime}) => `<span class="storage-folder-sample${mime.startsWith('video/')?' video':''}" data-preview-hash="${esc(hash)}"><img src="/api/thumbs/${encodeURIComponent(hash)}" alt="" decoding="async" onload="this.parentElement.classList.add('thumb-ready')"></span>`).join('');
    const ignored=source.ignored?.length || 0;
    const permissionState=detail.permission||'';
    const health=permissionState&&permissionState!=='granted'?'warn':source.lastError?'bad':permissionState==='granted'?'ok':'';
    const live=liveSyncs.get(String(source.id));
    const busy=live?.state==='running';
    const queued=live?.state==='queued';
    return `<article class="storage-item folder-item browser-folder-item${busy?' source-busy':''}${queued?' source-queued':''}" data-browser-folder="${esc(source.id)}" data-browser-path="${esc(source.rootPath||source.name)}" data-folder-import-id="${Number(source.importId)||0}" data-source-cloud="${source.cloud?'1':'0'}" data-protection-level="${esc(source.protectionLevel)}" data-source-scope="${esc(source.scope)}" data-source-health="${health}" data-source-error="${esc(source.lastError)}" data-preview-error="${esc(source.previewError)}" data-source-checked="${source.cloud ? source.lastCloudChecked && !source.cloudDirty ? '1' : '0' : source.lastSynced ? '1' : '0'}" data-source-synced="${esc(source.lastSynced)}" data-source-confirmed="${esc(source.lastCloudChecked)}" data-source-files="${hasStats ? detail.files : ''}" data-source-bytes="${hasStats ? Number(detail.bytes)||0 : ''}" data-ignored-paths="${esc(JSON.stringify(source.ignored || []))}">
      <a class="storage-folder-samples storage-source-link" href="#" tabindex="-1" aria-label="View ${esc(source.name)} in Library">${previews}</a>
      <div class="storage-copy">
        <a class="source-path storage-source-link" href="#"><span class="source-path-parent">Browser /</span><span class="source-path-name" dir="auto">${esc(source.name)}</span></a>
        <div class="source-meta"><span class="source-stats">${esc(meta)}</span><span class="source-scope">${source.scope === 'all' ? 'All files' : 'Media'}</span>${ignored ? `<button type="button" class="source-ignored" data-edit-ignored aria-haspopup="dialog" title="Edit ignored paths">${ignored.toLocaleString()} ignored</button>` : ''}</div>
      </div>
      <div class="source-controls">
        <div><div class="source-status-line"><span class="item-state" data-folder-status>Checking…</span><span class="source-coverage" data-folder-coverage hidden></span></div><div class="progress-bar" data-folder-progress aria-hidden="true" hidden><i></i></div></div>
        <button type="button" class="action-link source-manage" data-source-settings aria-haspopup="dialog" aria-label="Manage ${esc(source.name)}">Manage</button>
      </div>
    </article>`;
  }

  function sourceKey(source) {
    const detail=detailCache.get(String(source.id));
    return [source.id,source.name,source.rootPath,source.importId,source.scope,source.protectionLevel,Boolean(source.cloud),source.lastError||'',source.previewError||'',source.lastSynced||'',source.lastCloudChecked||'',source.cloudDirty,source.ignored?.length||0,detail?.permission||'',detail?.files??null,detail?.bytes??null,detail?.previews?.map(file=>file.hash),liveSyncs.has(String(source.id))];
  }

  function render(sources) {
    lastSources=sources;
    const key=JSON.stringify(sources.map(sourceKey));
    if(key===renderedKey&&(!sources.length||folders.querySelector(':scope > [data-browser-folder]')))return;
    renderedKey=key;
    writingRows=true;
    for(const row of folders.querySelectorAll(':scope > [data-browser-folder]'))row.remove();
    if(sources.length){
      document.querySelector('#showFolderAdd').insertAdjacentHTML('beforebegin', sources.map(card).join(''));
    }
    for (const [id, detail] of liveSyncs) updateLiveRow(id, detail);
    requestAnimationFrame(()=>{writingRows=false;});
    window.mochimonoSourceControls?.refresh?.();
  }

  async function ensureApi() {
    if(window.mochimonoBrowserFolders)return window.mochimonoBrowserFolders;
    apiPromise ||= import('/files/browser-folder-sync.js').then(()=>{
      if(!window.mochimonoBrowserFolders)throw new Error('Browser folders unavailable');
      exposeToFrame();
      return window.mochimonoBrowserFolders;
    });
    return apiPromise;
  }

  function exposeToFrame() {
    const child=frame?.contentWindow;
    if(!child||!window.mochimonoBrowserFolders)return;
    try{child.mochimonoBrowserFolders=window.mochimonoBrowserFolders;}catch{}
  }

  function relay(name,detail) {
    exposeToFrame();
    try{frame?.contentWindow?.dispatchEvent(new CustomEvent(name,{detail}));}catch{}
  }

  async function refresh(enrich=true) {
    clearTimeout(refreshTimer);refreshTimer=0;
    let sources=[];
    try{sources=await readSources();}catch{return;}
    render(sources);
    if(sources.length)ensureApi().catch(()=>{});
    if(!enrich||enriching||!sources.length)return;
    enriching=true;
    try{
      const details=await readDetails(sources);
      for(const detail of details)detailCache.set(String(detail.id),detail);
      render(sources);
    }catch{}finally{enriching=false;}
  }

  function schedule(delay=0,enrich=true) {
    clearTimeout(refreshTimer);refreshTimer=setTimeout(()=>refresh(enrich),Math.max(0,delay));
  }

  async function setCloud(id,enabled,level) {
    const api=await ensureApi();await api.setCloud(id,enabled,level);schedule(0,false);
  }
  async function setScope(id,scope) {
    const api=await ensureApi();await api.setScope(id,scope);schedule(0,false);api.sync(id,{userGesture:true}).catch(()=>{});
  }
  async function sync(id) { return (await ensureApi()).sync(id,{userGesture:true,forceUpload:true}); }

  function updateLiveRow(id,detail) {
    const row=folders.querySelector(`[data-browser-folder="${CSS.escape(String(id))}"]`);
    if(!row)return;
    const running=detail.state==='running';
    const queued=detail.state==='queued';
    row.classList.toggle('source-busy',running);
    row.classList.toggle('source-queued',queued);
    const activity = running || queued ? { ...browserFolderProgress(detail), waiting:queued } : null;
    if (!setFolderActivity(row, activity)) window.mochimonoSourceControls?.refresh?.(row);
  }

  function onSync(event) {
    const detail=event.detail||{},id=String(detail.id||'');if(!id)return;
    const wasBusy=liveSyncs.has(id);
    if(detail.state==='running'||detail.state==='queued'){
      liveSyncs.set(id,detail);
      relay('mochimono:browser-folder-sync',detail);
      if(!wasBusy){renderedKey='';render(lastSources);}
      else updateLiveRow(id,detail);
      return;
    }
    liveSyncs.delete(id);
    relay('mochimono:browser-folder-sync',detail);
    updateLiveRow(id,detail);
    if(wasBusy){renderedKey='';render(lastSources);}
    schedule(40,true);
  }
  function onThumbnail(event){relay('mochimono:browser-thumbnail-ready',event.detail||{});schedule(300,true);}
  function onChanged(event){relay('mochimono:browser-folders-changed',event.detail||{});schedule(0,true);}
  function onReady(event){exposeToFrame();relay('mochimono:browser-folders-ready',event.detail||{});}

  window.addEventListener('mochimono:browser-folder-sync',onSync);
  window.addEventListener('mochimono:browser-thumbnail-ready',onThumbnail);
  window.addEventListener('mochimono:browser-folders-changed',onChanged);
  window.addEventListener('mochimono:browser-folders-ready',onReady);

  new MutationObserver(records=>{
    if(writingRows||!lastSources.length)return;
    if(records.some(record=>record.addedNodes.length||record.removedNodes.length)&&!folders.querySelector(':scope > [data-browser-folder]')){renderedKey='';render(lastSources);}
  }).observe(folders,{childList:true});

  frame?.addEventListener('load',()=>{exposeToFrame();});
  async function remove(id) {
    await (await ensureApi()).remove(id);
    detailCache.delete(id);
    schedule(0,true);
  }
  window.mochimonoBrowserFolderShell={setCloud,setScope,sync,remove,refresh:()=>schedule(0,true),activate:ensureApi};
  schedule(0,true);
}
