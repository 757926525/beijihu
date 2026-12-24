// Edge-safe unified storage adapter (zero `node:*`, zero `cloudflare:sockets` imports).
// Supports:
//   1. Cloudflare D1 database binding (`env.DB`)
//   2. Cloudflare KV or Node disk KV binding (`env.KV`)
//   3. Upstash Redis REST API (`env.UPSTASH_REDIS_REST_URL` + `env.UPSTASH_REDIS_REST_TOKEN`)
//   4. Generic External HTTP REST KV (`env.EXTERNAL_KV_URL` + optional `env.EXTERNAL_KV_TOKEN`)
//   5. Cloudflare R2 / Object Storage Bucket binding (`env.R2` or `env.BUCKET`)

const DEFAULT_HTTP_TIMEOUT_MS = 3500;
const DEFAULT_R2_PREFIX = 'beijihu/';
const MAX_BACKUP_KEY_LEN = 120;

function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (host.includes(':')) {
    if (
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host === '::' ||
      host.startsWith('::ffff:127.') ||
      host.startsWith('::ffff:10.') ||
      host.startsWith('::ffff:169.254.') ||
      host.startsWith('::ffff:192.168.')
    ) {
      return true;
    }
    return false;
  }
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Validate that a server-side outbound HTTP URL uses http/https and does not target
 * loopback, RFC1918 private, link-local, or cloud metadata addresses (SSRF protection).
 */
export function isSafeExternalHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (isPrivateOrLocalHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export function getR2Binding(env = {}) {
  const bucket = env?.R2 || env?.BUCKET || null;
  if (bucket && typeof bucket.get === 'function' && typeof bucket.put === 'function') {
    return bucket;
  }
  return null;
}

function getR2Prefix(env = {}) {
  const raw = String(env?.R2_BACKUP_PREFIX || DEFAULT_R2_PREFIX).trim();
  const safe = raw.replace(/^\/+/, '').replace(/[^a-zA-Z0-9/_-]/g, '');
  if (!safe) return DEFAULT_R2_PREFIX;
  return safe.endsWith('/') ? safe : `${safe}/`;
}

function getUpstashConfig(env = {}) {
  const url = String(env?.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
  const token = String(env?.UPSTASH_REDIS_REST_TOKEN || '').trim();
  if (!url || !token) return null;
  if (!isSafeExternalHttpUrl(url)) return { invalidUrl: true, url };
  return { url, token };
}

function getExternalKvConfig(env = {}) {
  const url = String(env?.EXTERNAL_KV_URL || '').trim().replace(/\/+$/, '');
  const token = String(env?.EXTERNAL_KV_TOKEN || '').trim();
  if (!url) return null;
  if (!isSafeExternalHttpUrl(url)) return { invalidUrl: true, url };
  return { url, token };
}

function timeoutSignal(ms = DEFAULT_HTTP_TIMEOUT_MS) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

async function upstashCommand(cfg, commandArgs) {
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(commandArgs),
    signal: timeoutSignal(),
  });
  if (!res.ok) {
    throw new Error(`Upstash HTTP ${res.status}`);
  }
  const data = await res.json();
  if (data && data.error) {
    throw new Error(String(data.error));
  }
  return data ? data.result : null;
}

function buildExternalKvHeaders(cfg, extra = {}) {
  const headers = { ...extra };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  return headers;
}

function safeStorageKey(key) {
  return `beijihu:${String(key || '').replace(/[^a-zA-Z0-9_:-]/g, '_')}`;
}

export function hasPersistentStorage(env = {}) {
  if (env?.DB && typeof env.DB.prepare === 'function') return true;
  if (env?.KV && typeof env.KV.get === 'function') return true;
  const up = getUpstashConfig(env);
  if (up && !up.invalidUrl) return true;
  const ext = getExternalKvConfig(env);
  if (ext && !ext.invalidUrl) return true;
  if (getR2Binding(env)) return true;
  return false;
}

export function getStorageBackendLabel(env = {}) {
  if (env?.DB && typeof env.DB.prepare === 'function') return 'D1 数据库';
  if (env?.KV && typeof env.KV.get === 'function') return 'KV 存储';
  const up = getUpstashConfig(env);
  if (up && !up.invalidUrl) return 'Upstash Redis (外部 REST)';
  const ext = getExternalKvConfig(env);
  if (ext && !ext.invalidUrl) return '外部 REST KV';
  if (getR2Binding(env)) return 'R2 / 对象存储桶';
  return '环境变量 (PASSWORD)';
}

/**
 * Read a string value by key across all bound/external storage backends.
 * Returns `{ found, value, backend, persistent }`.
 */
