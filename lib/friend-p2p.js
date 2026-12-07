import { FriendPeerNetwork as CoreFriendPeerNetwork } from './friend-p2p-core.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const transferHeader = id => Buffer.from(id, 'hex');
const RETRY_OFFER_MS = 2500;
const NUDGE_MS = 500;
const SEND_BUFFER_LIMIT = 4 * 1024 * 1024;

function decodeInvite(code) {
  const match = /^M2-([A-Za-z0-9_-]{1,2048})\.([A-Z2-7]{26})$/i.exec(String(code || '').trim());
  if (!match) throw new Error('Friend invite code is invalid');
  return { base:Buffer.from(match[1], 'base64url').toString('utf8'), secretCode:match[2].toUpperCase() };
}

export class FriendPeerNetwork extends CoreFriendPeerNetwork {
  connecting = new Map();

  constructor(options) {
    super({ ...options, peerPublicKey:peerId => (
      this.joiningPeer?.deviceId === peerId ? this.joiningPeer.publicKey : options.peerPublicKey(peerId)
    ) });
  }

  async pair(base, work) {
    if (this.pairing) throw Object.assign(new Error('Another Friend Drive pairing is in progress'), { status:409 });
    this.pairing = true;
    try {
      this.signal.selectBase(base);
      return await work(this.signal.currentSession().base);
    } catch (error) {
      const peer = this.joiningPeer;
      this.joiningPeer = null;
      if (peer && !this.peerPublicKey(peer.deviceId)) this.destroy(peer.deviceId);
      throw error;
    } finally {
      this.joiningPeer = null;
      this.pairing = false;
      this.signal.resetSelectedBase();
    }
  }

  async createInvite(share) {
    return this.pair(this.signal.currentSession().base, async base => {
      const endpoint = Buffer.from(base).toString('base64url');
      if (endpoint.length > 2048) throw new Error('Friend signaling URL is too long');
      const secretCode = await super.createInvite(share);
      await this.signal.pinBase(base);
      return { code:`M2-${endpoint}.${secretCode}` };
    });
  }

  revokeInvite(pairId) {
    return this.signal.revokePair(pairId);
  }

  completeInvite(pairId) {
    return this.signal.completePair(pairId);
  }

  async joinInvite(code, prepareTarget) {
    const { base, secretCode } = decodeInvite(code);
    return this.pair(base, async base => {
      const { host, pairId } = await super.joinInvite(secretCode);
      this.joiningPeer = host;
      const target = await prepareTarget(host);
      await this.signal.pinBase(base);
      return { target, pairId };
    });
  }

  usable(conn) {
    if (!conn?.authenticated || !conn.dc?.isOpen?.()) return false;
    const state = String(conn.pc?.state?.() || '').toLowerCase();
    return !['closed', 'failed', 'disconnected'].includes(state);
  }

  sendControl(conn, data) {
    if (!conn?.dc?.isOpen?.() || !conn.dc.sendMessage(JSON.stringify(data))) {
      if (conn) this.closeConnection(conn);
      throw new Error('Friend connection closed');
    }
  }

  waitConnected(peerId, timeout = 20_000) {
    const conn = this.connections.get(peerId);
    if (this.usable(conn)) return Promise.resolve(conn);
    if (!this.connecting.has(peerId)) {
      this.connecting.set(peerId, this.connect(peerId, timeout).finally(() => this.connecting.delete(peerId)));
    }
    return this.connecting.get(peerId);
  }

  async connect(peerId, timeout) {
    let conn = this.connections.get(peerId);
    if (this.usable(conn)) return conn;
    if (conn?.authenticated) this.destroy(peerId);

    const presence = await this.signal.presence([peerId]);
    if (!presence.peers?.[peerId]) throw new Error('Friend Agent is offline');

    const initiator = this.identity.deviceId < peerId;
    const deadline = Date.now() + timeout;
    let lastOffer = this.connections.has(peerId) ? Date.now() : 0;
    let lastNudge = 0;

    while (Date.now() < deadline) {
      conn = this.connections.get(peerId);
      if (this.usable(conn)) return conn;
      if (conn?.authenticated) {
        this.destroy(peerId);
        conn = null;
      }
      const timestamp = Date.now();

      if (initiator && (!conn || timestamp - lastOffer >= RETRY_OFFER_MS)) {
        // The first offer after pairing can arrive before the host has consumed
        // the pair-joined event and pinned this identity. Rebuild an unauthenticated
        // attempt so a dropped offer cannot strand the connection until timeout.
        if (conn && !conn.authenticated) this.destroy(peerId);
        this.ensurePeer(peerId, true);
        lastOffer = timestamp;
      } else if (!initiator && timestamp - lastNudge >= NUDGE_MS) {
        // Wake the deterministic initiator once this side is ready. Repeating the
        // nudge also recovers cleanly after either Agent reconnects to signaling.
        await this.signal.send(peerId, { type: 'connect' }).catch(() => {});
        lastNudge = timestamp;
      }

      await sleep(100);
    }

    this.destroy(peerId);
    const hasTurn = Boolean(String(process.env.MOCHIMONO_TURN_URLS || '').trim());
    throw new Error(hasTurn
      ? 'Friend connection timed out. The peer is online, but a P2P route could not be established.'
      : 'Friend connection timed out. Direct P2P appears blocked by the network; configure TURN and retry.');
  }

  async sendBinary(conn, id, payload) {
    const max = Number(conn.dc.maxMessageSize?.()) || 64 * 1024;
    const chunkSize = Math.max(1024, Math.min(64 * 1024, max - 16));
    for (let offset = 0; offset < payload.length; offset += chunkSize) {
      while (conn.dc.bufferedAmount() > SEND_BUFFER_LIMIT) {
        if (!this.usable(conn)) {
          this.closeConnection(conn);
          throw new Error('Friend connection closed during transfer');
        }
        await sleep(4);
      }
      if (!this.usable(conn) || !conn.dc.sendMessageBinary(Buffer.concat([transferHeader(id), payload.subarray(offset, offset + chunkSize)]))) {
        this.closeConnection(conn);
        throw new Error('Friend connection closed during transfer');
      }
    }
  }
}
