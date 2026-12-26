import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import vm from 'node:vm';
import WebSocket, { WebSocketServer } from 'ws';
import { AccountManager } from '../src/account-manager.mjs';
import { DEFAULT_SCRIPT_PATH } from '../src/runtime-loader.mjs';
import { ScriptUpdater } from '../src/script-updater.mjs';
import { parseTagged } from '../src/serializer.mjs';
import { ControlServer, getServerAssetKey } from '../src/server.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-cli-test-takeover-'));

before(async () => {
  await new ScriptUpdater({ scriptPath: DEFAULT_SCRIPT_PATH }).ensureScriptReady();
});

after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/**
 * 轮询等待条件满足，超时抛出可读错误。
 *
 * @param {Function} predicate 条件函数
 * @param {number} [timeoutMs=4000] 最大等待毫秒
 * @param {string} [label='条件'] 描述文案
 */
async function waitFor(predicate, timeoutMs = 4000, label = '条件') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`等待超时：${label}`);
}

/**
 * 启动同时提供游戏首页 HTML、静态资源与三通道 WS 的本地 Mock 游戏服务端。
 */
async function startTakeoverMockGameServer() {
  const state = {
    htmlRequests: [],
    assetRequests: [],
    wsConnections: [],
    receivedLogins: [],
    receivedCombatStops: 0,
    loginSeq: 0,
    craftingCatalogVersion: 1,
    activeSockets: new Set(),
  };

  const sampleIndexHtml = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>天龙八部挂机版</title>
    <meta name="tlbb-static-cdn" content="https://tlbb-cdn.example.com" />
    <script type="module" src="https://cdn.example.com/assets/app.js" onerror="const s=document.createElement('script');s.src='/assets/fallback-app.js';this.replaceWith(s)"></script>
    <link rel="modulepreload" href="/assets/chunk-123.js">
    <link rel="stylesheet" href="https://cdn.example.com/assets/index.css" data-tlbb-fallback="/assets/index.css">
  </head>
  <body><div id="app"></div></body>
</html>`;

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/') {
      state.htmlRequests.push(req.url);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(sampleIndexHtml);
      return;
    }
    if (url.pathname === '/assets/fallback-app.js') {
      state.assetRequests.push(req.url);
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
      });
      if (req.method !== 'HEAD') {
        res.end('console.log("mock asset loaded");');
      } else {
        res.end();
      }
      return;
    }
    if (url.pathname === '/appearance/v1/ui/button-Normal.png') {
      state.assetRequests.push(req.url);
      res.writeHead(200, {
        'Content-Type': 'image/png',
      });
      if (req.method !== 'HEAD') {
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      } else {
        res.end();
      }
      return;
    }
    if (url.pathname === '/api/crafting/catalog') {
      state.assetRequests.push(req.url);
      res.writeHead(200, {
        'Content-Type': 'application/json',
      });
      if (req.method !== 'HEAD') {
        const payload =
          state.craftingCatalogVersion >= 2
            ? {
                cost: 50000,
                defense_ids: [10115005, 10210011],
                jewelry_ids: [10210011],
                core_choices: { defense: ['hp'], jewelry: ['atk'] },
                core_attributes: { hp: '血上限' },
                attribute_counts: [4, 5, 6, 7],
                previews: [{ ids: [10115005], attributes: {} }],
              }
            : {
                cost: 50000,
                defense_ids: [10115005],
                jewelry_ids: [10210011],
                previews: [{ ids: [10115005], attributes: {} }],
              };
        res.end(JSON.stringify(payload));
      } else {
        res.end();
      }
      return;
    }
    if (url.pathname === '/api/future-workshop/simulate') {
      state.assetRequests.push(`${req.method} ${req.url}`);
      if (url.searchParams.get('status') === '204') {
        res.writeHead(204);
        res.end();
        return;
      }
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let parsedBody = null;
        try {
          parsedBody = rawBody ? JSON.parse(rawBody) : null;
        } catch {
          parsedBody = rawBody;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            method: req.method,
            query: url.search,
            echo: parsedBody,
            receivedAuth: req.headers.authorization || null,
            receivedCookie: req.headers.cookie || null,
          }),
        );
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  wss.on('connection', (ws, req) => {
    state.activeSockets.add(ws);
    const url = new URL(req.url || '/ws', 'http://127.0.0.1');
    state.wsConnections.push({
      url: req.url,
      search: url.search,
      origin: req.headers.origin,
      userAgent: req.headers['user-agent'],
    });

    ws.on('close', () => {
      state.activeSockets.delete(ws);
    });

    if (url.searchParams.get('lane')) {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'CHANNEL_BIND') {
          ws.send(JSON.stringify({ type: 'CHANNEL_READY', success: true, data: { lane: url.searchParams.get('lane') } }));
        }
      });
      return;
    }

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'LOGIN') {
        state.loginSeq += 1;
        state.receivedLogins.push(msg.payload);
        ws.send(
          JSON.stringify({
            type: 'LOGIN_RESPONSE',
            success: true,
            data: {
              status: 'OK',
              sessionToken: `rotated_tok_${state.loginSeq}`,
            },
          }),
        );
      } else if (msg.type === 'ENTER_GAME') {
        ws.send(
          JSON.stringify({
            type: 'ENTER_GAME_RESPONSE',
            success: true,
            data: {
              viewVersion: 2,
              role: {
                id: 7001,
                nickname: '接管大侠',
                level: 50,
                sect: 9,
                mapId: 4,
                money: 50000,
                yuanbao: 200,
                currentExp: 1000,
                combatPower: 12000,
                settings: '{}',
              },
              levelTmpls: [{ level: 50, upgradeExp: 200000, hp: 3000, mp: 1500 }],
              equipments: [],
              bagItems: [],
              skills: [],
              gemInfo: [],
              equipSets: [],
              allEquipTemplates: [],
              maps: [{ id: 4, name: '洛阳', mapType: 1, npcs: '[]' }],
            },
          }),
        );
      } else if (msg.type === 'GET_ARTIFACT_SKILLS') {
        ws.send(JSON.stringify({ type: 'GET_ARTIFACT_SKILLS_RESPONSE', success: true, data: [] }));
      } else if (msg.type === 'COMBAT_STOP') {
        state.receivedCombatStops += 1;
        ws.send(JSON.stringify({ type: 'COMBAT_STATE', success: true, data: { stage: 'idle', sessionId: 1, sequence: 99 } }));
      } else if (msg.type === 'ECHO_TEST') {
        ws.send(JSON.stringify({ type: 'ECHO_REPLY', success: true, data: msg.payload }));
      }
    });
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    serverUrl: `http://127.0.0.1:${port}`,
    state,
    async close() {
      for (const ws of state.activeSockets) ws.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

/**
 * 在隔离沙箱中执行 `/play/:id` 注入的引导脚本，验证 storage 写入与 WebSocket 重写行为。
 *
 * @param {string} html 服务端返回的完整 HTML
 * @param {string} locationHref 模拟浏览器地址栏 URL
 * @returns {{ sessionStore: Map<string, string>, localStore: Map<string, string>, wsCalls: Array<string>, docTitle: string }}
 */
function runBootstrapScriptInSandbox(html, locationHref) {
  const match = html.match(/<script data-tl-takeover-bootstrap="1">([\s\S]*?)<\/script>/);
  assert.ok(match, 'HTML 中应包含注入的 data-tl-takeover-bootstrap 脚本');

  const sessionStore = new Map();
  const localStore = new Map([['tlbb-static-cache-enabled', 'true']]);
  const wsCalls = [];
  const fetchCalls = [];
  const xhrCalls = [];
  const beaconCalls = [];
  const windowListeners = new Map();
  const replaceStateCalls = [];
  const parsedLoc = new URL(locationHref);

  class FakeXMLHttpRequest {
    open(method, targetUrl, asyncFlag = true) {
      xhrCalls.push({ method, url: String(targetUrl), asyncFlag });
    }
  }

  class FakeElement {
    constructor() {
      this.attrs = new Map();
    }
    setAttribute(name, val) {
      this.attrs.set(name, val);
    }
  }

  class FakeNativeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      wsCalls.push(url);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    emitMessage(data) {
      for (const fn of [...(this.listeners.get('message') || [])]) {
        fn({ data });
      }
    }
  }

  const sandbox = {
    URL,
    Request,
    XMLHttpRequest: FakeXMLHttpRequest,
    JSON,
    Object,
    String,
    encodeURIComponent,
    decodeURIComponent,
    Element: FakeElement,
    document: { title: '原始标题' },
    navigator: {
      sendBeacon: (bUrl, data) => {
        beaconCalls.push({ url: bUrl, data: String(data || '') });
        return true;
      },
    },
    fetch: async (input, init) => {
      const recordedUrl =
        typeof input === 'object' && input !== null && 'url' in input
          ? String(input.url)
          : String(input);
      fetchCalls.push({ url: recordedUrl, input, init });
      return { ok: true };
    },
    addEventListener: (type, fn) => {
      windowListeners.set(type, fn);
    },
    history: {
      replaceState: (_state, _title, nextUrl) => {
        replaceStateCalls.push(String(nextUrl));
        const nextParsed = new URL(String(nextUrl), parsedLoc.origin);
        sandbox.location.pathname = nextParsed.pathname;
        sandbox.location.search = nextParsed.search;
        sandbox.location.hash = nextParsed.hash;
        sandbox.location.href = nextParsed.href;
      },
    },
    location: {
      protocol: parsedLoc.protocol,
      host: parsedLoc.host,
      hostname: parsedLoc.hostname,
      pathname: parsedLoc.pathname,
      search: parsedLoc.search,
      hash: parsedLoc.hash,
      href: parsedLoc.href,
    },
    sessionStorage: {
      setItem: (k, v) => sessionStore.set(String(k), String(v)),
      getItem: (k) => sessionStore.get(String(k)) ?? null,
      removeItem: (k) => sessionStore.delete(String(k)),
    },
    localStorage: {
      setItem: (k, v) => localStore.set(String(k), String(v)),
      getItem: (k) => localStore.get(String(k)) ?? null,
      removeItem: (k) => localStore.delete(String(k)),
    },
    WebSocket: FakeNativeWebSocket,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(match[1], sandbox);

  // 验证游戏端常见 WS URL 均被重写至目标游戏服直连 WS（零服务器中转），且不误伤 /api/ws
  const s1 = new sandbox.WebSocket('ws://localhost:8080/ws?multi=1');
  const s2 = new sandbox.WebSocket('ws://127.0.0.1:3210/ws?lane=battle');
  const s3 = new sandbox.WebSocket('wss://tl2.example.com/ws?lane=messages');
  const s4 = new sandbox.WebSocket('ws://127.0.0.1:3210/api/ws');
  assert.ok(s1 instanceof FakeNativeWebSocket);
  assert.equal(sandbox.WebSocket.OPEN, 1);

  // 验证本地浏览器内 fetch 与 Element.setAttribute 对游戏静态资源的直连重写
  sandbox.fetch('/appearance/v1/ui/button-Normal.png');
  sandbox.fetch('/api/accounts');
  const fakeImg = new FakeElement();
  fakeImg.setAttribute('src', '/gems/v1/Gem1_1_1.png');

  // 触发 LOGIN_RESPONSE token 轮换同步 + 裁缝铺图样接口重写 + pagehide 信标
  s1.emitMessage(
    JSON.stringify({
      type: 'LOGIN_RESPONSE',
      success: true,
      data: { sessionToken: 'browser_rotated_tok_777' },
    }),
  );
  sandbox.fetch('/api/crafting/catalog', { cache: undefined });
  sandbox.fetch('/api/future-workshop/simulate?lv=80');
  sandbox.fetch(new URL('/api/future-forge/preview', sandbox.location.href));
  sandbox.fetch('/api/item-catalog');
  sandbox.fetch(
    new Request(new URL('/api/future-req/create', sandbox.location.href), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 7 }),
    }),
  );
  sandbox.fetch(
    new Request(new URL('/appearance/v1/ui/button-Normal.png', sandbox.location.href), {
      mode: 'same-origin',
    }),
  );
  sandbox.fetch('https://external.example.org/api/crafting/catalog');
  const xhr1 = new sandbox.XMLHttpRequest();
  xhr1.open('GET', '/api/crafting/catalog');
  const xhr2 = new sandbox.XMLHttpRequest();
  xhr2.open('POST', new URL('/api/future-xhr/run', sandbox.location.href));
  windowListeners.get('pagehide')?.();

  return {
    sessionStore,
    localStore,
    wsCalls,
    fetchCalls,
    xhrCalls,
    beaconCalls,
    fakeImgSrc: fakeImg.attrs.get('src'),
    replaceStateCalls,
    finalLocation: { ...sandbox.location },
    docTitle: sandbox.document.title,
    passthroughUrl: s4.url,
    rewrittenUrls: [s1.url, s2.url, s3.url],
  };
}

