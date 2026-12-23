import { active as wanted, setActive, recentInteraction, waitForQuiet } from './experimental-performance-guard.js';
import { ExperimentalWebGLMapRenderer } from './experimental-webgl-map.js';

const files=document.querySelector('#files'),sort=document.querySelector('#sort'),mediaSize=document.querySelector('#mediaSize');
const MODE_KEY='mochimono-experimental-view-mode',WORKER_REV='20260912-9',THUMB_VERSION=3,MAX_MAP_ZOOM=128;
const MODES={
  mosaic:{label:'Mosaic',description:'True 2D neighbor optimization with visual families locked together'},
  'color-map':{label:'Color Map',description:'Adaptive hue × lightness with multimodal families kept local'},
  'family-quilt':{label:'Family Quilt',description:'Verified perceptual families as contiguous visual blocks'},
  atlas:{label:'AI Atlas',description:'2D DINO + SigLIP neighborhood map'},
  'semantic-rooms':{label:'Semantic Rooms',description:'Named SigLIP concepts as spatial rooms'},
  'time-appearance':{label:'Time × Appearance',description:'Chronology horizontally, visual character vertically'}
};
let mode=MODES[localStorage.getItem(MODE_KEY)]?localStorage.getItem(MODE_KEY):'mosaic';
let sourceModel=null,worker=null,runTimer=0,result=null,media=[],cell=96,gridColumns=8;
let mapZoom=1,mapPanX=0,mapPanY=0,drag=null,renderFrame=0,mapRenderer=null;
let installedMode='',viewportWidth=0,viewportHeight=0,viewportLeft=0,viewportTop=0,mapPlaneFrame=0,hoverFrame=0,hoverClientX=0,hoverClientY=0,mapHasLabels=false;
const mounted=new Map(),cache=new Map();

