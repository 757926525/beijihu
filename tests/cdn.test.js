import test from 'node:test';
import assert from 'node:assert/strict';
import { getClientIp } from '../src/auth.js';
import { buildNodes } from '../src/nodes.js';
import { createApp, detectCdnRequestContext } from '../src/app.js';

const UUID = 'a34b12f8-13c4-4a6b-9d32-8b7f34767c10';

test('getClientIp extracts real client IP across Cloudflare, Tencent EdgeOne, Aliyun CDN, and proxies', () => {
  assert.equal(
    getClientIp(new Request('https://example.com', { headers: { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9' } })),
    '1.2.3.4',
  );
  assert.equal(
    getClientIp(new Request('https://example.com', { headers: { 'eo-connecting-ip': '2.3.4.5', 'x-forwarded-for': '9.9.9.9' } })),
    '2.3.4.5',
  );
  assert.equal(
    getClientIp(new Request('https://example.com', { headers: { 'ali-cdn-real-ip': '3.4.5.6', 'x-forwarded-for': '9.9.9.9' } })),
    '3.4.5.6',
  );
  assert.equal(
    getClientIp(new Request('https://example.com', { headers: { 'x-real-ip': '4.5.6.7', 'x-forwarded-for': '9.9.9.9' } })),
    '4.5.6.7',
  );
  assert.equal(
    getClientIp(new Request('https://example.com', { headers: { 'x-forwarded-for': '5.6.7.8, 10.0.0.1' } })),
    '5.6.7.8',
  );
});

test('detectCdnRequestContext detects Cloudflare POP, Tencent EdgeOne, Aliyun CDN/ESA, generic CDN, proxy, and direct', () => {
  const cf = detectCdnRequestContext(
    new Request('https://example.com', {
      headers: {
        'cf-ray': '8f1234567890abcd-SJC',
        'cf-connecting-ip': '198.51.100.10',
      },
    }),
  );
  assert.equal(cf.viaCdn, true);
  assert.equal(cf.viaCloudflare, true);
  assert.equal(cf.provider, 'cloudflare');
  assert.equal(cf.pop, 'SJC');
  assert.equal(cf.clientIpHeader, 'cf-connecting-ip');
  assert.match(cf.label, /SJC/);

  const tx = detectCdnRequestContext(
    new Request('https://example.com', {
      headers: {
        'eo-connecting-ip': '198.51.100.11',
        'x-nws-log-uuid': 'abc-123-def',
      },
    }),
  );
  assert.equal(tx.viaCdn, true);
  assert.equal(tx.viaCloudflare, false);
  assert.equal(tx.provider, 'tencent');
  assert.equal(tx.clientIpHeader, 'eo-connecting-ip');
  assert.match(tx.traceHeader, /abc-123-def/);

  const ali = detectCdnRequestContext(
    new Request('https://example.com', {
      headers: {
        'ali-cdn-real-ip': '198.51.100.12',
        eagleid: '1234567890abcdef',
      },
    }),
  );
  assert.equal(ali.viaCdn, true);
  assert.equal(ali.viaCloudflare, false);
  assert.equal(ali.provider, 'aliyun');
  assert.equal(ali.clientIpHeader, 'ali-cdn-real-ip');
  assert.match(ali.traceHeader, /1234567890abcdef/);

  const generic = detectCdnRequestContext(
    new Request('https://example.com', {
      headers: { 'cdn-loop': 'fastly' },
    }),
  );
  assert.equal(generic.viaCdn, true);
  assert.equal(generic.provider, 'generic-cdn');

  const proxy = detectCdnRequestContext(
    new Request('https://example.com', {
      headers: { 'x-real-ip': '203.0.113.5' },
    }),
  );
  assert.equal(proxy.viaCdn, false);
  assert.equal(proxy.provider, 'reverse-proxy');

  const direct = detectCdnRequestContext(new Request('https://example.com'));
  assert.equal(direct.viaCdn, false);
  assert.equal(direct.provider, 'direct');
});

test('buildNodes reports honest cdnConfigured, cdnRole, and cdnSummary metadata', () => {
  const unconfigured = buildNodes({
    uuid: UUID,
    host: 'origin.example.com',
    cdn: 'all',
    count: 6,
  });
  const txFallback = unconfigured.vless.filter((n) => n.cdn === 'tencent');
  const aliFallback = unconfigured.vless.filter((n) => n.cdn === 'aliyun');
  assert.ok(txFallback.length > 0 && txFallback.every((n) => n.cdnConfigured === false && n.cdnRole === 'unconfigured-fallback'));
  assert.ok(aliFallback.length > 0 && aliFallback.every((n) => n.cdnConfigured === false && n.cdnRole === 'unconfigured-fallback'));
  assert.equal(unconfigured.cdnSummary.find((s) => s.provider === 'tencent')?.configured, false);
  assert.equal(unconfigured.cdnSummary.find((s) => s.provider === 'aliyun')?.configured, false);

  const configured = buildNodes({
    uuid: UUID,
    host: 'origin.example.com',
    cdn: 'all',
    count: 6,
    preferred: 'direct',
    tencentDomain: 'tx.example.com',
    tencentPreferredIPs: '119.29.29.29:443#TX-Edge',
    aliyunDomain: 'ali.example.com',
  });
  const cfNodes = configured.vless.filter((n) => n.cdn === 'cloudflare');
  const txNodes = configured.vless.filter((n) => n.cdn === 'tencent');
  const aliNodes = configured.vless.filter((n) => n.cdn === 'aliyun');
  assert.ok(cfNodes.every((n) => n.cdnConfigured === true && n.cdnRole === 'origin-direct'));
  assert.ok(txNodes.every((n) => n.cdnConfigured === true && n.cdnRole === 'cdn-preferred-ip' && n.address !== n.sniHost));
  assert.ok(aliNodes.every((n) => n.cdnConfigured === true && n.cdnRole === 'cdn-domain-direct' && n.address === n.sniHost));
  assert.equal(configured.cdnSummary.find((s) => s.provider === 'cloudflare')?.isDirect, true);
  assert.equal(configured.cdnSummary.find((s) => s.provider === 'tencent')?.separatedEdgeCount, 1);
  assert.equal(configured.cdnSummary.find((s) => s.provider === 'aliyun')?.separatedEdgeCount, 0);
});

test('panel, API, and subscription responses send no-store CDN cache bypass and unbuffered headers', async () => {
  const app = createApp({ connect: () => { throw new Error('unused'); }, platform: 'cloudflare' });
  const env = {
    UUID,
    PASSWORD: 'strong-test-password-123',
    TENCENT_CDN_DOMAIN: 'tx.example.com',
    TENCENT_CDN_IPS: '119.29.29.29:443#TX-Edge',
  };

  const loginPageRes = await app.handleFetch(new Request('https://cf.example.com/'), env);
  assert.match(loginPageRes.headers.get('cache-control') || '', /no-store/);
  assert.equal(loginPageRes.headers.get('cdn-cache-control'), 'no-store');
  assert.equal(loginPageRes.headers.get('x-accel-buffering'), 'no');

  const form = new URLSearchParams({ password: env.PASSWORD });
  const loginRes = await app.handleFetch(
    new Request('https://cf.example.com/login', { method: 'POST', body: form }),
    env,
  );
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

  const panelRes = await app.handleFetch(
    new Request('https://cf.example.com/', {
      headers: {
        Cookie: cookie,
        'cf-ray': '99999999-NRT',
        'cf-connecting-ip': '203.0.113.9',
      },
    }),
    env,
  );
  assert.equal(panelRes.status, 200);
  assert.match(panelRes.headers.get('cache-control') || '', /no-store/);
  assert.equal(panelRes.headers.get('cdn-cache-control'), 'no-store');
  assert.equal(panelRes.headers.get('x-accel-buffering'), 'no');
  const panelHtml = await panelRes.text();
  assert.match(panelHtml, /实时 CDN 回源命中状态/);
  assert.match(panelHtml, /CDN 在节点中的 4 项真正作用/);
  assert.match(panelHtml, /NRT/);

  const nodesRes = await app.handleFetch(
    new Request('https://cf.example.com/api/nodes?cdn=all', {
      headers: {
        Cookie: cookie,
        'eo-connecting-ip': '198.51.100.20',
        'x-nws-log-uuid': 'tx-req-1',
      },
    }),
    env,
  );
  assert.equal(nodesRes.status, 200);
  assert.match(nodesRes.headers.get('cache-control') || '', /no-store/);
  assert.equal(nodesRes.headers.get('cdn-cache-control'), 'no-store');
  assert.equal(nodesRes.headers.get('x-accel-buffering'), 'no');
  const nodesJson = await nodesRes.json();
  assert.equal(nodesJson.cdnContext.provider, 'tencent');
  assert.equal(nodesJson.cdnContext.viaCdn, true);
  assert.equal(nodesJson.cdnSummary.find((s) => s.provider === 'tencent')?.configured, true);
  assert.equal(nodesJson.cdnSummary.find((s) => s.provider === 'aliyun'), undefined);

  const aliOnlyRes = await app.handleFetch(
    new Request('https://cf.example.com/api/nodes?cdn=aliyun', { headers: { Cookie: cookie } }),
    env,
  );
  const aliOnlyJson = await aliOnlyRes.json();
  assert.equal(aliOnlyJson.cdnSummary.find((s) => s.provider === 'aliyun')?.configured, false);

  const diagRes = await app.handleFetch(
    new Request('https://cf.example.com/api/diag', {
      headers: { Cookie: cookie, 'ali-cdn-real-ip': '198.51.100.30' },
    }),
    env,
  );
  assert.equal(diagRes.status, 200);
  assert.match(diagRes.headers.get('cache-control') || '', /no-store/);
  assert.equal(diagRes.headers.get('cdn-cache-control'), 'no-store');
  assert.equal(diagRes.headers.get('x-accel-buffering'), 'no');
  const diagJson = await diagRes.json();
  assert.equal(diagJson.cdnContext.provider, 'aliyun');

  const subRes = await app.handleFetch(
    new Request(`https://cf.example.com/sub/${UUID}?cdn=tencent`),
    env,
  );
  assert.equal(subRes.status, 200);
  assert.match(subRes.headers.get('cache-control') || '', /no-store/);
  assert.equal(subRes.headers.get('cdn-cache-control'), 'no-store');
  assert.equal(subRes.headers.get('x-accel-buffering'), 'no');
});
