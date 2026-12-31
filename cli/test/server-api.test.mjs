import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import vm from 'node:vm';
import WebSocket, { WebSocketServer } from 'ws';
import { AccountManager, DEFAULT_SERVER_URL, normalizeServerUrl } from '../src/account-manager.mjs';
import { AccountSession } from '../src/account-session.mjs';
import { GameClient } from '../src/game-client.mjs';
import { parseCliArgs } from '../src/index.mjs';
import { DEFAULT_SCRIPT_PATH } from '../src/runtime-loader.mjs';
import {
  compareVersions,
  DEFAULT_UPSTREAM_PAGE_URL,
  DEFAULT_UPSTREAM_PROXY_RAW_URL,
  DEFAULT_UPSTREAM_RAW_URL,
  FALLBACK_CDN_URL,
  normalizeUpstreamUrl,
  ScriptUpdater,
  UPSTREAM_GITHUB_PAGE_URL,
  UPSTREAM_RELEASES_URL,
} from '../src/script-updater.mjs';
import { parseTagged, stringifyTagged } from '../src/serializer.mjs';
import { ControlServer } from '../src/server.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-cli-test-server-'));

before(async () => {
  await new ScriptUpdater({ scriptPath: DEFAULT_SCRIPT_PATH }).ensureScriptReady();
});

after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/**
 * 创建轻量 Mock 游戏 WS 服务端，用于配合 server.mjs 验证实时状态流与静态表推送。
 */
async function startTinyGameServer() {
  const httpServer = http.createServer();
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.searchParams.get('lane')) {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'CHANNEL_BIND') {
          ws.send(JSON.stringify({ type: 'CHANNEL_READY', success: true }));
        }
      });
      return;
    }
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'LOGIN') {
        ws.send(JSON.stringify({ type: 'LOGIN_RESPONSE', success: true, data: { status: 'OK' } }));
      } else if (msg.type === 'ENTER_GAME') {
        ws.send(
          JSON.stringify({
            type: 'ENTER_GAME_RESPONSE',
            success: true,
            data: {
              viewVersion: 3,
              role: {
                id: 9001,
                nickname: '控制台测试号',
                level: 55,
                sect: 9,
                mapId: 4,
                money: 123456,
                yuanbao: 88,
                currentExp: 5000,
                combatPower: 15000,
                settings: '{}',
              },
              levelTmpls: [{ level: 55, upgradeExp: 300000, hp: 3000, mp: 1500 }],
              equipments: [],
              bagItems: [],
              skills: [],
              gemInfo: [{ id: 4001, subType: 1, value: 200 }],
              equipSets: [],
              allEquipTemplates: [{ id: 10001, name: '测试剑', slotType: 1, reqLevel: 50 }],
              maps: [{ id: 4, name: '洛阳', mapType: 1, npcs: '[]' }],
            },
          }),
        );
      } else if (msg.type === 'GET_ARTIFACT_SKILLS') {
        ws.send(JSON.stringify({ type: 'GET_ARTIFACT_SKILLS_RESPONSE', success: true, data: [] }));
      }
    });
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    serverUrl: `http://127.0.0.1:${port}`,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

/**
 * 收集 WS 消息直到匹配条件。
 */
function nextWsMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('等待 /api/ws 消息超时'));
    }, timeoutMs);
    const onMsg = (raw) => {
      const parsed = parseTagged(raw.toString('utf8'));
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(parsed);
      }
    };
    ws.on('message', onMsg);
  });
}