const option=document.createElement('option');option.value='experimental';option.textContent='Experimental';option.title='Experimental media layouts';
if(sort&&!sort.querySelector('option[value="experimental"]')){const ai=sort.querySelector('option[value="ai-global"]');ai?ai.after(option):sort.append(option)}
const style=document.createElement('style');style.textContent=`
html.experimental-view-active,html.experimental-view-active body{overflow:hidden!important}
html.experimental-view-active .shell{visibility:visible!important}
html.experimental-view-active .shell>#app{visibility:hidden!important}
html.experimental-view-active .topbar{position:relative!important;z-index:40!important}
.experimental-view-bar,.experimental-view-surface{position:fixed;box-sizing:border-box}
.experimental-view-bar{z-index:50;padding:8px 10px;display:flex;align-items:center;gap:8px;border:1px solid rgba(255,255,255,.07);border-radius:10px;background:#171518;color:#d8cfcb}
.experimental-view-bar[hidden],.experimental-view-surface[hidden]{display:none!important}.experimental-view-bar strong{font-size:11px;white-space:nowrap}.experimental-view-modes{display:flex;gap:3px;flex-wrap:wrap}.experimental-view-modes button{height:25px;padding:0 8px;border:0;border-radius:7px;background:transparent;color:#8e8582;font-size:10px;font-weight:650}.experimental-view-modes button:hover{background:#252126;color:#ddd5d1}.experimental-view-modes button.active{background:#eee8e4;color:#171416}.experimental-view-status{min-width:0;flex:1;color:#8e8582;font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.experimental-view-close{width:30px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:#a09794;display:grid;place-items:center;line-height:1;box-sizing:border-box;flex:0 0 auto;font-size:18px}.experimental-view-close:hover{background:#29252a;color:#fff}
.experimental-view-surface{inset:0;z-index:10;overflow:hidden;background:#0e0d0f;contain:layout paint style}.experimental-view-viewport{position:absolute;inset:0;overflow:hidden;touch-action:none;outline:0;background:#0e0d0f;cursor:grab}.experimental-view-viewport.dragging{cursor:grabbing}.experimental-view-viewport.over-media:not(.dragging){cursor:pointer}.experimental-view-viewport.grid-mode{overflow:auto;touch-action:auto;cursor:default}.experimental-view-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;z-index:1;background:#0e0d0f}.experimental-view-canvas[hidden]{display:none}.experimental-view-plane{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform;contain:layout paint style;z-index:2}.experimental-view-viewport:not(.grid-mode) .experimental-view-plane{pointer-events:none}.experimental-view-rooms,.experimental-view-cards{position:absolute;inset:0}.experimental-view-room{position:absolute;border:1px solid rgba(255,255,255,.11);border-radius:8px;background:rgba(255,255,255,.018);pointer-events:none;box-sizing:border-box}.experimental-view-room>span{position:sticky;left:6px;top:5px;display:inline-block;margin:5px;padding:3px 6px;border-radius:6px;background:rgba(14,13,15,.78);backdrop-filter:blur(5px);font-size:10px;font-weight:700;color:#ddd4d0}.experimental-view-marker{position:absolute;z-index:4;padding:2px 5px;border-radius:5px;background:rgba(14,13,15,.75);font-size:9px;font-weight:700;color:#d4cbc7;pointer-events:none;white-space:nowrap}.experimental-card{position:absolute;padding:0;border:0;border-radius:3px;overflow:hidden;background:#171518;box-shadow:0 0 0 1px rgba(255,255,255,.035);cursor:pointer;contain:strict}.experimental-card img{display:block;width:100%;height:100%;object-fit:cover;background:#151316;pointer-events:none}.experimental-view-loading{position:absolute;inset:0;display:grid;place-items:center;color:#8e8582;font-size:12px;pointer-events:none;z-index:8}.experimental-view-loading[hidden]{display:none}html.experimental-view-active #dateRail,html.experimental-view-active .ai-global-rail{display:none!important}
.experimental-view-loading:not([hidden])::before{
  content:"";
  width:26px;
  height:26px;
  box-sizing:border-box;
  border:3px solid rgba(216,207,203,.16);
  border-top-color:#e6ddd8;
  border-right-color:rgba(230,221,216,.55);
  border-radius:50%;
  animation:experimental-loading-spin .65s linear infinite
}
@keyframes experimental-loading-spin{to{transform:rotate(360deg)}}
@media(max-width:700px){.experimental-view-bar{padding:6px}}`;document.head.append(style);
const bar=document.createElement('div');bar.className='experimental-view-bar';bar.hidden=true;bar.innerHTML=`<strong>Experiments</strong><div class="experimental-view-modes">${Object.entries(MODES).map(([key,value])=>`<button type="button" data-experimental-mode="${key}" title="${value.description}">${value.label}</button>`).join('')}</div><span class="experimental-view-status"></span><button class="experimental-view-close" type="button" title="Return to newest">×</button>`;
const surface=document.createElement('section');surface.className='experimental-view-surface';surface.hidden=true;surface.innerHTML='<div class="experimental-view-viewport" tabindex="0"><canvas class="experimental-view-canvas" hidden></canvas><div class="experimental-view-plane"><div class="experimental-view-rooms"></div><div class="experimental-view-cards"></div></div><div class="experimental-view-loading" hidden></div></div>';
document.body.append(bar, surface);
const viewport=surface.querySelector('.experimental-view-viewport'),mapCanvas=surface.querySelector('.experimental-view-canvas'),plane=surface.querySelector('.experimental-view-plane'),roomsLayer=surface.querySelector('.experimental-view-rooms'),cardsLayer=surface.querySelector('.experimental-view-cards'),loading=surface.querySelector('.experimental-view-loading'),status=bar.querySelector('.experimental-view-status');

