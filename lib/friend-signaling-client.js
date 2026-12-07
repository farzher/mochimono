import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CONFIG_DIR, settings } from './agent-context.js';
import { writeJsonFile } from './durable-file.js';
import { getPeerIdentity } from './peer-identity.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const SIGNAL_PATH = join(CONFIG_DIR, 'friend-signaling.json');

function normalizeSignalUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Friend signaling URL is invalid'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('Friend signaling URL is invalid');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

const explicitBase = process.env.MOCHIMONO_SIGNAL_URL ? normalizeSignalUrl(process.env.MOCHIMONO_SIGNAL_URL) : '';

function defaultSignalUrl() {
  return normalizeSignalUrl(new URL('/friend-signal', settings.server));
}

let savedBase = '';
if (!explicitBase) {
  try {
    const saved = JSON.parse(await readFile(SIGNAL_PATH, 'utf8'));
    savedBase = normalizeSignalUrl(saved.base);
  } catch {}
}

export class FriendSignalingClient {
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.pinnedBase = explicitBase || savedBase;
    this.selectedBase = '';
    this.session = null;
  }

  selectBase(value) {
    const base = normalizeSignalUrl(value);
    if (this.pinnedBase && base !== this.pinnedBase) {
      throw new Error('This Agent is already paired through a different Friend Drive rendezvous');
    }
    this.selectedBase = base;
    this.currentSession();
  }

  resetSelectedBase() {
    this.selectedBase = '';
    this.currentSession();
  }

  async pinBase(base) {
    if (!this.pinnedBase) {
      await writeJsonFile(SIGNAL_PATH, { base }, { mode:0o600 });
      this.pinnedBase = base;
    }
    this.selectedBase = '';
  }

  currentSession() {
    const base = this.selectedBase || this.pinnedBase || defaultSignalUrl();
    if (this.session?.base !== base) {
      this.session?.controller.abort();
      this.session = { base, controller:new AbortController(), token:'', registration:null };
    }
    return this.session;
  }

  async start() {
    this.identity = await getPeerIdentity();
    this.pollLoop();
    return this;
  }

  async raw(session, path, { method = 'GET', body, token } = {}) {
    const { base, controller } = session;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(path === '/poll' ? 25_000 : 8_000)]);
    let response, data;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        signal,
        redirect:'error',
        headers:{
          ...(token ? { authorization:`Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'content-type':'application/json' })
        },
        body:body === undefined ? undefined : JSON.stringify(body)
      });
      data = await response.json();
      controller.signal.throwIfAborted();
    } catch (error) {
      controller.signal.throwIfAborted();
      const message = response ? `Invalid friend signaling response at ${base}` : `Friend signaling is unreachable at ${base}`;
      throw new Error(message, { cause:error });
    }
    if (!response.ok) throw Object.assign(new Error(data.error || response.statusText), { status:response.status });
    return data;
  }

  register(session) {
    if (!session.registration) {
      session.registration = this.registerSession(session).finally(() => { session.registration = null; });
    }
    return session.registration;
  }

  async registerSession(session) {
    const { deviceId, publicKey } = this.identity;
    const { challengeId, challenge } = await this.raw(session, '/challenge', { method:'POST', body:{ deviceId, publicKey } });
    const payload = `mochimono-signal-v1:${challengeId}:${challenge}:${deviceId}`;
    const { token } = await this.raw(session, '/register', {
      method:'POST', body:{ challengeId, deviceId, publicKey, signature:this.identity.sign(payload) }
    });
    if (!token) throw new Error('Friend signaling did not return a session token');
    session.token = token;
  }

  async request(path, options, session = this.currentSession()) {
    if (!session.token) await this.register(session);
    const token = session.token;
    try {
      return await this.raw(session, path, { ...options, token });
    } catch (error) {
      if (error.status !== 401) throw error;
      if (session.token === token) session.token = '';
      if (!session.token) await this.register(session);
      return this.raw(session, path, { ...options, token:session.token });
    }
  }

  async pollLoop() {
    while (true) {
      let session;
      try {
        session = this.currentSession();
        const { messages } = await this.request('/poll', undefined, session);
        for (const event of messages) {
          if (session.controller.signal.aborted) break;
          try { await this.onEvent(event); }
          catch (error) {
            console.warn('Friend signaling event failed:', error.message);
            await sleep(1_000);
          }
        }
      } catch {
        if (!session?.controller.signal.aborted) await sleep(5_000);
      }
    }
  }

  createPair(body) { return this.request('/pair/create', { method:'POST', body }); }
  joinPair(body) { return this.request('/pair/join', { method:'POST', body }); }
  ackPair(body) { return this.request('/pair/ack', { method:'POST', body }); }
  completePair(pairId) { return this.request('/pair/complete', { method:'POST', body:{ pairId } }); }
  revokePair(pairId) { return this.request('/pair/revoke', { method:'POST', body:{ pairId } }); }
  send(to, data) { return this.request('/send', { method:'POST', body:{ to, data } }); }
  presence(peers) { return this.request('/presence', { method:'POST', body:{ peers } }); }
}
