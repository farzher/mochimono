import { browserMediaBlob, ensureBrowserThumbnail, heicViewBlob, isHeicRecord } from './browser-thumbnail-fallback.js';

const ATLAS_SIZE = 2048;
const SMALL_EDGE=64;
const SMALL_PAGES=8;
const FULL_THUMB_EDGE=512;
const FULL_THUMB_PAGES=20;
const ORIGINAL_SCREEN_PX=220;
const ORIGINAL_MAX=12;
const MICRO_EDGE=8;
const MICRO_PAGES=4;
const OVERVIEW_WORKER_REV='20260912-2';
const MID_PREFETCH_PX=240;
const DETAIL_PREFETCH_PX=360;
const HEIC_FAR_LIMIT=6000;
const CLOSE_ORIGINAL_MAX_EDGE=8192;
const CLOSE_ORIGINAL_SCALE=1.6;
const EXTREME_RATIO=4;
const DISPLAY_MAX_RATIO=2;
const DISPLAY_MIN_RATIO=1/DISPLAY_MAX_RATIO;

function mediaRatio(item){
  const width=Number(item?.width),height=Number(item?.height);
  return width>0&&height>0?width/height:0;
}
const LIVE_SETTLE_MS=45;
const PREFETCH_QUIET_MS=150;
const ORIGINAL_QUIET_MS=190;
const REFRESH_BATCH_MS=45;
const DETAIL_SCREEN_PX=48;
const MICRO_ONLY_SCREEN_PX=16;
const LOAD_CONCURRENCY=20;
const MOVING_DETAIL_CONCURRENCY=4;
const SETTLED_DETAIL_CONCURRENCY=8;
const ORIGINAL_CONCURRENCY=1;
const LIVE_VISIBLE_LIMIT=320;
const SETTLED_VISIBLE_LIMIT=4096;
const PREFETCH_EXTRA=256;
const MOVING_ORIGINAL_MAX=1;
const MOVING_ORIGINAL_SCAN=12;
const FULL_UV = [0,0,1,1];

function bitmapSize(item,edge){
  const width=Number(item?.width),height=Number(item?.height);
  if(!(width>0&&height>0))return null;
  const scale=Math.min(1,edge/Math.max(width,height));
  return[Math.max(1,Math.round(width*scale)),Math.max(1,Math.round(height*scale))];
}
async function bitmapForBlob(blob,item,edge){
  const known=bitmapSize(item,edge);
  if(known)return createImageBitmap(blob,{resizeWidth:known[0],resizeHeight:known[1],resizeQuality:'high'});
  const source=await createImageBitmap(blob);
  const longest=Math.max(source.width,source.height);
  if(longest<=edge)return source;
  const scale=edge/longest,width=Math.max(1,Math.round(source.width*scale)),height=Math.max(1,Math.round(source.height*scale));
  try{return await createImageBitmap(source,{resizeWidth:width,resizeHeight:height,resizeQuality:'high'})}finally{source.close?.()}
}
function sameMediaOrder(current,next){
  if(!Array.isArray(current)||!Array.isArray(next)||current.length!==next.length)return false;
  for(let index=0;index<next.length;index++)if(String(current[index]?.hash||'')!==String(next[index]?.hash||''))return false;
  return true;
}
function fallbackRecord(item){
  if(!item?.hash||!item?.type)return null;
  return{hash:item.hash,filename:item.filename||'',mime:item.mime||'',kind:item.type==='video'?'video':'image',urgent:true,width:Number(item.width)||0,height:Number(item.height)||0};
}
const heicRecord=item=>item?.type==='image'&&isHeicRecord({filename:item.filename,mime:item.mime})
  ?{hash:item.hash,filename:item.filename,mime:item.mime||'image/heic',kind:'image',urgent:true,width:Number(item.width)||0,height:Number(item.height)||0}:null;

const VERTEX_SOURCE = `#version 300 es
precision highp float;
layout(location=0) in vec2 aCorner;
layout(location=1) in vec2 iCenter;
layout(location=2) in vec2 iSize;
layout(location=3) in vec4 iUv;
uniform vec2 uViewport;
uniform vec2 uPan;
uniform float uZoom;
out vec2 vUv;
out vec2 vLocal;
void main(){
  vec2 world = iCenter + aCorner * iSize;
  vec2 screen = uPan + world * uZoom;
  vec2 clip = vec2(screen.x / uViewport.x * 2.0 - 1.0, 1.0 - screen.y / uViewport.y * 2.0);
  gl_Position = vec4(clip, 0.0, 1.0);
  vLocal = aCorner + 0.5;
  vUv = mix(iUv.xy, iUv.zw, vLocal);
}`;

const FRAGMENT_SOURCE = `#version 300 es
precision mediump float;
in vec2 vUv;
in vec2 vLocal;
uniform sampler2D uTexture;
uniform int uMode;
out vec4 outColor;
void main(){
  if(uMode == 0){
    outColor = vec4(0.090, 0.082, 0.098, 1.0);
    return;
  }
  if(uMode == 2){
    float edge = min(min(vLocal.x, 1.0-vLocal.x), min(vLocal.y, 1.0-vLocal.y));
    float pixel = max(fwidth(vLocal.x), fwidth(vLocal.y));
    float thickness = min(0.018, max(0.004, pixel * 1.15));
    if(edge > thickness) discard;
    outColor = vec4(1.0, 1.0, 1.0, 0.80);
    return;
  }
  outColor = texture(uTexture, vUv);
}`;

