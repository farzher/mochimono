import { SIGLIP_MODEL, DINO_MODEL } from './ai-models.js';

const AI_DB='mochimono-features',AI_VERSION=1,EMBEDDINGS='embeddings',EMBED_SCHEMA=3;
const VIS_DB='mochimono-visual-similarity',VIS_VERSION=1,VIS_STORE='fingerprints';
const DINO_VERSION=DINO_MODEL.indexVersion,SIGLIP_VERSION=SIGLIP_MODEL.indexVersion;
const ED=32;
const post=(type,payload={})=>self.postMessage({type,...payload});
const progress=(done,total,detail,stage='layout')=>post('progress',{done,total,detail,stage});

function openDb(name,version){return new Promise((resolve,reject)=>{const request=indexedDB.open(name,version); request.onupgradeneeded = () => request.transaction.abort();request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)})}
function normalize(data,offset=0,dim=data.length){let norm=0;for(let i=0;i<dim;i++)norm+=data[offset+i]*data[offset+i];norm=Math.sqrt(norm)||1;for(let i=0;i<dim;i++)data[offset+i]/=norm;return data}
const projectionMaps=new Map();
function projectionMap(length,dim){const key=`${length}:${dim}`;if(projectionMaps.has(key))return projectionMaps.get(key);const a=new Uint16Array(length),b=new Uint16Array(length),s=new Int8Array(length*2);for(let i=0;i<length;i++){const x=Math.imul(i+1,0x9e3779b1)>>>0,y=Math.imul(i+17,0x85ebca6b)>>>0;a[i]=x%dim;b[i]=y%dim;s[i*2]=(x&0x80000000)?-1:1;s[i*2+1]=(y&0x40000000)?-1:1}const map={a,b,s};projectionMaps.set(key,map);return map}
function project(source,target,offset,dim){const map=projectionMap(source.length,dim);for(let i=0;i<source.length;i++){const value=Number(source[i])||0;target[offset+map.a[i]]+=value*map.s[i*2];target[offset+map.b[i]]+=value*map.s[i*2+1]}normalize(target,offset,dim)}
function space(count,dim=ED){return{count,dim,data:new Float32Array(count*dim),available:new Uint8Array(count),loaded:0}}
async function loadEmbedding(version,label,media,byHash){const out=space(media.length),db=await openDb(AI_DB,AI_VERSION);progress(0,media.length,`Reading ${label} embeddings…`,'embeddings');try{const store=db.transaction(EMBEDDINGS,'readonly').objectStore(EMBEDDINGS);if(!store.indexNames.contains('model'))return out;const request=store.index('model').openCursor(IDBKeyRange.only(version));await new Promise((resolve,reject)=>{request.onerror=()=>reject(request.error);request.onsuccess=()=>{const cursor=request.result;if(!cursor)return resolve();const row=cursor.value||{},index=byHash.get(String(row.hash||''));if(index!=null&&Number(row.schema)===EMBED_SCHEMA&&row.vector?.length){project(row.vector,out.data,index*ED,ED);out.available[index]=1;out.loaded++;if(out.loaded%4000===0)progress(out.loaded,media.length,`Reading ${label} embeddings · ${out.loaded.toLocaleString()} matched…`,'embeddings')}cursor.continue()}})}finally{db.close()}return out}
function dot(sp,a,b){if(!sp.available[a]||!sp.available[b])return 0;let total=0,ao=a*sp.dim,bo=b*sp.dim;for(let d=0;d<sp.dim;d++)total+=sp.data[ao+d]*sp.data[bo+d];return total}
function embDist(sp,a,b){return sp.available[a]&&sp.available[b]?1-dot(sp,a,b):1}

