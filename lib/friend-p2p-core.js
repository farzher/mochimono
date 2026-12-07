import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PassThrough } from 'node:stream';
import nodeDataChannel from 'node-datachannel';
import { settings } from './agent-context.js';
import { FriendSignalingClient } from './friend-signaling-client.js';
import { deviceIdForPublicKey, getPeerIdentity, verifyPeerSignature } from './peer-identity.js';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const validObjectId = id => /^[a-f0-9]{64}$/.test(String(id || ''));

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function b32encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function b32decode(text) {
  if (!/^[A-Z2-7]{26}$/.test(text)) throw new Error('Friend invite code is invalid');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of text) {
    const index = B32.indexOf(char);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const secret = Buffer.from(out);
  if (b32encode(secret) !== text) throw new Error('Friend invite code is invalid');
  return secret;
}

function pairId(secret) {
  return createHash('sha256').update(Buffer.concat([Buffer.from('mochimono-pair-v1:'), secret])).digest('hex');
}

function pairVerifier(secret) {
  return createHmac('sha256', secret).update('mochimono-pair-join-v1').digest('base64url');
}

function pairMac(secret, bundle) {
  return createHmac('sha256', secret).update(`mochimono-pair-bundle-v1:${stable(bundle)}`).digest('base64url');
}