const clamp=(value,low=0,high=1)=>Math.max(low,Math.min(high,value));
const commandbar = document.querySelector('.commandbar');
function positionBar() {
  if (!wanted) return;
  const {top, left, width} = commandbar.getBoundingClientRect();
  bar.style.top = `${Math.round(top)}px`;
  bar.style.left = `${Math.round(left)}px`;
  bar.style.width = `${Math.round(width)}px`;
}
new ResizeObserver(positionBar).observe(commandbar);
window.addEventListener('resize', positionBar);
const ratio=item=>Math.max(1,Number(item?.width)||1)/Math.max(1,Number(item?.height)||1);
const layoutRatio=item=>Math.max(.5,Math.min(2,ratio(item)));
function fitAspect(item,boxW,boxH){const r=ratio(item),br=boxW/Math.max(.0001,boxH);return r>=br?[boxW,boxW/r]:[boxH*r,boxH]}
function syncButtons(){bar.querySelectorAll('[data-experimental-mode]').forEach(button=>button.classList.toggle('active',button.dataset.experimentalMode===mode))}
function setStatus(text){status.textContent=String(text||'')}
function setLoading(text='') {
  loading.hidden = !text;
  loading.title = text;
  if (text) loading.setAttribute('aria-label', text);
  else loading.removeAttribute('aria-label');
}
function sameLayoutMedia(items) {
  return items.length === media.length && items.every((item, i) => {
    const prev = media[i];
    return item.hash === prev.hash && item.width === prev.width && item.height === prev.height && item.dateMs === prev.dateMs;
  });
}
function sourceItems(){return Array.isArray(sourceModel?.items)?sourceModel.items:[]}
function modelMedia(){return sourceItems().filter(item=>item?.[2]==='image'||item?.[2]==='video').map(item=>({hash:String(item[0]||''),filename:String(item[1]||''),type:String(item[2]||'image'),width:Number(item[3])||0,height:Number(item[4])||0,dateMs:Number(item[5])||0,size:Number(item[6])||0})).filter(item=>/^[a-f0-9]{64}$/.test(item.hash))}
function isSourceSnapshot(snapshot){const value=String(snapshot?.sort||'');return snapshot&&Array.isArray(snapshot.items)&&!value.startsWith('experimental-result')&&!value.startsWith('ai-global-result')&&!value.startsWith('visual-flow')&&!value.startsWith('similarity')}
function wrapGrid() {
  const grid = window.mochimonoStableGrid;
  const setModel = grid.setModel.bind(grid);
  grid.setModel = snapshot => {
    if (wanted && isSourceSnapshot(snapshot)) {
      if (snapshot.sort !== 'experimental') deactivate();
      else {
        sourceModel = snapshot;
        if (!result && !worker) scheduleRun(30);
        return true;
      }
    }
    return setModel(snapshot);
  };
}
function removeCard(index,element=mounted.get(index)){if(!element)return;element.querySelector('img')?.removeAttribute('src');element.remove();mounted.delete(index)}
function clearMounted(){for(const[index,element]of mounted)removeCard(index,element);mounted.clear()}
function destroyMapRenderer(){if(!mapRenderer)return;mapRenderer.destroy();mapRenderer=null;mapCanvas.hidden=true}
function cancelInteractionFrames(){if(mapPlaneFrame)cancelAnimationFrame(mapPlaneFrame);mapPlaneFrame=0;if(hoverFrame)cancelAnimationFrame(hoverFrame);hoverFrame=0}
function cancelRun() {
  clearTimeout(runTimer);
  worker?.terminate();
  worker = null;
}
function deactivate(){setActive(false);cancelRun();cancelInteractionFrames();bar.hidden=true;surface.hidden=true;files.hidden=false;viewport.classList.remove('dragging','over-media');viewport.title='';drag=null;clearMounted();destroyMapRenderer();result=null;installedMode='';viewportWidth=0;viewportHeight=0;mapHasLabels=false;roomsLayer.replaceChildren();setLoading('');if(renderFrame)cancelAnimationFrame(renderFrame);renderFrame=0}
function activate() {
  setActive(true);
  bar.hidden = surface.hidden = false;
  files.hidden = true;
  positionBar();
  syncButtons();
  if (isSourceSnapshot(window.mochimonoGridModel)) sourceModel = window.mochimonoGridModel;
  scheduleRun(20);
  requestAnimationFrame(syncViewportRect);
}
function currentCell(){return Math.max(64,Math.min(132,Number(mediaSize?.value)||96))}
function columnsForMosaic(){return Math.max(2,Math.floor(Math.max(320,viewport.clientWidth-8)/currentCell()))}


