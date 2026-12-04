import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { buildBrowserVendorBundle } from './runtime-loader.mjs';
import { ScriptUpdater } from './script-updater.mjs';
import { parseTagged, stringifyTagged } from './serializer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_WEB_DIST_DIR = path.resolve(__dirname, '../web/dist');
const MAX_BODY_BYTES = 20 * 1024 * 1024;
/** 单连接 WebSocket 发送缓冲背压阈值（超过则跳过周期性快照/心跳推送，防止慢速隧道积压旧帧） */
const WS_BACKPRESSURE_LIMIT_BYTES = 256 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

const FALLBACK_NOT_BUILT_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>TL挂机助手 CLI 后端服务</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #0d1016; color: #e8dec5; display: grid; place-items: center; min-height: 100vh; }
    main { max-width: 560px; padding: 32px; background: #151a24; border: 1px solid #3c3322; border-radius: 10px; line-height: 1.7; }
    h1 { margin: 0 0 12px; font-size: 20px; color: #f0d684; }
    code { background: #0d1016; padding: 2px 6px; border-radius: 4px; color: #ffd54f; }
    ul { padding-left: 20px; }
  </style>
</head>
<body>
  <main>
    <h1>TL挂机助手 CLI 后端已就绪</h1>
    <p>当前尚未检测到前端静态构建产物（<code>cli/web/dist/index.html</code>），但后端 REST API、实时流与原版配置脚本均可正常使用：</p>
    <ul>
      <li>REST 接口：<code>GET /api/accounts</code></li>
      <li>实时推送流：<code>WS /api/ws</code></li>
      <li>浏览器配置内核：<code>GET /vendor/tl-autopilot-browser.js</code></li>
    </ul>
    <p>请在 <code>cli/</code> 目录下执行 <code>npm run build:web</code> 构建控制台界面，或启动 Vite 开发服务。</p>
  </main>
</body>
</html>`;

/**
 * 发送标准 JSON 响应。
 *
 * @param {http.ServerResponse} res HTTP 响应对象
 * @param {number} statusCode 状态码
 * @param {unknown} payload JSON 响应负载
 */
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * 读取并解析 JSON 请求体（带大小上限保护）。
 *
 * @param {http.IncomingMessage} req HTTP 请求对象
 * @returns {Promise<object>} 解析后的对象
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('请求体超过允许大小上限');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        const err = new Error('请求体 JSON 格式无效');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => reject(err));
  });
}

/**
 * 本地管理 HTTP + WebSocket 服务器：提供 REST 接口、/vendor 浏览器脚本、/api/ws 实时推送与静态站点托管。
 */
export class ControlServer {
  /**
   * 创建本地管理服务器实例。
   *
   * @param {object} options 配置项
   * @param {import('./account-manager.mjs').AccountManager} options.accountManager 多账号管理器
   * @param {string} [options.webDistDir] 前端静态构建目录（默认 cli/web/dist）
   * @param {string} [options.scriptPath] 可选原版脚本路径
   * @param {import('./script-updater.mjs').ScriptUpdater} [options.scriptUpdater] 可选脚本更新器实例
   * @param {number} [options.snapshotIntervalMs=2000] 全量账号摘要推送周期（毫秒）
   * @param {number} [options.panelTickIntervalMs=1000] 订阅账号详情增量推送周期（毫秒）
   */
  constructor({
    accountManager,
    webDistDir = DEFAULT_WEB_DIST_DIR,
    scriptPath,
    scriptUpdater,
    snapshotIntervalMs = 2000,
    panelTickIntervalMs = 1000,
  }) {
    this.accountManager = accountManager;
    this.webDistDir = path.resolve(webDistDir);
    this.scriptPath = scriptPath || accountManager?.scriptPath;
    this.scriptUpdater =
      scriptUpdater ||
      new ScriptUpdater({
        scriptPath: this.scriptPath,
        onUpdated: () => this.accountManager.reloadAllRuntimes(),
      });
    this.snapshotIntervalMs = snapshotIntervalMs;
    this.panelTickIntervalMs = panelTickIntervalMs;

    this.httpServer = http.createServer((req, res) => {
      this._handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
          sendJson(res, code, { error: err?.message || '服务器内部错误' });
        }
      });
    });

    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: {
        threshold: 1024,
      },
    });
    this.clients = new Set();
    this._stateSeq = 0;
    this._snapshotTimer = null;
    this._panelTimer = null;
    this._snapshotThrottleTimer = null;
    this._panelThrottleTimers = new Map();

    this._setupWebSocketUpgrade();
    this._bindManagerEvents();
  }

  /**
   * 配置 `/api/ws` 路径的 WebSocket 升级处理与消息监听。
   */
  _setupWebSocketUpgrade() {
    this.httpServer.on('upgrade', (req, socket, head) => {
      let pathname = '/';
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      } catch {
        socket.destroy();
        return;
      }
      if (pathname !== '/api/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req);
      });
    });

    this.wss.on('connection', (ws) => {
      const client = {
        ws,
        subscribedAccountId: null,
        lastStaticFingerprint: '',
        sentSharedStaticKeys: new Set(),
        lastSnapshotBody: '',
        tickCache: null,
      };
      this.clients.add(client);

      // 建立连接后立即发送一次全量账号矩阵摘要
      const initialAccounts = this.accountManager.listSummaries();
      client.lastSnapshotBody = stringifyTagged(initialAccounts);
      this._sendTagged(ws, {
        type: 'ACCOUNTS_SNAPSHOT',
        seq: this._stateSeq,
        accounts: initialAccounts,
      });

      ws.on('message', (raw) => {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        let msg;
        try {
          msg = parseTagged(text);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        this._handleWsMessage(client, msg);
      });

      ws.on('close', () => {
        this.clients.delete(client);
      });

      ws.on('error', () => {
        this.clients.delete(client);
      });
    });
  }

  /**
   * 绑定 AccountManager 事件，驱动节流全量推送与订阅账号实时更新。
   */
  _bindManagerEvents() {
    this._onAccountsChanged = () => this._scheduleSnapshotBroadcast();
    this._onAccountPanelUpdate = (accountId) => this._schedulePanelTick(accountId);
    this._onAccountStaticUpdate = (accountId) => this._pushStaticToSubscribers(accountId);

    this.accountManager.on('accountsChanged', this._onAccountsChanged);
    this.accountManager.on('accountPanelUpdate', this._onAccountPanelUpdate);
    this.accountManager.on('accountStaticUpdate', this._onAccountStaticUpdate);
  }

  /**
   * 递增并返回全局单调状态版本号，用于前端屏蔽滞后的旧 WS 快照。
   *
   * @returns {number} 最新状态序列号
   */
  _bumpSeq() {
    this._stateSeq += 1;
    return this._stateSeq;
  }

  /**
   * 处理客户端发来的 `/api/ws` 控制消息（SUBSCRIBE_ACCOUNT / REQUEST_PREVIEW）。
   *
   * @param {object} client 连接上下文对象
   * @param {object} msg 已反序列化消息体
   */
  _handleWsMessage(client, msg) {
    if (msg.type === 'SUBSCRIBE_ACCOUNT') {
      const accountId = msg.accountId ? String(msg.accountId) : null;
      client.subscribedAccountId = accountId;
      client.lastStaticFingerprint = '';
      client.tickCache = null;
      if (!accountId) return;
      const session = this.accountManager.getSession(accountId);
      if (!session) return;
      const sharedKey = session.getSharedStaticKey();
      const omitSharedStatic = Boolean(sharedKey && client.sentSharedStaticKeys.has(sharedKey));
      const { payload, cacheSeed } = session.buildPanelInitBundle({
        omitSharedStatic,
        seq: this._stateSeq,
      });
      client.lastStaticFingerprint = session.getStaticFingerprint();
      client.tickCache = cacheSeed;
      if (sharedKey) {
        client.sentSharedStaticKeys.add(sharedKey);
      }
      this._sendTagged(client.ws, payload);
      return;
    }

    if (msg.type === 'REQUEST_PREVIEW') {
      const accountId = msg.accountId ? String(msg.accountId) : client.subscribedAccountId;
      if (!accountId) return;
      const session = this.accountManager.getSession(accountId);
      const plans = session ? session.preview() : [];
      this._sendTagged(client.ws, {
        type: 'ACCOUNT_PREVIEW_RESULT',
        accountId,
        plans,
      });
    }
  }

  /**
   * 以 Tagged JSON 格式向单个管理端 WebSocket 发送消息。
   *
   * @param {import('ws').WebSocket} ws 目标连接
   * @param {object} payload 消息对象
   */
  _sendTagged(ws, payload) {
    if (ws.readyState !== 1) return;
    try {
      ws.send(stringifyTagged(payload));
    } catch {
      // 忽略单连接发送失败
    }
  }

  /**
   * 节流广播全量账号矩阵摘要（1000ms 合并窗口，避免高频状态变化冲击慢速隧道）。
   */
  _scheduleSnapshotBroadcast() {
    if (this.clients.size === 0 || this._snapshotThrottleTimer) return;
    this._snapshotThrottleTimer = setTimeout(() => {
      this._snapshotThrottleTimer = null;
      this.broadcastAccountsSnapshot();
    }, 1000);
    this._snapshotThrottleTimer.unref?.();
  }

  /**
   * 向全部已连接客户端广播 ACCOUNTS_SNAPSHOT（常规周期推送带背压与内容去重，关键写操作可 force 强推）。
   *
   * @param {{ force?: boolean }} [options] 推送选项
   */
  broadcastAccountsSnapshot({ force = false } = {}) {
    if (this.clients.size === 0) return;
    const accounts = this.accountManager.listSummaries();
    const accountsBody = stringifyTagged(accounts);
    const encoded = stringifyTagged({
      type: 'ACCOUNTS_SNAPSHOT',
      seq: this._stateSeq,
      accounts,
    });
    for (const client of this.clients) {
      if (client.ws.readyState !== 1) continue;
      if (!force && client.ws.bufferedAmount > WS_BACKPRESSURE_LIMIT_BYTES) continue;
      if (!force && client.lastSnapshotBody === accountsBody) continue;
      client.lastSnapshotBody = accountsBody;
      try {
        client.ws.send(encoded);
      } catch {
        // 忽略异常连接
      }
    }
  }

  /**
   * 节流推送指定账号的 ACCOUNT_PANEL_TICK 给所有订阅它的客户端（无订阅者时直接跳过）。
   *
   * @param {string} accountId 账号 ID
   */
  _schedulePanelTick(accountId) {
    if (!accountId || this._panelThrottleTimers.has(accountId)) return;
    let hasSubscriber = false;
    for (const client of this.clients) {
      if (client.subscribedAccountId === accountId && client.ws.readyState === 1) {
        hasSubscriber = true;
        break;
      }
    }
    if (!hasSubscriber) return;
    const timer = setTimeout(() => {
      this._panelThrottleTimers.delete(accountId);
      this.pushPanelTick(accountId);
    }, 1000);
    timer.unref?.();
    this._panelThrottleTimers.set(accountId, timer);
  }

  /**
   * 立即向所有订阅指定账号的客户端推送 ACCOUNT_PANEL_STATIC。
   *
   * @param {string} accountId 账号 ID
   */
  _pushStaticToSubscribers(accountId) {
    const session = this.accountManager.getSession(accountId);
    if (!session) return;
    const subscribers = [...this.clients].filter(
      (c) => c.subscribedAccountId === accountId && c.ws.readyState === 1,
    );
    if (subscribers.length === 0) return;
    const fingerprint = session.getStaticFingerprint();
    const sharedKey = session.getSharedStaticKey();
    let fullEncoded = null;
    let partialEncoded = null;
    for (const client of subscribers) {
      const omitSharedStatic = Boolean(sharedKey && client.sentSharedStaticKeys.has(sharedKey));
      client.lastStaticFingerprint = fingerprint;
      if (sharedKey) {
        client.sentSharedStaticKeys.add(sharedKey);
      }
      try {
        if (omitSharedStatic) {
          partialEncoded ??= stringifyTagged(
            session.getPanelStaticPayload({ omitSharedStatic: true }),
          );
          client.ws.send(partialEncoded);
        } else {
          fullEncoded ??= stringifyTagged(
            session.getPanelStaticPayload({ omitSharedStatic: false }),
          );
          client.ws.send(fullEncoded);
        }
      } catch {
        // 忽略异常连接
      }
    }
  }

  /**
   * 向订阅指定账号的客户端推送 ACCOUNT_PANEL_TICK（带背压保护、静态表缓存复用及字段增量去重）。
   *
   * @param {string} accountId 账号 ID
   * @param {{ force?: boolean }} [options] 推送选项
   */
  pushPanelTick(accountId, { force = false } = {}) {
    const session = this.accountManager.getSession(accountId);
    if (!session) return;
    const subscribers = [...this.clients].filter(
      (c) =>
        c.subscribedAccountId === accountId &&
        c.ws.readyState === 1 &&
        (force || c.ws.bufferedAmount <= WS_BACKPRESSURE_LIMIT_BYTES),
    );
    if (subscribers.length === 0) return;

    const fingerprint = session.getStaticFingerprint();
    const sharedKey = session.getSharedStaticKey();
    let fullStaticEncoded = null;
    let partialStaticEncoded = null;

    for (const client of subscribers) {
      try {
        if (client.lastStaticFingerprint !== fingerprint) {
          const omitSharedStatic = Boolean(sharedKey && client.sentSharedStaticKeys.has(sharedKey));
          if (omitSharedStatic) {
            partialStaticEncoded ??= stringifyTagged(
              session.getPanelStaticPayload({ omitSharedStatic: true }),
            );
            client.ws.send(partialStaticEncoded);
          } else {
            fullStaticEncoded ??= stringifyTagged(
              session.getPanelStaticPayload({ omitSharedStatic: false }),
            );
            client.ws.send(fullStaticEncoded);
          }
          client.lastStaticFingerprint = fingerprint;
          if (sharedKey) {
            client.sentSharedStaticKeys.add(sharedKey);
          }
        }
        client.tickCache ??= { accountId };
        const tickEncoded = stringifyTagged(
          session.getPanelTickPayload(client.tickCache, { seq: this._stateSeq }),
        );
        client.ws.send(tickEncoded);
      } catch {
        // 忽略异常连接
      }
    }
  }

  /**
   * 启动定时广播器（全量摘要每 2 秒，订阅面板每 1 秒）。
   */
  _startBroadcastTimers() {
    this._stopBroadcastTimers();
    this._snapshotTimer = setInterval(() => {
      this.broadcastAccountsSnapshot();
    }, this.snapshotIntervalMs);
    this._snapshotTimer.unref?.();

    this._panelTimer = setInterval(() => {
      if (this.clients.size === 0) return;
      const subscribedIds = new Set();
      for (const client of this.clients) {
        if (client.subscribedAccountId && client.ws.readyState === 1) {
          subscribedIds.add(client.subscribedAccountId);
        }
      }
      for (const accountId of subscribedIds) {
        this.pushPanelTick(accountId);
      }
    }, this.panelTickIntervalMs);
    this._panelTimer.unref?.();
  }

  /**
   * 停止所有周期广播与节流定时器。
   */
  _stopBroadcastTimers() {
    if (this._snapshotTimer) {
      clearInterval(this._snapshotTimer);
      this._snapshotTimer = null;
    }
    if (this._panelTimer) {
      clearInterval(this._panelTimer);
      this._panelTimer = null;
    }
    if (this._snapshotThrottleTimer) {
      clearTimeout(this._snapshotThrottleTimer);
      this._snapshotThrottleTimer = null;
    }
    for (const timer of this._panelThrottleTimers.values()) {
      clearTimeout(timer);
    }
    this._panelThrottleTimers.clear();
  }

  /**
   * 脚本更新或回滚完成热重载后，刷新全部 WS 客户端的账号快照与已订阅面板初始化包。
   *
   * @param {object} result 更新或回滚结果对象
   * @returns {number} 最新状态序列号
   */
  _broadcastScriptReloaded(result) {
    const seq = this._bumpSeq();
    this.broadcastAccountsSnapshot({ force: true });
    for (const client of this.clients) {
      if (client.ws.readyState !== 1) continue;
      client.lastStaticFingerprint = '';
      client.sentSharedStaticKeys.clear();
      client.tickCache = null;
      this._sendTagged(client.ws, {
        type: 'SCRIPT_UPDATED',
        seq,
        previousVersion: result.previousVersion || '',
        currentVersion: result.currentVersion || '',
        reloadedCount: result.reloadedCount ?? 0,
      });
      if (client.subscribedAccountId) {
        const session = this.accountManager.getSession(client.subscribedAccountId);
        if (session) {
          const sharedKey = session.getSharedStaticKey();
          const { payload, cacheSeed } = session.buildPanelInitBundle({
            omitSharedStatic: false,
            seq,
          });
          client.lastStaticFingerprint = session.getStaticFingerprint();
          client.tickCache = cacheSeed;
          if (sharedKey) client.sentSharedStaticKeys.add(sharedKey);
          this._sendTagged(client.ws, payload);
        }
      }
    }
    return seq;
  }

  /**
   * 路由分发所有 HTTP 请求：/vendor、/api/* 与静态资源服务。
   *
   * @param {http.IncomingMessage} req 请求对象
   * @param {http.ServerResponse} res 响应对象
   * @returns {Promise<void>}
   */
  async _handleHttpRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    // 1. 浏览器配置面板内核脚本
    if (method === 'GET' && pathname === '/vendor/tl-autopilot-browser.js') {
      const bundle = buildBrowserVendorBundle(this.scriptPath);
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(bundle);
      return;
    }

    // 2. REST API 路由
    if (pathname.startsWith('/api/')) {
      await this._handleApiRequest(method, pathname, parsedUrl.searchParams, req, res);
      return;
    }

    // 3. 前端静态构建产物托管与 SPA fallback
    if (method === 'GET' || method === 'HEAD') {
      this._serveStatic(pathname, method === 'HEAD', res);
      return;
    }

    sendJson(res, 405, { error: '不支持的请求方法' });
  }

  /**
   * 分发 `/api/...` REST 契约接口。
   *
   * @param {string} method HTTP 方法
   * @param {string} pathname 请求路径
   * @param {URLSearchParams} searchParams 查询参数
   * @param {http.IncomingMessage} req HTTP 请求
   * @param {http.ServerResponse} res HTTP 响应
   * @returns {Promise<void>}
   */
  async _handleApiRequest(method, pathname, searchParams, req, res) {
    // GET /api/script/status（查询本地挂机脚本版本、体积与备份状态）
    if (method === 'GET' && pathname === '/api/script/status') {
      sendJson(res, 200, this.scriptUpdater.getStatus());
      return;
    }

    // POST /api/script/check（在线检查上游挂机脚本最新版本，不修改本地文件）
    if (method === 'POST' && pathname === '/api/script/check') {
      const body = await readJsonBody(req);
      const result = await this.scriptUpdater.checkForUpdate({
        sourceUrl: body?.sourceUrl,
      });
      sendJson(res, 200, result);
      return;
    }

    // POST /api/script/update（下载校验上游挂机脚本、自动备份并无感热重载全部账号）
    if (method === 'POST' && pathname === '/api/script/update') {
      const body = await readJsonBody(req);
      const result = await this.scriptUpdater.applyUpdate({
        sourceUrl: body?.sourceUrl,
        force: Boolean(body?.force),
      });
      const seq = result.updated ? this._broadcastScriptReloaded(result) : this._stateSeq;
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // POST /api/script/rollback（回滚至更新前备份版本并无感热重载全部账号）
    if (method === 'POST' && pathname === '/api/script/rollback') {
      const result = await this.scriptUpdater.rollback();
      const seq = this._broadcastScriptReloaded(result);
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // GET /api/accounts
    if (method === 'GET' && pathname === '/api/accounts') {
      sendJson(res, 200, { accounts: this.accountManager.listSummaries(), seq: this._stateSeq });
      return;
    }

    // POST /api/accounts
    if (method === 'POST' && pathname === '/api/accounts') {
      const body = await readJsonBody(req);
      const account = this.accountManager.createAccount(body);
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      sendJson(res, 201, { account, seq });
      return;
    }

    // POST /api/accounts/clone-config（必须在 /api/accounts/:id 之前匹配）
    if (method === 'POST' && pathname === '/api/accounts/clone-config') {
      const body = await readJsonBody(req);
      const result = this.accountManager.cloneConfig(body);
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      for (const updatedId of result.updatedIds) {
        this.pushPanelTick(updatedId, { force: true });
      }
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // POST /api/accounts/batch-action（全矩阵或指定子集批量启停/连接/让位/断开）
    if (method === 'POST' && pathname === '/api/accounts/batch-action') {
      const body = await readJsonBody(req);
      const result = await this.accountManager.batchAction(body || {});
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      for (const id of result.affectedIds) {
        this.pushPanelTick(id, { force: true });
      }
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // GET /api/matrix/export?includeCredentials=1
    if (method === 'GET' && pathname === '/api/matrix/export') {
      const raw = searchParams.get('includeCredentials');
      const includeCredentials = raw === '1' || raw === 'true';
      const data = this.accountManager.exportMatrix({ includeCredentials });
      sendJson(res, 200, { data });
      return;
    }

    // POST /api/matrix/import
    if (method === 'POST' && pathname === '/api/matrix/import') {
      const body = await readJsonBody(req);
      const result = this.accountManager.importMatrix({
        bundle: body?.bundle ?? body,
        mode: body?.mode || 'merge',
      });
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      for (const updatedId of result.updatedIds) {
        this.pushPanelTick(updatedId, { force: true });
      }
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // 匹配 /api/accounts/:id 或 /api/accounts/:id/<subroute>
    const match = pathname.match(/^\/api\/accounts\/([^/]+)(?:\/([^/]+))?$/);
    if (!match) {
      sendJson(res, 404, { error: '接口不存在' });
      return;
    }

    let accountId;
    try {
      accountId = decodeURIComponent(match[1]);
    } catch {
      sendJson(res, 400, { error: '账号 ID 编码无效' });
      return;
    }
    const subRoute = match[2] || '';

    // PATCH /api/accounts/:id
    if (method === 'PATCH' && !subRoute) {
      const body = await readJsonBody(req);
      const account = this.accountManager.updateAccount(accountId, body);
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this.pushPanelTick(accountId, { force: true });
      sendJson(res, 200, { account, seq });
      return;
    }

    // DELETE /api/accounts/:id
    if (method === 'DELETE' && !subRoute) {
      const keepData = searchParams.get('keepData') === 'true';
      this.accountManager.deleteAccount(accountId, { keepData });
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      sendJson(res, 200, { ok: true, seq });
      return;
    }

    // POST /api/accounts/:id/action
    if (method === 'POST' && subRoute === 'action') {
      const session = this.accountManager.requireSession(accountId);
      const body = await readJsonBody(req);
      if (!body || typeof body.action !== 'string' || !body.action) {
        sendJson(res, 400, { error: '缺少必填字段 action' });
        return;
      }
      await session.performAction(body.action, body.payload || {});
      const account = session.getSummary();
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this.pushPanelTick(accountId, { force: true });
      sendJson(res, 200, { ok: true, account, seq });
      return;
    }

    // POST /api/accounts/:id/config
    if (method === 'POST' && subRoute === 'config') {
      const session = this.accountManager.requireSession(accountId);
      const body = await readJsonBody(req);
      if (!body || typeof body.config !== 'object' || body.config === null) {
        sendJson(res, 400, { error: '缺少有效的 config 配置对象' });
        return;
      }
      const prefs = session.updateControllerConfig(body.config, {
        preserveData: Boolean(body.preserveData),
      });
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this.pushPanelTick(accountId, { force: true });
      sendJson(res, 200, { ok: true, prefs, seq });
      return;
    }

    // GET /api/accounts/:id/export?kind=full|config|logs
    if (method === 'GET' && subRoute === 'export') {
      const session = this.accountManager.requireSession(accountId);
      const kind = searchParams.get('kind') || 'config';
      if (kind === 'logs') {
        const text = await session.exportLogs();
        sendJson(res, 200, { text });
        return;
      }
      if (kind === 'full') {
        const data = await session.exportFullData();
        sendJson(res, 200, { data });
        return;
      }
      if (kind === 'config') {
        sendJson(res, 200, { data: session.getPrefs() });
        return;
      }
      sendJson(res, 400, { error: `不支持的导出类型：${kind}` });
      return;
    }

    // POST /api/accounts/:id/import
    if (method === 'POST' && subRoute === 'import') {
      const session = this.accountManager.requireSession(accountId);
      const body = await readJsonBody(req);
      await session.importData({
        config: body.config,
        data: body.data,
        logs: body.logs,
        preserveData: body.preserveData !== undefined ? Boolean(body.preserveData) : true,
      });
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this._pushStaticToSubscribers(accountId);
      this.pushPanelTick(accountId, { force: true });
      sendJson(res, 200, { ok: true, seq });
      return;
    }

    sendJson(res, 404, { error: '接口不存在' });
  }

  /**
   * 托管前端静态文件（带目录穿越防护与 SPA index.html 回退）；未构建时返回友好中文说明页。
   *
   * @param {string} pathname URL 路径
   * @param {boolean} headOnly 是否仅响应头
   * @param {http.ServerResponse} res HTTP 响应
   */
  _serveStatic(pathname, headOnly, res) {
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      sendJson(res, 400, { error: '请求路径无效' });
      return;
    }
    if (decodedPath.includes('\0')) {
      sendJson(res, 400, { error: '请求路径无效' });
      return;
    }

    const indexPath = path.join(this.webDistDir, 'index.html');
    if (!fs.existsSync(indexPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (!headOnly) res.end(FALLBACK_NOT_BUILT_HTML);
      else res.end();
      return;
    }

    const relative = decodedPath.replace(/^\/+/, '');
    const candidate = path.resolve(this.webDistDir, relative || 'index.html');
    const safePrefix = this.webDistDir.endsWith(path.sep)
      ? this.webDistDir
      : this.webDistDir + path.sep;

    let targetFile = indexPath;
    if (
      (candidate === this.webDistDir || candidate.startsWith(safePrefix)) &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
    ) {
      targetFile = candidate;
    }

    const ext = path.extname(targetFile).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const content = fs.readFileSync(targetFile);
    const cacheControl =
      ext === '.html'
        ? 'no-cache, no-store, must-revalidate'
        : relative.startsWith('assets/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': content.length,
      'Cache-Control': cacheControl,
    });
    if (!headOnly) res.end(content);
    else res.end();
  }

  /**
   * 启动 HTTP 与 WebSocket 监听。
   *
   * @param {object} [options] 监听地址选项
   * @param {string} [options.host='127.0.0.1'] 监听主机
   * @param {number} [options.port=3210] 监听端口（支持 0 随机端口）
   * @returns {Promise<{ host: string, port: number, url: string }>} 实际监听信息
   */
  listen({ host = '127.0.0.1', port = 3210 } = {}) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        this.httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.httpServer.off('error', onError);
        const addr = this.httpServer.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        const actualHost = typeof addr === 'object' && addr ? addr.address : host;
        this._startBroadcastTimers();
        resolve({
          host: actualHost,
          port: actualPort,
          url: `http://${host}:${actualPort}`,
        });
      };
      this.httpServer.once('error', onError);
      this.httpServer.once('listening', onListening);
      this.httpServer.listen(port, host);
    });
  }

  /**
   * 停止广播定时器、关闭所有客户端连接并释放监听端口。
   *
   * @returns {Promise<void>}
   */
  async close() {
    this._stopBroadcastTimers();
    this.accountManager.off('accountsChanged', this._onAccountsChanged);
    this.accountManager.off('accountPanelUpdate', this._onAccountPanelUpdate);
    this.accountManager.off('accountStaticUpdate', this._onAccountStaticUpdate);

    for (const client of [...this.clients]) {
      try {
        client.ws.terminate();
      } catch {
        // 忽略关闭异常
      }
    }
    this.clients.clear();

    await new Promise((resolve) => this.wss.close(() => resolve()));
    if (this.httpServer.listening) {
      await new Promise((resolve) => this.httpServer.close(() => resolve()));
    }
  }
}
