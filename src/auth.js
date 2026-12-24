// Authentication for the admin panel.
// Password may be stored in (priority order): D1 database -> KV namespace -> env var.
// The session token is an HMAC-signed value stored in an HttpOnly cookie.

import { storageGet, storagePut } from './storage.js';

const COOKIE_NAME = 'bjh_session';

/**
 * Resolve the effective admin password from D1, KV, Upstash Redis REST, External REST KV, R2/BUCKET, then env.
 * @param {Record<string, any>} env
 */
export async function resolvePassword(env) {
  const stored = await storageGet(env, 'password');
  if (stored.found && stored.value) return stored.value;
  return env.PASSWORD || '';
}

/**
 * Persist a new password to the highest-priority bound/external storage backend.
 * Returns the storage backend used, or null if only env is available.
 */
export async function savePassword(env, password) {
  const result = await storagePut(env, 'password', password);
  return result.backend || null;
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function tokenSecret(env, password) {
  return `${env.UUID || ''}:${password}:bjh`;
}

/**
 * Create a signed session token valid for `ttl` ms (default 7 days).
 */
export async function createToken(env, password, ttl = 7 * 24 * 3600 * 1000) {
  const exp = Date.now() + ttl;
  const payload = `${exp}`;
  const sig = await hmac(tokenSecret(env, password), payload);
  return `${payload}.${sig}`;
}

export async function verifyToken(env, token) {
  if (!token || !token.includes('.')) return false;
  const password = await resolvePassword(env);
  const [payload, sig] = token.split('.');
  const exp = Number(payload);
  if (!exp || exp < Date.now()) return false;
  const expected = await hmac(tokenSecret(env, password), payload);
  return timingSafeEqual(sig, expected);
}

export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

const loginAttempts = new Map();
const MAX_LOGIN_FAILURES = 8;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;

export function getClientIp(request) {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('eo-connecting-ip') ||
    request.headers.get('ali-cdn-real-ip') ||
    request.headers.get('x-real-ip') ||
    (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'unknown'
  );
}

export function isLoginRateLimited(clientIp) {
  const rec = loginAttempts.get(clientIp);
  if (!rec) return false;
  if (Date.now() - rec.firstAt > LOGIN_WINDOW_MS) {
    loginAttempts.delete(clientIp);
    return false;
  }
  return rec.count >= MAX_LOGIN_FAILURES;
}

export function recordLoginFailure(clientIp) {
  const now = Date.now();
  const rec = loginAttempts.get(clientIp);
  if (!rec || now - rec.firstAt > LOGIN_WINDOW_MS) {
    loginAttempts.set(clientIp, { count: 1, firstAt: now });
    return;
  }
  rec.count += 1;
}

export function clearLoginFailures(clientIp) {
  loginAttempts.delete(clientIp);
}

export function getCookie(request, name = COOKIE_NAME) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(new RegExp(`(?:^|; )${name}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}

export function isHttpsRequest(request) {
  if (!request) return true;
  const proto = request.headers?.get('x-forwarded-proto');
  if (proto) return proto.split(',')[0].trim().toLowerCase() === 'https';
  const cfVisitor = request.headers?.get('cf-visitor');
  if (cfVisitor) {
    try {
      const parsed = JSON.parse(cfVisitor);
      if (parsed && parsed.scheme) return String(parsed.scheme).toLowerCase() === 'https';
    } catch {
      if (/https/i.test(cfVisitor)) return true;
    }
  }
  const forwarded = request.headers?.get('forwarded');
  if (forwarded) {
    const match = forwarded.match(/(?:^|[;,\s])proto=([a-z]+)/i);
    if (match) return match[1].toLowerCase() === 'https';
  }
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return true;
  }
}

export function sessionCookie(token, maxAgeSec = 7 * 24 * 3600, request = null) {
  const attrs = isHttpsRequest(request) ? 'HttpOnly; Secure; SameSite=None' : 'HttpOnly; SameSite=Lax';
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; ${attrs}; Path=/; Max-Age=${maxAgeSec}`;
}

export function clearCookie(request = null) {
  const attrs = isHttpsRequest(request) ? 'HttpOnly; Secure; SameSite=None' : 'HttpOnly; SameSite=Lax';
  return `${COOKIE_NAME}=; ${attrs}; Path=/; Max-Age=0`;
}

export async function isAuthed(request, env) {
  const token = getCookie(request);
  return verifyToken(env, token);
}