function verifyPairMac(secret, bundle, mac) {
  const expected = Buffer.from(pairMac(secret, bundle), 'base64url');
  const actual = Buffer.from(String(mac || ''), 'base64url');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function validateBundle(bundle, { host = false } = {}) {
  if (bundle?.version !== 1 || typeof bundle.publicKey !== 'string' || bundle.publicKey.length > 128 ||
      !/^[a-f0-9]{64}$/.test(bundle.deviceId) || deviceIdForPublicKey(bundle.publicKey) !== bundle.deviceId ||
      (host ? !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(bundle.shareId) : bundle.shareId !== undefined)) {
    throw new Error('Friend invite identity is invalid');
  }
}

function turnWithCredentials(url, username, password) {
  const value = String(url || '').trim();
  if (!username && !password || !/^turns?:\/\//i.test(value) && !/^turns?:/i.test(value) || value.includes('@')) return value;
  if (!username || !password) throw new Error('TURN requires both MOCHIMONO_TURN_USERNAME and MOCHIMONO_TURN_PASSWORD');
  const user = encodeURIComponent(username);
  const pass = encodeURIComponent(password);
  return value.replace(/^(turns?:)(?:\/\/)?/i, (_, scheme) => `${scheme}${user}:${pass}@`);
}

function iceServers() {
  const stun = String(process.env.MOCHIMONO_STUN_URLS || 'stun:stun.l.google.com:19302').split(',').map(s => s.trim()).filter(Boolean);
  const username = String(process.env.MOCHIMONO_TURN_USERNAME || '');
  const password = String(process.env.MOCHIMONO_TURN_PASSWORD || '');
  const turn = String(process.env.MOCHIMONO_TURN_URLS || '').split(',').map(s => s.trim()).filter(Boolean).map(url => turnWithCredentials(url, username, password));
  return [...stun, ...turn];
}

export class FriendPeerNetwork {
  constructor({ peerPublicKey, backend, saveInvite, shareForInvite, onPairJoined }) {
    this.peerPublicKey = peerPublicKey;
    this.backend = backend;
    this.saveInvite = saveInvite;
    this.shareForInvite = shareForInvite;
    this.onPairJoined = onPairJoined;
    this.identity = null;
    this.signal = new FriendSignalingClient(event => this.onSignalEvent(event));
    this.connections = new Map();
    this.candidates = new Map();
  }

  async start() {
    this.identity = await getPeerIdentity();
    await this.signal.start();
    return this;
  }

  async createInvite(share) {
    const secret = randomBytes(16);
    const id = pairId(secret);
    const bundle = {
      version: 1,
      deviceId: this.identity.deviceId,
      publicKey: this.identity.publicKey,
      deviceName: settings.device,
      shareId: share.id,
      name: share.name,
      recovered: Boolean(share.recovered),
      quotaBytes: Number(share.quotaBytes) || 0
    };
    const secretCode = b32encode(secret);
    await this.saveInvite(share, { id, secretCode });
    if (share.paused || share.invite?.id !== id) throw new Error('Friend invite was revoked');
    await this.signal.createPair({ pairId:id, verifier:pairVerifier(secret), bundle, mac:pairMac(secret, bundle) });
    return secretCode;
  }

  async joinInvite(code) {
    const secret = b32decode(code);
    const bundle = { version: 1, deviceId: this.identity.deviceId, publicKey: this.identity.publicKey, deviceName: settings.device };
    const request = { pairId:pairId(secret), verifier:pairVerifier(secret), bundle, mac:pairMac(secret, bundle) };
    const deadline = Date.now() + 10_000;
    do {
      const result = await this.signal.joinPair(request);
      if (!result.pending) {
        validateBundle(result.bundle, { host:true });
        if (result.bundle.deviceId === this.identity.deviceId) throw new Error('Cannot pair an Agent with itself');
        if (!verifyPairMac(secret, result.bundle, result.mac)) throw new Error('Friend invite authentication failed');
        return { host:result.bundle, pairId:request.pairId };
      }
      await sleep(500);
    } while (Date.now() < deadline);
    throw new Error('Still waiting for your friend’s Agent. Try the same invite again.');
  }

  async onSignalEvent(event) {
    if (event.kind === 'pair-claim') {
      const { pairId, bundle, mac } = event;
      const share = this.shareForInvite(pairId);
      let accepted = Boolean(share && share.acceptedInviteId === pairId && share.peerId === bundle?.deviceId);
      if (!accepted && share?.invite?.id === pairId && !share.paused) {
        const secret = b32decode(share.invite.secretCode);
        if (verifyPairMac(secret, bundle, mac)) {
          validateBundle(bundle);
          if (bundle.deviceId !== this.identity.deviceId) {
            await this.onPairJoined({ share, pairId, peer:bundle });
            accepted = true;
          }
        }
      }
      await this.signal.ackPair({ pairId, accepted:Boolean(accepted) });
      return;
    }
    if (event.kind !== 'signal') return;
    const from = String(event.from || '');
    if (!this.peerPublicKey(from)) return;
    const data = event.data || {};
    if (data.type === 'connect') {
      if (this.identity.deviceId < from) this.ensurePeer(from, true);
      return;
    }
    const { attempt } = data;
    if (typeof attempt !== 'string' || !/^[a-f0-9]{32}$/.test(attempt)) return;
    let conn = this.connections.get(from);
    if (data.type === 'description') {
      const type = String(data.descriptionType).toLowerCase();
      if (type === 'offer' && from < this.identity.deviceId) conn = this.ensurePeer(from, false, attempt);
      else if (type !== 'answer' || from < this.identity.deviceId) return;
      if (conn?.attempt !== attempt || conn.remoteDescription) return;
      conn.pc.setRemoteDescription(String(data.sdp || ''), type);
      conn.remoteDescription = true;
      const buffered = this.candidates.get(from) || [];
      this.candidates.delete(from);
      for (const item of buffered) {
        if (item.attempt === attempt) conn.pc.addRemoteCandidate(item.candidate, item.mid);
      }
      return;
    }
    if (data.type === 'candidate') {
      const candidate = String(data.candidate || ''), mid = String(data.mid || '0');
      if (conn?.attempt === attempt && conn.remoteDescription) conn.pc.addRemoteCandidate(candidate, mid);
      else if (conn?.attempt === attempt || from < this.identity.deviceId) {
        const list = this.candidates.get(from) || [];
        list.push({ attempt, candidate, mid });
        if (list.length > 64) list.shift();
        this.candidates.set(from, list);
      }
    }
  }

  ensurePeer(peerId, initiator, attempt) {
    let conn = this.connections.get(peerId);
    if (conn && (!attempt || conn.attempt === attempt) &&
        !['closed', 'failed', 'disconnected'].includes(String(conn.pc.state()).toLowerCase())) return conn;
    if (conn) this.destroy(peerId);
    attempt ||= randomBytes(16).toString('hex');

    const pc = new nodeDataChannel.PeerConnection(`friend-${peerId.slice(0, 8)}`, { iceServers: iceServers() });
    conn = {
      peerId,
      attempt,
      pc,
      dc: null,
      authenticated: false,
      challenge: '',
      requests: new Map(),
      incoming: new Map(),
      connection: 'connecting',
      remoteDescription: false
    };
    this.connections.set(peerId, conn);

    pc.onLocalDescription((sdp, descriptionType) => {
      if (this.connections.get(peerId) === conn) this.signal.send(peerId, { type:'description', attempt, sdp, descriptionType }).catch(() => {});
    });
    pc.onLocalCandidate((candidate, mid) => {
      if (this.connections.get(peerId) === conn) this.signal.send(peerId, { type:'candidate', attempt, candidate, mid }).catch(() => {});
    });
    pc.onDataChannel(dc => this.attachChannel(conn, dc));
    pc.onStateChange(state => {
      if (['closed', 'failed'].includes(String(state).toLowerCase())) this.closeConnection(conn);
    });
    if (initiator) this.attachChannel(conn, pc.createDataChannel('friend-storage'));
    return conn;
  }

  attachChannel(conn, dc) {
    conn.dc = dc;
    dc.onOpen(() => {
      conn.challenge = randomBytes(32).toString('base64url');
      this.sendControl(conn, { t: 'challenge', nonce: conn.challenge });
    });
    dc.onClosed(() => this.closeConnection(conn));
    dc.onError(() => this.closeConnection(conn));
    dc.onMessage(message => {
      if (Buffer.isBuffer(message)) this.onBinary(conn, message);
      else this.onControl(conn, String(message)).catch(() => this.closeConnection(conn));
    });
  }

  closeConnection(conn) {
    if (this.connections.get(conn.peerId) === conn) this.destroy(conn.peerId);
  }

  destroy(peerId) {
    const conn = this.connections.get(peerId);
    if (!conn) return;
    this.connections.delete(peerId);
    try { conn.dc?.close(); } catch {}
    try { conn.pc?.close(); } catch {}
    const error = new Error('Friend connection closed');
    for (const state of conn.requests.values()) state.reject?.(error);
    for (const state of conn.requests.values()) state.stream?.destroy(error);
    for (const transfer of conn.incoming.values()) transfer.sink?.destroy(error);
    conn.requests.clear();
    conn.incoming.clear();
  }

  proofPayload(nonce, signer, verifier) {
    return `mochimono-peer-v1:${nonce}:${signer}:${verifier}`;
  }

  async onControl(conn, text) {
    const msg = JSON.parse(text);
    if (msg.t === 'challenge') {
      this.sendControl(conn, {
        t: 'proof',
        deviceId: this.identity.deviceId,
        publicKey: this.identity.publicKey,
        nonce: msg.nonce,
        signature: this.identity.sign(this.proofPayload(msg.nonce, this.identity.deviceId, conn.peerId))
      });
      return;
    }
    if (msg.t === 'proof') {
      const expectedKey = this.peerPublicKey(conn.peerId);
      if (!expectedKey || msg.deviceId !== conn.peerId || msg.publicKey !== expectedKey || msg.nonce !== conn.challenge ||
          !verifyPeerSignature(expectedKey, this.proofPayload(conn.challenge, conn.peerId, this.identity.deviceId), msg.signature)) {
        throw new Error('Friend identity authentication failed');
      }
      conn.authenticated = true;
      try {
        const pair = conn.pc.getSelectedCandidatePair();
        const type = `${pair?.local?.type || ''} ${pair?.remote?.type || ''}`.toLowerCase();
        conn.connection = type.includes('relay') ? 'relayed' : 'direct';
      } catch { conn.connection = 'direct'; }
      return;
    }
    if (!conn.authenticated) throw new Error('Unauthenticated friend message');

    if (msg.t === 'req') return this.handleIncomingRequest(conn, msg);
    if (msg.t === 'ready') {
      const state = conn.requests.get(msg.id);
      state?.readyResolve?.();
      return;
    }
    if (msg.t === 'stream') {
      const state = conn.requests.get(msg.id);
      if (!state || state.kind !== 'get') return;
      state.stream = new PassThrough({ highWaterMark: 2 * 1024 * 1024 });
      state.stream.on('error', () => {});
      state.streamResolve({ ...(msg.data || {}), stream:state.stream });
      return;
    }
    if (msg.t === 'abort') {
      const incoming = conn.incoming.get(msg.id);
      if (incoming?.kind === 'put') {
        conn.incoming.delete(msg.id);
        incoming.sink.destroy(new Error('Friend upload aborted'));
      }
      return;
    }
    if (msg.t === 'end') {
      const incoming = conn.incoming.get(msg.id);
      if (incoming?.kind === 'put') {
        conn.incoming.delete(msg.id);
        incoming.sink.end();
        try { this.sendControl(conn, { t: 'res', id: msg.id, ok: true, data: await incoming.done }); }
        catch (error) { this.sendControl(conn, { t: 'res', id: msg.id, ok: false, error: error.message, code: error.code }); }
        return;
      }
      const state = conn.requests.get(msg.id);
      if (state?.kind === 'get') {
        conn.requests.delete(msg.id);
        state.stream?.end();
      }
      return;
    }
    if (msg.t === 'res') {
      const state = conn.requests.get(msg.id);
      if (!state) return;
      conn.requests.delete(msg.id);
      if (msg.ok) state.resolve?.(msg.data);
      else {
        const error = Object.assign(new Error(msg.error || 'Friend request failed'), { code: msg.code });
        state.reject?.(error);
        state.stream?.destroy(error);
      }
    }
  }

  onBinary(conn, message) {
    if (!conn.authenticated || message.length < 17) return;
    const id = message.subarray(0, 16).toString('hex');
    const payload = message.subarray(16);
    const incoming = conn.incoming.get(id);
    if (incoming?.kind === 'put') {
      if (!incoming.sink.destroyed) incoming.sink.write(payload);
      return;
    }
    const state = conn.requests.get(id);
    if (state?.kind === 'get' && state.stream && !state.stream.destroyed) state.stream.write(payload);
  }

  async handleIncomingRequest(conn, msg) {
    try {
      if (!msg.shareId || (msg.op !== 'info' && !validObjectId(msg.objectId))) throw new Error('Invalid friend storage request');
      if (msg.op === 'info') return this.sendControl(conn, { t: 'res', id: msg.id, ok: true, data: await this.backend.info(conn.peerId, msg.shareId) });
      if (msg.op === 'delete') return this.sendControl(conn, { t: 'res', id: msg.id, ok: true, data: await this.backend.remove(conn.peerId, msg.shareId, msg.objectId) });
      if (msg.op === 'put') {
        const opened = await this.backend.beginPut(conn.peerId, msg.shareId, msg.objectId);
        // The sink can fail before the sender finishes, or the sender may abort.
        opened.done.catch(() => {});
        if (!conn.dc?.isOpen()) {
          opened.sink.destroy(new Error('Friend connection closed'));
          return;
        }
        conn.incoming.set(msg.id, { kind: 'put', ...opened });
        this.sendControl(conn, { t: 'ready', id: msg.id });
        return;
      }
      if (msg.op === 'get') {
        const opened = await this.backend.openGet(conn.peerId, msg.shareId, msg.objectId);
        try {
          this.sendControl(conn, { t:'stream', id:msg.id, data:{ size:opened.size, sha256:opened.sha256 || '' } });
          for await (const chunk of opened.stream) await this.sendBinary(conn, msg.id, chunk);
          this.sendControl(conn, { t:'end', id:msg.id });
        } finally {
          opened.stream.destroy();
        }
        return;
      }
      throw new Error('Unknown friend storage operation');
    } catch (error) {
      this.sendControl(conn, { t: 'res', id: msg.id, ok: false, error: error.message, code: error.code });
    }
  }

  requestState(conn, id, kind = 'call') {
    return new Promise((resolve, reject) => conn.requests.set(id, { kind, resolve, reject }));
  }

  async call(peerId, request) {
    const conn = await this.waitConnected(peerId);
    const id = randomBytes(16).toString('hex');
    const result = this.requestState(conn, id);
    try {
      this.sendControl(conn, { t:'req', id, ...request });
    } catch (error) {
      conn.requests.get(id)?.reject(error);
      conn.requests.delete(id);
    }
    return result;
  }

  async put(peerId, request, source) {
    const conn = await this.waitConnected(peerId);
    const id = randomBytes(16).toString('hex');
    let readyResolveRaw, readyReject, readyDone = false;
    const ready = new Promise((resolve, reject) => { readyResolveRaw = resolve; readyReject = reject; });
    const readyResolve = () => { readyDone = true; readyResolveRaw(); };
    let resolveResponse, rejectResponse;
    const response = new Promise((resolve, reject) => { resolveResponse = resolve; rejectResponse = reject; });
    const reject = error => { if (readyDone) rejectResponse(error); else readyReject(error); };
    conn.requests.set(id, { kind: 'put', readyResolve, resolve: resolveResponse, reject });
    ready.catch(() => {});
    response.catch(() => {});
    try {
      this.sendControl(conn, { t: 'req', id, ...request });
      await ready;
      for await (const chunk of source) await this.sendBinary(conn, id, chunk);
      this.sendControl(conn, { t: 'end', id });
      return await response;
    } catch (error) {
      if (readyDone && conn.requests.has(id) && conn.dc?.isOpen()) {
        try { this.sendControl(conn, { t: 'abort', id }); } catch {}
      }
      throw error;
    } finally {
      conn.requests.delete(id);
    }
  }

  async get(peerId, request) {
    const conn = await this.waitConnected(peerId);
    const id = randomBytes(16).toString('hex');
    let streamResolve, streamReject;
    const started = new Promise((resolve, reject) => { streamResolve = resolve; streamReject = reject; });
    conn.requests.set(id, { kind: 'get', streamResolve, reject: streamReject });
    try {
      this.sendControl(conn, { t:'req', id, ...request });
    } catch (error) {
      streamReject(error);
      conn.requests.delete(id);
    }
    return started;
  }

  connectionInfo(peerId) {
    const conn = this.connections.get(peerId);
    return conn?.authenticated ? conn.connection : 'offline';
  }
}
