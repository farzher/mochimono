import { commitRoute, decodeFrame, decodeProbe, maxFrame, packLimits, probeRoute } from './pack-wire.js';

// Mounted inside an authenticated library worker only. The library supplies
// its quota/mutation fence; a probe is never authorization to publish.
export function packHandler(store, withAdmission, { mutate, suppressed=()=>false, previewReady } = {}) {
  let receiving = 0, probing = 0;
  // Standalone stores also require a single writer.
  let tail = Promise.resolve();
  mutate ??= work => {
    const result = tail.then(work);
    tail = result.catch(()=>{});
    return result;
  };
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
    // Reserve memory through receipt, but never hold the library fence on the network.
    if (probe ? probing >= 8 : receiving >= 4) return reject(503);
    if (probe) probing++;
    else receiving++;
    const start = performance.now();
    try {
      const body = Buffer.alloc(length);
      let at = 0;
      for await (const chunk of req) {
        if (at+chunk.length > length) return reject(400);
        at += chunk.copy(body,at);
      }
      if (!req.complete || at !== length) return reject(400);
      const received = performance.now();
      let acquired;
      const result = await mutate(async () => {
        acquired = performance.now();
        if (probe) {
          const hashes = decodeProbe(body);
          const known = await store.locate(hashes);
          if (previewReady) {
            const ready = Buffer.from(hashes.map(hash=>Number(previewReady(hash))));
            res.setHeader('x-mochimono-previews',ready.toString('base64'));
          }
          return Buffer.from(hashes.map(hash=>suppressed(hash) ? 2 : Number(known.has(hash))));
        }
        const group = decodeFrame(body);
        const {seq} = await withAdmission(group,options=>store.append(group,options));
        const receipt = Buffer.alloc(8);
        receipt.writeBigUInt64BE(BigInt(seq));
        return receipt;
      });
      res.setHeader('server-timing',`receive;dur=${Math.round(received-start)}, fence;dur=${Math.round(acquired-received)}, store;dur=${Math.round(performance.now()-acquired)}`);
      res.writeHead(200,{'content-type':'application/octet-stream','cache-control':'no-store'}).end(result);
      return true;
    } catch (error) {
      if (![400,409,413,422,503].includes(error.status)) throw error;
      return reject(error.status);
    } finally {
      if (probe) probing--;
      else receiving--;
    }
  };
}
