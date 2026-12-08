import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const options = { N:32768, maxmem:48 * 1024 * 1024 };
export const validPassword = value => typeof value === 'string' && value.length >= 12 && Buffer.byteLength(value) <= 256;

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await derive(password, salt, 32, options);
  return `${salt}:${key.toString('hex')}`;
}

export async function matchesPassword(password, hash) {
  if (typeof password !== 'string' || Buffer.byteLength(password) > 256) return false;
  const [salt, key] = hash.split(':');
  return timingSafeEqual(await derive(password, salt, 32, options), Buffer.from(key, 'hex'));
}