export async function storageGet(env = {}, key) {
  const safeKey = String(key || '').trim();
  if (!safeKey) return { found: false, value: null, backend: null, persistent: false };

  let firstPersistentBackend = null;

  if (env.DB && typeof env.DB.prepare === 'function') {
    firstPersistentBackend = firstPersistentBackend || 'D1';
    try {
      const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?')
        .bind(safeKey)
        .first();
      if (row && row.value !== undefined && row.value !== null && String(row.value) !== '') {
        return { found: true, value: String(row.value), backend: 'D1', persistent: true };
      }
    } catch {
      // settings table may not exist yet; continue probing fallbacks
    }
  }

  if (env.KV && typeof env.KV.get === 'function') {
    firstPersistentBackend = firstPersistentBackend || 'KV';
    try {
      const val = await env.KV.get(safeKey);
      if (val !== undefined && val !== null && String(val) !== '') {
        return { found: true, value: String(val), backend: 'KV', persistent: true };
      }
    } catch {
      // ignore and fall through
    }
  }

  const upstash = getUpstashConfig(env);
  if (upstash && !upstash.invalidUrl) {
    firstPersistentBackend = firstPersistentBackend || 'Upstash Redis';
    try {
      const val = await upstashCommand(upstash, ['GET', safeStorageKey(safeKey)]);
      if (val !== undefined && val !== null && String(val) !== '') {
        return { found: true, value: String(val), backend: 'Upstash Redis', persistent: true };
      }
    } catch {
      // ignore and fall through
    }
  }

  const extKv = getExternalKvConfig(env);
  if (extKv && !extKv.invalidUrl) {
    firstPersistentBackend = firstPersistentBackend || '外部 REST KV';
    try {
      const res = await fetch(`${extKv.url}/${encodeURIComponent(safeStorageKey(safeKey))}`, {
        method: 'GET',
        headers: buildExternalKvHeaders(extKv),
        signal: timeoutSignal(),
      });
      if (res.ok) {
        const text = await res.text();
        if (text) {
          return { found: true, value: text, backend: '外部 REST KV', persistent: true };
        }
      }
    } catch {
      // ignore and fall through
    }
  }

  const r2 = getR2Binding(env);
  if (r2) {
    firstPersistentBackend = firstPersistentBackend || 'R2 对象存储';
    try {
      const obj = await r2.get(`${getR2Prefix(env)}state/${safeKey}.json`);
      if (obj) {
        const text = typeof obj.text === 'function' ? await obj.text() : String(obj);
        if (text) {
          return { found: true, value: text, backend: 'R2 对象存储', persistent: true };
        }
      }
    } catch {
      // ignore and fall through
    }
  }

  return {
    found: false,
    value: null,
    backend: firstPersistentBackend,
    persistent: Boolean(firstPersistentBackend),
  };
}

/**
 * Persist a string value by key into the highest-priority available storage backend.
 * Returns `{ backend, persistent }`.
 */
export async function storagePut(env = {}, key, value) {
  const safeKey = String(key || '').trim();
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  if (!safeKey) return { backend: null, persistent: false };

  if (env.DB && typeof env.DB.prepare === 'function') {
    try {
      await env.DB.prepare(
        'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)',
      ).run();
      await env.DB.prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
        .bind(safeKey, serialized)
        .run();
      return { backend: 'D1', persistent: true };
    } catch {
      // fall through
    }
  }

  if (env.KV && typeof env.KV.put === 'function') {
    try {
      await env.KV.put(safeKey, serialized);
      return { backend: 'KV', persistent: true };
    } catch {
      // fall through
    }
  }

  const upstash = getUpstashConfig(env);
  if (upstash && !upstash.invalidUrl) {
    try {
      await upstashCommand(upstash, ['SET', safeStorageKey(safeKey), serialized]);
      return { backend: 'Upstash Redis', persistent: true };
    } catch {
      // fall through
    }
  }

  const extKv = getExternalKvConfig(env);
  if (extKv && !extKv.invalidUrl) {
    try {
      const res = await fetch(`${extKv.url}/${encodeURIComponent(safeStorageKey(safeKey))}`, {
        method: 'PUT',
        headers: buildExternalKvHeaders(extKv, { 'content-type': 'text/plain;charset=utf-8' }),
        body: serialized,
        signal: timeoutSignal(),
      });
      if (res.ok) {
        return { backend: '外部 REST KV', persistent: true };
      }
    } catch {
      // fall through
    }
  }

  const r2 = getR2Binding(env);
  if (r2) {
    try {
      await r2.put(`${getR2Prefix(env)}state/${safeKey}.json`, serialized, {
        httpMetadata: { contentType: 'application/json;charset=utf-8' },
      });
      return { backend: 'R2 对象存储', persistent: true };
    } catch {
      // fall through
    }
  }

  return { backend: null, persistent: false };
}