function tightRoom(members,items){
  const total=members.reduce((s,i)=>s+layoutRatio(items[i]),0),target=Math.max(3,Math.sqrt(Math.max(1,total))),gap=.018,rows=[];let row=[],sum=0;
  const finish=()=>{if(row.length){rows.push(row);row=[];sum=0}};
  for(const index of members){const r=layoutRatio(items[index]);if(row.length&&sum>=target*.75&&Math.abs(target-(sum+r))>Math.abs(target-sum))finish();row.push(index);sum+=r;if(sum>=target*1.08)finish()}finish();
  const placed=[];let top=.12,maxRight=0;
  for(const current of rows){const rs=current.reduce((s,i)=>s+layoutRatio(items[i]),0),usable=Math.max(.1,target-gap*Math.max(0,current.length-1)),h=Math.min(1.08,usable/Math.max(.001,rs));let left=.12;for(const index of current){const boxW=layoutRatio(items[index])*h,[w,actualH]=fitAspect(items[index],boxW,h);placed.push({index,x:left+boxW/2,y:top+h/2,w,h:actualH});left+=boxW+gap}maxRight=Math.max(maxRight,left-gap);top+=h+gap}
  return{placed,w:Math.max(.3,maxRight+.12),h:Math.max(.3,top-gap+.12)};
}
function packSemanticRooms(topicResult,items){
  const byHash=new Map(items.map((item,index)=>[item.hash,index])),order=(topicResult.order||[]).map(hash=>byHash.get(hash)).filter(Number.isInteger),rails=(topicResult.rail||[]).slice().sort((a,b)=>a.index-b.index),groups=[],classifiedEnd=Math.max(0,Math.min(order.length,Number(topicResult.indexed)||order.length));
  for(let r=0;r<rails.length;r++){const start=Math.max(0,Number(rails[r].index)||0),end=r+1<rails.length?Math.max(start,Math.min(classifiedEnd,Number(rails[r+1].index)||0)):classifiedEnd;groups.push({label:String(rails[r].label||`Room ${r+1}`),members:order.slice(start,end)})}const other=order.slice(classifiedEnd);if(other.length)groups.push({label:'Other',members:other});
  const packed=groups.filter(g=>g.members.length).map(group=>({...group,...tightRoom(group.members,items)})),area=packed.reduce((s,g)=>s+g.w*g.h,0),targetW=Math.max(8,Math.sqrt(area*1.25)),x=new Float32Array(items.length),y=new Float32Array(items.length),renderW=new Float32Array(items.length),renderH=new Float32Array(items.length),labels=[];x.fill(-1);y.fill(-1);
  let px=.5,py=.5,rowH=0,worldW=1;
  for(const group of packed){if(px>.5&&px+group.w>targetW+.5){px=.5;py+=rowH+.22;rowH=0}for(const p of group.placed){const cx=px+p.x,cy=py+p.y;x[p.index]=cx-.5;y[p.index]=cy-.5;renderW[p.index]=p.w;renderH[p.index]=p.h}labels.push({x:px-.5,y:py-.5,w:group.w,h:group.h,label:group.label});px+=group.w+.22;rowH=Math.max(rowH,group.h);worldW=Math.max(worldW,px)}
  return{kind:'map',x,y,renderW,renderH,worldW:worldW+.28,worldH:py+rowH+.5,labels,detail:`Semantic Rooms · ${packed.length} named regions · tight aspect packing`};
}

function mapCameraSnapshot(){
  if(!mapRenderer||!result||result.kind!=='map'||installedMode!==mode)return null;
  const worldW=Math.max(1,Number(result.worldW))*cell,worldH=Math.max(1,Number(result.worldH))*cell;
  const vw=Math.max(1,viewport.clientWidth),vh=Math.max(1,viewport.clientHeight);
  return{zoom:mapZoom,nx:((vw*.5-mapPanX)/mapZoom)/worldW,ny:((vh*.5-mapPanY)/mapZoom)/worldH};
}
function run() {
  if (!wanted || !sourceModel) return;
  const items = modelMedia();
  const camera = mapCameraSnapshot();
  if (!sameLayoutMedia(items)) cache.clear();
  if (!items.length) {
    clearMounted();
    destroyMapRenderer();
    roomsLayer.replaceChildren();
    media = items;
    result = null;
    setStatus('No image or video media in this view');
    setLoading('No media');
    return;
  }
  function install(layout) {
    media = items;
    result = layout;
    cache.set(mode, layout);
    installResult(camera);
  }
  if (cache.has(mode)) return install(cache.get(mode));
  const message = `Building ${MODES[mode].label}…`;
  setLoading(message);
  setStatus(message);
  const topics = mode === 'semantic-rooms';
  const file = topics ? 'ai-global-sort-topics-worker.js' : 'experimental-layout-worker.js';
  function fail(error) {
    cancelRun();
    const message = error.message || 'Could not build experimental view';
    setStatus(message);
    setLoading(message);
  }
  try {
    const target = worker = new Worker(new URL(`./${file}?v=${WORKER_REV}`, import.meta.url), {type:'module'});
    target.onerror = target.onmessageerror = event => {
      if (worker === target) fail(event);
    };
    target.onmessage = ({data}) => {
      if (worker !== target) return;
      if (data.type === 'progress') return setStatus(data.detail || message);
      if (data.type === 'error') return fail(new Error(data.error));
      if (data.type !== 'result') return;
      cancelRun();
      try {
        install(topics ? packSemanticRooms(data.result, items) : data.result);
      } catch (error) {
        fail(error);
      }
    };
    target.postMessage({action:topics ? 'sort' : 'build', payload:{mode, media:items, columns:columnsForMosaic()}});
  } catch (error) {
    fail(error);
  }
}

