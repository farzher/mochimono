import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { hashPassword, matchesPassword, validPassword } from './lib/account-password.js';
import { cookie } from './lib/server-http.js';

const id = () => randomBytes(16).toString('hex');
const digest = value => createHash('sha256').update(value).digest('hex');
const usernameOf = value => typeof value === 'string' ? value.trim().toLowerCase().slice(0, 65) : '';
const invalid = (message, status = 400) => Object.assign(new Error(message), { status });
const sessionCookie = '__Host-mochimono';
export const browserCookie = (value, seconds) => `${sessionCookie}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${seconds}`;

function validateUsername(value) {
  const username = usernameOf(value);
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(username)) throw invalid('Use 2–64 letters, numbers, dots, underscores, or hyphens for the username');
  return username;
}

function validateQuota(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw invalid('Storage limit must be a positive number of bytes');
  return bytes;
}

export async function openAccounts(root) {
  const db = new DatabaseSync(join(root, 'accounts.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','user')), enabled INTEGER NOT NULL DEFAULT 1,
      quotaBytes INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES accounts(id),
      kind TEXT NOT NULL CHECK (kind IN ('browser','device')), expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_account ON sessions(accountId);
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
  `);
  if (!db.prepare("SELECT 1 FROM accounts WHERE role='admin'").get()) {
    if (!validPassword(process.env.MOCHIMONO_ADMIN_PASSWORD)) throw new Error('Set MOCHIMONO_ADMIN_PASSWORD (at least 12 characters) for first start');
    db.prepare("INSERT INTO accounts(id, username, password, role, quotaBytes) VALUES (?, ?, ?, 'admin', 0)")
      .run(id(), validateUsername(process.env.MOCHIMONO_ADMIN_USERNAME), await hashPassword(process.env.MOCHIMONO_ADMIN_PASSWORD));
  }
  const dummyHash = await hashPassword(randomBytes(24).toString('hex'));
  const byName = db.prepare('SELECT * FROM accounts WHERE username=?');
  const byId = db.prepare('SELECT * FROM accounts WHERE id=?');
  const removeSession = db.prepare('DELETE FROM sessions WHERE hash=?');
  const removeSessions = db.prepare('DELETE FROM sessions WHERE accountId=?');
  const session = db.prepare('SELECT a.*, s.hash AS sessionHash, s.kind FROM sessions s JOIN accounts a ON s.accountId=a.id WHERE s.hash=? AND s.kind=? AND s.expires>? AND a.enabled=1');
  const prune = db.prepare('DELETE FROM sessions WHERE expires<=?');
  prune.run(Date.now());
  setInterval(() => prune.run(Date.now()), 15 * 60_000).unref();
  let pendingHashes = 0;
  let windowEnd = 0;
  let totalAttempts = 0;
  const attempts = new Map();

  async function limited(work) {
    if (pendingHashes >= 2) throw invalid('Try again shortly', 429);
    pendingHashes++;
    try { return await work(); }
    finally { pendingHashes--; }
  }

  async function createHashFor(password) {
    if (!validPassword(password)) throw invalid('Use a password of at least 12 characters and at most 256 bytes');
    return limited(() => hashPassword(password));
  }

  function authenticate(req) {
    const authorization = req.headers.authorization;
    const token = authorization !== undefined ? /^Bearer ([a-f0-9]{64})$/.exec(authorization)?.[1] : cookie(req, sessionCookie);
    if (!/^[a-f0-9]{64}$/.test(token || '')) return null;
    return session.get(digest(token), authorization === undefined ? 'browser' : 'device', Date.now()) || null;
  }

  async function login(body, kind, previous) {
    const username = usernameOf(body?.username);
    const now = Date.now();
    if (now >= windowEnd) {
      windowEnd = now + 60_000;
      totalAttempts = 0;
      attempts.clear();
    }
    if (totalAttempts >= 60 || (attempts.get(username) || 0) >= 8) throw invalid('Too many attempts. Try again in a minute', 429);
    totalAttempts++;
    attempts.set(username, (attempts.get(username) || 0) + 1);
    const account = byName.get(username);
    const valid = await limited(() => matchesPassword(body?.password, account?.password ?? dummyHash));
    const current = account && byId.get(account.id);
    if (!valid || !current?.enabled || current.password !== account.password || (kind === 'device' && current.role !== 'user')) {
      throw invalid('Invalid username or password', 401);
    }
    attempts.delete(username);
    const seconds = kind === 'device' ? 180 * 86400 : current.role === 'admin' ? 2 * 3600 : 12 * 3600;
    const token = randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(digest(token), current.id, kind, Date.now() + seconds * 1000);
    if (kind === 'browser' && previous?.kind === 'browser') removeSession.run(previous.sessionHash);
    db.prepare(`DELETE FROM sessions WHERE rowid IN (
      SELECT rowid FROM sessions WHERE accountId=? AND kind=? ORDER BY rowid DESC LIMIT -1 OFFSET 32
    )`).run(current.id, kind);
    return { token, seconds, username, role:current.role };
  }

  function assertCurrent(account) {
    const current = session.get(account.sessionHash, account.kind, Date.now());
    if (!current) throw invalid('Sign in again', 401);
    return current;
  }

  return {
    authenticate, login, assertCurrent,
    verifyPassword: (account, password) => limited(() => matchesPassword(password, account.password)),
    revoke: account => { if (account) removeSession.run(account.sessionHash); },
    list: () => db.prepare("SELECT id, username, enabled, quotaBytes FROM accounts WHERE role='user' ORDER BY username").all(),
    async create(admin, body) {
      const username = validateUsername(body?.username);
      const quota = validateQuota(body?.quotaBytes);
      const password = await createHashFor(body?.password);
      assertCurrent(admin);
      if (byName.get(username)) throw invalid('Username already exists', 409);
      db.prepare("INSERT INTO accounts(id, username, password, quotaBytes, role) VALUES (?, ?, ?, ?, 'user')").run(id(), username, password, quota);
    },
    async update(admin, accountId, body) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Invalid account update');
      const password = body.password === undefined ? null : await createHashFor(body.password);
      assertCurrent(admin);
      const account = byId.get(accountId);
      if (account?.role !== 'user') throw invalid('Account not found', 404);
      const quota = body.quotaBytes === undefined ? account.quotaBytes : validateQuota(body.quotaBytes);
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw invalid('Invalid account status');
      const enabled = body.enabled === undefined ? account.enabled : Number(body.enabled);
      const revoke = !enabled || password || body.revokeSessions === true;
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE accounts SET quotaBytes=?, enabled=?, password=? WHERE id=?').run(quota, enabled, password ?? account.password, accountId);
        if (revoke) removeSessions.run(accountId);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return Boolean(revoke || quota !== account.quotaBytes);
    },
    async changeAdminPassword(admin, body) {
      if (!await limited(() => matchesPassword(body?.currentPassword, admin.password))) throw invalid('Invalid current password', 401);
      const password = await createHashFor(body?.password);
      assertCurrent(admin);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE accounts SET password=? WHERE id=?').run(password, admin.id);
        removeSessions.run(admin.id);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  };
}
