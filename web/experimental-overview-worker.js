const DB='mochimono-visual-similarity',VERSION=1,STORE='fingerprints';
const TEMPLATE_VERSION='template12-v1',TEMPLATE_N=12,TEMPLATE_DIM=216,EDGE=8,PIXELS=EDGE*EDGE*4;

function clamp(value){return Math.max(0,Math.min(255,Math.round(value)))}
function openDb(){return new Promise((resolve,reject)=>{const request=indexedDB.open(DB,VERSION);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)})}
function validTemplate(row){return row?.experimentalTemplateVersion===TEMPLATE_VERSION&&row.experimentalTemplate?.length===TEMPLATE_DIM}
function reconstruct(template,target,offset){
  for(let oy=0;oy<EDGE;oy++)for(let ox=0;ox<EDGE;ox++){
    const x=Math.min(TEMPLATE_N-1,Math.floor((ox+.5)*TEMPLATE_N/EDGE)),y=Math.min(TEMPLATE_N-1,Math.floor((oy+.5)*TEMPLATE_N/EDGE));
    const luma=Number(template[y*TEMPLATE_N+x])||0,bx=Math.floor(x/2),by=Math.floor(y/2),chroma=144+(by*6+bx)*2;
    const rg=((Number(template[chroma])||127)-127)*2,bg=((Number(template[chroma+1])||127)-127)*2;
    const g=luma-.299*rg-.114*bg,p=offset+(oy*EDGE+ox)*4;
    target[p]=clamp(g+rg);target[p+1]=clamp(g);target[p+2]=clamp(g+bg);target[p+3]=255;
  }
}

self.onmessage = async ({data}) => {
  if (data.action !== 'build') return;
  const {hashes} = data;
  const pixels = new Uint8Array(hashes.length * PIXELS);
  const available = new Uint8Array(hashes.length);
  let db;
  try {
    db = await openDb();
    const store = db.transaction(STORE, 'readonly').objectStore(STORE);
    const byHash = new Map();
    for (let i = 0; i < hashes.length; i++) byHash.set(hashes[i], i);
    // Fingerprints also contain large feature vectors. Release each batch before reading more.
    let range;
    while (byHash.size) {
      const rows = await new Promise((resolve, reject) => {
        const request = store.getAll(range, 512);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const row of rows) {
        const index = byHash.get(row.hash);
        if (index == null) continue;
        byHash.delete(row.hash);
        if (!validTemplate(row)) continue;
        reconstruct(row.experimentalTemplate, pixels, index * PIXELS);
        available[index] = 1;
      }
      if (rows.length < 512) break;
      range = IDBKeyRange.lowerBound(rows.at(-1).hash, true);
    }
    self.postMessage({type:'result', pixels, available, edge:EDGE}, [pixels.buffer, available.buffer]);
  } catch (error) {
    self.postMessage({type:'error', error:String(error.message || error)});
  } finally {
    db?.close();
  }
};
