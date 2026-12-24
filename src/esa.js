// Aliyun ESA (Edge Security Acceleration) Edge Function entry point.
// Bundles without `cloudflare:sockets` or `node:*` imports so ESA deploys cleanly.
import { createApp } from './app.js';

function unsupportedConnect({ hostname, port }) {
  throw new Error(
    `阿里云 ESA 边缘函数暂不支持 cloudflare:sockets 原始 TCP 出站连接（目标 ${hostname}:${port}）。请将 ESA 用于面板/订阅/诊断与多云存储管理，或配合 VPS/Cloudflare Workers 使用。`,
  );
}

const { handleFetch } = createApp({ connect: unsupportedConnect, platform: 'esa' });

export default {
  async fetch(request, env = {}, ctx = null) {
    try {
      const waitUntil =
        ctx && typeof ctx.waitUntil === 'function' ? (promise) => ctx.waitUntil(promise) : null;
      return await handleFetch(request, env, waitUntil ? { waitUntil } : null);
    } catch (err) {
      return new Response('ESA Edge Function Error: ' + (err && err.message ? err.message : err), {
        status: 500,
      });
    }
  },
};