function scheduleRun(delay=80) {
  cancelRun();
  runTimer = setTimeout(run, delay);
}
function makeCard(index,left,top,size){const item=media[index];if(!item)return null;const button=document.createElement('button');button.className='experimental-card';button.type='button';button.dataset.index=String(index);button.title=item.filename||item.hash;button.style.left=`${left}px`;button.style.top=`${top}px`;button.style.width=`${size}px`;button.style.height=`${size}px`;button.innerHTML=`<img alt="" draggable="false" loading="lazy" decoding="async" fetchpriority="low" src="/api/thumbs/${encodeURIComponent(item.hash)}?v=${THUMB_VERSION}">`;button.addEventListener('click',event=>{event.stopPropagation();window.mochimonoOpenViewer?.(item.hash,item)});cardsLayer.append(button);mounted.set(index,button);return button}
function scheduleRender(){if(!renderFrame)renderFrame=requestAnimationFrame(()=>{renderFrame=0;renderGrid()})}
function renderGrid() {
  const order = result?.order;
  if (!order?.length) return;
  const start = Math.max(0, Math.floor(viewport.scrollTop / cell) - 2) * gridColumns;
  const end = Math.min(order.length, (Math.ceil((viewport.scrollTop + viewport.clientHeight) / cell) + 2) * gridColumns);
  const visible = new Set();
  for (let p = start; p < end; p++) {
    const index = order[p];
    visible.add(index);
    if (!mounted.has(index)) makeCard(index, (p % gridColumns) * cell, Math.floor(p / gridColumns) * cell, Math.max(28, cell - 4));
  }
  for (const [index, element] of mounted) if (!visible.has(index)) removeCard(index, element);
}
function ensureMapRenderer(){if(mapRenderer)return true;try{mapRenderer=new ExperimentalWebGLMapRenderer(mapCanvas,{thumbVersion:THUMB_VERSION,onError:error=>console.debug('Experimental WebGL thumbnail:',error)});return true}catch(error){console.error(error);setStatus(error.message||String(error));setLoading(error.message||String(error));return false}}
function updateMapPlane(){mapPlaneFrame=0;if(mapHasLabels)plane.style.transform=`translate(${mapPanX}px,${mapPanY}px) scale(${mapZoom})`}
function applyMapTransform(immediate=false){mapRenderer?.setCamera(mapPanX,mapPanY,mapZoom);if(!mapHasLabels)return;if(immediate){if(mapPlaneFrame)cancelAnimationFrame(mapPlaneFrame);mapPlaneFrame=0;updateMapPlane();return}if(!mapPlaneFrame)mapPlaneFrame=requestAnimationFrame(updateMapPlane)}
function fitMap(){if(!result||result.kind!=='map'||!mapRenderer)return;const worldW=Math.max(1,Number(result.worldW))*cell,worldH=Math.max(1,Number(result.worldH))*cell,vw=Math.max(1,viewport.clientWidth),vh=Math.max(1,viewport.clientHeight);mapZoom=Math.max(.025,Math.min(1.25,Math.min(vw/worldW,vh/worldH)*.96));mapPanX=(vw-worldW*mapZoom)/2;mapPanY=(vh-worldH*mapZoom)/2;viewportWidth=vw;viewportHeight=vh;applyMapTransform(true);mapRenderer.settle()}
function restoreMapCamera(camera){
  if(!camera)return fitMap();
  const worldW=Math.max(1,Number(result.worldW))*cell,worldH=Math.max(1,Number(result.worldH))*cell;
  const vw=Math.max(1,viewport.clientWidth),vh=Math.max(1,viewport.clientHeight);
  mapZoom=Math.max(.025,Math.min(MAX_MAP_ZOOM,Number(camera.zoom)||1));
  const centerX=clamp(Number(camera.nx)||.5)*worldW,centerY=clamp(Number(camera.ny)||.5)*worldH;
  mapPanX=vw*.5-centerX*mapZoom;mapPanY=vh*.5-centerY*mapZoom;
  viewportWidth=vw;viewportHeight=vh;applyMapTransform(true);mapRenderer.settle();
}
function renderLabels(){roomsLayer.replaceChildren();const labels=Array.isArray(result?.labels)?result.labels:[],roomMode=mode==='family-quilt'||mode==='semantic-rooms',limited=labels.length>600?labels.filter((_,i)=>i%Math.ceil(labels.length/600)===0):labels;mapHasLabels=limited.length>0;if(!mapHasLabels)plane.style.transform='none';for(const entry of limited){const node=document.createElement('div');if(roomMode){node.className='experimental-view-room';node.style.left=`${Number(entry.x)*cell}px`;node.style.top=`${Number(entry.y)*cell}px`;node.style.width=`${Math.max(.1,Number(entry.w))*cell}px`;node.style.height=`${Math.max(.1,Number(entry.h))*cell}px`;node.append(document.createElement('span'));node.firstChild.textContent=entry.label}else{node.className='experimental-view-marker';node.style.left=`${Number(entry.x)*cell+4}px`;node.style.top=`${Number(entry.y)*cell+4}px`;node.textContent=entry.label}roomsLayer.append(node)}}
function installResult(camera=null){clearMounted();setLoading('');cell=currentCell();syncButtons();if(result.kind==='grid'){destroyMapRenderer();installedMode=mode;mapHasLabels=false;mapCanvas.hidden=true;cardsLayer.hidden=false;viewport.classList.add('grid-mode');viewport.classList.remove('over-media');viewport.title='';viewport.scrollTop=0;plane.style.transform='none';gridColumns=columnsForMosaic();const rows=Math.ceil(result.order.length/gridColumns);plane.style.width=`${gridColumns*cell}px`;plane.style.height=`${Math.max(1,rows)*cell}px`;roomsLayer.replaceChildren();setStatus(`2D Mosaic · ${gridColumns} columns · ${result.detail}`);renderGrid()}else{cardsLayer.hidden=true;viewport.classList.remove('grid-mode');viewport.scrollTop=0;plane.style.width=`${Math.max(1,Number(result.worldW))*cell}px`;plane.style.height=`${Math.max(1,Number(result.worldH))*cell}px`;renderLabels();if(!ensureMapRenderer())return;mapCanvas.hidden=false;mapRenderer.resize();mapRenderer.setScene({media,result,cell});setStatus(`${result.detail||MODES[mode].description} · WebGL2`);installedMode=mode;restoreMapCamera(camera)}surface.hidden=false;requestAnimationFrame(syncViewportRect)}
function syncViewportRect(){const rect=viewport.getBoundingClientRect();viewportLeft=rect.left;viewportTop=rect.top}
function localPoint(event){return[event.clientX-viewportLeft,event.clientY-viewportTop]}
function updateHoverAt(clientX,clientY){if(result?.kind!=='map'||!mapRenderer||drag)return;const x=clientX-viewportLeft,y=clientY-viewportTop,index=mapRenderer.hitTest(x,y);mapRenderer.setHover(index);viewport.classList.toggle('over-media',index>=0);viewport.title=index>=0?(media[index]?.filename||''):''}
function scheduleHover(event){hoverClientX=event.clientX;hoverClientY=event.clientY;if(hoverFrame)return;hoverFrame=requestAnimationFrame(()=>{hoverFrame=0;updateHoverAt(hoverClientX,hoverClientY)})}
bar.addEventListener('click',event=>{const button=event.target.closest('[data-experimental-mode]');if(button){const next=button.dataset.experimentalMode;if(!MODES[next]||next===mode)return;mode=next;localStorage.setItem(MODE_KEY,mode);syncButtons();scheduleRun(10);return}if(event.target.closest('.experimental-view-close')){deactivate();window.mochimonoLibrary?.setSort?.('date-desc')}});
sort?.addEventListener('change',()=>{const next=sort.value==='experimental';if(next&&!wanted)activate();else if(!next&&wanted)deactivate()});viewport.addEventListener('scroll',()=>{if(result?.kind==='grid')scheduleRender()},{passive:true});
window.addEventListener('wheel', event => {
  if (!wanted) return;
  if (result?.kind === 'grid') {
    if (!viewport.contains(event.target)) {
      viewport.scrollLeft += event.deltaX;
      viewport.scrollTop += event.deltaY;
      event.preventDefault();
    }
    return;
  }
  if (!mapRenderer) return;
  event.preventDefault();
  syncViewportRect();
  const [cx, cy] = localPoint(event);
  const next = clamp(mapZoom * Math.exp(-event.deltaY * .0015), .025, MAX_MAP_ZOOM);
  mapPanX = cx - (cx - mapPanX) * next / mapZoom;
  mapPanY = cy - (cy - mapPanY) * next / mapZoom;
  mapZoom = next;
  if (drag) { drag.x=event.clientX; drag.y=event.clientY; drag.panX=mapPanX; drag.panY=mapPanY; }
  applyMapTransform();
}, {capture:true, passive:false});
viewport.addEventListener('pointerdown',event=>{if(result?.kind!=='map'||(event.button!==0&&event.button!==2))return;syncViewportRect();drag={id:event.pointerId,x:event.clientX,y:event.clientY,panX:mapPanX,panY:mapPanY,moved:false,button:event.button,speed:event.button===2?2.5:1};viewport.classList.remove('over-media');event.preventDefault()});
viewport.addEventListener('pointermove',event=>{if(!drag||drag.id!==event.pointerId){scheduleHover(event);return}const dx=(event.clientX-drag.x)*drag.speed,dy=(event.clientY-drag.y)*drag.speed;if(!drag.moved&&Math.hypot(dx,dy)<4)return;if(!drag.moved){drag.moved=true;viewport.classList.add('dragging');mapRenderer?.setHover(-1);try{viewport.setPointerCapture(event.pointerId)}catch{}}mapPanX=drag.panX+dx;mapPanY=drag.panY+dy;applyMapTransform();event.preventDefault()});
viewport.addEventListener('pointerup',event=>{if(!drag||drag.id!==event.pointerId)return;const moved=drag.moved,button=drag.button;drag=null;viewport.classList.remove('dragging');applyMapTransform(true);if(button===0&&!moved&&mapRenderer){const[x,y]=localPoint(event),index=mapRenderer.hitTest(x,y);if(index>=0){const item=media[index];window.mochimonoOpenViewer?.(item.hash,item)}}updateHoverAt(event.clientX,event.clientY)});viewport.addEventListener('pointercancel',()=>{drag=null;viewport.classList.remove('dragging');applyMapTransform(true);});viewport.addEventListener('pointerleave',()=>{if(drag)return;if(hoverFrame)cancelAnimationFrame(hoverFrame);hoverFrame=0;mapRenderer?.setHover(-1);viewport.classList.remove('over-media');viewport.title=''});
viewport.addEventListener('pointerenter',syncViewportRect,{passive:true});
viewport.addEventListener('contextmenu',event=>{if(result?.kind==='map')event.preventDefault()});
new ResizeObserver(() => {
  if (!wanted || !result || installedMode !== mode) return;
  syncViewportRect();
  const width = viewport.clientWidth, height = viewport.clientHeight;
  if (result.kind === 'grid') {
    if (columnsForMosaic() !== gridColumns) installResult();
    else scheduleRender();
    return;
  }
  mapPanX += (width - (viewportWidth || width)) * .5;
  mapPanY += (height - (viewportHeight || height)) * .5;
  viewportWidth = width;
  viewportHeight = height;
  mapRenderer?.resize();
  applyMapTransform(true);
  mapRenderer?.settle();
}).observe(viewport);
window.addEventListener('mochimono:media-size', () => {
  if (wanted && result && installedMode === mode) installResult(mapCameraSnapshot());
});
let rerunPending = false;
async function rerun() {
  if (rerunPending) return;
  rerunPending = true;
  await waitForQuiet();
  rerunPending = false;
  cache.delete(mode);
  if (wanted) scheduleRun(0);
}
window.mochimonoExperimentalViews={active:()=>wanted,mode:()=>mode,rerun,recentInteraction,waitForQuiet,state:()=>({active:wanted,mode,count:media.length,kind:result?.kind||'',mounted:mounted.size,zoom:mapZoom,maxZoom:MAX_MAP_ZOOM,renderer:mapRenderer?.stats?.()||null})};
wrapGrid();syncButtons();if(sort?.value==='experimental')activate();
