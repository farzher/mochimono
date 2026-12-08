import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as verifyBytes
} from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const dataDir = resolve(process.env.MOCHIMONO_DATA || fileURLToPath(new URL('./data', import.meta.url)));
mkdirSync(dataDir, { recursive:true });

const PREFIX = '/friend-signal';
const MAX_BODY = 256 * 1024;
const SESSION_IDLE_MS = 5 * 60 * 1000;
const ONLINE_MS = 20 * 1000;
const POLL_WAIT_MS = 15 * 1000;
const CHALLENGE_MS = 60 * 1000;
const CLEANUP_MS = 30 * 1000;
let nextCleanup = 0;

const challenges = new Map();
const sessionsByToken = new Map();
const sessionsByDevice = new Map();
const pairs = new DatabaseSync(join(dataDir, 'friend-signaling.sqlite'));
pairs.exec(`
  CREATE TABLE IF NOT EXISTS invites (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    share_id TEXT NOT NULL,
    verifier TEXT NOT NULL,
    host_bundle TEXT NOT NULL,
    host_mac TEXT NOT NULL,
    joiner_id TEXT,
    claim TEXT,
    accepted INTEGER NOT NULL DEFAULT 0,
    UNIQUE (host_id, share_id)
  ) STRICT;
`);
const pendingClaims = pairs.prepare('SELECT id, claim FROM invites WHERE host_id=? AND claim IS NOT NULL AND accepted=0');

const now = () => Date.now();

function json(res, status, data) {
  if (res.destroyed || res.headersSent) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  throw Object.assign(new Error('Expected a JSON object'), { status:400 });
}

function validDeviceId(value) {
  return /^[a-f0-9]{64}$/.test(String(value || ''));
}

function validPairProof(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

function matchesPairIdentity(session, bundle) {
  return bundle?.version === 1 && bundle.deviceId === session.deviceId && bundle.publicKey === session.publicKey;
}

function publicKeyId(publicKey) {
  try {
    const bytes = Buffer.from(String(publicKey || ''), 'base64url');
    if (!bytes.length || bytes.length > 256) return '';
    return createHash('sha256').update(bytes).digest('hex');
  } catch {
    return '';
  }
}

function registrationPayload(challengeId, challenge, deviceId) {
  return `mochimono-signal-v1:${challengeId}:${challenge}:${deviceId}`;
}

function publicKeyObject(publicKey) {
  return createPublicKey({ key: Buffer.from(String(publicKey || ''), 'base64url'), format: 'der', type: 'spki' });
}

function bearer(req) {
  return /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''))?.[1] || '';
}

function removeSession(session) {
  sessionsByToken.delete(session.token);
  if (sessionsByDevice.get(session.deviceId) === session) sessionsByDevice.delete(session.deviceId);
  session.wake?.();
}

function cleanupExpired() {
  const timestamp = now();
  if (timestamp < nextCleanup) return;
  nextCleanup = timestamp + CLEANUP_MS;
  for (const [id, challenge] of challenges) if (challenge.expires < timestamp) challenges.delete(id);
  for (const session of sessionsByToken.values()) {
    if (timestamp - session.lastSeen > SESSION_IDLE_MS) removeSession(session);
  }
}

function sessionFor(req) {
  const session = sessionsByToken.get(bearer(req));
  if (!session) return null;
  if (now() - session.lastSeen > SESSION_IDLE_MS) {
    removeSession(session);
    return null;
  }
  session.lastSeen = now();
  return session;
}

function requireSession(req, res) {
  const session = sessionFor(req);
  if (!session) json(res, 401, { error: 'Signaling session expired' });
  return session;
}

function sameSecretValue(a, b) {
  try {
    const left = Buffer.from(String(a || ''), 'base64url');
    const right = Buffer.from(String(b || ''), 'base64url');
    return left.length >= 16 && left.length === right.length && timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function online(deviceId) {
  const session = sessionsByDevice.get(deviceId);
  return Boolean(session && now() - session.lastSeen <= ONLINE_MS);
}

function queue(deviceId, event) {
  const session = sessionsByDevice.get(deviceId);
  if (!session) return false;
  session.queue.push(event);
  if (session.queue.length > 1000) session.queue.splice(0, session.queue.length - 1000);
  session.wake?.();
  return true;
}

function waitForMessages(session, res) {
  if (session.queue.length || pendingClaims.get(session.deviceId)) return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (session.wake === done) session.wake = null;
      res.off('close', done);
      resolve();
    };
    const timer = setTimeout(done, POLL_WAIT_MS);
    timer.unref?.();
    session.wake = done;
    res.once('close', done);
  });
}