function shader(gl, type, source) {
  const value = gl.createShader(type);
  gl.shaderSource(value, source);
  gl.compileShader(value);
  if (!gl.getShaderParameter(value, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(value) || 'WebGL shader compile failed';
    gl.deleteShader(value);
    throw new Error(message);
  }
  return value;
}

function program(gl) {
  const value = gl.createProgram();
  const vertex = shader(gl, gl.VERTEX_SHADER, VERTEX_SOURCE);
  const fragment = shader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SOURCE);
  gl.attachShader(value, vertex);
  gl.attachShader(value, fragment);
  gl.linkProgram(value);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(value, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(value) || 'WebGL program link failed';
    gl.deleteProgram(value);
    throw new Error(message);
  }
  return value;
}

function aspectSize(item, maxSide) {
  const width = Math.max(1, Number(item?.width) || 1);
  const height = Math.max(1, Number(item?.height) || 1);
  const ratio = width / height;
  return ratio >= 1 ? [maxSide, maxSide / ratio] : [maxSide * ratio, maxSide];
}

class AtlasPage {
  constructor(renderer, tier) {
    this.renderer = renderer;
    this.gl = renderer.gl;
    this.edge = tier.edge;
    this.cell = this.edge + 2;
    this.columns = Math.floor(ATLAS_SIZE / this.cell);
    this.nextSlot = 0;
    this.free = [];
    this.entries = new Map();
    this.dirty = true;
    this.count = 0;
    this.texture = this.gl.createTexture();
    this.buffer = this.gl.createBuffer();
    this.gl.bindTexture(this.gl.TEXTURE_2D, this.texture);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, this.gl.LINEAR);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, this.gl.LINEAR);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE);
    this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, ATLAS_SIZE, ATLAS_SIZE, 0, this.gl.RGBA, this.gl.UNSIGNED_BYTE, null);
  }

  allocateSlot() {
    if (this.free.length) return this.free.pop();
    return this.nextSlot < this.columns * this.columns ? this.nextSlot++ : -1;
  }

  release(entry) {
    this.entries.delete(entry.index);
    this.free.push(entry.slot);
    this.dirty = true;
  }

  upload(index, slot, bitmap) {
    const gl = this.gl;
    const column = slot % this.columns;
    const row = Math.floor(slot / this.columns);
    const x = column * this.cell + 1;
    const y = row * this.cell + 1;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    const uv = [
      (x + 0.5) / ATLAS_SIZE,
      (y + 0.5) / ATLAS_SIZE,
      (x + bitmap.width - 0.5) / ATLAS_SIZE,
      (y + bitmap.height - 0.5) / ATLAS_SIZE
    ];
    const entry = { index, slot, uv, lastUsed:performance.now(), page:this };
    this.entries.set(index, entry);
    this.dirty = true;
    return entry;
  }

  rebuildBuffer() {
    if (!this.dirty) return;
    const geometry = this.renderer.geometry;
    const values = new Float32Array(this.entries.size * 8);
    let at = 0;
    for (const entry of this.entries.values()) {
      if (!this.renderer.valid[entry.index]) continue;
      const offset = entry.index * 4;
      values[at++] = geometry[offset];
      values[at++] = geometry[offset + 1];
      values[at++] = geometry[offset + 2];
      values[at++] = geometry[offset + 3];
      values.set(this.renderer.croppedUv(entry.index, entry.uv), at);
      at += 4;
    }
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.buffer);
    this.gl.bufferData(this.gl.ARRAY_BUFFER, values, this.gl.DYNAMIC_DRAW);
    this.count = at / 8;
    this.dirty = false;
  }

  destroy() {
    this.gl.deleteTexture(this.texture);
    this.gl.deleteBuffer(this.buffer);
    this.entries.clear();
    this.free.length = 0;
  }
}

class AtlasTier {
  constructor(renderer, name, edge, maxPages) {
    this.renderer = renderer;
    this.name = name;
    this.edge = edge;
    this.maxPages = maxPages;
    this.pages = [];
    this.entries = new Map();
  }

  capacity() {
    const cell = this.edge + 2;
    const perPage = Math.floor(ATLAS_SIZE / cell) ** 2;
    return perPage * this.maxPages;
  }

  get(index) {
    const entry = this.entries.get(index);
    if (entry) entry.lastUsed = performance.now();
    return entry || null;
  }

  allocate(desired) {
    for (const page of this.pages) {
      const slot = page.allocateSlot();
      if (slot >= 0) return { page, slot };
    }
    if (this.pages.length < this.maxPages) {
      const page = new AtlasPage(this.renderer, this);
      this.pages.push(page);
      return { page, slot:page.allocateSlot() };
    }
    if (!desired) return null;
    let victim = null;
    for (const entry of this.entries.values()) {
      const target = desired.get(entry.index);
      if (target && (target === this || this === this.renderer.tiers.small)) continue;
      if (!victim || entry.lastUsed < victim.lastUsed) victim = entry;
    }
    if (!victim) return null;
    this.entries.delete(victim.index);
    victim.page.release(victim);
    return { page:victim.page, slot:victim.page.allocateSlot() };
  }

  upload(index, bitmap, desired) {
    const old = this.entries.get(index);
    if (old) return old;
    const target = this.allocate(desired);
    if (!target) return null;
    const entry = target.page.upload(index, target.slot, bitmap);
    this.entries.set(index, entry);
    return entry;
  }

  clear() {
    for (const page of this.pages) page.destroy();
    this.pages.length = 0;
    this.entries.clear();
  }
}

