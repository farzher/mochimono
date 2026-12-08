import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { writeJsonFile } from './lib/durable-file.js';
import { join } from 'node:path';
import { DATA_DIR, TOKEN, authorized, json, readJson, cookie, now } from './lib/server-context.js';

const AUTH_PATH = join(DATA_DIR, 'auth.json');
const USERNAME = String(process.env.MOCHIMONO_USERNAME || 'admin');
const PASSWORD = String(process.env.MOCHIMONO_PASSWORD || 'dev');

function equal(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && timingSafeEqual(left, right);
}

export const verifyServerPassword = value => equal(value, process.env.MOCHIMONO_LIBRARY_SOCKET ? TOKEN : PASSWORD);

function deviceToken(req) {
  const auth = String(req.headers.authorization || '');
  return auth.startsWith('Bearer ') ? auth.slice(7) : cookie(req, 'mochimono_device');
}

const tokenHash = token => createHash('sha256').update(String(token)).digest('hex');

let auth = readFile(AUTH_PATH, 'utf8').then(text => JSON.parse(text)).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return { devices:[] };
});
await auth;
let pendingWrite = Promise.resolve();

function updateDevices(update) {
  const pending = pendingWrite.then(async () => {
    const { devices } = await auth;
    const next = update(devices);
    if (!next) return false;
    const data = { devices:next };
    await writeJsonFile(AUTH_PATH, data, { mode:0o600 });
    auth = Promise.resolve(data);
    return true;
  });
  pendingWrite = pending.catch(() => {});
  return pending;
}

async function issueDevice(name) {
  const token = randomBytes(32).toString('base64url');
  await updateDevices(devices => [...devices, {
    id:randomBytes(8).toString('hex'),
    name:String(name || 'Mochimono Client').slice(0, 100),
    hash:tokenHash(token),
    createdAt:now()
  }]);
  return token;
}

async function acceptDevice(req) {
  const token = deviceToken(req);
  if (!token) return false;
  const hash = tokenHash(token);
  const { devices } = await auth;
  return devices.some(item => equal(item.hash, hash));
}

async function revokeDevice(req) {
  const token = deviceToken(req);
  if (!token) return false;
  const hash = tokenHash(token);
  return updateDevices(devices => {
    const next = devices.filter(item => !equal(item.hash, hash));
    return next.length === devices.length ? null : next;
  });
}

async function credentials(req) {
  const body = await readJson(req, 64 * 1024);
  if (!equal(body.username, USERNAME) || !equal(body.password, PASSWORD)) {
    throw Object.assign(new Error('Invalid username or password'), { status: 401 });
  }
  return body;
}

export async function handleServerAuth(req, res, url) {
  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    const body = await credentials(req);
    json(res, 200, { token: await issueDevice(body.device), username: USERNAME });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/auth/session') {
    if (authorized(req) || await acceptDevice(req)) json(res, 200, { username: USERNAME });
    else json(res, 401, { error: 'Unauthorized' });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/session') {
    await credentials(req);
    const token = await issueDevice('Server browser');
    json(res, 200, { ok: true, username: USERNAME }, {
      'set-cookie': `mochimono_device=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`
    });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/revoke-self') {
    if (!await revokeDevice(req)) json(res, 401, { error: 'Unauthorized' });
    else json(res, 200, { ok: true });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
    await revokeDevice(req).catch(() => false);
    json(res, 200, { ok: true }, {
      'set-cookie': 'mochimono_device=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'
    });
    return true;
  }

  if (url.pathname.startsWith('/api/') && await acceptDevice(req)) {
    req.headers.authorization = `Bearer ${TOKEN}`;
  }
  return false;
}
