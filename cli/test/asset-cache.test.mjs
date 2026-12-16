import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { AccountManager } from '../src/account-manager.mjs';
import {
  classifyAssetCachePolicy,
  DEFAULT_ASSET_CACHE_MAX_BYTES,
  GameAssetCache,
} from '../src/asset-cache.mjs';
import { parseCliArgs } from '../src/index.mjs';
import { DEFAULT_SCRIPT_PATH } from '../src/runtime-loader.mjs';
import { ScriptUpdater } from '../src/script-updater.mjs';
import { ControlServer, getServerAssetKey } from '../src/server.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-cli-test-asset-cache-'));

before(async () => {
  await new ScriptUpdater({ scriptPath: DEFAULT_SCRIPT_PATH }).ensureScriptReady();
});

after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/**
 * 启动无官方 CDN 的模拟游戏静态源站（支持大体积 JS bundle、带哈希贴图、可变 JSON 清单及 ETag 304 校验）。
 */
async function startNoCdnUpstreamServer() {
  const state = {
    counts: new Map(),
    ifNoneMatchSeen: [],
    manifestVersion: 1,
    delayMs: 0,
  };

  const bump = (pathname) => {
    state.counts.set(pathname, (state.counts.get(pathname) || 0) + 1);
  };

  // 构造 > 512KB（约 800KB）的大体积主包 JS，验证突破旧版 512KB 限制并触发 Gzip 预压缩
  const largeBundleText =
    'export const TL_MOCK_BUNDLE = ' + JSON.stringify('天龙八部静态资源缓存验证载荷_'.repeat(24000)) + ';\n';
  const hashedWebpBytes = Buffer.alloc(4096, 0xab);
  const gemPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  const fontBytes = Buffer.alloc(1024, 0x55);

  const indexHtml = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>天龙八部挂机版</title>
    <script type="module" crossorigin src="/assets/index-kKnMaOB7.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/index-CyFQX6Zf.css" />
  </head>
  <body><div id="app"></div></body>
</html>`;

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    bump(url.pathname);
    if (state.delayMs > 0) {
      await new Promise((r) => setTimeout(r, state.delayMs));
    }

    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(indexHtml);
      return;
    }

    if (url.pathname === '/assets/index-kKnMaOB7.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript',
        ETag: '"bundle-etag-v1"',
        'Last-Modified': 'Mon, 07 Dec 2026 06:00:00 GMT',
      });
      res.end(largeBundleText);
      return;
    }

    if (url.pathname === '/appearance/v1/002dcdb556807a45-4d1719a9d7dc.webp') {
      res.writeHead(200, {
        'Content-Type': 'image/webp',
        ETag: '"webp-hash-v1"',
      });
      res.end(hashedWebpBytes);
      return;
    }

    if (url.pathname === '/gems/v1/Gem1_1_1.png') {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Last-Modified': 'Mon, 30 Nov 2026 11:39:36 GMT',
      });
      res.end(gemPngBytes);
      return;
    }

    if (url.pathname === '/fonts/ui-font.woff2') {
      res.writeHead(200, {
        'Content-Type': 'font/woff2',
        ETag: '"font-v1"',
      });
      res.end(fontBytes);
      return;
    }

    if (url.pathname === '/appearance/v1/mounts.json') {
      const currentEtag = `"mounts-v${state.manifestVersion}"`;
      const inm = req.headers['if-none-match'] || '';
      if (inm) state.ifNoneMatchSeen.push(inm);
      if (inm === currentEtag || inm === `W/${currentEtag}`) {
        res.writeHead(304, { ETag: currentEtag });
        res.end();
        return;
      }
      const body = JSON.stringify({
        version: state.manifestVersion,
        mounts: Array.from({ length: 80 }, (_, idx) => ({ id: idx + 1, name: `坐骑_${idx + 1}` })),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        ETag: currentEtag,
      });
      res.end(body);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    serverUrl: `http://127.0.0.1:${port}`,
    largeBundleText,
    hashedWebpBytes,
    gemPngBytes,
    fontBytes,
    state,
    async close() {
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

describe('弹窗接管静态资源双层缓存（跨账号共享路由、1GB 磁盘持久化、Gzip 预压缩、304 校验与 LRU 淘汰）', () => {
  it('默认容量上限为 1GB 且支持 --asset-cache-mb 参数与分级缓存策略判定', () => {
    assert.equal(DEFAULT_ASSET_CACHE_MAX_BYTES, 1024 * 1024 * 1024);

    const defaultArgs = parseCliArgs([]);
    assert.equal(defaultArgs.assetCacheMb, 1024);

    const customArgs = parseCliArgs(['--asset-cache-mb', '2048']);
    assert.equal(customArgs.assetCacheMb, 2048);

    const eqArgs = parseCliArgs(['--asset-cache-mb=512']);
    assert.equal(eqArgs.assetCacheMb, 512);

    assert.equal(classifyAssetCachePolicy('assets/index-kKnMaOB7.js').immutable, true);
    assert.equal(
      classifyAssetCachePolicy('appearance/v1/002dcdb556807a45-4d1719a9d7dc.webp').immutable,
      true,
    );
    assert.equal(
      classifyAssetCachePolicy('appearance/v1/meshes/hair-4d1719a9d7dc.json.gz').immutable,
      true,
    );
    assert.equal(classifyAssetCachePolicy('gems/v1/Gem1_1_1.png').tier, 'media');
    assert.equal(classifyAssetCachePolicy('appearance/v1/mounts.json').tier, 'mutable');
    const apiPolicy = classifyAssetCachePolicy('api/crafting/catalog');
    assert.equal(apiPolicy.tier, 'api');
    assert.equal(apiPolicy.revalidateMs, 0);
    assert.match(apiPolicy.browserCacheControl, /\bno-store\b/);
  });

  it('无官方 CDN 时多账号共享同一 /api/play-assets/:key 路径，支持 >512KB 大包磁盘落盘、Gzip 预压缩、304、Singleflight、回源续期及进程重启恢复', async () => {
    const upstream = await startNoCdnUpstreamServer();
    const dataDir = path.join(tempRoot, 'data-shared-cache');
    const cacheDir = path.join(dataDir, 'asset-cache');
    let nowMs = 1_700_000_000_000;

    const manager1 = new AccountManager({ dataDir });
    const assetCache1 = new GameAssetCache({
      cacheDir,
      nowFn: () => nowMs,
    });
    const server1 = new ControlServer({
      accountManager: manager1,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      assetCache: assetCache1,
    });
    const { url: url1 } = await server1.listen({ host: '127.0.0.1', port: 0 });

    try {
      // 1. 创建两个同服账号，验证无 CDN 时生成的 HTML 静态前缀完全一致（跨账号共享浏览器本地缓存）
      const accA = manager1.createAccount({
        label: '一号角色',
        serverUrl: upstream.serverUrl,
        authType: 'session',
        username: 'user_a',
        sessionToken: 'tok_a',
        autoConnect: false,
      });
      const accB = manager1.createAccount({
        label: '二号角色',
        serverUrl: upstream.serverUrl,
        authType: 'session',
        username: 'user_b',
        sessionToken: 'tok_b',
        autoConnect: false,
      });

      const tkA = await (
        await fetch(`${url1}/api/accounts/${accA.id}/takeover`, { method: 'POST' })
      ).json();
      const tkB = await (
        await fetch(`${url1}/api/accounts/${accB.id}/takeover`, { method: 'POST' })
      ).json();

      const htmlA = await (await fetch(`${url1}${tkA.playUrl.split('#')[0]}`)).text();
      const htmlB = await (await fetch(`${url1}${tkB.playUrl.split('#')[0]}`)).text();

      const expectedKey = getServerAssetKey(new URL(upstream.serverUrl).origin);
      const sharedScriptAttr = `src="/api/play-assets/${expectedKey}/assets/index-kKnMaOB7.js"`;
      assert.ok(htmlA.includes(sharedScriptAttr), '账号 A 应使用跨账号共享区服静态前缀');
      assert.ok(htmlB.includes(sharedScriptAttr), '账号 B 应使用与账号 A 完全相同的区服静态前缀');
      assert.ok(
        !htmlA.includes(`/api/play-proxy/${accA.id}`),
        '静态资源 URL 不得再携带单账号 ID 以免割裂浏览器缓存',
      );

      // 伪造未知 serverKey 必须返回 404，杜绝 SSRF
      const forgedRes = await fetch(`${url1}/api/play-assets/0123456789abcdef/assets/index-kKnMaOB7.js`);
      assert.equal(forgedRes.status, 404);

      // 2. 并发 Singleflight 请求 >512KB 的主包 JS，验证仅触发 1 次上游拉取、自动 Gzip 压缩并下发一年 immutable 强缓存头
      upstream.state.delayMs = 40;
      const bundleUrl = `${url1}/api/play-assets/${expectedKey}/assets/index-kKnMaOB7.js`;
      const concurrentResponses = await Promise.all(
        Array.from({ length: 6 }, () =>
          fetch(bundleUrl, { headers: { 'Accept-Encoding': 'gzip' } }),
        ),
      );
      upstream.state.delayMs = 0;

      assert.equal(
        upstream.state.counts.get('/assets/index-kKnMaOB7.js'),
        1,
        '6 个并发请求应合并为 1 次上游回源',
      );
      for (const r of concurrentResponses) {
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('cache-control'), 'public, max-age=31536000, immutable');
        assert.equal(await r.text(), upstream.largeBundleText);
      }

      // 使用原生 http 请求验证服务端真实传输了 gzip 压缩后字节（体积远小于原始 800KB）及身份编码回退
      const rawGzipCheck = await new Promise((resolve, reject) => {
        http
          .get(bundleUrl, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                wireBytes: Buffer.concat(chunks),
              }),
            );
          })
          .on('error', reject);
      });
      assert.equal(rawGzipCheck.status, 200);
      assert.equal(rawGzipCheck.headers['x-tl-asset-cache'], 'HIT');
      assert.equal(rawGzipCheck.headers['content-encoding'], 'gzip');
      assert.ok(
        rawGzipCheck.wireBytes.length < Buffer.byteLength(upstream.largeBundleText) * 0.1,
        '网络传输字节数应为 Gzip 压缩后大小',
      );
      assert.equal(
        zlib.gunzipSync(rawGzipCheck.wireBytes).toString('utf8'),
        upstream.largeBundleText,
      );
      assert.equal(
        upstream.state.counts.get('/assets/index-kKnMaOB7.js'),
        1,
        '二次读取大文件必须直接命中本地磁盘缓存（0 回源）',
      );

      // 客户端不声明 gzip 时正常返回原始未压缩字节
      const identityCheck = await new Promise((resolve, reject) => {
        http
          .get(bundleUrl, { headers: { 'Accept-Encoding': 'identity' } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                wireBytes: Buffer.concat(chunks),
              }),
            );
          })
          .on('error', reject);
      });
      assert.equal(identityCheck.status, 200);
      assert.equal(identityCheck.headers['content-encoding'], undefined);
      assert.equal(identityCheck.wireBytes.toString('utf8'), upstream.largeBundleText);

      // 3. 验证浏览器 If-None-Match（强/弱 ETag）与 If-Modified-Since 秒回 304 Not Modified（0 字节体）
      const bundleEtag = rawGzipCheck.headers.etag;
      assert.ok(bundleEtag.startsWith('W/'));
      const res304ByWeak = await fetch(bundleUrl, {
        headers: { 'If-None-Match': bundleEtag },
      });
      assert.equal(res304ByWeak.status, 304);
      assert.equal((await res304ByWeak.arrayBuffer()).byteLength, 0);

      const res304ByStrong = await fetch(bundleUrl, {
        headers: { 'If-None-Match': '"bundle-etag-v1"' },
      });
      assert.equal(res304ByStrong.status, 304);

      // 无上游 ETag 的稳定图标自动生成内容哈希 ETag + 7 天浏览器缓存 + If-Modified-Since 304
      const gemUrl = `${url1}/api/play-assets/${expectedKey}/gems/v1/Gem1_1_1.png`;
      const gemRes1 = await fetch(gemUrl);
      assert.equal(gemRes1.status, 200);
      assert.equal(
        gemRes1.headers.get('cache-control'),
        'public, max-age=604800, stale-while-revalidate=2592000',
      );
      const gemEtag = gemRes1.headers.get('etag');
      assert.ok(gemEtag, '上游缺失 ETag 时应自动补齐内容哈希弱 ETag');
      assert.deepEqual(Buffer.from(await gemRes1.arrayBuffer()), upstream.gemPngBytes);

      const gem304ByIms = await fetch(gemUrl, {
        headers: { 'If-Modified-Since': 'Tue, 01 Dec 2026 00:00:00 GMT' },
      });
      assert.equal(gem304ByIms.status, 304);

      // 带 12+ 十六进制哈希的贴图应自动赋予一年 immutable
      const webpRes = await fetch(
        `${url1}/api/play-assets/${expectedKey}/appearance/v1/002dcdb556807a45-4d1719a9d7dc.webp`,
      );
      assert.equal(webpRes.status, 200);
      assert.equal(webpRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');

      // CSS 子资源根路径字体请求（Referer 为 /api/play-assets/:key/...）也能准确路由并缓存
      const cssFontRes = await fetch(`${url1}/fonts/ui-font.woff2`, {
        headers: { Referer: `${url1}/api/play-assets/${expectedKey}/assets/index-CyFQX6Zf.css` },
      });
      assert.equal(cssFontRes.status, 200);
      assert.deepEqual(Buffer.from(await cssFontRes.arrayBuffer()), upstream.fontBytes);

      // 4. 验证无哈希可变清单（mounts.json）到期后向源站发送 If-None-Match 轻量续期（304 零字节回源）与源站热更感知
      const mountsUrl = `${url1}/api/play-assets/${expectedKey}/appearance/v1/mounts.json`;
      const mountsRes1 = await fetch(mountsUrl);
      assert.equal(mountsRes1.status, 200);
      assert.equal(
        mountsRes1.headers.get('cache-control'),
        'public, max-age=3600, stale-while-revalidate=86400',
      );
      const mountsBody1 = await mountsRes1.json();
      assert.equal(mountsBody1.version, 1);
      assert.equal(upstream.state.counts.get('/appearance/v1/mounts.json'), 1);

      // 推进 5 分钟（未超过 10 分钟 revalidateMs），完全不请求上游
      nowMs += 5 * 60 * 1000;
      const mountsResHit = await fetch(mountsUrl);
      assert.equal(mountsResHit.headers.get('x-tl-asset-cache'), 'HIT');
      assert.equal(upstream.state.counts.get('/appearance/v1/mounts.json'), 1);

      // 推进超过 10 分钟，触发上游条件校验 -> 上游返回 304，且浏览器带旧 ETag 时也同步收到 304
      nowMs += 11 * 60 * 1000;
      const mountsResReval304 = await fetch(mountsUrl, {
        headers: { 'If-None-Match': mountsRes1.headers.get('etag') },
      });
      assert.equal(mountsResReval304.status, 304);
      assert.equal(mountsResReval304.headers.get('x-tl-asset-cache'), 'REVALIDATED');
      assert.equal(upstream.state.counts.get('/appearance/v1/mounts.json'), 2);
      assert.equal(upstream.state.ifNoneMatchSeen.at(-1), '"mounts-v1"');

      // 模拟游戏热更 mounts.json 版本升为 2，推进超过 10 分钟后自动拉取最新内容落盘
      upstream.state.manifestVersion = 2;
      nowMs += 11 * 60 * 1000;
      const mountsResUpdated = await fetch(mountsUrl);
      assert.equal(mountsResUpdated.status, 200);
      assert.equal((await mountsResUpdated.json()).version, 2);

      // 关闭第一代服务进程与上游源站，验证重启新的 ControlServer 进程后直接从磁盘持久化缓存服务（即使源站已离线、哪怕时间推进 30 天 immutable 资源仍 100% 命中）
      await server1.close();
      manager1.shutdown();
      await upstream.close();

      nowMs += 30 * 24 * 60 * 60 * 1000;
      const manager2 = new AccountManager({ dataDir });
      const assetCache2 = new GameAssetCache({
        cacheDir,
        nowFn: () => nowMs,
      });
      const server2 = new ControlServer({
        accountManager: manager2,
        webDistDir: path.join(tempRoot, 'missing-dist'),
        assetCache: assetCache2,
      });
      const { url: url2 } = await server2.listen({ host: '127.0.0.1', port: 0 });
      try {
        const restartedBundleRes = await fetch(
          `${url2}/api/play-assets/${expectedKey}/assets/index-kKnMaOB7.js`,
        );
        assert.equal(restartedBundleRes.status, 200);
        assert.equal(restartedBundleRes.headers.get('x-tl-asset-cache'), 'HIT');
        assert.equal(await restartedBundleRes.text(), upstream.largeBundleText);

        const restartedHeadRes = await fetch(
          `${url2}/api/play-assets/${expectedKey}/assets/index-kKnMaOB7.js`,
          { method: 'HEAD' },
        );
        assert.equal(restartedHeadRes.status, 200);
        assert.equal(restartedHeadRes.headers.get('x-tl-asset-cache'), 'HIT');
        assert.ok(Number(restartedHeadRes.headers.get('content-length')) > 0);

        // 源站已关闭时，即使可变资源超过校验期，回源失败也能优雅降级返回本地 STALE 磁盘缓存而不报错 502
        const staleMountsRes = await fetch(
          `${url2}/api/play-assets/${expectedKey}/appearance/v1/mounts.json`,
        );
        assert.equal(staleMountsRes.status, 200);
        assert.equal(staleMountsRes.headers.get('x-tl-asset-cache'), 'STALE');
        assert.equal((await staleMountsRes.json()).version, 2);
      } finally {
        await server2.close();
        manager2.shutdown();
      }
    } finally {
      await server1.close().catch(() => {});
      manager1.shutdown();
      await upstream.close().catch(() => {});
    }
  });

  it('磁盘缓存超出 maxBytes 容量上限时按 LRU 自动淘汰最久未访问文件并清理磁盘残余', async () => {
    const lruDir = path.join(tempRoot, 'lru-cache-dir');
    const payloads = new Map([
      ['https://game.example.com/appearance/v1/aaaaaaaaaaaa0001.webp', Buffer.alloc(3000, 0x11)],
      ['https://game.example.com/appearance/v1/bbbbbbbbbbbb0002.webp', Buffer.alloc(3000, 0x22)],
      ['https://game.example.com/appearance/v1/cccccccccccc0003.webp', Buffer.alloc(3000, 0x33)],
    ]);
    let upstreamHits = 0;
    let clock = 1000;

    // 容量上限 8000 字节：单条约 3300 字节（含元数据），最多同时保留 2 条，写入第 3 条时淘汰最旧项
    const cache = new GameAssetCache({
      cacheDir: lruDir,
      maxBytes: 8000,
      nowFn: () => (clock += 100),
      fetchImpl: async (targetUrl) => {
        upstreamHits += 1;
        const buf = payloads.get(String(targetUrl));
        return new Response(buf, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      },
    });

    const invoke = async (urlStr) => {
      const targetUrl = new URL(urlStr);
      let status = 0;
      const chunks = [];
      let headers = {};
      const fakeReq = { headers: {} };
      const fakeRes = {
        writeHead(code, hdrs) {
          status = code;
          headers = hdrs;
        },
        end(body) {
          if (body) chunks.push(Buffer.from(body));
        },
      };
      await cache.serve({
        targetUrl,
        subpath: targetUrl.pathname.slice(1),
        method: 'GET',
        req: fakeReq,
        res: fakeRes,
        sendError: (_res, code) => {
          status = code;
        },
      });
      return { status, headers, body: Buffer.concat(chunks) };
    };

    await invoke('https://game.example.com/appearance/v1/aaaaaaaaaaaa0001.webp');
    await invoke('https://game.example.com/appearance/v1/bbbbbbbbbbbb0002.webp');
    assert.equal(cache.getStats().entries, 2);

    // 访问第 1 条使其成为最近使用，因此最旧未访问项变为第 2 条（bbbb...）
    const hitA = await invoke('https://game.example.com/appearance/v1/aaaaaaaaaaaa0001.webp');
    assert.equal(hitA.headers['x-tl-asset-cache'], 'HIT');
    assert.equal(upstreamHits, 2);

    // 写入第 3 条（cccc...），总大小超 8000 字节，应自动淘汰第 2 条（bbbb...）并保留第 1 条与第 3 条
    await invoke('https://game.example.com/appearance/v1/cccccccccccc0003.webp');
    const stats = cache.getStats();
    assert.equal(stats.entries, 2);
    assert.ok(stats.totalBytes <= 8000, `淘汰后总字节 ${stats.totalBytes} 应不超过上限 8000`);

    const stillHitA = await invoke('https://game.example.com/appearance/v1/aaaaaaaaaaaa0001.webp');
    assert.equal(stillHitA.headers['x-tl-asset-cache'], 'HIT');
    const stillHitC = await invoke('https://game.example.com/appearance/v1/cccccccccccc0003.webp');
    assert.equal(stillHitC.headers['x-tl-asset-cache'], 'HIT');
    assert.equal(upstreamHits, 3);

    // 再次请求已被淘汰的第 2 条应触发 MISS 重新回源
    const missB = await invoke('https://game.example.com/appearance/v1/bbbbbbbbbbbb0002.webp');
    assert.equal(missB.headers['x-tl-asset-cache'], 'MISS');
    assert.equal(upstreamHits, 4);
  });

  it('启动扫描与运行期均自动清理历史落盘的 api/* 缓存条目，且 GET/HEAD api/* 严禁落盘并下发 no-store', async () => {
    const cacheDir = path.join(tempRoot, 'legacy-api-cleanup');
    const legacyApiKey = 'https://game.example.com/api/crafting/catalog';
    const hash = crypto.createHash('sha256').update(legacyApiKey).digest('hex');
    const shardDir = path.join(cacheDir, hash.slice(0, 2));
    fs.mkdirSync(shardDir, { recursive: true });

    // 模拟旧版本遗留在磁盘上的 api/crafting/catalog 缓存文件（带 1 小时 max-age 与旧 JSON）
    const rawPath = path.join(shardDir, `${hash}.bin`);
    const metaPath = path.join(shardDir, `${hash}.json`);
    const oldBody = Buffer.from(JSON.stringify({ cost: 50000, legacy: true }), 'utf8');
    fs.writeFileSync(rawPath, oldBody);
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        schemaVersion: 1,
        cacheKey: legacyApiKey,
        hash,
        contentType: 'application/json',
        cacheControl: 'public, max-age=3600, stale-while-revalidate=86400',
        etag: 'W/"legacy"',
        upstreamEtag: '"legacy"',
        lastModified: '',
        immutable: false,
        revalidateMs: 600000,
        rawSize: oldBody.length,
        gzipSize: 0,
        hasGzip: false,
        cachedAt: 1_700_000_000_000,
        validatedAt: 1_700_000_000_000,
        lastAccessedAt: 1_700_000_000_000,
      }),
    );

    let upstreamCalls = 0;
    const cache = new GameAssetCache({
      cacheDir,
      maxBytes: 1024 * 1024,
      fetchImpl: async (_url, init) => {
        upstreamCalls += 1;
        // 即使上游意外返回 304 或不带 Cache-Control，也绝不能复活旧磁盘文件
        assert.equal(init?.headers?.['If-None-Match'], undefined);
        return new Response(
          init?.method === 'HEAD' ? null : JSON.stringify({ cost: 50000, v: 2 }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      },
    });

    await cache.init();
    assert.equal(cache.getStats().entries, 0, '启动扫描时应自动识别并剔除历史遗留的 api/* 缓存项');
    assert.equal(fs.existsSync(rawPath), false, '历史遗留 api/* .bin 文件应从磁盘删除');
    assert.equal(fs.existsSync(metaPath), false, '历史遗留 api/* .json 元数据文件应从磁盘删除');

    for (const method of ['HEAD', 'GET']) {
      let status = 0;
      let headers = {};
      const chunks = [];
      await cache.serve({
        targetUrl: new URL(legacyApiKey),
        subpath: 'api/crafting/catalog',
        method,
        req: { headers: {} },
        res: {
          writeHead(code, hdrs) {
            status = code;
            headers = hdrs;
          },
          end(body) {
            if (body) chunks.push(Buffer.from(body));
          },
        },
        sendError: (_res, code) => {
          status = code;
        },
      });
      assert.equal(status, 200);
      assert.match(headers['cache-control'] || '', /\bno-store\b/);
      assert.equal(cache.getStats().entries, 0, `${method} api/* 请求不得写入磁盘缓存`);
      if (method === 'GET') {
        assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), { cost: 50000, v: 2 });
      }
    }
    assert.equal(upstreamCalls, 2);
  });
});
