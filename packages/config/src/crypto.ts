import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './index.ts';

const scryptAsync = promisify(scrypt) as (p: string, s: Buffer, n: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('base64')}$${(await scryptAsync(password, salt, 64)).toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt = '', hash = ''] = stored.split('$');
  const expected = Buffer.from(hash, 'base64');
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64'), 64);
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

/** A random token with 256 bits of entropy. */
export const newToken = (prefix = ''): string => prefix + randomBytes(32).toString('base64url');

/** Tokens are random, so a fast hash is enough to store them. */
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(config().ENCRYPTION_KEY, 'base64'), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

export function decrypt(value: string): string {
  const { ENCRYPTION_KEY, ENCRYPTION_KEY_PREVIOUS } = config();
  const buf = Buffer.from(value, 'base64');
  for (const key of [ENCRYPTION_KEY, ENCRYPTION_KEY_PREVIOUS]) {
    if (!key) continue;
    try {
      const d = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64'), buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    } catch {
      // Try the previous key.
    }
  }
  throw new Error('A stored credential could not be decrypted. Check ENCRYPTION_KEY.');
}

const mac = (data: string): Buffer => createHmac('sha256', config().TOKEN_SECRET).update(data).digest();

const same = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

export interface ExecutionClaims {
  executionId: string;
  epoch: number;
  exp: number;
}

/** A token that lets one container act for one lease of one execution. */
export function signExecutionToken(executionId: string, epoch: number, ttlSeconds: number): string {
  const body = Buffer.from(JSON.stringify({ executionId, epoch, exp: Date.now() + ttlSeconds * 1000 })).toString('base64url');
  return `${body}.${mac(`exec:${body}`).toString('base64url')}`;
}

export function verifyExecutionToken(token: string): ExecutionClaims | null {
  const [body = '', sig = ''] = token.split('.');
  if (!same(Buffer.from(sig, 'base64url'), mac(`exec:${body}`))) return null;
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as ExecutionClaims;
  return claims.exp > Date.now() ? claims : null;
}

/** The secret a runtime expects from the worker. Derived, so it is never stored. */
export const runtimeToken = (runtimeId: string): string => mac(`runtime:${runtimeId}`).toString('base64url');

export const signWebhook = (secret: string, timestamp: string, body: string): string =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