describe('弹窗接管全生命周期（HTTP 入口、HTML 注入、静态代理、WS 双向转发与自动恢复）', () => {
  it('覆盖接管启动不误抢、HTML 重写、密码代理替换、token 实时落盘、F5 重连宽限期与关闭恢复托管', async () => {
    const gameMock = await startTakeoverMockGameServer();
    const dataDir = path.join(tempRoot, 'data-lifecycle');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 30,
        takeoverGraceMs: 220,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url, port } = await server.listen({ host: '127.0.0.1', port: 0 });
    const openedWs = [];

    try {
      // 1. 创建一个账密账号（未缓存 sessionToken）并上线 + 开启托管 + 模拟战斗中
      const createRes = await fetch(`${url}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '接管主号',
          roleTag: 'main',
          serverUrl: gameMock.serverUrl,
          authType: 'password',
          username: 'takeover_hero',
          password: 'super_secret_pw',
          autoConnect: false,
          autopilotEnabled: true,
          // 极短让位自动接回时间（0.002 分钟 ≈ 120ms），验证弹窗接管期间不会自动抢回
          yieldAutoResumeMinutes: 0.002,
        }),
      });
      assert.equal(createRes.status, 201);
      const { account: created } = await createRes.json();
      assert.equal(created.takeoverActive, false);

      const session = manager.requireSession(created.id);
      session.connect();
      await waitFor(
        () => session.connectionState === 'online' && session.controller.enabled === true,
        4000,
        '主号上线并开启托管',
      );

      // 模拟无头端正处于战斗中，且故意放入过期旧 token 验证账密模式仍强制走 __CLI_PASSWORD_PROXY__ 账密刷新
      session.config.sessionToken = 'stale_cached_token_should_not_be_used';
      session.gameClient.battleState.stage = 'fighting';

      // 连接管理端 /api/ws 验证 takeoverActive 广播字段
      const adminWs = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
      openedWs.push(adminWs);
      await new Promise((resolve) => adminWs.once('open', resolve));
      const snapPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待 ACCOUNTS_SNAPSHOT 超时')), 3000);
        const onMsg = (raw) => {
          const msg = parseTagged(raw.toString('utf8'));
          if (
            msg.type === 'ACCOUNTS_SNAPSHOT' &&
            msg.accounts.some((a) => a.id === created.id && a.takeoverActive === true)
          ) {
            clearTimeout(timer);
            adminWs.off('message', onMsg);
            resolve(msg);
          }
        };
        adminWs.on('message', onMsg);
      });

      // 2. 启动弹窗接管 POST /api/accounts/:id/takeover
      const takeoverRes = await fetch(`${url}/api/accounts/${created.id}/takeover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(takeoverRes.status, 200);
      const takeoverBody = await takeoverRes.json();
      assert.equal(takeoverBody.ok, true);
      assert.match(takeoverBody.ticket, /^[0-9a-f]{32}$/);
      assert.equal(
        takeoverBody.playUrl,
        `/play/${encodeURIComponent(created.id)}?tk=${takeoverBody.ticket}#/`,
      );
      assert.equal(
        takeoverBody.playUrl.includes('ticket='),
        false,
        'playUrl 不得包含 ?ticket= 以免触发游戏登录页 LinuxDo OAuth 回调误判',
      );
      assert.equal(takeoverBody.account.takeoverActive, true);
      assert.equal(takeoverBody.account.connectionState, 'yielded');
      assert.equal(takeoverBody.account.yieldResumeAt, null);
      assert.equal(
        takeoverBody.account.connectionError,
        '弹窗接管操作中（关闭窗口自动恢复）',
      );
      assert.equal(takeoverBody.account.autopilotEnabled, false);
      assert.equal(takeoverBody.account.autoResumeAutopilot, true);
      assert.equal(typeof takeoverBody.seq, 'number');
      assert.ok(gameMock.state.receivedCombatStops >= 1, '启动接管时应先发 COMBAT_STOP');

      const snap = await snapPromise;
      const snapAcc = snap.accounts.find((a) => a.id === created.id);
      assert.equal(snapAcc.takeoverActive, true);

      // 等待超过 yieldAutoResumeMinutes(120ms)，验证接管期间不会自动抢回
      await new Promise((r) => setTimeout(r, 240));
      assert.equal(session.takeoverActive, true);
      assert.equal(session.connectionState, 'yielded');

      // 重复调用 /takeover 复用票据
      const repeatRes = await fetch(`${url}/api/accounts/${created.id}/takeover`, {
        method: 'POST',
      });
      const repeatBody = await repeatRes.json();
      assert.equal(repeatBody.ticket, takeoverBody.ticket);

      // 3. 验证 GET /play/:id 无效 ticket 返回 403 深色友好页
      const badPlayRes = await fetch(`${url}/play/${created.id}?ticket=invalid_ticket`);
      assert.equal(badPlayRes.status, 403);
      const badPlayHtml = await badPlayRes.text();
      assert.ok(badPlayHtml.includes('window.close()'));
      assert.ok(badPlayHtml.includes('#0d1016'));

      // 4. 验证 GET /play/:id 有效 tk：主资源直指官方 CDN、fallback 指向游戏源站、引导脚本实现纯本地直连
      const mockDirectWsBase = gameMock.serverUrl.replace(/^http:/, 'ws:') + '/ws';
      const preIssuedToken = session.config.sessionToken;
      assert.match(preIssuedToken, /^rotated_tok_\d+$/, 'startTakeover 应预先换取真实新鲜 sessionToken');

      const playHttpPath = takeoverBody.playUrl.split('#')[0];
      const playRes = await fetch(`${url}${playHttpPath}`);
      assert.equal(playRes.status, 200);
      assert.equal(
        playRes.headers.get('referrer-policy'),
        'same-origin',
        '应设置 Referrer-Policy: same-origin 保留同源 Referer 路由同时对跨源 CDN 隐藏 Referer 防 403',
      );
      const setCookieHeader = playRes.headers.get('set-cookie') || '';
      assert.ok(setCookieHeader.includes('tl_tk_'), '应下发同路径刷新鉴权 Cookie');
      const playCookiePair = setCookieHeader.split(';')[0];
      const playHtml = await playRes.text();
      assert.ok(
        playHtml.includes('<meta name="referrer" content="same-origin" />'),
        'HTML <head> 应包含 same-origin referrer meta 标签',
      );
      const expectedServerKey = getServerAssetKey(new URL(gameMock.serverUrl).origin);
      assert.ok(
        playHtml.includes(`'/api/play-assets/${expectedServerKey}/assets/fallback-app.js'`),
        'onerror 兜底 /assets/ 应指向跨账号共享同源代理以防上游源站缺少 CORS 头',
      );
      assert.ok(
        playHtml.includes('"https://tlbb-cdn.example.com/assets/chunk-123.js"'),
        '主资源 /assets/ 应直接指向官方静态 CDN（全账号共享缓存、零服务器中转）',
      );
      assert.ok(
        playHtml.includes(`data-tlbb-fallback="/api/play-assets/${expectedServerKey}/assets/index.css"`),
        'data-tlbb-fallback="/assets/..." 应指向跨账号共享同源代理兜底',
      );
      assert.ok(
        playHtml.includes('https://cdn.example.com/assets/app.js'),
        '外链 CDN 地址不得被误改',
      );
      assert.ok(
        playHtml.indexOf('<script data-tl-takeover-bootstrap="1">') < playHtml.indexOf('<meta charset'),
        '引导脚本应注入在 <head> 最前面',
      );

      const sandboxRes = runBootstrapScriptInSandbox(
        playHtml,
        `http://127.0.0.1:${port}${takeoverBody.playUrl}`,
      );
      assert.deepEqual(JSON.parse(sandboxRes.sessionStore.get('game_session')), {
        username: 'takeover_hero',
        sessionToken: preIssuedToken,
      });
      assert.equal(
        sandboxRes.localStore.has('tlbb-static-cache-enabled'),
        false,
        '应自动清除 tlbb-static-cache-enabled 以确保游戏内置 tlbbArtPath 始终走官方 CDN',
      );
      assert.deepEqual(sandboxRes.replaceStateCalls, [
        `/play/${encodeURIComponent(created.id)}#/`,
      ]);
      assert.equal(sandboxRes.finalLocation.search, '');
      assert.equal(sandboxRes.finalLocation.hash, '#/');
      assert.deepEqual(JSON.parse(sandboxRes.localStore.get('game_creds')), {
        username: 'takeover_hero',
      });
      assert.deepEqual(JSON.parse(sandboxRes.localStore.get('tlbb_custom_tab_meta')), {
        title: '[接管中] 接管主号',
      });
      assert.equal(sandboxRes.docTitle, '[接管中] 接管主号');
      assert.equal(sandboxRes.rewrittenUrls[0], `${mockDirectWsBase}?multi=1`);
      assert.equal(sandboxRes.rewrittenUrls[1], `${mockDirectWsBase}?lane=battle`);
      assert.equal(sandboxRes.rewrittenUrls[2], `${mockDirectWsBase}?lane=messages`);
      assert.equal(sandboxRes.passthroughUrl, 'ws://127.0.0.1:3210/api/ws');

      // 验证浏览器侧静态路径拦截重写 + token 轮换同步 + pagehide 信标
      assert.equal(
        sandboxRes.fetchCalls[0].url,
        'https://tlbb-cdn.example.com/appearance/v1/ui/button-Normal.png',
      );
      assert.equal(sandboxRes.fetchCalls[1].url, '/api/accounts');
      assert.equal(
        sandboxRes.fakeImgSrc,
        'https://tlbb-cdn.example.com/gems/v1/Gem1_1_1.png',
      );
      assert.equal(
        sandboxRes.fetchCalls[2].url,
        `/api/accounts/${encodeURIComponent(created.id)}/takeover/sync-token?tk=${takeoverBody.ticket}`,
      );
      assert.equal(
        sandboxRes.fetchCalls[3].url,
        `/api/play-api/${expectedServerKey}/api/crafting/catalog`,
        '裁缝铺 /api/crafting/catalog 应重写为专用无缓存游戏 API 代理，立即避开旧静态缓存路径',
      );
      assert.equal(
        sandboxRes.fetchCalls[3].init?.cache,
        'no-store',
        '游戏动态 API fetch 请求应自动附带 cache: no-store 防止浏览器缓存旧版结构',
      );
      assert.equal(
        sandboxRes.fetchCalls[4].url,
        `/api/play-api/${expectedServerKey}/api/future-workshop/simulate?lv=80`,
        '未来游戏更新新增的任意非 CLI /api/* 接口应自动重写至游戏服 API 代理，无需逐个维护白名单',
      );
      assert.equal(sandboxRes.fetchCalls[4].init?.cache, 'no-store');
      assert.equal(
        sandboxRes.fetchCalls[5].url,
        `/api/play-api/${expectedServerKey}/api/future-forge/preview`,
        '传入 URL 对象或同源完整 URL 的游戏 /api/* 请求也应准确重写',
      );
      assert.equal(
        sandboxRes.fetchCalls[6].url,
        '/api/item-catalog',
        'CLI 自有管理端保留 /api/* 路由不得被误重写',
      );
      assert.equal(
        sandboxRes.fetchCalls[7].url,
        `${ parsedPlayOrigin() }/api/play-api/${expectedServerKey}/api/future-req/create`,
        '传入带 POST body 的 Request 实例时应安全重建且重写至 /api/play-api',
      );
      assert.equal(sandboxRes.fetchCalls[7].input.method, 'POST');
      assert.equal(sandboxRes.fetchCalls[7].init?.cache, 'no-store');
      assert.equal(
        sandboxRes.fetchCalls[8].url,
        'https://tlbb-cdn.example.com/appearance/v1/ui/button-Normal.png',
        '静态资源 Request 实例重写至跨源 CDN 时不应保留导致失败的 same-origin mode',
      );
      assert.notEqual(sandboxRes.fetchCalls[8].input.mode, 'same-origin');
      assert.equal(
        sandboxRes.fetchCalls[9].url,
        'https://external.example.org/api/crafting/catalog',
        '跨源外部 /api/* 请求绝不得被重写或污染 cache 选项',
      );
      assert.equal(sandboxRes.fetchCalls[9].init, undefined);
      assert.equal(
        sandboxRes.xhrCalls[0].url,
        `/api/play-api/${expectedServerKey}/api/crafting/catalog`,
      );
      assert.equal(
        sandboxRes.xhrCalls[1].url,
        `/api/play-api/${expectedServerKey}/api/future-xhr/run`,
      );
      function parsedPlayOrigin() {
        return `http://127.0.0.1:${port}`;
      }
      assert.equal(
        sandboxRes.beaconCalls[0].url,
        `/api/accounts/${encodeURIComponent(created.id)}/takeover/unload?tk=${takeoverBody.ticket}`,
      );

      // 验证裁缝铺手工图样接口实时无缓存透传，且游戏热更新增字段（v1 -> v2）后立即生效无脏缓存
      const craftProxyResV1 = await fetch(
        `${url}/api/play-api/${expectedServerKey}/api/crafting/catalog`,
      );
      assert.equal(craftProxyResV1.status, 200);
      assert.match(
        craftProxyResV1.headers.get('cache-control') || '',
        /\bno-store\b/,
        '游戏动态 API 响应必须禁止浏览器与中间层缓存',
      );
      const craftProxyBodyV1 = await craftProxyResV1.json();
      assert.deepEqual(craftProxyBodyV1.defense_ids, [10115005]);
      assert.equal(craftProxyBodyV1.core_choices, undefined);

      // 同时预热一次旧静态代理路径 /api/play-assets/:key/api/crafting/catalog，验证其也不会落盘锁死旧版
      const legacyCraftV1 = await fetch(
        `${url}/api/play-assets/${expectedServerKey}/api/crafting/catalog`,
      );
      assert.equal(legacyCraftV1.status, 200);
      assert.match(legacyCraftV1.headers.get('cache-control') || '', /\bno-store\b/);

      // 模拟上游游戏更新：/api/crafting/catalog 新增 core_choices / core_attributes / attribute_counts 字段
      gameMock.state.craftingCatalogVersion = 2;

      const craftProxyResV2 = await fetch(
        `${url}/api/play-api/${expectedServerKey}/api/crafting/catalog`,
      );
      assert.equal(craftProxyResV2.status, 200);
      const craftProxyBodyV2 = await craftProxyResV2.json();
      assert.deepEqual(craftProxyBodyV2.defense_ids, [10115005, 10210011]);
      assert.deepEqual(craftProxyBodyV2.attribute_counts, [4, 5, 6, 7]);
      assert.ok(craftProxyBodyV2.core_choices && craftProxyBodyV2.core_attributes);

      const legacyCraftV2 = await fetch(
        `${url}/api/play-assets/${expectedServerKey}/api/crafting/catalog`,
      );
      assert.equal(legacyCraftV2.status, 200);
      const legacyCraftBodyV2 = await legacyCraftV2.json();
      assert.deepEqual(legacyCraftBodyV2.attribute_counts, [4, 5, 6, 7]);

      const craftDirectRes = await fetch(`${url}/api/crafting/catalog`, {
        headers: { Referer: `${url}/play/${encodeURIComponent(created.id)}` },
      });
      assert.equal(craftDirectRes.status, 200);
      assert.match(craftDirectRes.headers.get('cache-control') || '', /\bno-store\b/);
      const craftDirectBody = await craftDirectRes.json();
      assert.equal(craftDirectBody.cost, 50000);
      assert.deepEqual(craftDirectBody.attribute_counts, [4, 5, 6, 7]);

      // 验证未来新增的未知游戏 POST API、敏感请求头隔离、204 无响应体、安全边界与 Referer 同源兜底
      const futurePostRes = await fetch(
        `${url}/api/play-api/${expectedServerKey}/api/future-workshop/simulate?lv=80`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Basic dXNlcjpwYXNz',
            Cookie: 'tl_tk_secret=should_not_leak',
          },
          body: JSON.stringify({ blueprintId: 10115005 }),
        },
      );
      assert.equal(futurePostRes.status, 200);
      const futurePostBody = await futurePostRes.json();
      assert.equal(futurePostBody.method, 'POST');
      assert.equal(futurePostBody.query, '?lv=80');
      assert.deepEqual(futurePostBody.echo, { blueprintId: 10115005 });
      assert.equal(
        futurePostBody.receivedAuth,
        null,
        '严禁向上游游戏服泄露反向代理 Basic Auth 等 Authorization 头',
      );
      assert.equal(
        futurePostBody.receivedCookie,
        null,
        '严禁向上游游戏服泄露本地接管 Cookie',
      );

      const headApiRes = await fetch(
        `${url}/api/play-api/${expectedServerKey}/api/crafting/catalog`,
        { method: 'HEAD' },
      );
      assert.equal(headApiRes.status, 200);
      assert.match(headApiRes.headers.get('cache-control') || '', /\bno-store\b/);

      const noContentApiRes = await fetch(
        `${url}/api/play-api/${expectedServerKey}/api/future-workshop/simulate?status=204`,
        { method: 'DELETE' },
      );
      assert.equal(noContentApiRes.status, 204);
      assert.equal(
        noContentApiRes.headers.get('content-length'),
        null,
        '204 响应不得附带 Content-Length 头以符合 RFC 9110',
      );

      const badApiTraversalRes = await fetch(
        `${url}/api/play-api/${expectedServerKey}/api/..%2Fsecret`,
      );
      assert.equal(badApiTraversalRes.status, 400, '路径穿越必须拦截返回 400');

      const nonApiNamespaceRes = await fetch(
        `${url}/api/play-api/${expectedServerKey}/login`,
      );
      assert.equal(nonApiNamespaceRes.status, 400, '/api/play-api 仅允许转发上游 /api/* 路径');

      const badApiMethodRes = await fetch(
        `${url}/api/play-api/${expectedServerKey}/api/crafting/catalog`,
        { method: 'OPTIONS' },
      );
      assert.equal(badApiMethodRes.status, 405, '非白名单 HTTP 方法应返回 405');

      const futureFallbackRes = await fetch(`${url}/api/future-workshop/simulate?from=worker`, {
        headers: { Referer: `${url}/play/${encodeURIComponent(created.id)}` },
      });
      assert.equal(futureFallbackRes.status, 200);
      const futureFallbackBody = await futureFallbackRes.json();
      assert.equal(futureFallbackBody.query, '?from=worker');

      const crossOriginRefererRes = await fetch(`${url}/api/future-workshop/simulate?from=evil`, {
        headers: { Referer: `https://evil.example.org/play/${encodeURIComponent(created.id)}` },
      });
      assert.equal(
        crossOriginRefererRes.status,
        404,
        '跨源伪造的 /play/:id Referer 不得命中同源游戏 API 兜底代理',
      );

      const forgedApiKeyRes = await fetch(
        `${url}/api/play-api/0123456789abcdef/api/crafting/catalog`,
      );
      assert.equal(forgedApiKeyRes.status, 404, '伪造未知 serverKey 必须返回 404 防 SSRF');

      const unknownAdminApiRes = await fetch(`${url}/api/unknown-non-takeover-endpoint`);
      assert.equal(unknownAdminApiRes.status, 404, '非弹窗接管上下文的未知接口应保持 404');

      // 验证用户按 F5 / 强刷（携带 Cache-Control: no-cache）时穿透 _playHtmlCache 强制回源拉取最新游戏首页 HTML
      const htmlReqBeforeRefresh = gameMock.state.htmlRequests.length;
      const cachedPlayAgain = await fetch(`${url}${playHttpPath}`);
      assert.equal(cachedPlayAgain.status, 200);
      assert.equal(
        gameMock.state.htmlRequests.length,
        htmlReqBeforeRefresh,
        '普通短间隔访问应命中内存 HTML 缓存',
      );
      const forcedPlayRefresh = await fetch(`${url}${playHttpPath}`, {
        headers: { 'Cache-Control': 'no-cache' },
      });
      assert.equal(forcedPlayRefresh.status, 200);
      assert.equal(
        gameMock.state.htmlRequests.length,
        htmlReqBeforeRefresh + 1,
        '携带 Cache-Control: no-cache 的刷新请求应穿透缓存实时拉取最新上游 HTML',
      );

      // 验证 /takeover/sync-token 真实接口与票据鉴权
      const badSyncRes = await fetch(
        `${url}/api/accounts/${encodeURIComponent(created.id)}/takeover/sync-token?tk=bad`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionToken: 'hacked' }),
        },
      );
      assert.equal(badSyncRes.status, 403);
      const okSyncRes = await fetch(
        `${url}/api/accounts/${encodeURIComponent(created.id)}/takeover/sync-token?tk=${takeoverBody.ticket}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionToken: 'browser_rotated_tok_777' }),
        },
      );
      assert.equal(okSyncRes.status, 200);
      assert.equal(session.config.sessionToken, 'browser_rotated_tok_777');

      // 验证 /takeover/sync-token 忽略密码代理占位符 + /takeover/unload 无效票据返回 403
      await fetch(
        `${url}/api/accounts/${encodeURIComponent(created.id)}/takeover/sync-token?tk=${takeoverBody.ticket}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionToken: '__CLI_PASSWORD_PROXY__' }),
        },
      );
      assert.equal(
        session.config.sessionToken,
        'browser_rotated_tok_777',
        'sync-token 不得接受密码代理占位符覆盖真实 token',
      );
      const badUnloadRes = await fetch(
        `${url}/api/accounts/${encodeURIComponent(created.id)}/takeover/unload?tk=bad`,
        { method: 'POST', body: 'pagehide' },
      );
      assert.equal(badUnloadRes.status, 403);

      // 4.5 验证地址栏清理查询参数后，用户按 F5（先发 pagehide unload -> 再发 Cookie GET /play/:id）不误抢号
      const unloadRes1 = await fetch(
        `${url}/api/accounts/${encodeURIComponent(created.id)}/takeover/unload?tk=${takeoverBody.ticket}`,
        { method: 'POST', body: 'pagehide' },
      );
      assert.equal(unloadRes1.status, 200);
      await new Promise((r) => setTimeout(r, 50));
      const reloadRes = await fetch(`${url}/play/${encodeURIComponent(created.id)}`, {
        headers: { Cookie: playCookiePair },
      });
      assert.equal(reloadRes.status, 200);
      assert.ok((await reloadRes.text()).includes('data-tl-takeover-bootstrap="1"'));
      await new Promise((r) => setTimeout(r, 260));
      assert.equal(session.takeoverActive, true, 'F5 刷新加载 /play/:id 应取消 unload 宽限期定时器');

      // 4.6 验证漏网根路径游戏静态请求直接 302 重定向至官方 CDN（零服务器字节中转）
      const assetReqBefore = gameMock.state.assetRequests.length;
      const rootImgRedirectRes = await fetch(`${url}/appearance/v1/ui/button-Normal.png`, {
        redirect: 'manual',
        headers: { Referer: `${url}/play/${encodeURIComponent(created.id)}` },
      });
      assert.equal(rootImgRedirectRes.status, 302);
      assert.equal(
        rootImgRedirectRes.headers.get('location'),
        'https://tlbb-cdn.example.com/appearance/v1/ui/button-Normal.png',
      );
      assert.equal(gameMock.state.assetRequests.length, assetReqBefore);

      // 4.7 验证禁止代理根路径 Service Worker（防控制台同源劫持）与根路径目录穿越拦截
      const swRes1 = await fetch(`${url}/static-cache-sw.js`);
      assert.equal(swRes1.status, 404, '/static-cache-sw.js 必须直接拦截返回 404');
      const swRes2 = await fetch(`${url}/assets/fallback-app.js`, {
        headers: { 'Service-Worker': 'script' },
      });
      assert.equal(swRes2.status, 404, 'Service-Worker: script 请求头必须拦截返回 404');
      const rootTraversalRes = await fetch(`${url}/appearance/..%2Fsecret.png`);
      assert.equal(rootTraversalRes.status, 200);
      assert.ok((await rootTraversalRes.text()).includes('TL挂机助手 CLI 后端已就绪'));
      const rootBackslashRes = await fetch(`${url}/appearance/v1%5Csecret.png`);
      assert.equal(rootBackslashRes.status, 200);
      assert.equal(
        gameMock.state.assetRequests.length,
        assetReqBefore,
        '编码目录穿越或反斜杠路径绝不得触发上游回源请求',
      );

      // 5. 验证 /api/play-proxy/:id/* 静态资源代理与安全拦截
      const assetRes = await fetch(
        `${url}/api/play-proxy/${encodeURIComponent(created.id)}/assets/fallback-app.js?v=1`,
      );
      assert.equal(assetRes.status, 200);
      assert.ok(assetRes.headers.get('content-type').includes('application/javascript'));
      assert.equal(await assetRes.text(), 'console.log("mock asset loaded");');

      const headAssetRes = await fetch(
        `${url}/api/play-proxy/${encodeURIComponent(created.id)}/assets/fallback-app.js`,
        { method: 'HEAD' },
      );
      assert.equal(headAssetRes.status, 200);

      const badMethodRes = await fetch(
        `${url}/api/play-proxy/${encodeURIComponent(created.id)}/assets/fallback-app.js`,
        { method: 'POST' },
      );
      assert.equal(badMethodRes.status, 405);

      const traversalRes = await fetch(
        `${url}/api/play-proxy/${encodeURIComponent(created.id)}/..%2Fsecret.txt`,
      );
      assert.equal(traversalRes.status, 400);

      // 6. 验证 WS /api/play-ws/:id 无效票据拒连（403）
      await assert.rejects(
        () =>
          new Promise((resolve, reject) => {
            const badWs = new WebSocket(
              `ws://127.0.0.1:${port}/api/play-ws/${created.id}?multi=1&ticket=wrong`,
            );
            badWs.once('open', () => {
              badWs.close();
              resolve();
            });
            badWs.once('unexpected-response', (_req, res) => {
              reject(new Error(`HTTP_${res.statusCode}`));
            });
            badWs.once('error', reject);
          }),
        /HTTP_403/,
      );

      // 7. 验证 WS /api/play-ws/:id 双向转发 + 密码占位符替换 + LOGIN_RESPONSE 新 token 自动落盘
      const proxyWs1 = new WebSocket(
        `ws://127.0.0.1:${port}/api/play-ws/${created.id}?multi=1&ticket=${takeoverBody.ticket}`,
      );
      openedWs.push(proxyWs1);

      const loginRespPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待代理 LOGIN_RESPONSE 超时')), 3000);
        proxyWs1.on('message', (raw) => {
          const pkt = JSON.parse(raw.toString('utf8'));
          if (pkt.type === 'LOGIN_RESPONSE') {
            clearTimeout(timer);
            resolve(pkt);
          }
        });
      });

      await new Promise((resolve) => proxyWs1.once('open', resolve));
      // 刚 open 立刻发送（测试上游 CONNECTING 期间消息缓冲 + 密码占位符替换）
      proxyWs1.send(
        JSON.stringify({
          type: 'LOGIN',
          payload: {
            username: 'takeover_hero',
            sessionToken: '__CLI_PASSWORD_PROXY__',
          },
        }),
      );

      const loginResp = await loginRespPromise;
      assert.equal(loginResp.success, true);
      const latestLogin = gameMock.state.receivedLogins[gameMock.state.receivedLogins.length - 1];
      assert.deepEqual(latestLogin, {
        username: 'takeover_hero',
        password: 'super_secret_pw',
      });
      const latestUpstreamConn =
        gameMock.state.wsConnections[gameMock.state.wsConnections.length - 1];
      assert.equal(latestUpstreamConn.url, '/ws?multi=1');
      assert.equal(latestUpstreamConn.origin, gameMock.serverUrl);
      assert.ok(latestUpstreamConn.userAgent.includes('Chrome/'));

      // 验证新 sessionToken 同步到内存与 accounts.json 磁盘文件
      const expectedToken = loginResp.data.sessionToken;
      assert.equal(session.config.sessionToken, expectedToken);
      const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8'));
      const savedAcc = persisted.accounts.find((a) => a.id === created.id);
      assert.equal(savedAcc.sessionToken, expectedToken);

      // 验证普通消息双向转发
      const echoPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待 ECHO_REPLY 超时')), 2000);
        proxyWs1.on('message', (raw) => {
          const pkt = JSON.parse(raw.toString('utf8'));
          if (pkt.type === 'ECHO_REPLY') {
            clearTimeout(timer);
            resolve(pkt);
          }
        });
      });
      proxyWs1.send(JSON.stringify({ type: 'ECHO_TEST', payload: { ping: 42 } }));
      const echoReply = await echoPromise;
      assert.deepEqual(echoReply.data, { ping: 42 });

      // 8. 模拟 F5 刷新：关闭 proxyWs1 后在宽限期（220ms）内快速连上 proxyWs2，验证不会误抢
      const loginsBeforeF5 = gameMock.state.loginSeq;
      proxyWs1.close(1000, 'f5_reload');
      await new Promise((r) => setTimeout(r, 60));

      const proxyWs2 = new WebSocket(
        `ws://127.0.0.1:${port}/api/play-ws/${created.id}?multi=1&ticket=${takeoverBody.ticket}`,
      );
      openedWs.push(proxyWs2);
      await new Promise((resolve) => proxyWs2.once('open', resolve));

      await new Promise((r) => setTimeout(r, 300));
      assert.equal(session.takeoverActive, true, 'F5 快速重连后应仍保持接管态');
      assert.equal(session.connectionState, 'yielded');
      assert.equal(gameMock.state.loginSeq, loginsBeforeF5, 'F5 期间无头端不得顶号登录');

      // 9. 模拟弹窗直接关闭（无 /takeover/close）：断开全部代理 WS，等待宽限期到期自动恢复上线与托管
      proxyWs2.terminate();
      await waitFor(
        () =>
          session.takeoverActive === false &&
          session.connectionState === 'online' &&
          session.controller.enabled === true,
        4000,
        '代理断连宽限期到期自动恢复无头连接与托管',
      );

      // 10. 并发发起两次 /takeover 验证复用同一在途握手 Promise -> 再验证纯直连（0 代理 WS）下 unload 宽限期到期自动恢复 + /takeover/close 立即恢复
      session.config.sessionToken = 'stale_before_concurrent';
      const [concResA, concResB] = await Promise.all([
        fetch(`${url}/api/accounts/${created.id}/takeover`, { method: 'POST' }),
        fetch(`${url}/api/accounts/${created.id}/takeover`, { method: 'POST' }),
      ]);
      const [concA, concB] = await Promise.all([concResA.json(), concResB.json()]);
      assert.equal(concA.ticket, concB.ticket, '并发 startTakeover 应共享同一票据与握手');
      assert.match(session.config.sessionToken, /^rotated_tok_\d+$/);

      const pureUnloadRes = await fetch(
        `${url}/api/accounts/${encodeURIComponent(created.id)}/takeover/unload?tk=${concA.ticket}`,
        { method: 'POST', body: 'pagehide' },
      );
      assert.equal(pureUnloadRes.status, 200);
      await waitFor(
        () =>
          session.takeoverActive === false &&
          session.connectionState === 'online' &&
          session.controller.enabled === true,
        4000,
        '纯直连模式下 unload 宽限期到期应自动恢复无头连接与托管',
      );

      const takeover2Res = await fetch(`${url}/api/accounts/${created.id}/takeover`, {
        method: 'POST',
      });
      const takeover2 = await takeover2Res.json();
      const proxyWs3 = new WebSocket(
        `ws://127.0.0.1:${port}/api/play-ws/${created.id}?multi=1&ticket=${takeover2.ticket}`,
      );
      openedWs.push(proxyWs3);
      await new Promise((resolve) => proxyWs3.once('open', resolve));
      const proxyWs3Closed = new Promise((resolve) => proxyWs3.once('close', resolve));

      const closeRes = await fetch(`${url}/api/accounts/${created.id}/takeover/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: 'window_closed',
      });
      assert.equal(closeRes.status, 200);
      const closeBody = await closeRes.json();
      assert.equal(closeBody.ok, true);
      assert.equal(closeBody.account.takeoverActive, false);
      await proxyWs3Closed;

      // 旧票据与旧刷新 Cookie 立即失效
      const expiredRes = await fetch(`${url}${takeover2.playUrl.split('#')[0]}`);
      assert.equal(expiredRes.status, 403);
      const expiredCookieRes = await fetch(`${url}/play/${encodeURIComponent(created.id)}`, {
        headers: { Cookie: playCookiePair },
      });
      assert.equal(expiredCookieRes.status, 403, '接管结束后旧 Cookie 刷新必须返回 403');

      await waitFor(
        () => session.connectionState === 'online' && session.controller.enabled === true,
        4000,
        '/takeover/close 后立即恢复无头上线与托管',
      );

      // 幂等性验证：在线状态下再次调用空体 /takeover/close 不应打断在线连接
      const loginsBeforeIdempotent = gameMock.state.loginSeq;
      const idempotentRes = await fetch(`${url}/api/accounts/${created.id}/takeover/close`, {
        method: 'POST',
      });
      assert.equal(idempotentRes.status, 200);
      const idempotentBody = await idempotentRes.json();
      assert.equal(idempotentBody.ok, true);
      assert.equal(idempotentBody.account.connectionState, 'online');
      assert.equal(gameMock.state.loginSeq, loginsBeforeIdempotent);

      // 11. 验证 performAction('resume') 和 performAction('disconnect') 也会清理接管态与代理 WS
      const takeover3 = await (
        await fetch(`${url}/api/accounts/${created.id}/takeover`, { method: 'POST' })
      ).json();
      const proxyWs4 = new WebSocket(
        `ws://127.0.0.1:${port}/api/play-ws/${created.id}?multi=1&ticket=${takeover3.ticket}`,
      );
      openedWs.push(proxyWs4);
      await new Promise((resolve) => proxyWs4.once('open', resolve));
      const proxyWs4Closed = new Promise((resolve) => proxyWs4.once('close', resolve));

      const resumeRes = await fetch(`${url}/api/accounts/${created.id}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'resume' }),
      });
      assert.equal(resumeRes.status, 200);
      await proxyWs4Closed;
      assert.equal(session.takeoverActive, false);
      await waitFor(() => session.connectionState === 'online', 4000, 'action resume 恢复在线');

      const takeover4 = await (
        await fetch(`${url}/api/accounts/${created.id}/takeover`, { method: 'POST' })
      ).json();
      const proxyWs5 = new WebSocket(
        `ws://127.0.0.1:${port}/api/play-ws/${created.id}?multi=1&ticket=${takeover4.ticket}`,
      );
      openedWs.push(proxyWs5);
      await new Promise((resolve) => proxyWs5.once('open', resolve));
      const proxyWs5Closed = new Promise((resolve) => proxyWs5.once('close', resolve));

      const disconnectRes = await fetch(`${url}/api/accounts/${created.id}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'disconnect' }),
      });
      assert.equal(disconnectRes.status, 200);
      await proxyWs5Closed;
      assert.equal(session.takeoverActive, false);
      assert.equal(session.connectionState, 'disconnected');

      // 11.5 验证备注含 </script> 时引导脚本安全转义不破损 HTML 结构
      session.updateAccountConfig({ label: '危险</script><script>alert(1)</script>号' });
      const xssTakeover = await (
        await fetch(`${url}/api/accounts/${created.id}/takeover`, { method: 'POST' })
      ).json();
      const xssHtml = await (await fetch(`${url}${xssTakeover.playUrl.split('#')[0]}`)).text();
      assert.equal(xssHtml.includes('</script><script>alert(1)'), false, '引导脚本必须转义 </script>');
      const xssSandbox = runBootstrapScriptInSandbox(
        xssHtml,
        `http://127.0.0.1:${port}${xssTakeover.playUrl}`,
      );
      assert.equal(xssSandbox.docTitle, '[接管中] 危险</script><script>alert(1)</script>号');
      await fetch(`${url}/api/accounts/${created.id}/takeover/close`, { method: 'POST' });
      await waitFor(() => session.connectionState === 'online', 4000, 'XSS 校验后恢复在线');

      // 11.6 验证 Session (OAuth) 登录模式直接注入真实 sessionToken，不触发密码代理占位符
      session.updateAccountConfig({
        authType: 'session',
        password: '',
        sessionToken: 'oauth_live_session_token_999',
      });
      const oauthTakeover = await (
        await fetch(`${url}/api/accounts/${created.id}/takeover`, { method: 'POST' })
      ).json();
      const oauthHtml = await (await fetch(`${url}${oauthTakeover.playUrl.split('#')[0]}`)).text();
      const oauthSandbox = runBootstrapScriptInSandbox(
        oauthHtml,
        `http://127.0.0.1:${port}${oauthTakeover.playUrl}`,
      );
      assert.deepEqual(JSON.parse(oauthSandbox.sessionStore.get('game_session')), {
        username: 'takeover_hero',
        sessionToken: 'oauth_live_session_token_999',
      });
      await fetch(`${url}/api/accounts/${created.id}/takeover/close`, { method: 'POST' });
      await waitFor(() => session.connectionState === 'online', 4000, 'OAuth 接管校验后恢复在线');

      // 12. 凭证不足校验：Session 模式缺少 sessionToken 返回 400；未知账号返回 404
      session.config.authType = 'session';
      session.config.sessionToken = '';
      const missingCredRes = await fetch(`${url}/api/accounts/${created.id}/takeover`, {
        method: 'POST',
      });
      assert.equal(missingCredRes.status, 400);

      const notFoundRes = await fetch(`${url}/api/accounts/acc_nonexistent/takeover`, {
        method: 'POST',
      });
      assert.equal(notFoundRes.status, 404);
    } finally {
      for (const ws of openedWs) {
        try {
          ws.terminate();
        } catch {
          // 忽略关闭异常
        }
      }
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('防存档冲突：自动化忙碌返回 409、停战与在途动作彻底排空断连、pageshow keepalive 取消宽限期防误抢号', async () => {
    const gameMock = await startTakeoverMockGameServer();
    const dataDir = path.join(tempRoot, 'takeover-drain-guard');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 30,
        takeoverGraceMs: 200,
        takeoverDrainTimeoutMs: 600,
        takeoverDrainSettleMs: 40,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      const created = manager.createAccount({
        label: '防冲突测试号',
        serverUrl: gameMock.serverUrl,
        authType: 'session',
        username: 'drain_hero',
        sessionToken: 'session_drain_tok_1',
        autoConnect: true,
        autopilotEnabled: true,
      });
      const session = manager.getSession(created.id);
      session.connect();
      await waitFor(() => session.connectionState === 'online', 4000, '等待防冲突测试号上线');
      await waitFor(() => gameMock.state.activeSockets.size >= 1, 2000, '等待无头主通道建立');

      // 1. 自动化任务忙碌时拒绝接管（409），防止写操作与弹窗撞车
      session.setItemTransferBusy(true);
      const busyRes = await fetch(`${url}/api/accounts/${created.id}/takeover`, { method: 'POST' });
      assert.equal(busyRes.status, 409);
      session.setItemTransferBusy(false);

      // 2. 模拟无头端有在途写动作（bridge.waiter）与战斗中状态：startTakeover 应等在途动作与停战、WS 彻底关闭后再返回
      let waiterClearedAt = 0;
      session.gameClient.battleState.stage = 'fighting';
      session.bridge.waiter = { type: 'SYNTHESIZE_COTTON', key: 'mock-waiter' };
      setTimeout(() => {
        waiterClearedAt = Date.now();
        session.bridge.waiter = null;
      }, 60);

      const startAt = Date.now();
      const takeoverRes = await fetch(`${url}/api/accounts/${created.id}/takeover`, {
        method: 'POST',
      });
      assert.equal(takeoverRes.status, 200);
      const takeoverBody = await takeoverRes.json();
      assert.ok(waiterClearedAt > 0 && Date.now() >= waiterClearedAt, '应等待在途写动作落袋后再完成接管');
      assert.ok(Date.now() - startAt >= 90, '应包含在途动作排空与断连缓冲窗口');
      assert.ok(gameMock.state.receivedCombatStops >= 1, '应先停战再关连接');
      assert.equal(
        gameMock.state.activeSockets.size,
        0,
        'startTakeover 返回前无头端全部 WS 必须已在服务端彻底关闭，避免双会话并发冲突',
      );

      // 3. 触发 pagehide unload 宽限期后，通过 /takeover/keepalive（pageshow BFCache 恢复）立即取消宽限期防误抢号
      const unloadRes = await fetch(
        `${url}/api/accounts/${created.id}/takeover/unload?tk=${takeoverBody.ticket}`,
        { method: 'POST', body: 'pagehide' },
      );
      assert.equal(unloadRes.status, 200);

      const keepaliveRes = await fetch(
        `${url}/api/accounts/${created.id}/takeover/keepalive?tk=${takeoverBody.ticket}`,
        { method: 'POST' },
      );
      assert.equal(keepaliveRes.status, 200);

      // 等待超过 takeoverGraceMs(200ms)，确认无头端不会被误唤醒抢号
      await new Promise((r) => setTimeout(r, 320));
      assert.equal(session.takeoverActive, true);
      assert.equal(session.connectionState, 'yielded');
      assert.equal(gameMock.state.activeSockets.size, 0);

      // 4. 校验引导脚本注册了 pageshow 监听并在 persisted/after-pagehide 时调用 keepalive
      const playHtml = await (await fetch(`${url}${takeoverBody.playUrl.split('#')[0]}`)).text();
      assert.ok(
        playHtml.includes('/takeover/keepalive?tk='),
        '弹窗引导脚本应包含 pageshow keepalive 逻辑以防 BFCache 恢复后被后台误抢号',
      );

      // 5. 关闭接管后正常恢复在线
      await fetch(`${url}/api/accounts/${created.id}/takeover/close`, { method: 'POST' });
      await waitFor(() => session.connectionState === 'online', 4000, '关闭接管后恢复在线');
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('适配新版 tlbb-v2 弹窗免登：Pinia session.login 自动触发、登录哨兵改写、RECONNECT_RESPONSE 轮换同步与新版静态前缀', async () => {
    const gameMock = await startTakeoverMockGameServer();
    const dataDir = path.join(tempRoot, 'takeover-v2-login');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        takeoverGraceMs: 200,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url, port } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      const created = manager.createAccount({
        label: 'v2接管号',
        serverUrl: gameMock.serverUrl,
        authType: 'session',
        username: 'ld_v2_hero',
        sessionToken: 'v2_initial_tok_001',
        autoConnect: false,
        autopilotEnabled: false,
      });
      const takeoverRes = await fetch(`${url}/api/accounts/${created.id}/takeover`, {
        method: 'POST',
      });
      assert.equal(takeoverRes.status, 200);
      const takeoverBody = await takeoverRes.json();
      const playHtml = await (await fetch(`${url}${takeoverBody.playUrl.split('#')[0]}`)).text();
      const scriptMatch = playHtml.match(/<script data-tl-takeover-bootstrap="1">([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch);

      const sentWsFrames = [];
      const syncRequests = [];
      const loginCalls = [];
      let observerCb = null;

      class FakeV2WebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor(wsUrl) {
          this.url = wsUrl;
          this.listeners = new Map();
        }
        send(data) {
          sentWsFrames.push({ url: this.url, data: String(data) });
        }
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) {
          this.listeners.get(type)?.delete(fn);
        }
        emitMessage(data) {
          for (const fn of [...(this.listeners.get('message') || [])]) {
            fn({ data });
          }
        }
      }

      const appContainer = {};
      const parsedLoc = new URL(`http://127.0.0.1:${port}${takeoverBody.playUrl}`);
      const v2Sandbox = {
        URL,
        Request,
        JSON,
        Object,
        String,
        encodeURIComponent,
        decodeURIComponent,
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        MutationObserver: class {
          constructor(cb) {
            observerCb = cb;
          }
          observe() {}
          disconnect() {}
        },
        document: {
          title: 'TL 挂机版',
          documentElement: {},
          getElementById: (id) => (id === 'app' ? appContainer : null),
          querySelector: () => null,
        },
        fetch: async (input, init) => {
          const target = typeof input === 'string' ? input : input.url;
          syncRequests.push({ url: target, body: init?.body ? JSON.parse(init.body) : null });
          return { ok: true };
        },
        addEventListener: () => {},
        history: { replaceState: () => {} },
        location: {
          protocol: parsedLoc.protocol,
          host: parsedLoc.host,
          hostname: parsedLoc.hostname,
          origin: parsedLoc.origin,
          pathname: parsedLoc.pathname,
          search: parsedLoc.search,
          hash: parsedLoc.hash,
          href: parsedLoc.href,
        },
        sessionStorage: { setItem() {}, getItem: () => null, removeItem() {} },
        localStorage: { setItem() {}, getItem: () => null, removeItem() {} },
        WebSocket: FakeV2WebSocket,
      };
      v2Sandbox.window = v2Sandbox;
      v2Sandbox.globalThis = v2Sandbox;

      vm.runInNewContext(scriptMatch[1], v2Sandbox);
      assert.equal(typeof observerCb, 'function');

      // 模拟新版 tlbb-v2 挂载 #app.__vue_app__ 与 Pinia session store，并发起 WebSocket LOGIN
      let primarySock = null;
      const viewRef = { value: { phase: 'offline' } };
      appContainer.__vue_app__ = {
        config: {
          globalProperties: {
            $pinia: {
              _s: new Map([
                [
                  'session',
                  {
                    view: viewRef,
                    login(creds) {
                      loginCalls.push(creds);
                      viewRef.value = { phase: 'connecting' };
                      primarySock = new v2Sandbox.WebSocket('ws://127.0.0.1:3210/ws?multi=1');
                      primarySock.send(
                        JSON.stringify({
                          type: 'LOGIN',
                          requestId: 'req-v2-1',
                          payload: creds,
                        }),
                      );
                    },
                  },
                ],
              ]),
            },
          },
        },
      };

      observerCb();
      // 再次触发验证幂等不重复登录
      observerCb();
      assert.equal(loginCalls.length, 1);
      assert.equal(loginCalls[0].username, 'ld_v2_hero');
      assert.equal(sentWsFrames.length, 1);

      const rewrittenLogin = JSON.parse(sentWsFrames[0].data);
      assert.equal(rewrittenLogin.type, 'LOGIN');
      assert.equal(rewrittenLogin.requestId, 'req-v2-1');
      assert.deepEqual(rewrittenLogin.payload, {
        username: 'ld_v2_hero',
        password: '',
        sessionToken: 'v2_initial_tok_001',
      });

      // 验证新版游玩中途闪断触发 RECONNECT_RESPONSE 轮换新 sessionToken 时同步回后端
      primarySock.emitMessage(
        JSON.stringify({
          type: 'RECONNECT_RESPONSE',
          success: true,
          data: { username: 'ld_v2_hero', sessionToken: 'v2_reconnected_tok_999', status: 'HAS_ROLE' },
        }),
      );
      assert.equal(syncRequests.length, 1);
      assert.deepEqual(syncRequests[0].body, { sessionToken: 'v2_reconnected_tok_999' });

      // 验证新增 /maps/* 与 /online-lottery/* 静态资源路径也被重写至官方静态 CDN
      await v2Sandbox.fetch('/maps/luoyang.webp');
      await v2Sandbox.fetch('/online-lottery/fashion-ticket.png');
      assert.equal(syncRequests[1].url, 'https://tlbb-cdn.example.com/maps/luoyang.webp');
      assert.equal(syncRequests[2].url, 'https://tlbb-cdn.example.com/online-lottery/fashion-ticket.png');

      // 验证当 vueApp 存在但未暴露 $pinia._s.get('session') 时，DOM 表单兜底分支依然能自动填表提交
      let domSubmitted = false;
      let domObserverCb = null;
      const userInp = {
        value: '',
        disabled: false,
        events: [],
        dispatchEvent(ev) {
          this.events.push(ev.type);
        },
      };
      const passInp = {
        value: '',
        disabled: false,
        events: [],
        dispatchEvent(ev) {
          this.events.push(ev.type);
        },
      };
      const fakeForm = {
        querySelector(sel) {
          if (sel === 'input[aria-label="账号"]') return userInp;
          if (sel === 'input[aria-label="密码"]') return passInp;
          return null;
        },
        requestSubmit() {
          domSubmitted = true;
        },
      };
      const domSandbox = {
        ...v2Sandbox,
        Event: class {
          constructor(type) {
            this.type = type;
          }
        },
        MutationObserver: class {
          constructor(cb) {
            domObserverCb = cb;
          }
          observe() {}
          disconnect() {}
        },
        document: {
          title: 'TL 挂机版',
          documentElement: {},
          getElementById: (id) => (id === 'app' ? { __vue_app__: { config: {} } } : null),
          querySelector: (sel) => (sel === 'form.login[aria-label="账号登录"]' ? fakeForm : null),
        },
      };
      domSandbox.window = domSandbox;
      domSandbox.globalThis = domSandbox;
      vm.runInNewContext(scriptMatch[1], domSandbox);
      assert.equal(domSubmitted, true, 'vueApp 存在但无 Pinia session 时应走 DOM 表单自动提交兜底');
      assert.equal(userInp.value, 'ld_v2_hero');
      assert.equal(passInp.value, '__TL_TAKEOVER_LOGIN__');
      assert.equal(domObserverCb, null, '首轮同步自动提交成功后不应再挂载多余 MutationObserver');

      await fetch(`${url}/api/accounts/${created.id}/takeover/close`, { method: 'POST' });
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });
});