export class ExperimentalWebGLMapRenderer {
  constructor(canvas, { thumbVersion, onError=null } = {}) {
    this.canvas = canvas;
    this.thumbVersion = Math.max(4, Number(thumbVersion) || 0);
    this.onError = onError;
    this.media = [];
    this.result = null;
    this.cell = 96;
    this.baseSide = 84;
    this.geometry = new Float32Array(0);
    this.valid = new Uint8Array(0);
    this.spatial = new Map();
    this.spatial.bucket = 8;
    this.panX = 0;
    this.panY = 0;
    this.zoom = 1;
    this.hoverIndex = -1;
    this.sceneToken = 0;
    this.queue = [];
    this.loading = new Set();
    this.desired = new Map();
    this.visibleCount = 0;
    this.drawFrame = 0;
    this.failedUntil = new Map();
    this.lost = false;
    this.originalEntries = new Map();
    this.originalQueue = [];
    this.originalDesired = new Set();
    this.originalLoads = 0;
    this.overviewWorker = null;
    this.overviewFound = 0;
    this.overviewReady = false;
    this.cropped = 0;
    this.lastCameraAt=0;
    this.lastLiveSettle=0;
    this.liveSettleTimer=0;
    this.quietSettleTimer=0;
    this.refreshTimer=0;
    this.pendingRefresh=new Map();
    this.hashIndex=new Map();
    this.activeDetailLoads = 0;
    this.initGl();
    this.events = new AbortController();
    const { signal } = this.events;
    this.heicRepairRequested = new Set();
    window.addEventListener('mochimono:heic-repaired', event => this.refreshThumbnail(event.detail?.hash, true), { signal });
    window.addEventListener('mochimono:browser-thumbnail-ready', event => this.refreshThumbnail(event.detail?.hash), { signal });
    canvas.addEventListener('webglcontextlost', event => {
      event.preventDefault();
      this.lost = true;
      this.resetTextures();
    }, { signal });
    canvas.addEventListener('webglcontextrestored', () => {
      this.lost = false;
      this.initGl();
      if (this.result) this.setScene({ media:this.media, result:this.result, cell:this.cell });
      this.settle();
    }, { signal });
  }

