const CHUNK_BYTES = 8 * 1024 * 1024;
const encoder = new TextEncoder();

async function digest(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

// A folder fingerprint compares relative paths and bytes, not names of the
// roots or timestamps. Read in chunks so large originals fit in memory.
export async function folderFingerprint(entries) {
  const rows = [];
  for await (const { path, file } of entries) {
    if (!file) {
      rows.push(JSON.stringify([path]));
      continue;
    }
    const chunks = [];
    for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
      chunks.push(await digest(await file.slice(offset, offset + CHUNK_BYTES).arrayBuffer()));
    }
    rows.push(JSON.stringify([path, file.size, await digest(encoder.encode(chunks.join('')))]));
  }
  return digest(encoder.encode(rows.sort().join('\n')));
}