async function loadAppearance(media, byHash) {
  const values = new Float32Array(media.length).fill(-1);
  const db = await openDb(VIS_DB, VIS_VERSION);
  progress(0, media.length, 'Reading visual appearance…', 'visual');
  try {
    if (db.objectStoreNames.contains(VIS_STORE)) {
      const request = db.transaction(VIS_STORE).objectStore(VIS_STORE).openCursor();
      await new Promise((resolve, reject) => {
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return resolve();
          const index = byHash.get(cursor.key);
          if (index != null) {
            const {aiColorFlow, visualColor, visualFeature} = cursor.value;
            const flow = aiColorFlow?.v?.length ? aiColorFlow : null;
            if (flow || visualColor || visualFeature) {
              const hue = Number(flow ? flow.h : visualColor?.dominantHue) || 0;
              const light = flow ? Number(flow.l) || 0 : (Number(visualFeature?.meanLuma) || 127) / 255;
              values[index] = (((hue % 1 + 1) % 1) * .72 + (1 - Math.max(0, Math.min(1, light))) * .28) % 1;
            }
          }
          cursor.continue();
        };
      });
    }
  } finally {
    db.close();
  }
  if (values.includes(-1)) {
    const dino = await loadEmbedding(DINO_VERSION, 'visual AI', media, byHash);
    for (let i = 0; i < values.length; i++) {
      if (values[i] < 0) values[i] = Math.max(0, Math.min(1, (dino.data[i * ED] + 1) / 2));
    }
  }
  return values;
}

function combinedSpace(media,dino,siglip){const out=space(media.length,ED*2);for(let i=0;i<media.length;i++){let ok=false;if(dino?.available[i]){out.data.set(dino.data.subarray(i*ED,(i+1)*ED),i*out.dim);ok=true}if(siglip?.available[i]){out.data.set(siglip.data.subarray(i*ED,(i+1)*ED),i*out.dim+ED);ok=true}if(ok){normalize(out.data,i*out.dim,out.dim);out.available[i]=1;out.loaded++}}return out}
function sampleFarthestAxis(indexes,sp){const sampleCount=Math.min(18,indexes.length),sample=Array.from({length:sampleCount},(_,k)=>indexes[Math.min(indexes.length-1,Math.floor((k+.5)*indexes.length/sampleCount))]);const farthest=source=>{let best=source,distance=-1;for(const index of sample){const value=embDist(sp,source,index);if(value>distance){distance=value;best=index}}return best};const a=farthest(sample[0]),b=farthest(a),axis=new Float32Array(sp.dim);for(let d=0;d<sp.dim;d++)axis[d]=sp.data[b*sp.dim+d]-sp.data[a*sp.dim+d];return axis}
function projectionValue(sp,index,axis){let total=0,offset=index*sp.dim;for(let d=0;d<sp.dim;d++)total+=sp.data[offset+d]*axis[d];return total}
function splitIndexes(indexes, sp) {
  const axis = sampleFarthestAxis(indexes, sp);
  const projections = sp.projections ??= new Float64Array(sp.count);
  for (const index of indexes) projections[index] = projectionValue(sp, index, axis);
  indexes.sort((a,b) => projections[a] - projections[b]);
  return [indexes, indexes.splice(Math.ceil(indexes.length / 2))];
}
function atlas(media,dino,siglip){const sp=combinedSpace(media,dino,siglip),available=[],missing=[];for(let i=0;i<media.length;i++)(sp.available[i]?available:missing).push(i);if(!available.length)throw new Error('Atlas needs Visual or Semantic embeddings.');const cols=Math.max(16,Math.ceil(Math.sqrt(media.length*1.6))),rows=Math.max(1,Math.ceil(media.length/cols)),x=new Float32Array(media.length),y=new Float32Array(media.length);x.fill(-1);y.fill(-1);const stack=[{items:available,x:0,y:0,w:cols,h:rows}];while(stack.length){const node=stack.pop(),items=node.items;if(!items.length)continue;if(items.length<=4||(node.w<=1&&node.h<=1)){for(let k=0;k<items.length;k++){x[items[k]]=node.x+(k%Math.max(1,node.w));y[items[k]]=node.y+Math.floor(k/Math.max(1,node.w))}continue}const[left,right]=splitIndexes(items,sp);let horizontal=node.w>=node.h&&node.w>1;if(node.h<=1)horizontal=true;if(node.w<=1)horizontal=false;if(horizontal){const minLeft=Math.ceil(left.length/node.h),minRight=Math.ceil(right.length/node.h);let cut=Math.round(node.w*left.length/items.length);cut=Math.max(minLeft,Math.min(node.w-minRight,cut));if(cut>0&&cut<node.w){stack.push({items:right,x:node.x+cut,y:node.y,w:node.w-cut,h:node.h},{items:left,x:node.x,y:node.y,w:cut,h:node.h});continue}horizontal=false}if(!horizontal){const minTop=Math.ceil(left.length/node.w),minBottom=Math.ceil(right.length/node.w);let cut=Math.round(node.h*left.length/items.length);cut=Math.max(minTop,Math.min(node.h-minBottom,cut));if(cut<=0||cut>=node.h){for(let k=0;k<items.length;k++){x[items[k]]=node.x+(k%node.w);y[items[k]]=node.y+Math.floor(k/node.w)}}else stack.push({items:right,x:node.x,y:node.y+cut,w:node.w,h:node.h-cut},{items:left,x:node.x,y:node.y,w:node.w,h:cut})}}
let worldH=rows;if(missing.length){const tailRows=Math.ceil(missing.length/cols),startY=rows+1;for(let k=0;k<missing.length;k++){x[missing[k]]=k%cols;y[missing[k]]=startY+Math.floor(k/cols)}worldH=startY+tailRows}return{kind:'map',x,y,worldW:cols,worldH,labels:[],detail:`AI Atlas · ${sp.loaded.toLocaleString()} embedded media · 2D neighborhood partition`}}