  initGl() {
    const gl = this.canvas.getContext('webgl2', {
      alpha:false,
      antialias:false,
      depth:false,
      stencil:false,
      premultipliedAlpha:false,
      preserveDrawingBuffer:false,
      powerPreference:'high-performance'
    });
    if (!gl) throw new Error('WebGL2 is required for experimental 2D views.');
    this.gl = gl;
    this.program = program(gl);
    this.uViewport = gl.getUniformLocation(this.program, 'uViewport');
    this.uPan = gl.getUniformLocation(this.program, 'uPan');
    this.uZoom = gl.getUniformLocation(this.program, 'uZoom');
    this.uTexture = gl.getUniformLocation(this.program, 'uTexture');
    this.uMode = gl.getUniformLocation(this.program, 'uMode');

    this.cornerBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cornerBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -0.5,-0.5, 0.5,-0.5, -0.5,0.5,
      -0.5,0.5, 0.5,-0.5, 0.5,0.5
    ]), gl.STATIC_DRAW);

    this.placeholderBuffer = gl.createBuffer();
    this.singleBuffer = gl.createBuffer();
    this.placeholderTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.placeholderTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([24,22,25,255]));
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    this.tiers = {
      micro:new AtlasTier(this, 'micro', MICRO_EDGE, MICRO_PAGES),
      small:new AtlasTier(this, 'small', SMALL_EDGE, SMALL_PAGES),
      detail:new AtlasTier(this, 'detail', FULL_THUMB_EDGE, FULL_THUMB_PAGES)
    };
    this.maxOriginalEdge = Math.min(CLOSE_ORIGINAL_MAX_EDGE, gl.getParameter(gl.MAX_TEXTURE_SIZE));
    this.resize();
  }

  destroy() {
    this.events.abort();
    cancelAnimationFrame(this.drawFrame);
    this.lost = true;
    this.resetTextures();
    const gl = this.gl;
    gl.deleteBuffer(this.cornerBuffer);
    gl.deleteBuffer(this.placeholderBuffer);
    gl.deleteBuffer(this.singleBuffer);
    gl.deleteTexture(this.placeholderTexture);
    gl.deleteProgram(this.program);
  }

  cancelScheduledWork() {
    clearTimeout(this.liveSettleTimer);
    clearTimeout(this.quietSettleTimer);
    clearTimeout(this.refreshTimer);
    this.liveSettleTimer=0;
    this.quietSettleTimer=0;
    this.refreshTimer=0;
    this.pendingRefresh.clear();
  }

  resetTextures() {
    this.cancelScheduledWork();
    this.overviewWorker?.terminate();
    this.overviewWorker = null;
    this.sceneToken++;
    this.queue.length = 0;
    this.desired.clear();
    this.failedUntil.clear();
    this.heicRepairRequested.clear();
    this.originalQueue.length = 0;
    this.originalDesired.clear();
    for (const entry of this.originalEntries.values()) this.gl.deleteTexture(entry.texture);
    this.originalEntries.clear();
    for (const tier of Object.values(this.tiers)) tier.clear();
  }

  resize() {
    const ratio = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    const width = Math.max(1, Math.round(this.canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(this.canvas.clientHeight * ratio));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.pixelRatio = ratio;
    this.requestDraw();
  }

  setScene({ media, result, cell }) {
    if (!Array.isArray(media)) media = [];
    if (!sameMediaOrder(this.media, media)) this.resetTextures();
    else this.cancelScheduledWork();
    this.media = media;
    this.hashIndex.clear();
    this.maxGeometryHalfCells = 0;
    this.cropped = 0;
    this.result = result || null;
    this.cell = Math.max(1, Number(cell) || 96);
    this.baseSide = this.cell * 0.96;
    const count = this.media.length;
    this.geometry = new Float32Array(count * 4);
    this.cropMask = new Uint8Array(count);
    this.valid = new Uint8Array(count);
    this.spatial = new Map();
    this.spatial.bucket = 8;
    const instances = new Float32Array(count * 8);
    let visible = 0;
    for (let index = 0; index < count; index++) {
      const item = media[index];
      this.hashIndex.set(String(item?.hash || ''), index);
      const x = Number(result?.x?.[index]);
      const y = Number(result?.y?.[index]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) continue;
      const packedW = Number(result.renderW?.[index]), packedH = Number(result.renderH?.[index]);
      let [width, height] = packedW > 0 && packedH > 0
        ? [packedW * this.cell, packedH * this.cell]
        : aspectSize(item, this.baseSide);
      const ratio = mediaRatio(item);
      if (ratio >= EXTREME_RATIO || (ratio > 0 && ratio <= 1 / EXTREME_RATIO)) {
        if (ratio >= EXTREME_RATIO) height = Math.max(height, width / DISPLAY_MAX_RATIO);
        else width = Math.max(width, height * DISPLAY_MIN_RATIO);
        this.cropMask[index] = 1;
        this.cropped++;
      }
      this.maxGeometryHalfCells = Math.max(this.maxGeometryHalfCells, Math.max(width, height) / (2 * this.cell));
      const centerX = (x + 0.5) * this.cell;
      const centerY = (y + 0.5) * this.cell;
      const offset = index * 4;
      this.geometry[offset] = centerX;
      this.geometry[offset + 1] = centerY;
      this.geometry[offset + 2] = width;
      this.geometry[offset + 3] = height;
      this.valid[index] = 1;
      const at = visible * 8;
      instances[at] = centerX;
      instances[at + 1] = centerY;
      instances[at + 2] = width;
      instances[at + 3] = height;
      instances[at + 4] = 0;
      instances[at + 5] = 0;
      instances[at + 6] = 1;
      instances[at + 7] = 1;
      visible++;
      const bucket = this.spatial.bucket;
      const key = `${Math.floor(x / bucket)}:${Math.floor(y / bucket)}`;
      let list = this.spatial.get(key);
      if (!list) this.spatial.set(key, list = []);
      list.push(index);
    }
    this.placeholderCount = visible;
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.placeholderBuffer);
    this.gl.bufferData(this.gl.ARRAY_BUFFER, instances.subarray(0, visible * 8), this.gl.STATIC_DRAW);
    this.hoverIndex = -1;
    for (const tier of Object.values(this.tiers)) {
      for (const page of tier.pages) page.dirty = true;
    }
    if (!this.tiers.micro.entries.size && !this.overviewWorker) this.startOverview();
    this.requestDraw();
  }

  croppedUv(index,base){
    if(!this.cropMask?.[index])return base;
    const ratio=mediaRatio(this.media[index]),offset=index*4;
    const displayRatio=this.geometry[offset+2]/Math.max(.0001,this.geometry[offset+3]);
    let[u0,v0,u1,v1]=base;
    if(ratio>displayRatio){
      const fraction=Math.max(.001,Math.min(1,displayRatio/ratio));
      const center=(u0+u1)*.5,half=(u1-u0)*fraction*.5;
      u0=center-half;u1=center+half;
    }else if(ratio>0&&ratio<displayRatio){
      const fraction=Math.max(.001,Math.min(1,ratio/displayRatio));
      const center=(v0+v1)*.5,half=(v1-v0)*fraction*.5;
      v0=center-half;v1=center+half;
    }
    return[u0,v0,u1,v1];
  }

  startOverview() {
    this.overviewFound = 0;
    this.overviewReady = false;
    if (!this.media.length) return;
    const worker=new Worker(new URL(`./experimental-overview-worker.js?v=${OVERVIEW_WORKER_REV}`,import.meta.url),{type:'module'});
    this.overviewWorker=worker;
    const finish = () => {
      worker.terminate();
      this.overviewWorker = null;
      this.overviewReady = true;
    };
    worker.onerror = () => {
      if (worker === this.overviewWorker) finish();
    };
    worker.onmessage = ({ data }) => {
      if (worker !== this.overviewWorker) return;
      if (data.type === 'result' || data.type === 'error') finish();
      if (data.type === 'result') this.installOverview(data.pixels, data.available, data.edge);
    };
    worker.postMessage({action:'build',hashes:this.media.map(item=>item.hash)});
  }

  installOverview(pixels,available,edge){
    if(!pixels?.length||!available?.length||edge!==MICRO_EDGE)return;
    const tier=this.tiers.micro;
    tier.clear();
    const gl = this.gl;
    const atlas = new Uint8Array(ATLAS_SIZE * ATLAS_SIZE * 4);
    const upload = page => {
      gl.bindTexture(gl.TEXTURE_2D, page.texture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, ATLAS_SIZE, ATLAS_SIZE, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
    };
    let currentPage;
    for(let index=0;index<this.media.length&&index<available.length;index++){
      if(!available[index]||!this.valid[index])continue;
      const target=tier.allocate();if(!target)break;
      const {page,slot}=target,column=slot%page.columns,row=Math.floor(slot/page.columns),x=column*page.cell+1,y=row*page.cell+1;
      if (currentPage && page !== currentPage) upload(currentPage);
      currentPage = page;
      const source=index*MICRO_EDGE*MICRO_EDGE*4;
      for(let py=0;py<MICRO_EDGE;py++){
        const from=source+py*MICRO_EDGE*4,to=((y+py)*ATLAS_SIZE+x)*4;
        atlas.set(pixels.subarray(from,from+MICRO_EDGE*4),to);
      }
      const uv=[(x+.5)/ATLAS_SIZE,(y+.5)/ATLAS_SIZE,(x+MICRO_EDGE-.5)/ATLAS_SIZE,(y+MICRO_EDGE-.5)/ATLAS_SIZE];
      const entry = { index, slot, uv, page };
      page.entries.set(index, entry);
      tier.entries.set(index, entry);
    }
    if (currentPage) upload(currentPage);
    this.overviewFound = tier.entries.size;
    this.requestDraw();
  }

  screenItemSize() {
    return this.baseSide * this.zoom;
  }

  setCamera(panX,panY,zoom){
    const nextX=Number(panX)||0,nextY=Number(panY)||0,nextZoom=Math.max(.0001,Number(zoom)||1);
    if(nextX===this.panX&&nextY===this.panY&&nextZoom===this.zoom)return;
    this.panX=nextX;
    this.panY=nextY;
    this.zoom=nextZoom;
    this.lastCameraAt=performance.now();
    this.requestDraw();
    this.scheduleLiveSettle();
    this.scheduleQuietSettle();
  }

  scheduleLiveSettle(){
    if(this.liveSettleTimer)return;
    const elapsed=performance.now()-this.lastLiveSettle;
    this.liveSettleTimer=setTimeout(()=>{
      this.liveSettleTimer=0;
      this.lastLiveSettle=performance.now();
      this.updateVisible();
    },Math.max(0,LIVE_SETTLE_MS-elapsed));
  }

  scheduleQuietSettle(){
    clearTimeout(this.quietSettleTimer);
    const elapsed=performance.now()-this.lastCameraAt;
    const next = elapsed < PREFETCH_QUIET_MS ? PREFETCH_QUIET_MS :
      this.screenItemSize() >= ORIGINAL_SCREEN_PX && elapsed < ORIGINAL_QUIET_MS ? ORIGINAL_QUIET_MS : null;
    if(next==null)return;
    this.quietSettleTimer=setTimeout(()=>{
      this.quietSettleTimer=0;
      this.updateVisible();
      this.scheduleQuietSettle();
    },Math.ceil(next-elapsed));
  }

  visibleTarget(screenPx){
    const area=Math.max(1,this.canvas.clientWidth*this.canvas.clientHeight);
    const estimated=Math.ceil(area/Math.max(1,screenPx*screenPx)*1.35);
    return Math.max(LIVE_VISIBLE_LIMIT,Math.min(SETTLED_VISIBLE_LIMIT,estimated));
  }

  priorityVisibleIndexes(limit,overscanCells=0){
    if(!this.result||!this.spatial||limit<=0)return[];
    const zoom=Math.max(.0001,this.zoom),cell=Math.max(1,this.cell);
    const margin=Math.max(0,Number(overscanCells)||0)+(this.maxGeometryHalfCells||0);
    const left=(-this.panX)/zoom/cell-margin;
    const top=(-this.panY)/zoom/cell-margin;
    const right=(this.canvas.clientWidth-this.panX)/zoom/cell+margin;
    const bottom=(this.canvas.clientHeight-this.panY)/zoom/cell+margin;
    const bucket=Math.max(1,this.spatial.bucket||8);
    const minBx=Math.floor(left/bucket),maxBx=Math.floor(right/bucket);
    const minBy=Math.floor(top/bucket),maxBy=Math.floor(bottom/bucket);
    const centerCellX=((this.canvas.clientWidth*.5-this.panX)/zoom)/cell-.5;
    const centerCellY=((this.canvas.clientHeight*.5-this.panY)/zoom)/cell-.5;
    const centerBx=Math.max(minBx,Math.min(maxBx,Math.floor(centerCellX/bucket)));
    const centerBy=Math.max(minBy,Math.min(maxBy,Math.floor(centerCellY/bucket)));
    const worldCenterX=(this.canvas.clientWidth*.5-this.panX)/zoom;
    const worldCenterY=(this.canvas.clientHeight*.5-this.panY)/zoom;
    const ranked=[];
    const maxRing=Math.max(centerBx-minBx,maxBx-centerBx,centerBy-minBy,maxBy-centerBy);
    const visit=(bx,by)=>{
      if(bx<minBx||bx>maxBx||by<minBy||by>maxBy)return;
      for(const index of this.spatial.get(`${bx}:${by}`)||[]){
        const x=Number(this.result.x[index]),y=Number(this.result.y[index]);
        if(x<left||x>right||y<top||y>bottom)continue;
        ranked.push(index);
      }
    };
    for(let ring=0;ring<=maxRing;ring++){
      if(ring===0)visit(centerBx,centerBy);
      else{
        const x0=centerBx-ring,x1=centerBx+ring,y0=centerBy-ring,y1=centerBy+ring;
        for(let bx=x0;bx<=x1;bx++){visit(bx,y0);visit(bx,y1)}
        for(let by=y0+1;by<y1;by++){visit(x0,by);visit(x1,by)}
      }
      if(ranked.length>=limit)break;
    }
    if (limit === Infinity) return ranked;
    ranked.sort((a,b)=>{
      let offset=a*4,dx=this.geometry[offset]-worldCenterX,dy=this.geometry[offset+1]-worldCenterY;
      const leftDistance=dx*dx+dy*dy;
      offset=b*4;dx=this.geometry[offset]-worldCenterX;dy=this.geometry[offset+1]-worldCenterY;
      return leftDistance-(dx*dx+dy*dy);
    });
    if(ranked.length>limit)ranked.length=limit;
    return ranked;
  }

  prefetchOverscan(screenPx){
    const margin=screenPx>=DETAIL_SCREEN_PX?DETAIL_PREFETCH_PX:MID_PREFETCH_PX;
    const screenCell=Math.max(1,this.cell*this.zoom);
    return Math.max(2,Math.min(10,Math.ceil(margin/screenCell)+1));
  }

  settle() {
    if (!this.result || this.lost) return;
    clearTimeout(this.liveSettleTimer);
    this.liveSettleTimer = 0;
    this.updateVisible();
    this.scheduleQuietSettle();
  }

  updateVisible() {
    if (!this.result || this.lost) return;
    const screenPx = this.screenItemSize();
    const elapsed = performance.now() - this.lastCameraAt;
    const moving = elapsed < PREFETCH_QUIET_MS;
    this.queue.length = 0;
    this.desired.clear();
    this.requestDraw();
    if (screenPx < MICRO_ONLY_SCREEN_PX) {
      this.originalQueue.length = 0;
      this.originalDesired.clear();
      if (moving) return;
      const visible = this.priorityVisibleIndexes(Infinity, 4);
      this.visibleCount = visible.length;
      let remaining = HEIC_FAR_LIMIT;
      for (const index of visible) {
        if (!heicRecord(this.media[index])) continue;
        this.desired.set(index, this.tiers.small);
        this.enqueue(index, this.tiers.small);
        if (--remaining === 0) break;
      }
      this.pump();
      return;
    }

    const limit = moving ? LIVE_VISIBLE_LIMIT : this.visibleTarget(screenPx);
    const visible = this.priorityVisibleIndexes(limit);
    this.visibleCount = visible.length;
    const { small, detail } = this.tiers;
    const detailCount = screenPx >= DETAIL_SCREEN_PX ? Math.min(visible.length, detail.capacity()) : 0;
    for (let p = 0; p < visible.length; p++) {
      const index = visible[p];
      const target = p < detailCount ? detail : small;
      this.desired.set(index, target);
      if (!target.get(index)) this.enqueue(index, small);
    }
    for (let p = 0; p < detailCount; p++) {
      const index = visible[p];
      if (small.entries.has(index)) this.enqueue(index, detail);
    }
    if (!moving && visible.length) {
      const nearby = this.priorityVisibleIndexes(Math.min(SETTLED_VISIBLE_LIMIT, limit + PREFETCH_EXTRA), this.prefetchOverscan(screenPx));
      for (const index of nearby) {
        if (this.desired.has(index)) continue;
        this.desired.set(index, small);
        this.enqueue(index, small);
      }
    }
    this.pump();
    this.settleOriginals(visible, elapsed < ORIGINAL_QUIET_MS);
  }

  refreshThumbnail(hash,includeMicro=false){
    const index=this.hashIndex.get(String(hash||''));
    if(!Number.isInteger(index))return;
    this.pendingRefresh.set(index,Boolean(includeMicro)||Boolean(this.pendingRefresh.get(index)));
    if (this.refreshTimer) return;
    this.refreshTimer=setTimeout(()=>this.flushThumbnailRefresh(),REFRESH_BATCH_MS);
  }

  flushThumbnailRefresh(){
    this.refreshTimer=0;
    if(!this.pendingRefresh.size)return;
    for(const[index,includeMicro]of this.pendingRefresh){
      for(const[name,tier]of Object.entries(this.tiers||{})){
        if(!includeMicro&&name==='micro')continue;
        const entry=tier?.entries?.get(index);
        if(entry){tier.entries.delete(index);entry.page?.release?.(entry)}
        this.failedUntil.delete(`${name}:${index}`);
      }
      const original=this.originalEntries?.get(index);
      if(original){this.gl.deleteTexture(original.texture);this.originalEntries.delete(index)}
    }
    this.pendingRefresh.clear();
    this.updateVisible();
  }

  enqueue(index, tier) {
    const key = `${tier.name}:${index}`;
    const id = `${this.sceneToken}:${key}`;
    if (tier.entries.has(index) || this.loading.has(id) || this.failedUntil.get(key) > Date.now()) return;
    this.queue.push({ index, tier, key, id, sceneToken:this.sceneToken });
  }

  pump() {
    const moving = performance.now() - this.lastCameraAt < PREFETCH_QUIET_MS;
    const limit = moving ? MOVING_DETAIL_CONCURRENCY : SETTLED_DETAIL_CONCURRENCY;
    while (this.loading.size < LOAD_CONCURRENCY && this.queue.length) {
      const at = this.activeDetailLoads < limit ? 0 : this.queue.findIndex(job => job.tier !== this.tiers.detail);
      if (at < 0) break;
      const [job] = this.queue.splice(at, 1);
      const detail = job.tier === this.tiers.detail;
      this.loading.add(job.id);
      if (detail) this.activeDetailLoads++;
      this.load(job).finally(() => {
        this.loading.delete(job.id);
        if (detail) this.activeDetailLoads--;
        this.pump();
      });
    }
  }

  async load({ index, tier, key, sceneToken }) {
    const item = this.media[index];
    const wanted = () => sceneToken === this.sceneToken &&
      (tier === this.tiers.small ? this.desired.has(index) : this.desired.get(index) === tier);
    try {
      const record = heicRecord(item);
      if (record) {
        await ensureBrowserThumbnail(record).catch(() => null);
        if (!wanted()) return;
        if (!this.heicRepairRequested.has(record.hash)) {
          this.heicRepairRequested.add(record.hash);
          window.dispatchEvent(new CustomEvent('mochimono:heic-needs-repair', { detail:record }));
        }
      }
      const suffix = tier === this.tiers.detail ? '' : `&edge=${tier.edge}`;
      const url = `/api/thumbs/${encodeURIComponent(item.hash)}?v=${this.thumbVersion}${suffix}`;
      let response = await fetch(url, { cache:'force-cache' });
      if (response.status === 404 && wanted()) {
        const source = fallbackRecord(item);
        const fallback = source && await ensureBrowserThumbnail(source).catch(() => null);
        if (fallback) {
          window.dispatchEvent(new CustomEvent('mochimono:browser-thumbnail-ready', { detail:{hash:item.hash, ...fallback} }));
          if (!wanted()) return;
          response = await fetch(url, { cache:'reload' });
        }
      }
      if (response.status === 404 && wanted() && window.mochimonoThumbnails?.ensureHashes) {
        const ensured = await window.mochimonoThumbnails.ensureHashes([item.hash], { background:false });
        if (!ensured?.ready?.includes(item.hash) || !wanted()) return;
        response = await fetch(url, { cache:'reload' });
      }
      if (!response.ok) throw new Error(`Thumbnail ${response.status}`);
      const blob = await response.blob();
      if (!wanted()) return;
      const bitmap = await bitmapForBlob(blob, item, tier.edge);
      try {
        if (!wanted() || !tier.upload(index, bitmap, this.desired)) return;
      } finally {
        bitmap.close();
      }
      this.failedUntil.delete(key);
      this.requestDraw();
      if (tier === this.tiers.small && this.desired.get(index) === this.tiers.detail) this.enqueue(index, this.tiers.detail);
    } catch (error) {
      if (!wanted()) return;
      this.failedUntil.set(key, Date.now() + 5000);
      if (!String(error.message).includes('404')) this.onError?.(error);
    }
  }

  settleOriginals(visible, moving) {
    this.originalDesired.clear();
    this.originalQueue.length = 0;
    if (this.screenItemSize() < ORIGINAL_SCREEN_PX) return;
    const edge = Math.min(this.maxOriginalEdge, Math.max(1024, Math.ceil(this.screenItemSize() * this.pixelRatio * CLOSE_ORIGINAL_SCALE)));
    const limit = moving ? MOVING_ORIGINAL_MAX : ORIGINAL_MAX;
    // Visibility selection already ranks by distance from the viewport center.
    for (const index of moving ? visible.slice(0, MOVING_ORIGINAL_SCAN) : visible) {
      if (this.media[index]?.type !== 'image') continue;
      this.originalDesired.add(index);
      this.originalQueue.push({ index, edge });
      if (this.originalDesired.size === limit) break;
    }
    this.pumpOriginals();
  }

  async pumpOriginals() {
    if (this.originalLoads) return;
    while (this.originalQueue.length) {
      const { index, edge } = this.originalQueue.shift();
      const entry = this.originalEntries.get(index);
      if (entry && entry.edge >= edge * .85) continue;
      this.originalLoads++;
      try {
        await this.loadOriginal(index, edge);
      } finally {
        this.originalLoads--;
      }
    }
  }

  async loadOriginal(index, edge) {
    const item = this.media[index];
    const token = this.sceneToken;
    const wanted = () => token === this.sceneToken && this.originalDesired.has(index);
    const heic = heicRecord(item);
    let bitmap;
    try {
      if (heic) {
        const decoded = await heicViewBlob(heic, edge);
        if (!wanted()) return;
        bitmap = await createImageBitmap(decoded.blob);
        edge = Number(decoded.edge) || edge;
      } else {
        const response = await fetch(`/api/objects/${encodeURIComponent(item.hash)}`, { cache:'force-cache' });
        const blob = response.ok ? await response.blob() : await browserMediaBlob(fallbackRecord(item)).catch(() => null);
        if (!blob) throw new Error(`Original ${response.status}`);
        if (!wanted()) return;
        bitmap = await bitmapForBlob(blob, null, edge);
      }
      if (!wanted()) return;
      const gl=this.gl,texture=gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D,texture);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,bitmap);
      const previous = this.originalEntries.get(index);
      if (previous) gl.deleteTexture(previous.texture);
      this.originalEntries.set(index, { index, texture, edge, lastUsed:performance.now() });
      if (this.originalEntries.size > ORIGINAL_MAX) {
        let victim;
        for (const entry of this.originalEntries.values()) {
          if (this.originalDesired.has(entry.index)) continue;
          if (!victim || entry.lastUsed < victim.lastUsed) victim = entry;
        }
        gl.deleteTexture(victim.texture);
        this.originalEntries.delete(victim.index);
      }
      this.requestDraw();
    } catch (error) {
      if (wanted() && (heic || !String(error.message).includes('404'))) this.onError?.(error);
    } finally {
      bitmap?.close();
    }
  }

  requestDraw() {
    if (this.drawFrame || this.lost) return;
    this.drawFrame = requestAnimationFrame(() => {
      this.drawFrame = 0;
      this.draw();
    });
  }

  bindInstanceBuffer(buffer) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cornerBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    const stride = 8 * 4;
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 2 * 4);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, stride, 4 * 4);
    gl.vertexAttribDivisor(3, 1);
  }

  drawInstances(buffer, count, texture, mode) {
    if (!count) return;
    const gl = this.gl;
    this.bindInstanceBuffer(buffer);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(this.uTexture, 0);
    gl.uniform1i(this.uMode, mode);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
  }

  drawTier(tier) {
    for (const page of tier.pages) {
      page.rebuildBuffer();
      this.drawInstances(page.buffer, page.count, page.texture, 1);
    }
  }

  drawSingle(index, texture, mode) {
    const gl = this.gl;
    const offset = index * 4;
    const values = new Float32Array(8);
    values.set(this.geometry.subarray(offset, offset + 4));
    values.set(this.croppedUv(index, FULL_UV), 4);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.singleBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, values, gl.DYNAMIC_DRAW);
    this.drawInstances(this.singleBuffer, 1, texture, mode);
  }

  draw() {
    if (!this.gl || this.lost) return;
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.055, 0.051, 0.059, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.uniform2f(this.uViewport, Math.max(1, this.canvas.clientWidth), Math.max(1, this.canvas.clientHeight));
    gl.uniform2f(this.uPan, this.panX, this.panY);
    gl.uniform1f(this.uZoom, this.zoom);

    this.drawInstances(this.placeholderBuffer, this.placeholderCount || 0, this.placeholderTexture, 0);
    const screenPx = this.screenItemSize();
    this.drawTier(this.tiers.micro);
    this.drawTier(this.tiers.small);
    if (screenPx >= DETAIL_SCREEN_PX) this.drawTier(this.tiers.detail);
    if (screenPx >= ORIGINAL_SCREEN_PX) {
      for (const index of this.originalDesired) {
        const entry = this.originalEntries.get(index);
        if (!entry || !this.valid[index]) continue;
        this.drawSingle(index, entry.texture, 1);
        entry.lastUsed = performance.now();
      }
    }
    if (this.valid[this.hoverIndex]) this.drawSingle(this.hoverIndex, this.placeholderTexture, 2);
  }

  hitTest(screenX, screenY) {
    if (!this.result || !this.spatial) return -1;
    const worldX = (screenX - this.panX) / this.zoom;
    const worldY = (screenY - this.panY) / this.zoom;
    const cellX = worldX / this.cell;
    const cellY = worldY / this.cell;
    const bucket = this.spatial.bucket || 8;
    const bx = Math.floor(cellX / bucket);
    const by = Math.floor(cellY / bucket);
    let best = -1;
    let bestDistance = Infinity;
    for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
      for (const index of this.spatial.get(`${bx+ox}:${by+oy}`) || []) {
        const o = index * 4;
        const cx = this.geometry[o], cy = this.geometry[o+1], w = this.geometry[o+2], h = this.geometry[o+3];
        if (Math.abs(worldX-cx) > w*0.5 || Math.abs(worldY-cy) > h*0.5) continue;
        const dx = worldX-cx, dy = worldY-cy, distance = dx*dx + dy*dy;
        if (distance < bestDistance) { bestDistance = distance; best = index; }
      }
    }
    return best;
  }

  setHover(index) {
    const next = Number.isInteger(index) ? index : -1;
    if (next === this.hoverIndex) return;
    this.hoverIndex = next;
    this.requestDraw();
  }

  stats() {
    return {
      backend:'webgl2',
      visible:this.visibleCount,
      small:this.tiers.small.entries.size,
      detail:this.tiers.detail.entries.size,
      queued:this.queue.length,
      loading:this.loading.size,
      screenPx:this.screenItemSize(),
      smallEdge:SMALL_EDGE, detailEdge:FULL_THUMB_EDGE,
      originals:this.originalEntries.size, originalQueued:this.originalQueue.length,
      originalLoading:this.originalLoads, originalAt:ORIGINAL_SCREEN_PX,
      overviewEdge:MICRO_EDGE, overview:this.tiers.micro.entries.size,
      overviewFound:this.overviewFound, overviewReady:this.overviewReady,
      overviewCapacity:this.tiers.micro.capacity(), overviewUntil:MICRO_ONLY_SCREEN_PX,
      midPrefetchPx:MID_PREFETCH_PX, detailPrefetchPx:DETAIL_PREFETCH_PX,
      heicFarOverlay:true, heicOriginals:true, intrinsicCloseOriginals:true,
      closeOriginalMaxEdge:this.maxOriginalEdge, extremeAspectCrop:true,
      extremeAspectAt:EXTREME_RATIO, extremeAspectDisplayMax:DISPLAY_MAX_RATIO,
      cropped:this.cropped, prepackedExtremeCrop:true, viewportPriorityReset:true,
      continuousOriginalLoading:true, movingOriginalMax:MOVING_ORIGINAL_MAX,
      concurrency:LOAD_CONCURRENCY,
      detailConcurrency:performance.now()-this.lastCameraAt<PREFETCH_QUIET_MS?MOVING_DETAIL_CONCURRENCY:SETTLED_DETAIL_CONCURRENCY,
      activeDetailLoads:this.activeDetailLoads,
      originalConcurrency:ORIGINAL_CONCURRENCY,
      interactionDeferredLoading:false,
      livePanLoading:true,
      liveSettleMs:LIVE_SETTLE_MS,
      liveVisibleLimit:LIVE_VISIBLE_LIMIT,
      settledVisibleLimit:SETTLED_VISIBLE_LIMIT,
      prefetchQuietMs:PREFETCH_QUIET_MS,
      originalQuietMs:ORIGINAL_QUIET_MS,
      pendingRefresh:this.pendingRefresh.size,
      viewportFirstLoading:true,
      continuousDetailLoading:true,
      boundedLiveSelection:true
    };
  }
}
