import { commitRoute, decodeFrame, decodeProbe, maxFrame, packLimits, probeRoute } from './pack-wire.js';

// Mounted inside an authenticated library worker only. The library supplies
// its quota/mutation fence; a probe is never authorization to publish.
export function packHandler(store, withAdmission, suppressed=()=>false) {
  let receiving = false, probing = false, committing;
  return async function handle(req,res) {
    const probe = req.url === probeRoute && req.method === 'POST';
    if (!probe && !(req.url === commitRoute && req.method === 'PUT')) return false;
    function reject(status) {
      req.resume();
      if (!res.destroyed) res.writeHead(status, status === 503 ? {'retry-after':'1'} : {}).end();
      return true;
    }
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length < 1 || req.headers['transfer-encoding']) return reject(400);
    if (length > (probe ? packLimits.files*32 : maxFrame)) return reject(413);
    if (probe ? probing : receiving) return reject(503);
    if (probe) probing = true;
    else receiving = true;
    try {
      const body = Buffer.alloc(length);
      let at = 0;
      for await (const chunk of req) {
        if (at+chunk.length > length) return reject(400);
        at += chunk.copy(body,at);
      }
      if (!req.complete || at !== length) return reject(400);
      let result;
      if (probe) {
        const hashes = decodeProbe(body);
        if (committing) await committing.catch(()=>{});
        const known = await store.locate(hashes);
        result = Buffer.from(hashes.map(hash=>suppressed(hash) ? 2 : Number(known.has(hash))));
      } else {
        const group = decodeFrame(body);
        committing = Promise.resolve(withAdmission(group,options=>store.append(group,options)));
        const {seq} = await committing;
        result = Buffer.alloc(8);
        result.writeBigUInt64BE(BigInt(seq));
      }
      res.writeHead(200,{'content-type':'application/octet-stream','cache-control':'no-store'}).end(result);
      return true;
    } catch (error) {
      if (![400,409,413,422,503].includes(error.status)) throw error;
      return reject(error.status);
    } finally {
      if (probe) probing = false;
      else { receiving = false; committing = null; }
    }
  };
}
