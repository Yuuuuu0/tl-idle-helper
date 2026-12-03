/**
 * 前端核心模块确定性单元测试（Tagged JSON、格式化工具、RemoteControllerProxy 与克隆契约）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTagged, stringifyTagged } from '../src/utils/serializer.js';
import {
  formatCoins,
  formatCompactNumber,
  formatDuration,
  formatFragmentRate,
  formatSectName,
  formatStatsCoins,
} from '../src/utils/format.js';
import { CLONE_SECTIONS, CONNECTION_STATE_META } from '../src/constants/matrix.js';
import { RemoteControllerProxy } from '../src/bridge/remote-controller.js';
import { parseGameSessionJson, resolveSessionJsonForSubmit } from '../src/utils/session-parser.js';

test('Tagged JSON 无损往返序列化嵌套 Map 与 Set', () => {
  const payload = {
    type: 'ACCOUNT_PANEL_INIT',
    staticState: {
      allEquipTemplates: new Map([
        [1001, { id: 1001, name: '霜影剑' }],
        [1002, { id: 1002, name: '燕侯玉佩' }],
      ]),
    },
    dynamicState: {
      trade: {
        lists: new Map([['buy', [{ id: 'r1' }]]]),
        used: new Set(['listing_1', 'listing_2']),
      },
    },
  };

  const encoded = stringifyTagged(payload);
  assert.match(encoded, /"__tlType":"Map"/);
  assert.match(encoded, /"__tlType":"Set"/);

  const decoded = parseTagged(encoded);
  assert.ok(decoded.staticState.allEquipTemplates instanceof Map);
  assert.equal(decoded.staticState.allEquipTemplates.get(1001).name, '霜影剑');
  assert.ok(decoded.dynamicState.trade.lists instanceof Map);
  assert.equal(decoded.dynamicState.trade.lists.get('buy')[0].id, 'r1');
  assert.ok(decoded.dynamicState.trade.used instanceof Set);
  assert.equal(decoded.dynamicState.trade.used.has('listing_2'), true);
});

test('游戏数值与货币格式化工具对齐原版口径', () => {
  assert.equal(formatSectName(9), '逍遥');
  assert.equal(formatSectName(0), '无门派');
  assert.equal(formatCoins(0), '0铜');
  assert.equal(formatCoins(123456), '12金 34银 56铜');
  assert.equal(formatCoins(-50000), '-5金');
  assert.equal(formatStatsCoins(150000), '15.00金');
  assert.equal(formatCompactNumber(25600), '2.56万');
  assert.equal(formatCompactNumber(150000000), '1.50亿');
  assert.equal(formatFragmentRate(12.34), '12.3');
  assert.equal(formatDuration(3665000), '1时01分05秒');
  assert.equal(formatDuration(125000), '2分05秒');
});

test('克隆模块与连接状态枚举完全对齐 api-contract.md', () => {
  const expectedSections = [
    'battle',
    'activities',
    'welfare',
    'pets',
    'arena',
    'rings',
    'invasion',
    'hidden',
    'potions',
    'growth',
    'gear',
    'sell',
    'warehouse',
    'shop',
    'trade',
    'gems',
    'smithy',
    'craft',
    'budget',
    'reconnect',
  ];
  const actualKeys = CLONE_SECTIONS.map((s) => s.key);
  for (const key of expectedSections) {
    assert.ok(actualKeys.includes(key), `缺少克隆模块键: ${key}`);
  }
  assert.equal(actualKeys.length, expectedSections.length);

  for (const state of ['disconnected', 'connecting', 'online', 'reconnecting', 'yielded', 'auth_failed']) {
    assert.ok(CONNECTION_STATE_META[state], `缺少连接状态定义: ${state}`);
  }
});

test('RemoteControllerProxy 完整支持状态合并、预览、gearState 与 REST/WS 桥接', async () => {
  const calls = [];
  const wsSent = [];
  const fakeWs = {
    requestPreview(id) {
      wsSent.push({ type: 'REQUEST_PREVIEW', accountId: id });
      return true;
    },
    subscribeAccount(id) {
      wsSent.push({ type: 'SUBSCRIBE_ACCOUNT', accountId: id });
    },
  };
  const fakeApi = {
    async sendAccountAction(id, action, payload) {
      calls.push({ fn: 'action', id, action, payload });
      return { ok: true, account: { id, autopilotEnabled: action === 'startAutopilot' } };
    },
    async saveAccountConfig(id, config, preserveData) {
      calls.push({ fn: 'saveConfig', id, config, preserveData });
      return { ok: true, prefs: config };
    },
    async exportAccountData(id, kind) {
      calls.push({ fn: 'export', id, kind });
      if (kind === 'logs') return { text: '12:00:00 日志行' };
      return { data: { format: 'tl-autopilot-full', host: '127.0.0.1:3210', exportedAt: 1700000000000 } };
    },
    async importAccountData(id, body) {
      calls.push({ fn: 'import', id, body });
      return { ok: true };
    },
  };
  const fakePolicy = {
    config: (v) => JSON.parse(JSON.stringify(v)),
    clone: (v) => JSON.parse(JSON.stringify(v)),
    gearRejected: (list) => list,
    plans: () => [{ type: 'LEVEL_UP', label: '人物升级', moneyCost: 0, expCost: 5000, requiresTown: false }],
  };

  const proxy = new RemoteControllerProxy({
    wsClient: fakeWs,
    api: fakeApi,
    policy: fakePolicy,
  });

  let paintCount = 0;
  const fakePanel = {
    dirty: true,
    pending: null,
    previewPlans: [],
    bodyDirty: false,
    paint() {
      paintCount += 1;
    },
  };
  proxy.panel = fakePanel;

  proxy.setAccount('acc_1', {
    id: 'acc_1',
    label: '大号',
    connectionState: 'online',
    autopilotEnabled: true,
  });

  // 未收到角色动态数据前 bridge.state() 必须返回 null
  assert.equal(proxy.bridge.state(), null);

  proxy.applyInit({
    accountId: 'acc_1',
    prefs: { ...proxy.prefs, gear: { ...proxy.prefs.gear, profile: 'rings' } },
    status: { enabled: true, connected: true, ready: true, reason: '野外挂机中', gearProfile: { worn: 'farm', mode: 'auto', pending: 0 } },
    staticState: { allEquipTemplates: new Map([[1, { name: '重楼戒' }]]) },
    dynamicState: { role: { id: 88, nickname: '段誉', level: 85, money: 990000 }, trade: { used: new Set(['x']) } },
    logs: [{ time: '12:00:00', level: 'info', text: '启动成功' }],
    logUsage: { count: 1, bytes: 128 },
    logStorageStatus: '可用',
    storageSnapshot: { 'gearProfile:88': { worn: 'farm', mode: 'auto', loadouts: { farm: [10] }, pending: [] } },
    tradeData: { progress: { r1: { count: 2 } }, daily: { income: { 1: 10000 } } },
    lastPause: null,
    roleId: 88,
    roleHint: 88,
    smartDecision: null,
    ledger: { day: '2026-12-03', money: 0, exp: 0 },
  });

  assert.equal(fakePanel.dirty, false);
  assert.ok(paintCount >= 1);

  const merged = proxy.bridge.state();
  assert.ok(merged);
  assert.equal(merged.role.nickname, '段誉');
  assert.ok(merged.allEquipTemplates instanceof Map);
  assert.ok(merged.trade.used instanceof Set);

  // gearState 必须带上 loadouts 与 pending 数组
  const gs = proxy.gearState(merged);
  assert.deepEqual(gs.gearProfile.loadouts.farm, [10]);
  assert.ok(Array.isArray(gs.gearProfile.pending));

  // tradeData 返回结构正确
  assert.equal(proxy.tradeData(88).progress.r1.count, 2);

  // preview 同时发 WS 并同步返回本地计划
  const plans = proxy.preview();
  assert.equal(plans.length, 1);
  assert.equal(plans[0].label, '人物升级');
  assert.equal(wsSent.at(-1).type, 'REQUEST_PREVIEW');

  // 后端返回 ACCOUNT_PREVIEW_RESULT 覆盖 panel.previewPlans
  proxy.applyPreviewResult({
    accountId: 'acc_1',
    plans: [{ type: 'SHOP', label: '自动买药', coinCost: 2000, expCost: 0, requiresTown: true }],
  });
  assert.equal(fakePanel.previewPlans[0].label, '自动买药');

  // updateConfig 同步返回 clone 并异步保存；switchProfile 等待保存完成后下发
  const saved = proxy.updateConfig({ ...proxy.prefs, gear: { ...proxy.prefs.gear, profile: 'tower' } });
  assert.equal(saved.gear.profile, 'tower');
  await proxy.switchProfile();
  assert.equal(calls[0].fn, 'saveConfig');
  assert.equal(calls[1].fn, 'action');
  assert.equal(calls[1].action, 'switchProfile');
  assert.equal(calls[1].payload.id, 'tower');

  // export / import / clear 接口链路
  const logText = await proxy.exportLogs();
  assert.equal(logText, '12:00:00 日志行');
  const fullData = await proxy.exportData();
  assert.equal(fullData.format, 'tl-autopilot-full');

  await proxy.importData({ config: { version: 2, roleConfig: 'per-role' }, 'config:88': { version: 2 } }, []);
  const importCall = calls.find((c) => c.fn === 'import');
  assert.equal('config' in importCall.body, false);
  assert.equal(importCall.body.data.config.roleConfig, 'per-role');
  assert.equal(importCall.body.preserveData, true);

  await proxy.clearLogs();
  await proxy.clearLogDatabase();
  await proxy.resetScoring();
  await proxy.clearGearRejected();
  await proxy.resetTradeProgress('r1');
  await proxy.stats.clear();
  await proxy.mapRates.clear();
  assert.equal(proxy.logStorageStatus(), '可用');
  assert.equal(proxy.updates.status().dialog, false);
});

test('per-role 全量 importData 不抽取缺失 roleConfig 的局部 config 覆盖顶层参数', async () => {
  const importBodies = [];
  const proxy = new RemoteControllerProxy({
    api: {
      sendAccountAction: async () => ({ ok: true }),
      saveAccountConfig: async () => ({ ok: true }),
      exportAccountData: async () => ({}),
      importAccountData: async (_id, body) => {
        importBodies.push(body);
        return { ok: true };
      },
    },
  });

  proxy.setAccount('acc_per_role', { id: 'acc_per_role', label: '多角色号' });
  proxy.roleId = 10086;

  // TLPolicy.transferMergeData 输出中 roleConfig 位于 data.config，data['config:<roleId>'] 不含 roleConfig
  const mergedData = {
    config: { version: 2, roleConfig: 'per-role', battle: { enabled: true } },
    'config:10086': { version: 2, battle: { enabled: false } },
    'config:10087': { version: 2, battle: { enabled: true } },
  };
  const logs = [{ time: '10:00:00', level: 'info', text: '测试日志' }];

  await proxy.importData(mergedData, logs);

  assert.equal(importBodies.length, 1);
  assert.equal('config' in importBodies[0], false);
  assert.deepEqual(importBodies[0], { data: mergedData, logs, preserveData: true });
});

test('updateConfig 保存飞行期间收到的旧 ACCOUNT_PANEL_TICK 不会回弹覆盖新 prefs', async () => {
  let resolveSave;
  const savePromise = new Promise((resolve) => {
    resolveSave = resolve;
  });

  const proxy = new RemoteControllerProxy({
    api: {
      sendAccountAction: async () => ({ ok: true }),
      saveAccountConfig: () => savePromise,
      exportAccountData: async () => ({}),
      importAccountData: async () => ({ ok: true }),
    },
    policy: {
      config: (v) => JSON.parse(JSON.stringify(v)),
      clone: (v) => JSON.parse(JSON.stringify(v)),
    },
  });

  proxy.setAccount('acc_race', { id: 'acc_race', label: '竞态测试号' });
  const oldPrefs = { ...proxy.prefs, tickMs: 1000 };
  const newPrefs = { ...proxy.prefs, tickMs: 2500 };
  proxy.applyInit({ accountId: 'acc_race', prefs: oldPrefs, status: { enabled: true } });
  assert.equal(proxy.prefs.tickMs, 1000);

  // 发起保存，请求处于飞行态
  proxy.updateConfig(newPrefs);
  assert.equal(proxy.prefs.tickMs, 2500);

  // 期间收到携带旧 prefs 的 ACCOUNT_PANEL_TICK，不得回弹为 1000
  proxy.applyTick({
    accountId: 'acc_race',
    prefs: oldPrefs,
    status: { enabled: true, reason: '旧 tick' },
  });
  assert.equal(proxy.prefs.tickMs, 2500);

  // 完成保存请求后，后续 tick 恢复正常同步
  resolveSave({ ok: true, prefs: newPrefs });
  await proxy._pendingConfigSave;
  // 等待 finally 微任务执行
  await new Promise((r) => setTimeout(r, 0));

  const laterPrefs = { ...newPrefs, tickMs: 3000 };
  proxy.applyTick({ accountId: 'acc_race', prefs: laterPrefs, status: { enabled: true } });
  assert.equal(proxy.prefs.tickMs, 3000);
});

test('start() 等非 await 动作请求失败时不产生未捕获 Promise 拒绝，异步动作仍向上抛错', async () => {
  const notifications = [];
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    const proxy = new RemoteControllerProxy({
      api: {
        sendAccountAction: async (_id, action) => {
          throw new Error(`模拟失败:${action}`);
        },
        saveAccountConfig: async () => ({ ok: true }),
        exportAccountData: async () => ({}),
        importAccountData: async () => ({ ok: true }),
      },
      notify(type, text) {
        notifications.push({ type, text });
      },
    });
    proxy.setAccount('acc_err', { id: 'acc_err', label: '异常测试号' });

    // 模拟 TLPanel 同步点击调用（未 await 且未挂 .catch）
    const startResult = proxy.start();
    const pauseResult = proxy.pause();
    const stopResult = proxy.stopBattle();
    const resetResult = proxy.resetScoring();

    assert.equal(await startResult, null);
    assert.equal(await pauseResult, null);
    assert.equal(await stopResult, null);
    assert.equal(await resetResult, null);

    // 刷新事件循环确认无 unhandledRejection
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(unhandled.length, 0);
    assert.ok(notifications.some((n) => n.type === 'error' && n.text.includes('模拟失败:startAutopilot')));

    // TLPanel 显式处理异常的 3 个异步动作仍需按预期 reject
    await assert.rejects(() => proxy.switchProfile('rings'), /模拟失败:switchProfile/);
    await assert.rejects(() => proxy.clearLogs(), /模拟失败:clearLogs/);
    await assert.rejects(() => proxy.clearLogDatabase(), /模拟失败:clearLogDatabase/);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('切号清理 databaseUsage，applyInit 同步日志库占用且 applyStatic 同步 storageSnapshot', () => {
  let paintDatabaseCount = 0;
  const fakePanel = {
    dirty: false,
    pending: null,
    databaseUsage: { count: 99, bytes: 4096 },
    bodyDirty: false,
    paint() {},
    paintDatabase() {
      paintDatabaseCount += 1;
    },
  };

  const proxy = new RemoteControllerProxy();
  proxy.panel = fakePanel;

  proxy.setAccount('acc_a', { id: 'acc_a', label: '账号A' });
  assert.equal(fakePanel.databaseUsage, null);

  proxy.applyInit({
    accountId: 'acc_a',
    logUsage: { count: 12, bytes: 1024 },
    storageSnapshot: { 'gearRejected:1': [{ id: 5 }] },
  });
  assert.deepEqual(fakePanel.databaseUsage, { count: 12, bytes: 1024 });
  assert.equal(paintDatabaseCount, 1);

  proxy.applyStatic({
    accountId: 'acc_a',
    storageSnapshot: { 'gearRejected:1': [{ id: 9 }], 'gearProfile:1': { worn: 'rings', loadouts: { rings: [7] }, pending: [] } },
  });
  assert.deepEqual(proxy.storageSnapshot()['gearRejected:1'], [{ id: 9 }]);

  // 切到账号B时必须清空旧账号的 databaseUsage
  proxy.setAccount('acc_b', { id: 'acc_b', label: '账号B' });
  assert.equal(fakePanel.databaseUsage, null);
});

test('OAuth sessionJson 支持二次序列化解析，且字段齐全微调后提交不再携带原 sessionJson 覆盖', () => {
  const doubleEncoded = JSON.stringify(JSON.stringify({ username: 'hero01', sessionToken: 'tok_abc' }));
  const parsed = parseGameSessionJson(doubleEncoded);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.username, 'hero01');
  assert.equal(parsed.sessionToken, 'tok_abc');

  // 已解析且用户回填后微调了 username/sessionToken -> 提交时清空 sessionJson 防止覆盖
  assert.equal(
    resolveSessionJsonForSubmit({
      authType: 'session',
      sessionJson: doubleEncoded,
      parsedOk: true,
      username: 'hero01_edited',
      sessionToken: 'tok_edited',
    }),
    '',
  );

  // 未完整填充或格式有误时保留原始 sessionJson 交由后端兜底校验
  assert.equal(
    resolveSessionJsonForSubmit({
      authType: 'session',
      sessionJson: '{"username":"only_user"}',
      parsedOk: true,
      username: 'only_user',
      sessionToken: '',
    }),
    '{"username":"only_user"}',
  );
  assert.equal(
    resolveSessionJsonForSubmit({
      authType: 'session',
      sessionJson: 'not-json',
      parsedOk: false,
      username: 'u1',
      sessionToken: 't1',
    }),
    'not-json',
  );
});

test('RemoteControllerProxy 同区服切号复用共享静态表缓存并支持 dynamicStatePatch 增量合入', () => {
  const proxy = new RemoteControllerProxy();
  const sharedKey = '["https://tl2.jayczee.top:11212",500,100,12,20,4]';
  const templates = new Map([[1001, { name: '霜影剑' }]]);

  proxy.setAccount('acc_1', { id: 'acc_1', serverUrl: 'https://tl2.jayczee.top:11212', connectionState: 'online' });
  proxy.applyInit({
    accountId: 'acc_1',
    seq: 1,
    serverUrl: 'https://tl2.jayczee.top:11212',
    sharedStaticKey: sharedKey,
    sharedStaticCached: false,
    staticState: {
      allEquipTemplates: templates,
      shopItems: [{ id: 1, name: '金创药' }],
      characterSkills: [{ id: 10, name: '溪山行旅' }],
    },
    dynamicState: {
      role: { id: 101, nickname: '大号', level: 56, money: 50000 },
      bagItems: [{ itemId: 1, count: 10 }],
    },
    status: { enabled: true, connected: true, ready: true },
  });
  assert.equal(proxy.bridge.state().allEquipTemplates.get(1001).name, '霜影剑');

  // 切换到同区服小号：服务端仅下发 characterSkills + sharedStaticCached=true
  proxy.setAccount('acc_2', { id: 'acc_2', serverUrl: 'https://tl2.jayczee.top:11212', connectionState: 'online' });
  proxy.applyInit({
    accountId: 'acc_2',
    seq: 2,
    serverUrl: 'https://tl2.jayczee.top:11212',
    sharedStaticKey: sharedKey,
    sharedStaticCached: true,
    staticState: {
      characterSkills: [{ id: 20, name: '炎龙无双' }],
    },
    dynamicState: {
      role: { id: 102, nickname: '小号1', level: 56, money: 10000 },
      bagItems: [{ itemId: 2, count: 5 }],
    },
    status: { enabled: true, connected: true, ready: true },
  });

  const merged2 = proxy.bridge.state();
  assert.equal(merged2.allEquipTemplates.get(1001).name, '霜影剑');
  assert.equal(merged2.shopItems[0].name, '金创药');
  assert.equal(merged2.characterSkills[0].name, '炎龙无双');

  // 增量 dynamicStatePatch 仅更新 role，保留 bagItems
  proxy.applyTick({
    accountId: 'acc_2',
    seq: 3,
    status: { enabled: true, connected: true, ready: true },
    dynamicStatePatch: {
      role: { id: 102, nickname: '小号1', level: 56, money: 22222 },
    },
  });
  assert.equal(proxy.bridge.state().role.money, 22222);
  assert.equal(proxy.bridge.state().bagItems[0].count, 5);
});

test('pause() 飞行期间与滞后 seq 的旧 TICK 不会将托管状态回弹为运行中，且 syncSummary 即时同步内嵌面板', async () => {
  let resolvePause;
  const pauseDeferred = new Promise((resolve) => {
    resolvePause = resolve;
  });

  const proxy = new RemoteControllerProxy({
    api: {
      sendAccountAction: () => pauseDeferred,
      saveAccountConfig: async () => ({ ok: true }),
      exportAccountData: async () => ({}),
      importAccountData: async () => ({ ok: true }),
    },
  });

  proxy.setAccount('acc_pause', { id: 'acc_pause', connectionState: 'online', autopilotEnabled: true });
  proxy.applyInit({
    accountId: 'acc_pause',
    seq: 10,
    status: { enabled: true, connected: true, ready: true, reason: '战斗中' },
    dynamicState: { role: { id: 742, nickname: '馒头', level: 56 } },
  });
  assert.equal(proxy.enabled, true);

  // 点击暂停托管（HTTP 仍在飞行中）
  const pausePromise = proxy.pause('已暂停托管', true);
  assert.equal(proxy.enabled, false);
  assert.equal(proxy.status().enabled, false);

  // 飞行期间收到旧 WS TICK (enabled=true)，不得回弹
  proxy.applyTick({
    accountId: 'acc_pause',
    seq: 10,
    status: { enabled: true, connected: true, ready: true, reason: '旧帧战斗中' },
  });
  assert.equal(proxy.enabled, false);
  assert.equal(proxy.status().enabled, false);

  // HTTP 响应返回 seq=11, autopilotEnabled=false
  resolvePause({
    ok: true,
    seq: 11,
    account: { id: 'acc_pause', connectionState: 'online', autopilotEnabled: false, reason: '已暂停托管' },
  });
  await pausePromise;
  assert.equal(proxy.enabled, false);
  assert.equal(proxy.status().enabled, false);

  // 之后又收到积压的旧 seq=10 TICK，直接忽略
  proxy.applyTick({
    accountId: 'acc_pause',
    seq: 10,
    status: { enabled: true, connected: true, ready: true, reason: '滞后旧帧' },
  });
  assert.equal(proxy.enabled, false);
  assert.equal(proxy.status().enabled, false);

  // 从 Vue 顶栏/批量操作触发 syncSummary(seq=12, autopilotEnabled=true) 应立即同步到 _status.enabled
  proxy.syncSummary({ id: 'acc_pause', autopilotEnabled: true, reason: '批量启动' }, 12);
  assert.equal(proxy.enabled, true);
  assert.equal(proxy.status().enabled, true);
});
