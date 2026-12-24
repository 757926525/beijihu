import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isSafeExternalHttpUrl,
  storageGet,
  storagePut,
  checkAllStorageHealth,
  buildStorageSnapshot,
  saveBackupToR2,
  listR2Backups,
  restoreBackupFromR2,
} from '../src/storage.js';
import esaHandler from '../src/esa.js';
import { createApp } from '../src/app.js';
import { createToken } from '../src/auth.js';
import { camouflage } from '../src/camouflage.js';

function createMemoryKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, val) {
      store.set(key, String(val));
    },
  };
}

function createMemoryR2() {
  const objects = new Map();
  return {
    objects,
    async head(key) {
      return objects.has(key) ? { key, size: objects.get(key).body.length } : null;
    },
    async get(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.body.length,
        async text() {
          return entry.body;
        },
      };
    },
    async put(key, body) {
      objects.set(key, {
        body: typeof body === 'string' ? body : String(body),
        uploaded: new Date(),
      });
    },
    async list({ prefix = '' } = {}) {
      const matched = [];
      for (const [key, val] of objects.entries()) {
        if (key.startsWith(prefix)) {
          matched.push({ key, size: val.body.length, uploaded: val.uploaded });
        }
      }
      return { objects: matched };
    },
  };
}

test('esa.jsonc configures entry and assets directory for Aliyun ESA', () => {
  const esaConfigPath = resolve(process.cwd(), 'esa.jsonc');
  assert.equal(existsSync(esaConfigPath), true);
  const parsed = JSON.parse(readFileSync(esaConfigPath, 'utf8'));
  assert.equal(parsed.entry, './dist/esa.js');
  assert.equal(parsed.assets?.directory, './public');
  assert.equal(parsed.buildCommand, 'npm run build');
});

test('src/esa.js serves healthz cleanly with platform=esa and tcpSupported=false', async () => {
  const env = {
    UUID: '86c50e3a-5b87-49dd-bd20-03c7f2735e40',
    PASSWORD: 'strong-test-password',
  };
  const res = await esaHandler.fetch(new Request('https://esa.example.com/healthz'), env, null);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.platform, 'esa');
  assert.equal(data.configured, true);
  assert.equal(data.tcpSupported, false);
  assert.equal(data.udpRelaySupported, false);
});