describe('server.mjs REST API、/vendor 导出、/api/ws 实时流与克隆导入导出测试', () => {
  it('覆盖全部 REST 路由、sessionJson 解析、clone-config、导入导出、/vendor 验证与 /api/ws 实时推送', async () => {
    const gameMock = await startTinyGameServer();
    const dataDir = path.join(tempRoot, 'data-main');
    const missingDist = path.join(tempRoot, 'not-built-dist');

    const manager = new AccountManager({
      dataDir,
      clientOptions: { reconnectBaseMs: 80, reconnectMaxMs: 200 },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: missingDist,
      snapshotIntervalMs: 500,
      panelTickIntervalMs: 400,
    });
    const { url, port } = await server.listen({ host: '127.0.0.1', port: 0 });

    const wsClients = [];
    try {
      // 1. 未构建前端时访问 / 返回友好中文说明页
      const rootRes = await fetch(`${url}/`);
      assert.equal(rootRes.status, 200);
      const rootHtml = await rootRes.text();
      assert.ok(rootHtml.includes('TL挂机助手 CLI 后端已就绪'));

      // 2. 验证 /vendor/tl-autopilot-browser.js 并在 VM 中核验挂出 TLPanel.Panel 且不自动启动
      const vendorRes = await fetch(`${url}/vendor/tl-autopilot-browser.js`);
      assert.equal(vendorRes.status, 200);
      assert.ok(vendorRes.headers.get('content-type').includes('application/javascript'));
      const vendorJs = await vendorRes.text();
      const browserSandbox = {
        location: { protocol: 'https:', hostname: 'tl2.jayczee.top', port: '11212', host: 'tl2.jayczee.top:11212', href: 'https://tl2.jayczee.top:11212/' },
        console,
        Map,
        Set,
        WeakMap,
        WeakSet,
        URL,
        Date,
        Intl,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
      };
      browserSandbox.window = browserSandbox;
      browserSandbox.globalThis = browserSandbox;
      vm.runInNewContext(vendorJs, browserSandbox);
      assert.equal(typeof browserSandbox.TLPolicy?.plans, 'function');
      assert.equal(typeof browserSandbox.TLRuntime?.Controller, 'function');
      assert.equal(typeof browserSandbox.TLUpdates?.Checker, 'function');
      assert.equal(typeof browserSandbox.TLPanel?.Panel, 'function');
      assert.equal(browserSandbox.__TL_CORE__.TLPanel, browserSandbox.TLPanel);
      assert.equal(browserSandbox.__TL_AUTOPILOT_INSTALLED__, undefined);

      // 3. POST /api/accounts（密码模式 + sessionJson 自动解析 + 400 校验）
      const badRes = await fetch(`${url}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: '缺字段' }),
      });
      assert.equal(badRes.status, 400);
      const badBody = await badRes.json();
      assert.ok(typeof badBody.error === 'string' && badBody.error.length > 0);

      const createMainRes = await fetch(`${url}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '大号-逍遥',
          roleTag: 'main',
          serverUrl: gameMock.serverUrl,
          sessionJson: JSON.stringify({ username: 'main_oauth', sessionToken: 'tok_abc_123' }),
          autoConnect: false,
          yieldAutoResumeMinutes: 15,
        }),
      });
      assert.equal(createMainRes.status, 201);
      const { account: mainAcc } = await createMainRes.json();
      assert.equal(mainAcc.authType, 'session');
      assert.equal(mainAcc.username, 'main_oauth');
      assert.equal(mainAcc.hasSessionToken, true);
      assert.equal(mainAcc.hasPassword, false);
      assert.equal(mainAcc.yieldAutoResumeMinutes, 15);
      assert.equal('sessionToken' in mainAcc, false);

      const createAlt1Res = await fetch(`${url}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '小号1',
          roleTag: 'alt',
          serverUrl: gameMock.serverUrl,
          authType: 'password',
          username: 'alt01',
          password: 'pw1',
        }),
      });
      const { account: alt1 } = await createAlt1Res.json();

      const createAlt2Res = await fetch(`${url}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '小号2',
          roleTag: 'alt',
          serverUrl: gameMock.serverUrl,
          authType: 'password',
          username: 'alt02',
          password: 'pw2',
        }),
      });
      const { account: alt2 } = await createAlt2Res.json();

      // 4. GET /api/accounts
      const listRes = await fetch(`${url}/api/accounts`);
      assert.equal(listRes.status, 200);
      const { accounts } = await listRes.json();
      assert.equal(accounts.length, 3);

      // 5. PATCH /api/accounts/:id（更新备注与 sessionJson + reconnectNow）
      const patchRes = await fetch(`${url}/api/accounts/${mainAcc.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '大号-逍遥(已更新)',
          sessionJson: JSON.stringify({ username: 'main_oauth', sessionToken: 'tok_new_456' }),
          reconnectNow: true,
        }),
      });
      assert.equal(patchRes.status, 200);
      const { account: patched } = await patchRes.json();
      assert.equal(patched.label, '大号-逍遥(已更新)');

      // 6. 建立 /api/ws 连接，验证实时推送、Tagged Map/Set 与 REQUEST_PREVIEW
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
      wsClients.push(ws);

      const firstSnap = await nextWsMessage(ws, (m) => m.type === 'ACCOUNTS_SNAPSHOT');
      assert.equal(firstSnap.accounts.length, 3);

      // 等待大号上线后订阅，验证 staticState 与 dynamicState 中的 Map/Set 完整反序列化
      await nextWsMessage(
        ws,
        (m) =>
          m.type === 'ACCOUNTS_SNAPSHOT' &&
          m.accounts.some((a) => a.id === mainAcc.id && a.connectionState === 'online'),
      );

      const initPromise = nextWsMessage(
        ws,
        (m) => m.type === 'ACCOUNT_PANEL_INIT' && m.accountId === mainAcc.id,
      );
      ws.send(stringifyTagged({ type: 'SUBSCRIBE_ACCOUNT', accountId: mainAcc.id }));
      const initMsg = await initPromise;
      assert.equal(initMsg.accountId, mainAcc.id);
      assert.ok(initMsg.staticState.allEquipTemplates instanceof Map);
      assert.ok(initMsg.staticState.levelTmpls instanceof Map);
      assert.ok(initMsg.staticState.monsterTemplates instanceof Map);
      assert.ok(initMsg.dynamicState.gemInfos instanceof Map);
      assert.ok(initMsg.dynamicState.trade.lists instanceof Map);
      assert.ok(initMsg.dynamicState.trade.used instanceof Set);
      assert.equal(initMsg.dynamicState.role.nickname, '控制台测试号');
      assert.equal(typeof initMsg.logStorageStatus, 'string');

      // REQUEST_PREVIEW -> ACCOUNT_PREVIEW_RESULT
      const previewPromise = nextWsMessage(
        ws,
        (m) => m.type === 'ACCOUNT_PREVIEW_RESULT' && m.accountId === mainAcc.id,
      );
      ws.send(stringifyTagged({ type: 'REQUEST_PREVIEW', accountId: mainAcc.id }));
      const previewMsg = await previewPromise;
      assert.ok(Array.isArray(previewMsg.plans));

      // 7. POST /api/accounts/:id/config 保存配置并触发 ACCOUNT_PANEL_TICK
      const tickPromise = nextWsMessage(
        ws,
        (m) =>
          m.type === 'ACCOUNT_PANEL_TICK' &&
          m.accountId === mainAcc.id &&
          m.prefs?.battle?.mapId === 108,
      );
      const srcPrefs = manager.requireSession(mainAcc.id).getPrefs();
      srcPrefs.battle.mapId = 108;
      srcPrefs.trade.enabled = true;
      srcPrefs.trade.scanSeconds = 45;
      srcPrefs.budget.moneyReserve = 55555;
      const cfgRes = await fetch(`${url}/api/accounts/${mainAcc.id}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: srcPrefs, preserveData: false }),
      });
      assert.equal(cfgRes.status, 200);
      const cfgBody = await cfgRes.json();
      assert.equal(cfgBody.ok, true);
      assert.equal(cfgBody.prefs.battle.mapId, 108);
      await tickPromise;

      // 8. POST /api/accounts/clone-config：先测试按分组克隆，再测试全量克隆并保留目标 roleConfig
      const alt1PrefsBefore = manager.requireSession(alt1.id).getPrefs();
      alt1PrefsBefore.roleConfig = 'per-role';
      alt1PrefsBefore.budget.moneyReserve = 99999;
      manager.requireSession(alt1.id).updateControllerConfig(alt1PrefsBefore);

      const partialCloneRes = await fetch(`${url}/api/accounts/clone-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceAccountId: mainAcc.id,
          targetAccountIds: [alt1.id, alt2.id],
          sections: ['battle', 'trade'],
        }),
      });
      assert.equal(partialCloneRes.status, 200);
      const partialCloneBody = await partialCloneRes.json();
      assert.deepEqual(partialCloneBody.updatedIds, [alt1.id, alt2.id]);
      assert.equal(manager.requireSession(alt1.id).getPrefs().battle.mapId, 108);
      assert.equal(manager.requireSession(alt1.id).getPrefs().trade.scanSeconds, 45);
      // 未选中的 budget 分组与 roleConfig 保持原值
      assert.equal(manager.requireSession(alt1.id).getPrefs().budget.moneyReserve, 99999);
      assert.equal(manager.requireSession(alt1.id).getPrefs().roleConfig, 'per-role');

      // 全量克隆（sections: ['all']）覆盖 budget 但仍保留 alt1 自身 roleConfig
      const fullCloneRes = await fetch(`${url}/api/accounts/clone-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceAccountId: mainAcc.id,
          targetAccountIds: [alt1.id],
          sections: ['all'],
        }),
      });
      assert.equal(fullCloneRes.status, 200);
      assert.equal(manager.requireSession(alt1.id).getPrefs().budget.moneyReserve, 55555);
      assert.equal(manager.requireSession(alt1.id).getPrefs().roleConfig, 'per-role');

      // 非法分组名返回 400
      const invalidSecRes = await fetch(`${url}/api/accounts/clone-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceAccountId: mainAcc.id,
          targetAccountIds: [alt1.id],
          sections: ['nonexistent_section'],
        }),
      });
      assert.equal(invalidSecRes.status, 400);

      // 9. POST /api/accounts/:id/action 常用控制动作验证
      for (const actionBody of [
        { action: 'startAutopilot' },
        { action: 'pauseAutopilot', payload: { reason: '人工检查' } },
        { action: 'stopBattle' },
        { action: 'resetScoring' },
        { action: 'clearGearRejected' },
        { action: 'clearStats' },
        { action: 'clearMapRates' },
        { action: 'resetTradeProgress', payload: { ruleId: 'rule-1' } },
        { action: 'yield' },
        { action: 'resume' },
        { action: 'disconnect' },
      ]) {
        const actRes = await fetch(`${url}/api/accounts/${mainAcc.id}/action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(actionBody),
        });
        assert.equal(actRes.status, 200, `action ${actionBody.action} 应返回 200`);
        const actJson = await actRes.json();
        assert.equal(actJson.ok, true);
      }

      // 10. 导出（config / logs / full）与全量导入验证（确保导入重建 VM 后仍可继续保存配置）
      const expCfgRes = await fetch(`${url}/api/accounts/${mainAcc.id}/export?kind=config`);
      assert.equal(expCfgRes.status, 200);
      const expCfg = await expCfgRes.json();
      assert.equal(expCfg.data.battle.mapId, 108);

      const expLogsRes = await fetch(`${url}/api/accounts/${mainAcc.id}/export?kind=logs`);
      assert.equal(expLogsRes.status, 200);
      const expLogs = await expLogsRes.json();
      assert.equal(typeof expLogs.text, 'string');

      const expFullRes = await fetch(`${url}/api/accounts/${mainAcc.id}/export?kind=full`);
      assert.equal(expFullRes.status, 200);
      const expFull = await expFullRes.json();
      assert.equal(expFull.data.format, 'tl-autopilot-full');

      const importRes = await fetch(`${url}/api/accounts/${alt2.id}/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: expFull.data.config,
          data: expFull.data.data,
          logs: [{ at: Date.now(), role: 0, time: '12:00:00', level: 'info', text: '导入测试日志' }],
          preserveData: true,
        }),
      });
      assert.equal(importRes.status, 200);
      assert.equal(manager.requireSession(alt2.id).getPrefs().battle.mapId, 108);

      // 导入后再保存一次配置，验证 storageBlocked 已被 VM 重建正确解除
      const postImportPrefs = manager.requireSession(alt2.id).getPrefs();
      postImportPrefs.battle.mapId = 199;
      const postImportSave = await fetch(`${url}/api/accounts/${alt2.id}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: postImportPrefs }),
      });
      assert.equal(postImportSave.status, 200);
      assert.equal(manager.requireSession(alt2.id).getPrefs().battle.mapId, 199);

      // 11. DELETE /api/accounts/:id（带与不带 keepData）
      const alt1Dir = manager.requireSession(alt1.id).accountDir;
      const alt2Dir = manager.requireSession(alt2.id).accountDir;

      const del1 = await fetch(`${url}/api/accounts/${alt1.id}`, { method: 'DELETE' });
      assert.equal(del1.status, 200);
      assert.equal(fs.existsSync(alt1Dir), false);

      const del2 = await fetch(`${url}/api/accounts/${alt2.id}?keepData=true`, { method: 'DELETE' });
      assert.equal(del2.status, 200);
      assert.equal(fs.existsSync(alt2Dir), true);

      // 12. 重启 AccountManager 持久化恢复验证：大号及其策略配置应完整保留
      manager.shutdown();
      const reloadedManager = new AccountManager({ dataDir });
      try {
        const reloadedList = reloadedManager.listSummaries();
        assert.equal(reloadedList.length, 1);
        assert.equal(reloadedList[0].id, mainAcc.id);
        assert.equal(reloadedList[0].label, '大号-逍遥(已更新)');
        assert.equal(reloadedManager.requireSession(mainAcc.id).getPrefs().battle.mapId, 108);
      } finally {
        reloadedManager.shutdown();
      }
    } finally {
      for (const client of wsClients) client.terminate();
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('静态文件托管与 SPA fallback 正常工作，且 parseCliArgs 正确解析参数', async () => {
    const dataDir = path.join(tempRoot, 'data-static');
    const distDir = path.join(tempRoot, 'fake-dist');
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html><body>SPA_OK</body></html>', 'utf8');
    fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), 'console.log("ok");', 'utf8');

    const manager = new AccountManager({ dataDir });
    const server = new ControlServer({ accountManager: manager, webDistDir: distDir });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      const indexRes = await fetch(`${url}/`);
      assert.equal(indexRes.status, 200);
      assert.ok((await indexRes.text()).includes('SPA_OK'));

      const assetRes = await fetch(`${url}/assets/app.js`);
      assert.equal(assetRes.status, 200);
      assert.ok(assetRes.headers.get('content-type').includes('application/javascript'));

      const spaFallbackRes = await fetch(`${url}/accounts/detail/acc_123`);
      assert.equal(spaFallbackRes.status, 200);
      assert.ok((await spaFallbackRes.text()).includes('SPA_OK'));

      const parsed = parseCliArgs([
        '--host',
        '0.0.0.0',
        '--port=4321',
        '--data-dir',
        './custom-data',
        '--script-url=https://v4.gh-proxy.org/https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js',
        '--no-auto-connect',
      ]);
      assert.equal(parsed.host, '0.0.0.0');
      assert.equal(parsed.port, 4321);
      assert.equal(parsed.autoConnect, false);
      assert.equal(parsed.scriptUrl, DEFAULT_UPSTREAM_PAGE_URL);
      assert.ok(parsed.dataDir.endsWith('custom-data'));
    } finally {
      await server.close();
      manager.shutdown();
    }
  });

  it('回归验证：per-role 全量导入保留角色配置、二次序列化 sessionJson、connecting 态重连、accounts.json 0600 权限与路径安全拦截', async () => {
    const gameMock = await startTinyGameServer();
    // 构造一个接受 TCP 连接但永不完成 WS 握手的黑洞服务，用于制造持久 connecting 态
    const blackholeSockets = new Set();
    const blackhole = net.createServer((sock) => {
      blackholeSockets.add(sock);
      sock.on('close', () => blackholeSockets.delete(sock));
    });
    await new Promise((resolve) => blackhole.listen(0, '127.0.0.1', resolve));
    const blackholeUrl = `http://127.0.0.1:${blackhole.address().port}`;

    const dataDir = path.join(tempRoot, 'data-rework-reg');
    const distParent = path.join(tempRoot, 'sec-dist-root');
    const distDir = path.join(distParent, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distParent, 'secret.txt'), 'TOP_SECRET_OUTSIDE_DIST', 'utf8');
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html><body>SAFE_SPA</body></html>', 'utf8');

    const manager = new AccountManager({
      dataDir,
      clientOptions: { reconnectBaseMs: 80, reconnectMaxMs: 200, connectTimeoutMs: 10000 },
    });
    const server = new ControlServer({ accountManager: manager, webDistDir: distDir });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      // 1. 验证二次序列化 sessionJson 正常解析（常见于复制控制台带引号字符串）
      const doubleSerialized = JSON.stringify(
        JSON.stringify({ username: 'double_user', sessionToken: 'double_tok_1' }),
      );
      const createRes = await fetch(`${url}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '二次序列化测试',
          roleTag: 'main',
          serverUrl: blackholeUrl,
          sessionJson: doubleSerialized,
        }),
      });
      assert.equal(createRes.status, 201);
      const { account: acc } = await createRes.json();
      assert.equal(acc.authType, 'session');
      assert.equal(acc.username, 'double_user');
      assert.equal(acc.hasSessionToken, true);

      // 2. 验证 accounts.json 权限严格为 0o600
      const accountsFile = path.join(dataDir, 'accounts.json');
      const mode = fs.statSync(accountsFile).mode & 0o777;
      assert.equal(mode, 0o600);

      // 3. 验证处于 connecting 态时 PATCH serverUrl + reconnectNow: true 可中断挂起握手并连上新服
      const session = manager.requireSession(acc.id);
      session.connect();
      assert.equal(session.connectionState, 'connecting');
      assert.ok(session.gameClient.ws !== null);

      const patchReconnectRes = await fetch(`${url}/api/accounts/${acc.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverUrl: gameMock.serverUrl,
          sessionJson: JSON.stringify(
            JSON.stringify({ username: 'double_user', sessionToken: 'double_tok_2' }),
          ),
          reconnectNow: true,
        }),
      });
      assert.equal(patchReconnectRes.status, 200);

      const deadline = Date.now() + 4000;
      while (session.connectionState !== 'online' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(session.connectionState, 'online');
      assert.equal(session.config.sessionToken, 'double_tok_2');

      // 4. 验证 roleConfig: 'per-role' 全量 importData 后保持 per-role 且不清空 config:<roleId>
      const basePrefs = session.getPrefs();
      const sharedWithPerRole = { ...structuredClone(basePrefs), roleConfig: 'per-role' };
      sharedWithPerRole.battle.mapId = 101;
      const role9001Config = { ...structuredClone(basePrefs) };
      delete role9001Config.roleConfig;
      role9001Config.battle.mapId = 109;

      // 刻意传入缺失 roleConfig 的局部 config 字段，验证不会覆盖 data.config 导致清空 config:9001
      const importPerRoleRes = await fetch(`${url}/api/accounts/${acc.id}/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: { battle: { mapId: 888 } },
          data: {
            config: sharedWithPerRole,
            'config:9001': role9001Config,
          },
          logs: [],
          preserveData: true,
        }),
      });
      assert.equal(importPerRoleRes.status, 200);

      assert.equal(session.getPrefs().roleConfig, 'per-role');
      const rawRoleCfg = session.localStorage.getItem('tl-autopilot-v1:config:9001');
      assert.ok(rawRoleCfg, 'per-role 导入后必须保留 config:9001');
      assert.equal(JSON.parse(rawRoleCfg).battle.mapId, 109);
      const rawGlobalCfg = session.localStorage.getItem('tl-autopilot-v1:config');
      assert.equal(JSON.parse(rawGlobalCfg).roleConfig, 'per-role');

      // 5. 验证 %00、非法 URI 编码、非法账号 ID 编码与 .. 路径穿越拦截
      const nullByteRes = await fetch(`${url}/index%00.html`);
      assert.equal(nullByteRes.status, 400);
      assert.deepEqual(await nullByteRes.json(), { error: '请求路径无效' });

      const badUriStaticRes = await fetch(`${url}/%E0%A4%A`);
      assert.equal(badUriStaticRes.status, 400);
      assert.deepEqual(await badUriStaticRes.json(), { error: '请求路径无效' });

      const badUriAccountRes = await fetch(`${url}/api/accounts/%E0%A4%A/export`);
      assert.equal(badUriAccountRes.status, 400);
      assert.deepEqual(await badUriAccountRes.json(), { error: '账号 ID 编码无效' });

      const traversalRes = await fetch(`${url}/..%2Fsecret.txt`);
      assert.equal(traversalRes.status, 200);
      const traversalBody = await traversalRes.text();
      assert.equal(traversalBody.includes('TOP_SECRET_OUTSIDE_DIST'), false);
      assert.ok(traversalBody.includes('SAFE_SPA'));

      // 6. 验证批量控制 /api/accounts/batch-action 与全矩阵备份导入导出 /api/matrix/export & import
      const createAltRes = await fetch(`${url}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '小号批量1',
          roleTag: 'alt',
          serverUrl: gameMock.serverUrl,
          authType: 'password',
          username: 'batch_alt_1',
          password: 'pw1',
          autoConnect: false,
          autopilotEnabled: false,
        }),
      });
      assert.equal(createAltRes.status, 201);
      const { account: altAcc } = await createAltRes.json();

      // 批量连接待连账号（session 已在线应自动跳过，altAcc 未连接应被连接）
      const batchConnRes = await fetch(`${url}/api/accounts/batch-action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'connect', staggerMs: 0 }),
      });
      assert.equal(batchConnRes.status, 200);
      const batchConnBody = await batchConnRes.json();
      assert.deepEqual(batchConnBody.affectedIds, [altAcc.id]);
      assert.ok(batchConnBody.skippedIds.includes(acc.id));

      const altSession = manager.getSession(altAcc.id);
      const altDeadline = Date.now() + 4000;
      while (altSession.connectionState !== 'online' && Date.now() < altDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(altSession.connectionState, 'online');

      // 批量启动全部在线账号托管，再批量暂停全部托管
      const batchStartRes = await fetch(`${url}/api/accounts/batch-action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'startAutopilot' }),
      });
      assert.equal(batchStartRes.status, 200);
      const batchStartBody = await batchStartRes.json();
      assert.equal(batchStartBody.affectedIds.length, 2);
      assert.equal(session.controller.enabled, true);
      assert.equal(altSession.controller.enabled, true);

      const batchPauseRes = await fetch(`${url}/api/accounts/batch-action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'pauseAutopilot' }),
      });
      assert.equal(batchPauseRes.status, 200);
      const batchPauseBody = await batchPauseRes.json();
      assert.equal(batchPauseBody.affectedIds.length, 2);
      assert.equal(session.controller.enabled, false);
      assert.equal(altSession.controller.enabled, false);

      // 测试矩阵脱敏导出与带凭证导出 + 导入恢复
      const safeExportRes = await fetch(`${url}/api/matrix/export`);
      assert.equal(safeExportRes.status, 200);
      const { data: safeBundle } = await safeExportRes.json();
      assert.equal(safeBundle.format, 'tl-cli-matrix');
      assert.equal(safeBundle.includeCredentials, false);
      assert.equal(safeBundle.accounts.length, 2);
      assert.equal(safeBundle.accounts[1].password, undefined);

      const credExportRes = await fetch(`${url}/api/matrix/export?includeCredentials=1`);
      const { data: credBundle } = await credExportRes.json();
      assert.equal(credBundle.includeCredentials, true);
      assert.equal(credBundle.accounts[1].password, 'pw1');

      // 修改导出包策略并新增一个新小号，导入验证合并更新 + 自动创建
      credBundle.accounts[1].label = '小号批量1-已改名';
      credBundle.accounts[1].prefs.budget.moneyReserve = 77777;
      credBundle.accounts.push({
        label: '导入新建小号2',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'batch_alt_2',
        password: 'pw2',
        autoConnect: false,
        autopilotEnabled: false,
        yieldAutoResumeMinutes: 25,
        prefs: { ...structuredClone(credBundle.accounts[1].prefs), budget: { ...credBundle.accounts[1].prefs.budget, moneyReserve: 88888 } },
      });

      const matrixImportRes = await fetch(`${url}/api/matrix/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: credBundle, mode: 'merge' }),
      });
      assert.equal(matrixImportRes.status, 200);
      const matrixImportBody = await matrixImportRes.json();
      assert.equal(matrixImportBody.updatedCount, 2);
      assert.equal(matrixImportBody.createdCount, 1);
      assert.equal(altSession.config.label, '小号批量1-已改名');
      assert.equal(altSession.getPrefs().budget.moneyReserve, 77777);
      const createdAlt2 = Array.from(manager.sessions.values()).find((s) => s.config.username === 'batch_alt_2');
      assert.ok(createdAlt2);
      assert.equal(createdAlt2.getPrefs().budget.moneyReserve, 88888);
    } finally {
      await server.close();
      manager.shutdown();
      for (const s of blackholeSockets) s.destroy();
      await new Promise((resolve) => blackhole.close(resolve));
      await gameMock.close();
    }
  });

  it('回归验证：新增默认15分钟自动接回、PATCH 0/15持久化、切号共享静态缓存、增量Tick与暂停清running标记', async () => {
    const gameMock = await startTinyGameServer();
    const dataDir = path.join(tempRoot, 'data-perf-sync');
    const manager = new AccountManager({
      dataDir,
      clientOptions: { reconnectBaseMs: 80, reconnectMaxMs: 200 },
    });
    const server = new ControlServer({
      accountManager: manager,
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url, port } = await server.listen({ host: '127.0.0.1', port: 0 });

    const wsClients = [];
    try {
      // 1. 新增未传 yieldAutoResumeMinutes 时默认 15 分钟；显式传 0 时保留 0（仅手动）
      const defRes = await fetch(`${url}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '默认15分号',
          roleTag: 'alt',
          serverUrl: gameMock.serverUrl,
          authType: 'password',
          username: 'u_def15',
          password: 'p1',
        }),
      });
      assert.equal(defRes.status, 201);
      const defBody = await defRes.json();
      assert.equal(defBody.account.yieldAutoResumeMinutes, 15);
      assert.equal(typeof defBody.seq, 'number');

      const manualRes = await fetch(`${url}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '仅手动号',
          roleTag: 'alt',
          serverUrl: gameMock.serverUrl,
          authType: 'password',
          username: 'u_manual0',
          password: 'p2',
          yieldAutoResumeMinutes: 0,
        }),
      });
      assert.equal(manualRes.status, 201);
      const manualBody = await manualRes.json();
      assert.equal(manualBody.account.yieldAutoResumeMinutes, 0);
      assert.ok(manualBody.seq > defBody.seq);

      // PATCH 0 -> 15 并验证 seq 递增与落盘一致
      const patchTo15 = await fetch(`${url}/api/accounts/${manualBody.account.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ yieldAutoResumeMinutes: 15 }),
      });
      assert.equal(patchTo15.status, 200);
      const patched15 = await patchTo15.json();
      assert.equal(patched15.account.yieldAutoResumeMinutes, 15);
      assert.ok(patched15.seq > manualBody.seq);

      // 让两个同区服账号都上线，验证同区服切号复用 sharedStaticCached
      const s1 = manager.requireSession(defBody.account.id);
      const s2 = manager.requireSession(manualBody.account.id);
      s1.connect();
      s2.connect();
      const deadline = Date.now() + 4000;
      while ((s1.connectionState !== 'online' || s2.connectionState !== 'online') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(s1.connectionState, 'online');
      assert.equal(s2.connectionState, 'online');

      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
      wsClients.push(ws);
      const snap = await nextWsMessage(ws, (m) => m.type === 'ACCOUNTS_SNAPSHOT');
      assert.equal(typeof snap.seq, 'number');

      // 首次订阅账号1：下发完整 staticState（含 allEquipTemplates）
      const init1Promise = nextWsMessage(ws, (m) => m.type === 'ACCOUNT_PANEL_INIT' && m.accountId === s1.config.id);
      ws.send(stringifyTagged({ type: 'SUBSCRIBE_ACCOUNT', accountId: s1.config.id }));
      const init1 = await init1Promise;
      assert.equal(init1.sharedStaticCached, false);
      assert.ok(init1.staticState.allEquipTemplates instanceof Map);
      assert.equal('logs' in init1.status, false);

      // 切换到同区服账号2：命中 sharedStaticCached，省略 1.5MB allEquipTemplates
      const init2Promise = nextWsMessage(ws, (m) => m.type === 'ACCOUNT_PANEL_INIT' && m.accountId === s2.config.id);
      ws.send(stringifyTagged({ type: 'SUBSCRIBE_ACCOUNT', accountId: s2.config.id }));
      const init2 = await init2Promise;
      assert.equal(init2.sharedStaticCached, true);
      assert.equal('allEquipTemplates' in init2.staticState, false);
      assert.equal('shopItems' in init2.staticState, false);

      // 触发账号2的 startAutopilot 与 pauseAutopilot，验证增量 TICK 不重传未变 dynamicState 且清掉 running:* 标记
      const startAct = await fetch(`${url}/api/accounts/${s2.config.id}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'startAutopilot' }),
      });
      assert.equal(startAct.status, 200);
      assert.equal((await startAct.json()).account.autopilotEnabled, true);

      // 模拟残留历史角色 running 键后暂停，验证全部被清理为 false
      s2.localStorage.setItem('tl-autopilot-v1:running:9001', 'true');
      const tickAfterPausePromise = nextWsMessage(
        ws,
        (m) => m.type === 'ACCOUNT_PANEL_TICK' && m.accountId === s2.config.id && m.status?.enabled === false,
      );
      const pauseAct = await fetch(`${url}/api/accounts/${s2.config.id}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'pauseAutopilot' }),
      });
      assert.equal(pauseAct.status, 200);
      const pauseJson = await pauseAct.json();
      assert.equal(pauseJson.account.autopilotEnabled, false);
      assert.equal(s2.localStorage.getItem('tl-autopilot-v1:running:9001'), 'false');
      assert.equal(s2.localStorage.getItem('tl-autopilot-v1:running'), 'false');

      const tickAfterPause = await tickAfterPausePromise;
      assert.equal(tickAfterPause.status.enabled, false);
      assert.equal('dynamicState' in tickAfterPause, false);
      assert.equal('prefs' in tickAfterPause, false);

      // 重启 AccountManager 确认 yieldAutoResumeMinutes=15 已持久化到 accounts.json
      manager.shutdown();
      const reloaded = new AccountManager({ dataDir });
      try {
        const list = reloaded.listSummaries();
        const reloadedManual = list.find((a) => a.id === manualBody.account.id);
        assert.equal(reloadedManual.yieldAutoResumeMinutes, 15);
      } finally {
        reloaded.shutdown();
      }
    } finally {
      for (const client of wsClients) client.terminate();
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('挂机脚本手动检查更新、安全编译校验拦截、自动备份、无感热重载与一键回滚全链路测试', async () => {
    // 1. 单元测试 URL 规范化（支持代理前缀与原生 GitHub 链接）与版本号比较
    const normDefault = normalizeUpstreamUrl(DEFAULT_UPSTREAM_PAGE_URL);
    assert.equal(normDefault.primaryUrl, DEFAULT_UPSTREAM_PROXY_RAW_URL);
    assert.deepEqual(normDefault.candidateUrls, [
      DEFAULT_UPSTREAM_PROXY_RAW_URL,
      FALLBACK_CDN_URL,
      DEFAULT_UPSTREAM_RAW_URL,
    ]);
    const normGithub = normalizeUpstreamUrl(UPSTREAM_GITHUB_PAGE_URL);
    assert.equal(normGithub.primaryUrl, DEFAULT_UPSTREAM_RAW_URL);
    assert.deepEqual(normGithub.candidateUrls, [
      DEFAULT_UPSTREAM_RAW_URL,
      DEFAULT_UPSTREAM_PROXY_RAW_URL,
      FALLBACK_CDN_URL,
    ]);
    const normCustomProxy = normalizeUpstreamUrl(
      'https://mirror.example.com/https://github.com/foo/bar/blob/dev/tl-autopilot.user.js',
    );
    assert.equal(
      normCustomProxy.primaryUrl,
      'https://mirror.example.com/https://raw.githubusercontent.com/foo/bar/dev/tl-autopilot.user.js',
    );
    assert.equal(compareVersions('1.6.12', '1.6.11.2'), 1);
    assert.equal(compareVersions('1.6.11.2', '1.6.11.2'), 0);
    assert.equal(compareVersions('1.6.11', '1.6.11.2'), -1);

    // 2. 准备临时脚本副本（绝不修改仓库根目录真实脚本）与本地 Mock 上游静态服务
    const originalSource = fs.readFileSync(DEFAULT_SCRIPT_PATH, 'utf8');
    const tempScriptPath = path.join(tempRoot, 'temp-tl-autopilot.user.js');
    fs.writeFileSync(tempScriptPath, originalSource, 'utf8');

    const upgradedSource = originalSource.replace(
      /(\/\/\s*@version\s+)([^\r\n]+)/,
      '$19.9.9',
    ) + '\n// mock-upgraded-marker-9.9.9\n';
    const brokenSyntaxSource = upgradedSource.replace('const TLPanel = (() => {', 'const TLPanel = (() => { {{{{');

    const upstreamServer = http.createServer((req, res) => {
      if (req.url === '/valid.user.js') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(upgradedSource);
        return;
      }
      if (req.url === '/broken.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body>Not a userscript</body></html>');
        return;
      }
      if (req.url === '/syntax-err.user.js') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(brokenSyntaxSource);
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });
    await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamBase = `http://127.0.0.1:${upstreamServer.address().port}`;

    const gameMock = await startTinyGameServer();
    const dataDir = path.join(tempRoot, 'data-script-updater');
    const manager = new AccountManager({
      dataDir,
      scriptPath: tempScriptPath,
      clientOptions: { reconnectBaseMs: 80, reconnectMaxMs: 200 },
    });
    const server = new ControlServer({
      accountManager: manager,
      scriptPath: tempScriptPath,
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url, port } = await server.listen({ host: '127.0.0.1', port: 0 });
    const wsClients = [];

    try {
      // 创建一个在线且托管中的账号
      const createRes = await fetch(`${url}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '热重载测试号',
          roleTag: 'alt',
          serverUrl: gameMock.serverUrl,
          authType: 'password',
          username: 'hot_user',
          password: 'pw',
          autoConnect: false,
          autopilotEnabled: true,
        }),
      });
      const { account } = await createRes.json();
      const session = manager.requireSession(account.id);
      session.connect();
      const deadline = Date.now() + 4000;
      while (session.connectionState !== 'online' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(session.connectionState, 'online');
      await session.performAction('startAutopilot');
      assert.equal(session.controller.enabled, true);

      // 建立 /api/ws 连接并订阅该账号
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
      wsClients.push(ws);
      await nextWsMessage(ws, (m) => m.type === 'ACCOUNTS_SNAPSHOT');
      const initPromise = nextWsMessage(ws, (m) => m.type === 'ACCOUNT_PANEL_INIT');
      ws.send(stringifyTagged({ type: 'SUBSCRIBE_ACCOUNT', accountId: account.id }));
      await initPromise;

      // 3. GET /api/script/status
      const statusRes = await fetch(`${url}/api/script/status`);
      assert.equal(statusRes.status, 200);
      const status0 = await statusRes.json();
      assert.equal(status0.hasBackup, false);
      assert.equal(status0.releasesUrl, UPSTREAM_RELEASES_URL);
      const initialVersion = status0.currentVersion;
      assert.ok(initialVersion && initialVersion !== '9.9.9');

      // 4. POST /api/script/check（只读检查，不改本地文件；本地非 GitHub 源不发外网 Releases 请求）
      const checkRes = await fetch(`${url}/api/script/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceUrl: `${upstreamBase}/valid.user.js` }),
      });
      assert.equal(checkRes.status, 200);
      const checkJson = await checkRes.json();
      assert.equal(checkJson.cached, false);
      assert.equal(checkJson.hasUpdate, true);
      assert.equal(checkJson.hasImportantUpdate, false);
      assert.deepEqual(checkJson.releases, []);
      assert.equal(checkJson.releasesUrl, UPSTREAM_RELEASES_URL);
      assert.equal(checkJson.releasesError, null);
      assert.equal(checkJson.remoteVersion, '9.9.9');
      assert.equal(checkJson.status.currentVersion, initialVersion);

      // 5. 损坏 HTML 或 JS 语法错误的上游源必须被严格拦截且不损坏本地文件
      const badHtmlRes = await fetch(`${url}/api/script/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceUrl: `${upstreamBase}/broken.html` }),
      });
      assert.equal(badHtmlRes.status, 502);

      const badSyntaxRes = await fetch(`${url}/api/script/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceUrl: `${upstreamBase}/syntax-err.user.js` }),
      });
      assert.equal(badSyntaxRes.status, 502);
      assert.equal(fs.readFileSync(tempScriptPath, 'utf8'), originalSource);

      // 6. 合法更新 -> 落盘 + 创建 .bak + 清理缓存 + 热重载不断线 + 广播 SCRIPT_UPDATED
      const wsUpdatePromise = nextWsMessage(ws, (m) => m.type === 'SCRIPT_UPDATED');
      const updateRes = await fetch(`${url}/api/script/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceUrl: `${upstreamBase}/valid.user.js` }),
      });
      assert.equal(updateRes.status, 200);
      const updateJson = await updateRes.json();
      assert.equal(updateJson.updated, true);
      assert.equal(updateJson.previousVersion, initialVersion);
      assert.equal(updateJson.currentVersion, '9.9.9');
      assert.equal(updateJson.reloadedCount, 1);
      assert.equal(updateJson.resumedCount, 1);
      assert.equal(updateJson.status.hasBackup, true);
      assert.equal(updateJson.status.backupVersion, initialVersion);

      const wsNotice = await wsUpdatePromise;
      assert.equal(wsNotice.currentVersion, '9.9.9');

      // 账号仍在线且仍在托管，且 VM 内已升级至 v9.9.9，/vendor 也返回新版源码
      assert.equal(session.connectionState, 'online');
      assert.equal(session.controller.enabled, true);
      assert.equal(session.controller.updates.currentVersion, '9.9.9');
      const vendorAfter = await (await fetch(`${url}/vendor/tl-autopilot-browser.js`)).text();
      assert.ok(vendorAfter.includes('@version') && vendorAfter.includes('9.9.9'));

      // 7. 再次更新相同源提示 alreadyLatest
      const repeatRes = await fetch(`${url}/api/script/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceUrl: `${upstreamBase}/valid.user.js` }),
      });
      assert.equal(repeatRes.status, 200);
      const repeatJson = await repeatRes.json();
      assert.equal(repeatJson.updated, false);
      assert.equal(repeatJson.alreadyLatest, true);

      // 8. 一键回滚至旧版备份并验证在线热重载
      const rollbackRes = await fetch(`${url}/api/script/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rollbackRes.status, 200);
      const rollbackJson = await rollbackRes.json();
      assert.equal(rollbackJson.rolledBack, true);
      assert.equal(rollbackJson.currentVersion, initialVersion);
      assert.equal(session.connectionState, 'online');
      assert.equal(session.controller.enabled, true);
      assert.equal(session.controller.updates.currentVersion, initialVersion);

      // 9. 验证全新空目录首次冷启动 ensureScriptReady 自动从加速源下载并落盘
      const coldScriptPath = path.join(tempRoot, 'cold-boot-data', 'tl-autopilot.user.js');
      const coldUpdater = new ScriptUpdater({ scriptPath: coldScriptPath });
      const coldRes = await coldUpdater.ensureScriptReady({
        legacyPath: null,
        sourceUrl: `${upstreamBase}/valid.user.js`,
      });
      assert.equal(coldRes.ready, true);
      assert.equal(coldRes.action, 'downloaded');
      assert.equal(coldRes.version, '9.9.9');
      assert.equal(fs.existsSync(coldScriptPath), true);
    } finally {
      for (const client of wsClients) client.terminate();
      await server.close();
      manager.shutdown();
      await gameMock.close();
      await new Promise((resolve) => upstreamServer.close(resolve));
    }
  });

  it('默认游戏地址统一为 https://gjtl.jayczee.top', () => {
    assert.equal(DEFAULT_SERVER_URL, 'https://gjtl.jayczee.top');
    assert.equal(normalizeServerUrl(), 'https://gjtl.jayczee.top');
    assert.equal(normalizeServerUrl(''), 'https://gjtl.jayczee.top');

    const client = new GameClient({ auth: { type: 'password', username: 'u', password: 'p' } });
    assert.equal(client.serverUrl, 'https://gjtl.jayczee.top');
    assert.equal(client._buildWsEndpoint('multi', '1').url, 'wss://gjtl.jayczee.top/ws?multi=1');

    const sessionDir = path.join(tempRoot, 'default-url-session');
    fs.mkdirSync(sessionDir, { recursive: true });
    const session = new AccountSession({
      config: { id: 'acc_def', username: 'u' },
      accountDir: sessionDir,
      initialAutopilotEnabled: false,
    });
    try {
      assert.equal(session.config.serverUrl, 'https://gjtl.jayczee.top');
    } finally {
      session.dispose();
    }
  });

  it('同区服多账号自动重连按 reconnectStaggerMs 依次错峰排队，跨区服互不阻塞', () => {
    const staggerDir = path.join(tempRoot, 'stagger-slot-data');
    const manager = new AccountManager({
      dataDir: staggerDir,
      clientOptions: { reconnectStaggerMs: 1500 },
    });
    try {
      const d1 = manager._acquireReconnectSlot('https://gjtl.jayczee.top', 4000);
      const d2 = manager._acquireReconnectSlot('https://gjtl.jayczee.top/', 4000);
      const d3 = manager._acquireReconnectSlot('https://gjtl.jayczee.top', 4200);
      const otherServer = manager._acquireReconnectSlot('https://tl.jayczee.top', 4000);

      assert.ok(d1 >= 3950 && d1 <= 4050);
      assert.ok(d2 - d1 >= 1400, `期望第2个号至少错开 ~1500ms，实际 d1=${d1}, d2=${d2}`);
      assert.ok(d3 - d2 >= 1400, `期望第3个号至少再错开 ~1500ms，实际 d2=${d2}, d3=${d3}`);
      assert.ok(otherServer >= 3950 && otherServer <= 4050);
    } finally {
      manager.shutdown();
    }
  });
});
