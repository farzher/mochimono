export function json(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type':'application/json; charset=utf-8',
    'content-length':Buffer.byteLength(body),
    'cache-control':'no-store',
    ...headers
  });
  res.end(body);
}

export async function readJson(req, max = 5 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error('Request body too large'), { status:413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks, size).toString() || '{}'); }
  catch { throw Object.assign(new Error('Invalid JSON'), { status:400 }); }
}

export function cookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key !== name) continue;
    try { return decodeURIComponent(value.join('=')); }
    catch { return ''; }
  }
  return '';
}