export async function handleFriendSignaling(req, res, url) {
  if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false;
  const path = url.pathname.slice(PREFIX.length) || '/';
  cleanupExpired();

  try {
    if (req.method === 'GET' && path === '/health') {
      json(res, 200, { ok: true });
      return true;
    }

    if (req.method === 'POST' && path === '/challenge') {
      const body = await readJson(req);
      const deviceId = String(body.deviceId || '');
      const publicKey = String(body.publicKey || '');
      if (!validDeviceId(deviceId) || publicKeyId(publicKey) !== deviceId) {
        json(res, 400, { error: 'Invalid device identity' });
        return true;
      }
      const challengeId = randomBytes(16).toString('hex');
      const challenge = randomBytes(32).toString('base64url');
      challenges.set(challengeId, { deviceId, publicKey, challenge, expires: now() + CHALLENGE_MS });
      json(res, 200, { challengeId, challenge });
      return true;
    }

    if (req.method === 'POST' && path === '/register') {
      const body = await readJson(req);
      const challengeId = String(body.challengeId || '');
      const challenge = challenges.get(challengeId);
      challenges.delete(challengeId);
      if (!challenge || challenge.expires < now()) {
        json(res, 400, { error: 'Signaling challenge expired' });
        return true;
      }
      const deviceId = String(body.deviceId || '');
      const publicKey = String(body.publicKey || '');
      if (deviceId !== challenge.deviceId || publicKey !== challenge.publicKey) {
        json(res, 400, { error: 'Device identity changed during registration' });
        return true;
      }
      let valid = false;
      try {
        const key = publicKeyObject(publicKey);
        valid = key.asymmetricKeyType === 'ed25519' && verifyBytes(
          null,
          Buffer.from(registrationPayload(challengeId, challenge.challenge, deviceId)),
          key,
          Buffer.from(String(body.signature || ''), 'base64url')
        );
      } catch {}
      if (!valid) {
        json(res, 401, { error: 'Device identity proof failed' });
        return true;
      }

      const previous = sessionsByDevice.get(deviceId);
      if (previous) removeSession(previous);
      const token = randomBytes(32).toString('base64url');
      const session = { token, deviceId, publicKey, lastSeen: now(), queue: previous?.queue || [], wake:null };
      sessionsByToken.set(token, session);
      sessionsByDevice.set(deviceId, session);
      json(res, 200, { token });
      return true;
    }

    const session = requireSession(req, res);
    if (!session) return true;

    if (req.method === 'POST' && path === '/pair/create') {
      const body = await readJson(req);
      const pairId = String(body.pairId || '');
      const verifier = String(body.verifier || '');
      const bundle = body.bundle;
      const mac = String(body.mac || '');
      if (!validDeviceId(pairId) || !validPairProof(verifier) || !validPairProof(mac) ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(bundle?.shareId)) {
        json(res, 400, { error: 'Invalid friend invite' });
        return true;
      }
      if (!matchesPairIdentity(session, bundle)) {
        json(res, 400, { error: 'Invite identity does not match this Agent' });
        return true;
      }
      const existing = pairs.prepare('SELECT host_id, share_id FROM invites WHERE id=?').get(pairId);
      if (existing && (existing.host_id !== session.deviceId || existing.share_id !== bundle.shareId)) {
        json(res, 409, { error:'Friend invite already exists' });
        return true;
      }
      if (!existing) {
        pairs.prepare(`
          INSERT INTO invites(id,host_id,share_id,verifier,host_bundle,host_mac) VALUES(?,?,?,?,?,?)
          ON CONFLICT(host_id,share_id) DO UPDATE SET id=excluded.id, verifier=excluded.verifier,
            host_bundle=excluded.host_bundle, host_mac=excluded.host_mac, joiner_id=NULL, claim=NULL, accepted=0
        `).run(pairId, session.deviceId, bundle.shareId, verifier, JSON.stringify(bundle), mac);
      }
      json(res, 200, { ok:true });
      return true;
    }

    if (req.method === 'POST' && path === '/pair/join') {
      const body = await readJson(req);
      const pairId = String(body.pairId || '');
      const pair = pairs.prepare('SELECT * FROM invites WHERE id=?').get(pairId);
      if (!pair) {
        json(res, 404, { error:'Friend invite was revoked, replaced, or not found' });
        return true;
      }
      if (!sameSecretValue(pair.verifier, body.verifier)) {
        json(res, 403, { error: 'Friend invite is invalid' });
        return true;
      }
      const bundle = body.bundle;
      const mac = String(body.mac || '');
      if (!matchesPairIdentity(session, bundle) || bundle.shareId !== undefined || !validPairProof(mac)) {
        json(res, 400, { error: 'Pairing identity is invalid' });
        return true;
      }
      if (session.deviceId === pair.host_id) {
        json(res, 400, { error: 'Cannot pair an Agent with itself' });
        return true;
      }
      if (pair.joiner_id && pair.joiner_id !== session.deviceId) {
        json(res, 409, { error:'Friend invite has already been claimed' });
        return true;
      }
      if (pair.accepted) {
        json(res, 200, { bundle:JSON.parse(pair.host_bundle), mac:pair.host_mac });
        return true;
      }
      if (!online(pair.host_id)) {
        json(res, 409, { error:'Friend Agent is offline. Try again when it’s online.' });
        return true;
      }
      if (!pair.joiner_id) {
        pairs.prepare('UPDATE invites SET joiner_id=?, claim=? WHERE id=?')
          .run(session.deviceId, JSON.stringify({ bundle, mac }), pairId);
        sessionsByDevice.get(pair.host_id)?.wake?.();
      }
      json(res, 202, { pending:true });
      return true;
    }

    if (req.method === 'POST' && path === '/pair/ack') {
      const { pairId, accepted } = await readJson(req);
      if (accepted === true) {
        pairs.prepare('UPDATE invites SET accepted=1, claim=NULL WHERE id=? AND host_id=? AND claim IS NOT NULL')
          .run(String(pairId || ''), session.deviceId);
      } else {
        pairs.prepare('DELETE FROM invites WHERE id=? AND host_id=? AND accepted=0')
          .run(String(pairId || ''), session.deviceId);
      }
      json(res, 200, { ok:true });
      return true;
    }

    if (req.method === 'POST' && path === '/pair/complete') {
      const { pairId } = await readJson(req);
      pairs.prepare('DELETE FROM invites WHERE id=? AND joiner_id=? AND accepted=1').run(String(pairId || ''), session.deviceId);
      json(res, 200, { ok:true });
      return true;
    }

    if (req.method === 'POST' && path === '/pair/revoke') {
      const { pairId } = await readJson(req);
      pairs.prepare('DELETE FROM invites WHERE host_id=? AND id=?').run(session.deviceId, String(pairId || ''));
      json(res, 200, { ok:true });
      return true;
    }

    if (req.method === 'POST' && path === '/send') {
      const body = await readJson(req);
      const to = String(body.to || '');
      if (!validDeviceId(to) || !body.data || typeof body.data !== 'object') {
        json(res, 400, { error: 'Invalid signaling message' });
        return true;
      }
      if (JSON.stringify(body.data).length > 128 * 1024) {
        json(res, 413, { error: 'Signaling message is too large' });
        return true;
      }
      if (!online(to)) {
        json(res, 409, { error: 'Peer is offline' });
        return true;
      }
      queue(to, { kind: 'signal', from: session.deviceId, data: body.data });
      json(res, 200, { ok: true });
      return true;
    }

    if (req.method === 'GET' && path === '/poll') {
      await waitForMessages(session, res);
      if (res.destroyed) return true;
      if (sessionsByDevice.get(session.deviceId) !== session) {
        json(res, 401, { error:'Signaling session expired' });
        return true;
      }
      session.lastSeen = now();
      const claims = pendingClaims.all(session.deviceId).map(({ id, claim }) => ({
        kind:'pair-claim', pairId:id, ...JSON.parse(claim)
      }));
      json(res, 200, { messages:[...claims, ...session.queue.splice(0, 100)] });
      return true;
    }

    if (req.method === 'POST' && path === '/presence') {
      const body = await readJson(req);
      const peers = Array.isArray(body.peers) ? [...new Set(body.peers.map(String).filter(validDeviceId))].slice(0, 256) : [];
      json(res, 200, { peers: Object.fromEntries(peers.map(id => [id, online(id)])) });
      return true;
    }

    json(res, 404, { error: 'Not found' });
    return true;
  } catch (error) {
    if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : 'Signaling error' });
    else res.destroy();
    return true;
  }
}