test('isSafeExternalHttpUrl allows public HTTPS endpoints and blocks SSRF targets', () => {
  assert.equal(isSafeExternalHttpUrl('https://sample.upstash.io'), true);
  assert.equal(isSafeExternalHttpUrl('https://kv.example.com/v1'), true);
  assert.equal(isSafeExternalHttpUrl('http://127.0.0.1:6379'), false);
  assert.equal(isSafeExternalHttpUrl('http://localhost:8080'), false);
  assert.equal(isSafeExternalHttpUrl('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isSafeExternalHttpUrl('http://10.0.0.5/api'), false);
  assert.equal(isSafeExternalHttpUrl('http://192.168.1.10/api'), false);
  assert.equal(isSafeExternalHttpUrl('http://[::1]:8080'), false);
  assert.equal(isSafeExternalHttpUrl('file:///etc/passwd'), false);
  assert.equal(isSafeExternalHttpUrl('https://user:pass@example.com'), false);
});

test('storageGet/storagePut support KV, Upstash Redis REST, External REST KV, and R2/BUCKET', async () => {
  // 1. KV
  const kv = createMemoryKv();
  let putRes = await storagePut({ KV: kv }, 'runtime_settings', '{"timezone":"UTC"}');
  assert.equal(putRes.backend, 'KV');
  let getRes = await storageGet({ KV: kv }, 'runtime_settings');
  assert.equal(getRes.found, true);
  assert.equal(getRes.value, '{"timezone":"UTC"}');

  // 2. R2 / BUCKET
  const bucket = createMemoryR2();
  putRes = await storagePut({ BUCKET: bucket }, 'region_exits', '{"US":"proxyip.us.cmliussss.net"}');
  assert.equal(putRes.backend, 'R2 对象存储');
  getRes = await storageGet({ BUCKET: bucket }, 'region_exits');
  assert.equal(getRes.found, true);
  assert.equal(getRes.value, '{"US":"proxyip.us.cmliussss.net"}');

  // 3. Upstash Redis REST (mocked fetch)
  const origFetch = globalThis.fetch;
  const remoteMap = new Map();
  globalThis.fetch = async (url, init) => {
    const parsedUrl = String(url);
    if (parsedUrl.startsWith('https://mock-upstash.example.com')) {
      const cmd = JSON.parse(init.body);
      if (cmd[0] === 'PING') return new Response(JSON.stringify({ result: 'PONG' }), { status: 200 });
      if (cmd[0] === 'SET') {
        remoteMap.set(cmd[1], cmd[2]);
        return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
      }
      if (cmd[0] === 'GET') {
        return new Response(JSON.stringify({ result: remoteMap.get(cmd[1]) ?? null }), { status: 200 });
      }
    }
    if (parsedUrl.startsWith('https://mock-extkv.example.com/')) {
      const key = parsedUrl.slice('https://mock-extkv.example.com/'.length);
      if (init?.method === 'PUT') {
        remoteMap.set(key, init.body);
        return new Response('OK', { status: 200 });
      }
      return remoteMap.has(key)
        ? new Response(remoteMap.get(key), { status: 200 })
        : new Response('Not Found', { status: 404 });
    }
    throw new Error('Unexpected fetch: ' + parsedUrl);
  };

  try {
    const upEnv = {
      UPSTASH_REDIS_REST_URL: 'https://mock-upstash.example.com',
      UPSTASH_REDIS_REST_TOKEN: 'secret-token',
    };
    putRes = await storagePut(upEnv, 'test_key', 'upstash-val');
    assert.equal(putRes.backend, 'Upstash Redis');
    getRes = await storageGet(upEnv, 'test_key');
    assert.equal(getRes.value, 'upstash-val');

    const extEnv = {
      EXTERNAL_KV_URL: 'https://mock-extkv.example.com',
      EXTERNAL_KV_TOKEN: 'ext-token',
    };
    putRes = await storagePut(extEnv, 'ext_key', 'ext-val');
    assert.equal(putRes.backend, '外部 REST KV');
    getRes = await storageGet(extEnv, 'ext_key');
    assert.equal(getRes.value, 'ext-val');

    const health = await checkAllStorageHealth({
      KV: kv,
      BUCKET: bucket,
      ...upEnv,
      ...extEnv,
    });
    assert.equal(health.kv.state, 'connected');
    assert.equal(health.r2.state, 'connected');
    assert.equal(health.upstash.state, 'connected');
    assert.equal(health.externalKv.state, 'connected');

    // SSRF URL must be flagged as error without invoking fetch
    const badHealth = await checkAllStorageHealth({
      UPSTASH_REDIS_REST_URL: 'http://127.0.0.1:8080',
      UPSTASH_REDIS_REST_TOKEN: 'tok',
      EXTERNAL_KV_URL: 'http://169.254.169.254/latest/meta-data',
    });
    assert.equal(badHealth.upstash.state, 'error');
    assert.equal(badHealth.externalKv.state, 'error');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('R2 backup/list/restore works and rejects path traversal keys', async () => {
  const bucket = createMemoryR2();
  const env = { BUCKET: bucket };
  const snapshot = buildStorageSnapshot({
    runtimeSettings: { timezone: 'Asia/Tokyo' },
    regionExits: { JP: 'proxyip.jp.cmliussss.net' },
  });
  const saved = await saveBackupToR2(env, snapshot);
  assert.ok(saved.key.endsWith('.json'));

  const list = await listR2Backups(env);
  assert.equal(list.length, 1);
  assert.equal(list[0].key, saved.key);

  const restored = await restoreBackupFromR2(env, saved.key);
  assert.equal(restored.snapshot.runtimeSettings.timezone, 'Asia/Tokyo');

  await assert.rejects(() => restoreBackupFromR2(env, '../secrets.json'));
});

test('/api/storage-backup enforces auth and omits secret env values from exported snapshot', async () => {
  const bucket = createMemoryR2();
  const kv = createMemoryKv();
  const env = {
    UUID: '86c50e3a-5b87-49dd-bd20-03c7f2735e40',
    PASSWORD: 'super-secret-password',
    UPSTASH_REDIS_REST_TOKEN: 'super-secret-token',
    BUCKET: bucket,
    KV: kv,
  };
  const app = createApp({
    connect: () => {
      throw new Error('unused');
    },
    platform: 'cloudflare',
  });

  // Unauthenticated must be rejected with 401
  const unauthRes = await app.handleFetch(new Request('https://example.com/api/storage-backup'), env);
  assert.equal(unauthRes.status, 401);

  const token = await createToken(env, env.PASSWORD);
  const authHeaders = {
    Cookie: `bjh_session=${token}`,
    Origin: 'https://example.com',
    'content-type': 'application/json',
  };

  // Export JSON backup omits sensitive secrets
  const exportRes = await app.handleFetch(
    new Request('https://example.com/api/storage-backup', { headers: { Cookie: authHeaders.Cookie } }),
    env,
  );
  assert.equal(exportRes.status, 200);
  const exportedText = await exportRes.text();
  assert.equal(exportedText.includes('super-secret-password'), false);
  assert.equal(exportedText.includes('super-secret-token'), false);
  assert.equal(exportedText.includes(env.UUID), false);

  // Save & restore snapshot in R2
  const saveRes = await app.handleFetch(
    new Request('https://example.com/api/storage-backup', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'save-r2' }),
    }),
    env,
  );
  assert.equal(saveRes.status, 200);
  const savedData = await saveRes.json();
  assert.equal(savedData.ok, true);
  assert.equal(savedData.backups.length, 1);

  const restoreRes = await app.handleFetch(
    new Request('https://example.com/api/storage-backup', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'restore-r2', key: savedData.saved.key }),
    }),
    env,
  );
  assert.equal(restoreRes.status, 200);
  const restoreData = await restoreRes.json();
  assert.equal(restoreData.ok, true);
});

test('camouflage blocks SSRF FAKE_WEBSITE loopback targets', async () => {
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error('Should not have called fetch for loopback FAKE_WEBSITE');
  };
  try {
    const res = await camouflage(
      new Request('https://example.com/'),
      { FAKE_WEBSITE: 'http://127.0.0.1:8080' },
      new URL('https://example.com/'),
    );
    assert.equal(fetchCalled, false);
    assert.equal(res.status, 200);
  } finally {
    globalThis.fetch = origFetch;
  }
});