function timeAppearance(media, appearance) {
  let min = Infinity, max = 0;
  for (const {dateMs} of media) {
    if (dateMs > 0) min = Math.min(min, dateMs);
    if (dateMs > max) max = dateMs;
  }
  if (!max) min = 0;
  const columns = 36, rows = 12;
  const bins = Array.from({length:columns * rows}, () => []);
  for (let i = 0; i < media.length; i++) {
    const time = ((media[i].dateMs || min) - min) / (max - min || 1);
    const col = Math.max(0, Math.min(columns - 1, Math.floor(time * columns)));
    const row = Math.min(rows - 1, Math.floor(appearance[i] * rows));
    bins[row * columns + col].push(i);
  }
  const widths = new Int32Array(columns).fill(1), heights = new Int32Array(rows).fill(1);
  const sizes = bins.map((bin, i) => {
    const w = Math.max(1, Math.ceil(Math.sqrt(bin.length * 1.25)));
    const h = Math.ceil(bin.length / w);
    const col = i % columns, row = Math.floor(i / columns);
    widths[col] = Math.max(widths[col], w);
    heights[row] = Math.max(heights[row], h);
    return {w, h};
  });
  const x = new Float32Array(media.length), y = new Float32Array(media.length);
  let top = 0, left = 0;
  for (let row = 0; row < rows; row++) {
    left = 0;
    for (let col = 0; col < columns; col++) {
      const i = row * columns + col;
      const {w, h} = sizes[i];
      const bin = bins[i];
      bin.sort((a, b) => appearance[a] - appearance[b]);
      for (let p = 0; p < bin.length; p++) {
        x[bin[p]] = left + (widths[col] - w) / 2 + p % w;
        y[bin[p]] = top + (heights[row] - h) / 2 + Math.floor(p / w);
      }
      left += widths[col] + 1;
    }
    top += heights[row] + 1;
  }
  return {kind:'map', x, y, worldW:left, worldH:top,
    detail:'Time × Appearance · chronology horizontally, visual character vertically'};
}

export async function baseMap(mode, media) {
  const byHash = new Map(media.map((item,index) => [item.hash,index]));
  if (mode === 'atlas') {
    const dino = await loadEmbedding(DINO_VERSION, 'visual AI', media, byHash);
    const siglip = await loadEmbedding(SIGLIP_VERSION, 'semantic AI', media, byHash);
    return atlas(media, dino, siglip);
  }
  return timeAppearance(media, await loadAppearance(media, byHash));
}