/**
 * Perform live connectivity & latency probes for KV, D1, R2/Bucket, Upstash Redis REST, and External HTTP KV.
 */
export async function checkAllStorageHealth(env = {}, platform = 'cloudflare') {
  const isDiskKv = Boolean(env.KV_FILE || env.DATA_DIR || platform === 'docker');

  const checkKv = async () => {
    if (!env.KV || typeof env.KV.get !== 'function') {
      return {
        bound: false,
        ok: false,
        state: 'unbound',
        kind: isDiskKv ? '磁盘 KV' : 'KV 存储',
        latencyMs: null,
        label: '未绑定（使用环境变量/内存）',
      };
    }
    const startedAt = Date.now();
    try {
      await env.KV.get('__health_check__');
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        bound: true,
        ok: true,
        state: 'connected',
        kind: isDiskKv ? '磁盘 KV' : 'KV 存储',
        latencyMs,
        label: `${isDiskKv ? '磁盘 KV' : 'KV'} 已连接 (${latencyMs}ms)`,
      };
    } catch (err) {
      return {
        bound: true,
        ok: false,
        state: 'error',
        kind: isDiskKv ? '磁盘 KV' : 'KV 存储',
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: String(err?.message || err),
        label: `KV 连接异常: ${String(err?.message || err).slice(0, 60)}`,
      };
    }
  };

  const checkDb = async () => {
    if (!env.DB || typeof env.DB.prepare !== 'function') {
      return {
        bound: false,
        ok: false,
        state: 'unbound',
        kind: 'D1 数据库',
        latencyMs: null,
        label: '未绑定（可选）',
      };
    }
    const startedAt = Date.now();
    try {
      await env.DB.prepare('SELECT 1 AS ok').first();
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        bound: true,
        ok: true,
        state: 'connected',
        kind: 'D1 数据库',
        latencyMs,
        label: `D1 数据库已连接 (${latencyMs}ms)`,
      };
    } catch (err) {
      return {
        bound: true,
        ok: false,
        state: 'error',
        kind: 'D1 数据库',
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: String(err?.message || err),
        label: `数据库连接异常: ${String(err?.message || err).slice(0, 60)}`,
      };
    }
  };

  const checkR2 = async () => {
    const r2 = getR2Binding(env);
    if (!r2) {
      return {
        bound: false,
        ok: false,
        state: 'unbound',
        kind: 'R2 / 对象存储桶',
        latencyMs: null,
        label: '未绑定（支持 JSON 备份/导出）',
      };
    }
    const startedAt = Date.now();
    try {
      const probeKey = `${getR2Prefix(env)}__health_check__.json`;
      if (typeof r2.head === 'function') {
        await r2.head(probeKey);
      } else {
        await r2.get(probeKey);
      }
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        bound: true,
        ok: true,
        state: 'connected',
        kind: 'R2 / 对象存储桶',
        latencyMs,
        label: `R2 对象存储已连接 (${latencyMs}ms)`,
      };
    } catch (err) {
      return {
        bound: true,
        ok: false,
        state: 'error',
        kind: 'R2 / 对象存储桶',
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: String(err?.message || err),
        label: `R2 连接异常: ${String(err?.message || err).slice(0, 60)}`,
      };
    }
  };

  const checkUpstash = async () => {
    const cfg = getUpstashConfig(env);
    if (!cfg) {
      return {
        bound: false,
        ok: false,
        state: 'unbound',
        kind: 'Upstash Redis REST',
        latencyMs: null,
        label: '未配置（可选，跨平台通用）',
      };
    }
    if (cfg.invalidUrl) {
      return {
        bound: true,
        ok: false,
        state: 'error',
        kind: 'Upstash Redis REST',
        latencyMs: null,
        error: 'URL 不合法或指向内网/回环地址',
        label: 'Upstash URL 安全校验未通过',
      };
    }
    const startedAt = Date.now();
    try {
      await upstashCommand(cfg, ['PING']);
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        bound: true,
        ok: true,
        state: 'connected',
        kind: 'Upstash Redis REST',
        latencyMs,
        label: `Upstash Redis 已连接 (${latencyMs}ms)`,
      };
    } catch (err) {
      return {
        bound: true,
        ok: false,
        state: 'error',
        kind: 'Upstash Redis REST',
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: String(err?.message || err),
        label: `Upstash 连接异常: ${String(err?.message || err).slice(0, 60)}`,
      };
    }
  };

  const checkExternalKv = async () => {
    const cfg = getExternalKvConfig(env);
    if (!cfg) {
      return {
        bound: false,
        ok: false,
        state: 'unbound',
        kind: '外部 REST KV',
        latencyMs: null,
        label: '未配置（可选，支持自建 KV API）',
      };
    }
    if (cfg.invalidUrl) {
      return {
        bound: true,
        ok: false,
        state: 'error',
        kind: '外部 REST KV',
        latencyMs: null,
        error: 'URL 不合法或指向内网/回环地址',
        label: '外部 KV URL 安全校验未通过',
      };
    }
    const startedAt = Date.now();
    try {
      const res = await fetch(`${cfg.url}/${encodeURIComponent(safeStorageKey('__health_check__'))}`, {
        method: 'GET',
        headers: buildExternalKvHeaders(cfg),
        signal: timeoutSignal(),
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (res.ok || res.status === 404) {
        return {
          bound: true,
          ok: true,
          state: 'connected',
          kind: '外部 REST KV',
          latencyMs,
          label: `外部 REST KV 已连接 (${latencyMs}ms)`,
        };
      }
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      return {
        bound: true,
        ok: false,
        state: 'error',
        kind: '外部 REST KV',
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: String(err?.message || err),
        label: `外部 KV 异常: ${String(err?.message || err).slice(0, 60)}`,
      };
    }
  };

  const [kv, db, r2, upstash, externalKv] = await Promise.all([
    checkKv(),
    checkDb(),
    checkR2(),
    checkUpstash(),
    checkExternalKv(),
  ]);

  return {
    kv,
    db,
    r2,
    upstash,
    externalKv,
    activeBackend: getStorageBackendLabel(env),
    anyPersistent: hasPersistentStorage(env),
    checkedAt: new Date().toISOString(),
  };
}

export function buildStorageSnapshot({
  runtimeSettings = {},
  regionExits = {},
  warpHistory = [],
  vpsWgState = null,
} = {}) {
  return {
    schema: 'beijihu-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    runtimeSettings,
    regionExits,
    warpHistory: Array.isArray(warpHistory) ? warpHistory : [],
    vpsWgState: vpsWgState && typeof vpsWgState === 'object' ? vpsWgState : null,
  };
}

function sanitizeBackupKey(env, rawKey) {
  const prefix = `${getR2Prefix(env)}backups/`;
  const clean = String(rawKey || '').trim().slice(0, MAX_BACKUP_KEY_LEN);
  if (!clean) return '';
  const normalized = clean.startsWith(prefix) ? clean : `${prefix}${clean.replace(/^\/+/, '')}`;
  if (!normalized.startsWith(prefix) || normalized.includes('..') || !normalized.endsWith('.json')) {
    return '';
  }
  return normalized;
}

export async function saveBackupToR2(env = {}, snapshot = {}) {
  const r2 = getR2Binding(env);
  if (!r2) {
    throw new Error('当前未绑定 R2 / 对象存储桶（变量名需为 R2 或 BUCKET）。');
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const key = `${getR2Prefix(env)}backups/backup-${stamp}.json`;
  const body = JSON.stringify(snapshot, null, 2);
  await r2.put(key, body, {
    httpMetadata: { contentType: 'application/json;charset=utf-8' },
  });
  return { key, size: body.length, exportedAt: snapshot.exportedAt || new Date().toISOString() };
}

export async function listR2Backups(env = {}) {
  const r2 = getR2Binding(env);
  if (!r2 || typeof r2.list !== 'function') {
    return [];
  }
  const prefix = `${getR2Prefix(env)}backups/`;
  const listed = await r2.list({ prefix, limit: 30 });
  const objects = Array.isArray(listed?.objects) ? listed.objects : [];
  return objects
    .filter((obj) => obj && typeof obj.key === 'string' && obj.key.endsWith('.json'))
    .map((obj) => ({
      key: obj.key,
      name: obj.key.slice(prefix.length),
      size: Number(obj.size || 0),
      uploaded: obj.uploaded ? new Date(obj.uploaded).toISOString() : '',
    }))
    .sort((a, b) => String(b.uploaded || b.name).localeCompare(String(a.uploaded || a.name)));
}

export async function restoreBackupFromR2(env = {}, rawKey) {
  const r2 = getR2Binding(env);
  if (!r2) {
    throw new Error('当前未绑定 R2 / 对象存储桶（变量名需为 R2 或 BUCKET）。');
  }
  const key = sanitizeBackupKey(env, rawKey);
  if (!key) {
    throw new Error('备份文件路径无效。');
  }
  const obj = await r2.get(key);
  if (!obj) {
    throw new Error('未在对象存储桶中找到该备份文件。');
  }
  const text = typeof obj.text === 'function' ? await obj.text() : String(obj);
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('备份文件格式无效。');
  }
  return { key, snapshot: parsed };
}
