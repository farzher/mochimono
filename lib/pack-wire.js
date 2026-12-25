// POST probe: distinct raw SHA-256 keys, response one status byte per key.
// PUT: u32be JSON byte count, canonical source manifest, then repeated
// u16be source index and exactly sources[index].size bytes. A hash with many
// paths needs a single payload. Omitted payloads must already exist at commit.
// Storage invariant: probes look only in the pack index, and raw uploads
// use this same cutoff. Changing it is a storage change, not batch tuning.
const packedOriginalLimit = 1024 * 1024;
export const packLimits = Object.freeze({
  file:packedOriginalLimit, files:512, bytes:8 * 1024 * 1024, metadata:512 * 1024
});
export const probeRoute = '/api/ingest/probe';
export const commitRoute = '/api/ingest/commit';
export const maxFrame = 4 + packLimits.metadata + 2*packLimits.files + packLimits.bytes;
const bad = () => { throw Object.assign(Error('Malformed ingest frame'),{status:400}); };
const validHash = hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);

export function probeBody(hashes) {
  if (!hashes.length || hashes.length > packLimits.files || !hashes.every(validHash)) bad();
  const body = Buffer.alloc(hashes.length*32);
  hashes.forEach((hash,i)=>body.write(hash,i*32,32,'hex'));
  return body;
}
export function decodeProbe(body) {
  if (!body.length || body.length % 32 || body.length > packLimits.files*32) bad();
  const hashes = [];
  for (let i=0;i<body.length;i+=32) hashes.push(body.toString('hex',i,i+32));
  if (new Set(hashes).size !== hashes.length) bad();
  return hashes;
}

export function frameHeader(importId,sources) {
  if (!sources.length || sources.length > packLimits.files) bad();
  const text = JSON.stringify({importId,sources});
  const size = Buffer.byteLength(text);
  if (size > packLimits.metadata) bad();
  const header = Buffer.alloc(size+4);
  header.writeUInt32BE(size);
  header.write(text,4);
  return header;
}
export function decodeFrame(body) {
  if (body.length < 4 || body.length > maxFrame) bad();
  const n = body.readUInt32BE();
  if (!n || n > packLimits.metadata || n+4 > body.length) bad();
  let manifest;
  try { manifest = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body.subarray(4,n+4))); }
  catch { bad(); }
  const {importId,sources} = manifest ?? {};
  if (!Number.isSafeInteger(importId) || importId < 1 || !Array.isArray(sources) ||
      !sources.length || sources.length > packLimits.files || sources.some(s=>!validHash(s?.hash) ||
        !Number.isSafeInteger(s.size) || s.size < 0 || s.size > packLimits.file)) bad();
  const files = [], seen = new Set();
  let bytes = 0;
  for (let at=4+n;at<body.length;) {
    if (at+2 > body.length) bad();
    const row = sources[body.readUInt16BE(at)];
    at += 2;
    if (!row || seen.has(row.hash) || at+row.size > body.length || (bytes+=row.size) > packLimits.bytes) bad();
    seen.add(row.hash);
    files.push({hash:row.hash,data:body.subarray(at,at+row.size)});
    at += row.size;
  }
  return {importId,sources,files};
}
