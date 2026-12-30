/**
 * 前端核心模块确定性单元测试（Tagged JSON、格式化工具、RemoteControllerProxy 与克隆契约）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import { computed, createSSRApp, effectScope, h, nextTick, reactive, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { parseTagged, stringifyTagged } from '../src/utils/serializer.js';
import {
  formatCoins,
  formatCompactNumber,
  formatDuration,
  formatExactYuanbao,
  formatFragmentRate,
  formatSectName,
  formatStatsCoins,
} from '../src/utils/format.js';
import {
  CLONE_SECTIONS,
  CONNECTION_STATE_META,
  OAUTH_EXTRACT_COMMAND,
  SERVER_PRESETS,
} from '../src/constants/matrix.js';
import { RemoteControllerProxy } from '../src/bridge/remote-controller.js';
import { parseGameSessionJson, resolveSessionJsonForSubmit } from '../src/utils/session-parser.js';
import {
  closeAccountTakeover,
  startAccountTakeover,
  transferMatrixYuanbao,
} from '../src/services/api.js';
import {
  COPPER_PER_GOLD,
  MAX_MARKET_PRICE,
  MAX_MARKET_YUANBAO,
  buildYuanbaoTransferPlan,
  calcMarketGoldFee,
  calcMarketYuanbaoFee,
  goldToCopper,
  pickDefaultMainAccountId,
  summarizeCollectableAltGold,
  summarizeCollectableAltYuanbao,
} from '../src/utils/yuanbao-transfer.js';
import {
  buildTakeoverLoadingHtml,
  createTakeoverWindowManager,
} from '../src/utils/takeover-window.js';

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

test('AccountFormModal 编辑/更新凭证期间收到 ACCOUNTS_SNAPSHOT 新对象引用不清空已识别的 sessionToken', async () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const modalPath = path.resolve(testDir, '../src/components/AccountFormModal.vue');
  const src = fs.readFileSync(modalPath, 'utf8');
  const { descriptor } = parse(src, { filename: modalPath });
  const compiled = compileScript(descriptor, { id: 'account-form-modal-test' });
  const rewritten = compiled.content
    .replace(/from\s+['"]vue['"]/g, `from "${import.meta.resolve('vue')}"`)
    .replace(
      /from\s+['"]ant-design-vue['"]/g,
      'from "data:text/javascript,export const message = { warning(){}, success(){} }"',
    )
    .replace(
      /from\s+['"]lucide-vue-next['"]/g,
      'from "data:text/javascript,export const Check={};export const CheckCircle2={};export const Copy={};export const Crown={};export const KeyRound={};export const Lock={};export const Terminal={};export const Users={}"',
    )
    .replace(
      /from\s+['"](\.[^'"]+)['"]/g,
      (_m, rel) => `from "${pathToFileURL(path.resolve(path.dirname(modalPath), rel)).href}"`,
    );

  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`
  );

  const accounts = ref([
    {
      id: 'acc_main',
      label: '大号-逍遥',
      roleTag: 'main',
      serverUrl: 'https://tl2.jayczee.top:11212',
      authType: 'session',
      username: 'hero01',
      hasSessionToken: true,
      connectionState: 'auth_failed',
    },
  ]);
  const open = ref(false);
  const editingAccount = computed(() => accounts.value.find((a) => a.id === 'acc_main') || null);
  const props = reactive({
    get open() {
      return open.value;
    },
    get editingAccount() {
      return editingAccount.value;
    },
    focusCredentials: true,
    submitting: false,
  });

  const submitted = [];
  const scope = effectScope();
  let bindings;
  scope.run(() => {
    bindings = mod.default.setup(props, {
      expose() {},
      emit(event, payload) {
        if (event === 'submit') submitted.push(payload);
      },
    });
  });

  try {
    open.value = true;
    await nextTick();
    assert.equal(bindings.form.sessionToken, '');
    assert.equal(bindings.form.reconnectNow, true);

    // 用户粘贴新获取的 game_session JSON 自动识别回填
    const rawSession = JSON.stringify({ username: 'hero01', sessionToken: 'tok_refreshed_8888' });
    bindings.form.sessionJson = rawSession;
    bindings.handleSessionJsonInput(rawSession);
    assert.equal(bindings.form.sessionToken, 'tok_refreshed_8888');
    assert.deepEqual(bindings.parsedSessionInfo.value, { username: 'hero01', tokenLength: 18 });

    // 模拟弹窗打开期间 WebSocket 连续推送 ACCOUNTS_SNAPSHOT 替换同 ID 账号对象引用
    accounts.value = [{ ...accounts.value[0], incomePerHour: { exp: 12000, gold: 5000 } }];
    await nextTick();
    accounts.value = [{ ...accounts.value[0], battleStage: 'fighting' }];
    await nextTick();

    assert.equal(bindings.form.sessionToken, 'tok_refreshed_8888');
    assert.equal(bindings.form.sessionJson, rawSession);
    assert.deepEqual(bindings.parsedSessionInfo.value, { username: 'hero01', tokenLength: 18 });

    await bindings.handleOk();
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].mode, 'edit');
    assert.equal(submitted[0].id, 'acc_main');
    assert.equal(submitted[0].payload.sessionToken, 'tok_refreshed_8888');
    assert.equal(submitted[0].payload.reconnectNow, true);

    // 关闭弹窗再次打开时，应重新重置为空以等待下一次输入
    open.value = false;
    await nextTick();
    open.value = true;
    await nextTick();
    assert.equal(bindings.form.sessionToken, '');
    assert.equal(bindings.form.sessionJson, '');
    assert.equal(bindings.parsedSessionInfo.value, null);

    // 新增账号模式下默认区服地址应为 https://gjtl.jayczee.top
    assert.equal(SERVER_PRESETS[0].value, 'https://gjtl.jayczee.top');
    open.value = false;
    await nextTick();
    accounts.value = [];
    open.value = true;
    await nextTick();
    assert.equal(bindings.form.serverUrl, 'https://gjtl.jayczee.top');
  } finally {
    scope.stop();
  }
});

test('新增弹窗接管与元宝归集 REST API 路径与载荷严格对齐 api-contract-v2.md', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url, method: options.method, headers: options.headers, body: options.body });
    if (url.endsWith('/takeover')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ok: true,
            playUrl: '/play/acc%2Fmain?ticket=abc123',
            ticket: 'abc123',
            account: { id: 'acc/main', connectionState: 'yielded', takeoverActive: true },
            seq: 10,
          }),
      };
    }
    if (url.endsWith('/takeover/close')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ok: true,
            account: { id: 'acc/main', connectionState: 'online', takeoverActive: false },
            seq: 11,
          }),
      };
    }
    if (url === '/api/accounts/transfer-yuanbao') {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ok: true,
            mainAccountId: 'acc_main',
            totalGross: 1500,
            totalFee: 15,
            totalNet: 1485,
            claimedYuanbao: 1485,
            autoSupply: { withdrawnFromWarehouse: 0, boughtFromShop: 2 },
            results: [],
            accounts: [],
            seq: 15,
          }),
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const startRes = await startAccountTakeover('acc/main');
    assert.equal(startRes.ok, true);
    assert.equal(startRes.playUrl, '/play/acc%2Fmain?ticket=abc123');
    assert.equal(startRes.account.takeoverActive, true);
    assert.equal(requests[0].url, '/api/accounts/acc%2Fmain/takeover');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].body, '{}');

    const closeRes = await closeAccountTakeover('acc/main');
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.account.takeoverActive, false);
    assert.equal(requests[1].url, '/api/accounts/acc%2Fmain/takeover/close');
    assert.equal(requests[1].method, 'POST');
    assert.deepEqual(JSON.parse(requests[1].body), { reason: 'window_closed' });

    const transferPayload = {
      mainAccountId: 'acc_main',
      altAccountIds: ['acc_alt1', 'acc_alt2'],
      reserveYuanbao: 10,
    };
    const transferRes = await transferMatrixYuanbao(transferPayload);
    assert.equal(transferRes.claimedYuanbao, 1485);
    assert.equal(requests[2].url, '/api/accounts/transfer-yuanbao');
    assert.equal(requests[2].method, 'POST');
    assert.deepEqual(JSON.parse(requests[2].body), transferPayload);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('精确元宝格式化与小号元宝归集 1% 商会税、过滤、汇总计算准确', () => {
  assert.equal(formatExactYuanbao(0), '0');
  assert.equal(formatExactYuanbao(123456), '123,456');
  assert.equal(formatExactYuanbao(null), '0');

  assert.equal(calcMarketYuanbaoFee(0), 0);
  assert.equal(calcMarketYuanbaoFee(1), 1);
  assert.equal(calcMarketYuanbaoFee(2), 1);
  assert.equal(calcMarketYuanbaoFee(100), 1);
  assert.equal(calcMarketYuanbaoFee(101), 2);
  assert.equal(calcMarketYuanbaoFee(1000), 10);
  assert.equal(calcMarketYuanbaoFee(2800), 28);

  const accounts = [
    {
      id: 'acc_main_off',
      label: '大号离线',
      roleTag: 'main',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'disconnected',
      role: null,
    },
    {
      id: 'acc_main_on',
      label: '主力大号',
      roleTag: 'main',
      serverUrl: 'https://tl2.jayczee.top:11212/',
      connectionState: 'online',
      role: { id: 1001, nickname: '乔峰', sect: 3, level: 88, yuanbao: 5000 },
    },
    {
      id: 'acc_alt_1',
      label: '小号一号',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2001, nickname: '虚竹', sect: 1, level: 70, yuanbao: 1000 },
    },
    {
      id: 'acc_alt_2',
      label: '小号二号',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2002, nickname: '段誉', sect: 7, level: 70, yuanbao: 101 },
    },
    {
      id: 'acc_alt_off',
      label: '离线小号',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'disconnected',
      role: { id: 2003, nickname: '阿朱', sect: 5, level: 65, yuanbao: 3000 },
    },
    {
      id: 'acc_alt_zero',
      label: '零元宝小号',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2004, nickname: '木婉清', sect: 8, level: 65, yuanbao: 0 },
    },
    {
      id: 'acc_alt_other_srv',
      label: '跨服小号',
      roleTag: 'alt',
      serverUrl: 'https://tl3.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 3001, nickname: '王语嫣', sect: 9, level: 68, yuanbao: 9999 },
    },
  ];

  // 默认应选中在线大号
  assert.equal(pickDefaultMainAccountId(accounts), 'acc_main_on');

  // 侧边栏统计应只汇总同区服在线且 >= 2 元宝的小号（1000 + 101 = 1101；税 10 + 2 = 12；净 1089）
  const sidebarStats = summarizeCollectableAltYuanbao(accounts);
  assert.deepEqual(sidebarStats, { eligibleAltCount: 2, totalGross: 1101, totalNet: 1089 });

  // 保留 100 元宝时：acc_alt_1 可转 900（税 9，实收 891），acc_alt_2 仅余 1 元宝（不可选）
  const plan = buildYuanbaoTransferPlan({
    accounts,
    mainAccountId: 'acc_main_on',
    reserveYuanbao: 100,
    selectedAltIds: ['acc_alt_1', 'acc_alt_2', 'acc_alt_off'],
  });
  assert.equal(plan.mainOnlineReady, true);
  assert.equal(plan.otherServerAltCount, 1);
  assert.deepEqual(plan.eligibleAltIds, ['acc_alt_1']);
  assert.deepEqual(plan.checkedAltIds, ['acc_alt_1']);
  assert.equal(plan.summary.selectedCount, 1);
  assert.equal(plan.summary.totalGross, 900);
  assert.equal(plan.summary.totalFee, 9);
  assert.equal(plan.summary.totalNet, 891);
  assert.equal(plan.summary.projectedMainYuanbao, 5891);

  const rowAlt2 = plan.altRows.find((r) => r.accountId === 'acc_alt_2');
  assert.equal(rowAlt2.eligible, false);
  assert.equal(rowAlt2.disabledReason, '≤1 元宝扣税后实收为 0');

  const rowOff = plan.altRows.find((r) => r.accountId === 'acc_alt_off');
  assert.equal(rowOff.eligible, false);
  assert.equal(rowOff.disabledReason, '未在线');

  const rowZero = plan.altRows.find((r) => r.accountId === 'acc_alt_zero');
  assert.equal(rowZero.eligible, false);
  assert.equal(rowZero.disabledReason, '无可用元宝');
});

test('弹窗接管管理器同步开窗防拦截、失败自动关窗、轮询关闭自动恢复与手动恢复同步关窗', async () => {
  const html = buildTakeoverLoadingHtml({ label: '<script>xss</script>', roleName: '萧峰' });
  assert.ok(html.includes('正在停战让位并注入会话连接角色…'));
  assert.ok(html.includes('&lt;script&gt;xss&lt;/script&gt;'));
  assert.equal(html.includes('<script>xss</script>'), false);

  const events = [];
  const notices = [];
  let intervalCallback = null;
  let intervalActive = false;

  const accountMap = new Map([
    [
      'acc_1',
      { id: 'acc_1', label: '主号', connectionState: 'online', takeoverActive: false, role: { nickname: '萧峰' } },
    ],
  ]);

  function makeFakeWindow() {
    const win = {
      closed: false,
      focusedCount: 0,
      replacedUrls: [],
      writtenHtml: '',
      document: {
        open() {},
        write(content) {
          win.writtenHtml += content;
        },
        close() {},
      },
      location: {
        replace(url) {
          win.replacedUrls.push(url);
        },
      },
      focus() {
        win.focusedCount += 1;
      },
      close() {
        win.closed = true;
      },
    };
    return win;
  }

  let nextWindowToReturn = makeFakeWindow();
  let startShouldFail = false;

  const manager = createTakeoverWindowManager({
    openWindow(url, name, features) {
      events.push({ step: 'openWindow', url, name, features });
      return nextWindowToReturn;
    },
    async startTakeover(id) {
      events.push({ step: 'startTakeover', id });
      if (startShouldFail) throw new Error('无有效凭证');
      return {
        ok: true,
        playUrl: `/play/${id}?ticket=tok_1`,
        account: { ...accountMap.get(id), connectionState: 'yielded', takeoverActive: true },
        seq: 20,
      };
    },
    async closeTakeover(id, reason) {
      events.push({ step: 'closeTakeover', id, reason });
      return {
        ok: true,
        account: { ...accountMap.get(id), connectionState: 'online', takeoverActive: false },
        seq: 21,
      };
    },
    getAccount(id) {
      return accountMap.get(id);
    },
    onAccountUpdated(account) {
      accountMap.set(account.id, account);
    },
    notify(type, text) {
      notices.push({ type, text });
    },
    setIntervalFn(cb) {
      intervalCallback = cb;
      intervalActive = true;
      return 1;
    },
    clearIntervalFn() {
      intervalActive = false;
      intervalCallback = null;
    },
  });

  // 1. 首次接管：必须在 startTakeover 之前同步调用 window.open
  const firstPopup = nextWindowToReturn;
  const openPromise = manager.openForAccount('acc_1');
  assert.equal(events[0].step, 'openWindow');
  assert.equal(events[0].url, 'about:blank');
  assert.equal(events[0].name, 'tl_takeover_acc_1');
  assert.ok(firstPopup.writtenHtml.includes('正在停战让位并注入会话连接角色…'));

  assert.equal(await openPromise, true);
  assert.equal(events[1].step, 'startTakeover');
  assert.deepEqual(firstPopup.replacedUrls, ['/play/acc_1?ticket=tok_1']);
  assert.equal(intervalActive, true);
  assert.equal(accountMap.get('acc_1').takeoverActive, true);

  // 2. 已打开且处于接管态时再次触发 -> 直接聚焦复用，不重复 openWindow 或调用 startTakeover
  const prevEventsLen = events.length;
  assert.equal(await manager.openForAccount('acc_1'), true);
  assert.equal(events.length, prevEventsLen);
  assert.ok(firstPopup.focusedCount >= 2);

  // 3. 模拟用户关闭游戏弹窗 -> 轮询检测到 win.closed === true 后立即自动恢复
  firstPopup.closed = true;
  intervalCallback();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(intervalActive, false);
  assert.equal(events.at(-1).step, 'closeTakeover');
  assert.equal(events.at(-1).reason, 'window_closed');
  assert.ok(notices.some((n) => n.text.includes('接管窗口已关闭，正在自动恢复挂机托管')));
  assert.equal(accountMap.get('acc_1').takeoverActive, false);

  // 4. 接口报错时自动关闭刚开的空白弹窗并清理 Map
  const errPopup = makeFakeWindow();
  nextWindowToReturn = errPopup;
  startShouldFail = true;
  assert.equal(await manager.openForAccount('acc_1'), false);
  assert.equal(errPopup.closed, true);
  assert.equal(manager.windows.size, 0);
  assert.equal(intervalActive, false);

  // 5. 浏览器拦截弹窗（openWindow 返回 null）时直接中止，不发起让位请求
  startShouldFail = false;
  nextWindowToReturn = null;
  const lenBeforeBlocked = events.length;
  assert.equal(await manager.openForAccount('acc_1'), false);
  assert.equal(events.length, lenBeforeBlocked + 1); // 仅有 openWindow，没有 startTakeover

  // 6. 手动恢复（closeForAccount）应同步关闭弹窗，且不再触发重复 closeTakeover
  const manualPopup = makeFakeWindow();
  nextWindowToReturn = manualPopup;
  assert.equal(await manager.openForAccount('acc_1'), true);
  const closeCallsBefore = events.filter((e) => e.step === 'closeTakeover').length;
  assert.equal(manager.closeForAccount('acc_1'), true);
  assert.equal(manualPopup.closed, true);
  assert.equal(manager.windows.size, 0);
  manager.checkClosedWindows();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(events.filter((e) => e.step === 'closeTakeover').length, closeCallsBefore);
});

test('YuanbaoTransferModal 默认勾选同区服在线可转小号、快照刷新不重置勾选并完整展示执行结果', async () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const modalPath = path.resolve(testDir, '../src/components/YuanbaoTransferModal.vue');
  const src = fs.readFileSync(modalPath, 'utf8');
  const { descriptor } = parse(src, { filename: modalPath });
  const compiled = compileScript(descriptor, { id: 'yuanbao-transfer-modal-test' });
  const iconNames = [
    'AlertTriangle',
    'ArrowRight',
    'CheckCircle2',
    'Coins',
    'Crown',
    'Gem',
    'Info',
    'Loader2',
    'Package',
    'RefreshCw',
    'Server',
    'ShieldCheck',
    'Users',
    'XCircle',
  ];
  const rewritten = compiled.content
    .replace(/from\s+['"]vue['"]/g, `from "${import.meta.resolve('vue')}"`)
    .replace(
      /from\s+['"]ant-design-vue['"]/g,
      'from "data:text/javascript,export const message = { warning(){}, success(){}, error(){} }"',
    )
    .replace(
      /from\s+['"]lucide-vue-next['"]/g,
      `from "data:text/javascript,${iconNames.map((n) => `export const ${n}={}`).join(';')}"`,
    )
    .replace(
      /from\s+['"](\.[^'"]+)['"]/g,
      (_m, rel) => `from "${pathToFileURL(path.resolve(path.dirname(modalPath), rel)).href}"`,
    );

  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`
  );

  const accounts = ref([
    {
      id: 'acc_main',
      label: '大号-逍遥',
      roleTag: 'main',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 1, nickname: '段誉', sect: 9, level: 88, yuanbao: 2000 },
    },
    {
      id: 'acc_alt1',
      label: '小号1',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2, nickname: '虚竹', sect: 1, level: 70, yuanbao: 1000 },
    },
    {
      id: 'acc_alt2',
      label: '小号2',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 3, nickname: '阿紫', sect: 6, level: 70, yuanbao: 50 },
    },
    {
      id: 'acc_alt_off',
      label: '离线小号',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'disconnected',
      role: { id: 4, nickname: '王语嫣', sect: 5, level: 60, yuanbao: 800 },
    },
  ]);

  const executedPayloads = [];
  const open = ref(false);
  const props = reactive({
    get open() {
      return open.value;
    },
    get accounts() {
      return accounts.value;
    },
    async executor(payload) {
      executedPayloads.push(payload);
      return {
        ok: true,
        mainAccountId: payload.mainAccountId,
        totalGross: 950,
        totalFee: 10,
        totalNet: 940,
        claimedYuanbao: 940,
        autoSupply: { withdrawnFromWarehouse: 1, boughtFromShop: 1 },
        results: [
          {
            accountId: 'acc_alt1',
            label: '小号1',
            roleName: '虚竹',
            status: 'ok',
            grossYuanbao: 950,
            feeYuanbao: 10,
            netYuanbao: 940,
            reason: '',
          },
        ],
      };
    },
  });

  const scope = effectScope();
  let bindings;
  scope.run(() => {
    bindings = mod.default.setup(props, { expose() {}, emit() {} });
  });

  try {
    open.value = true;
    await nextTick();
    assert.equal(bindings.mainAccountId.value, 'acc_main');
    assert.deepEqual(bindings.selectedAltIds.value, ['acc_alt1', 'acc_alt2']);

    // 模拟 WS 推送替换 accounts 数组引用，不得重置用户勾选
    accounts.value = accounts.value.map((a) => ({ ...a }));
    await nextTick();
    assert.deepEqual(bindings.selectedAltIds.value, ['acc_alt1', 'acc_alt2']);

    // 将保留元宝设为 50：acc_alt2 可转元宝归 0，应自动从已选项剔除，仅剩 acc_alt1（可转 950，税 10，净收 940）
    bindings.reserveYuanbao.value = 50;
    await nextTick();
    assert.deepEqual(bindings.selectedAltIds.value, ['acc_alt1']);
    assert.equal(bindings.plan.value.summary.totalGross, 950);
    assert.equal(bindings.plan.value.summary.totalFee, 10);
    assert.equal(bindings.plan.value.summary.totalNet, 940);

    // 提交归集并切换结果明细视图
    await bindings.handleExecuteTransfer();
    assert.equal(executedPayloads.length, 1);
    assert.deepEqual(executedPayloads[0], {
      mainAccountId: 'acc_main',
      altAccountIds: ['acc_alt1'],
      reserveYuanbao: 50,
    });
    assert.equal(bindings.resultMeta.value.okCount, 1);
    assert.equal(bindings.resultMeta.value.failedCount, 0);
    assert.equal(
      bindings.resultMeta.value.supplyText,
      '从大号仓库取出 1 个首乌丹，从商店铜币补买 1 个首乌丹',
    );
  } finally {
    scope.stop();
  }
});

test('金币归集 5% 纯整数商会税（含浮点边界）、金转铜换算、汇总与保留金币数过滤准确', () => {
  assert.equal(COPPER_PER_GOLD, 10_000);
  assert.equal(MAX_MARKET_PRICE, 2_000_000_000);
  assert.equal(MAX_MARKET_YUANBAO, MAX_MARKET_PRICE);

  // 5% 向上取整纯整数边界（含 IEEE 754 浮点 140 * 0.05 = 7.000000000000001 陷阱）
  assert.equal(calcMarketGoldFee(0), 0);
  assert.equal(calcMarketGoldFee(-100), 0);
  assert.equal(calcMarketGoldFee(1), 1);
  assert.equal(calcMarketGoldFee(2), 1);
  assert.equal(calcMarketGoldFee(20), 1);
  assert.equal(calcMarketGoldFee(21), 2);
  assert.equal(calcMarketGoldFee(140), 7);
  assert.equal(calcMarketGoldFee(10_000), 500);
  assert.equal(calcMarketGoldFee(2_000_000_000), 100_000_000);

  // 金转铜安全换算（支持整数与最多 4 位小数）
  assert.equal(goldToCopper(0), 0);
  assert.equal(goldToCopper(-5), 0);
  assert.equal(goldToCopper(null), 0);
  assert.equal(goldToCopper(50), 500_000);
  assert.equal(goldToCopper(0.5), 5_000);
  assert.equal(goldToCopper(0.01), 100);
  assert.equal(goldToCopper(0.0001), 1);
  assert.equal(goldToCopper(12.3456), 123_456);
  assert.equal(goldToCopper('10.25'), 102_500);

  const accounts = [
    {
      id: 'acc_main',
      label: '主力大号',
      roleTag: 'main',
      serverUrl: 'https://tl2.jayczee.top:11212/',
      connectionState: 'online',
      role: { id: 1001, nickname: '乔峰', sect: 3, level: 88, yuanbao: 500, money: 2_000_000 },
    },
    {
      id: 'acc_alt_rich',
      label: '富小号',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2001, nickname: '虚竹', sect: 1, level: 70, yuanbao: 0, money: 1_500_000 },
    },
    {
      id: 'acc_alt_1copper_left',
      label: '临界小号',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2002, nickname: '段誉', sect: 7, level: 70, yuanbao: 0, money: 500_001 },
    },
    {
      id: 'acc_alt_below_reserve',
      label: '低于保留小号',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2003, nickname: '阿紫', sect: 6, level: 68, yuanbao: 0, money: 400_000 },
    },
    {
      id: 'acc_alt_zero',
      label: '零金币小号',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2004, nickname: '木婉清', sect: 8, level: 65, yuanbao: 0, money: 0 },
    },
    {
      id: 'acc_alt_off',
      label: '离线小号',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'disconnected',
      role: { id: 2005, nickname: '阿朱', sect: 5, level: 65, yuanbao: 0, money: 8_000_000 },
    },
    {
      id: 'acc_alt_other',
      label: '跨服小号',
      roleTag: 'alt',
      serverUrl: 'https://tl3.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 3001, nickname: '王语嫣', sect: 9, level: 68, yuanbao: 0, money: 9_999_999 },
    },
  ];

  // 侧边栏统计仅汇总同区服在线且 >= 2 铜的小号（1_500_000 + 500_001 + 400_000 = 2_400_001）
  const goldStats = summarizeCollectableAltGold(accounts);
  assert.equal(goldStats.eligibleAltCount, 3);
  assert.equal(goldStats.totalGross, 2_400_001);
  assert.equal(
    goldStats.totalNet,
    1_500_000 - calcMarketGoldFee(1_500_000) +
      (500_001 - calcMarketGoldFee(500_001)) +
      (400_000 - calcMarketGoldFee(400_000)),
  );

  // 保留 50 金（500,000 铜）时：仅 acc_alt_rich 可转 1,000,000 铜（税 50,000，净收 950,000）
  const plan = buildYuanbaoTransferPlan({
    accounts,
    mainAccountId: 'acc_main',
    currency: 'gold',
    reserveGold: 50,
    selectedAltIds: ['acc_alt_rich', 'acc_alt_1copper_left', 'acc_alt_below_reserve', 'acc_alt_off'],
  });
  assert.equal(plan.currency, 'gold');
  assert.equal(plan.mainCurrentCopper, 2_000_000);
  assert.equal(plan.reserveCopper, 500_000);
  assert.equal(plan.otherServerAltCount, 1);
  assert.deepEqual(plan.eligibleAltIds, ['acc_alt_rich']);
  assert.deepEqual(plan.checkedAltIds, ['acc_alt_rich']);
  assert.equal(plan.summary.selectedCount, 1);
  assert.equal(plan.summary.totalGross, 1_000_000);
  assert.equal(plan.summary.totalFee, 50_000);
  assert.equal(plan.summary.totalNet, 950_000);
  assert.equal(plan.summary.projectedMainCopper, 2_950_000);

  const rowRich = plan.altRows.find((r) => r.accountId === 'acc_alt_rich');
  assert.equal(rowRich.currentCopper, 1_500_000);
  assert.equal(rowRich.feeCopper, 50_000);
  assert.equal(rowRich.netCopper, 950_000);

  const rowOneCopper = plan.altRows.find((r) => r.accountId === 'acc_alt_1copper_left');
  assert.equal(rowOneCopper.eligible, false);
  assert.equal(rowOneCopper.disabledReason, '≤1 铜扣税后实收为 0');

  const rowBelow = plan.altRows.find((r) => r.accountId === 'acc_alt_below_reserve');
  assert.equal(rowBelow.eligible, false);
  assert.equal(rowBelow.disabledReason, '扣除保留额后无可用金币');

  const rowZero = plan.altRows.find((r) => r.accountId === 'acc_alt_zero');
  assert.equal(rowZero.eligible, false);
  assert.equal(rowZero.disabledReason, '无可用金币');

  // 显式传入 reserveCopper 时优先于 reserveGold
  const explicitPlan = buildYuanbaoTransferPlan({
    accounts,
    mainAccountId: 'acc_main',
    currency: 'gold',
    reserveGold: 999,
    reserveCopper: 100_000,
    selectedAltIds: ['acc_alt_below_reserve'],
  });
  assert.equal(explicitPlan.reserveCopper, 100_000);
  assert.equal(explicitPlan.summary.totalGross, 300_000);
  assert.equal(explicitPlan.summary.totalFee, 15_000);
  assert.equal(explicitPlan.summary.totalNet, 285_000);
});

/**
 * 将 SFC 编译为可在 Node 中执行的组件对象（含 setup 与 SSR render）。
 * @param {string} absPath 组件绝对路径
 * @param {string[]} iconNames 需 stub 的 lucide-vue-next 图标名
 * @returns {Promise<object>} 编译后的 Vue 组件定义
 */
async function loadCompiledSfcForSsr(absPath, iconNames) {
  const src = fs.readFileSync(absPath, 'utf8');
  const { descriptor, errors } = parse(src, { filename: absPath });
  assert.equal(errors.length, 0, `${path.basename(absPath)} SFC 解析报错`);
  const id = `test-${path.basename(absPath, '.vue')}`;
  const compiledScript = compileScript(descriptor, { id });
  const compiledTemplate = compileTemplate({
    source: descriptor.template.content,
    filename: absPath,
    id,
    ssr: true,
    ssrCssVars: descriptor.cssVars,
    compilerOptions: { bindingMetadata: compiledScript.bindings },
  });
  assert.equal(compiledTemplate.errors.length, 0, `${path.basename(absPath)} 模板编译报错`);

  const iconStubCode = iconNames
    .map((n) => `export const ${n}={name:'${n}',render(){return null}};`)
    .join('');

  const rewriteImports = (code) =>
    code
      .replace(/from\s+['"]vue['"]/g, `from "${import.meta.resolve('vue')}"`)
      .replace(
        /from\s+['"]vue\/server-renderer['"]/g,
        `from "${import.meta.resolve('vue/server-renderer')}"`,
      )
      .replace(
        /from\s+['"]ant-design-vue['"]/g,
        'from "data:text/javascript,export const message = { warning(){}, success(){}, error(){} }"',
      )
      .replace(/from\s+['"]lucide-vue-next['"]/g, `from "data:text/javascript,${iconStubCode}"`)
      .replace(
        /from\s+['"](\.[^'"]+)['"]/g,
        (_m, rel) => `from "${pathToFileURL(path.resolve(path.dirname(absPath), rel)).href}"`,
      );

  const scriptMod = await import(
    `data:text/javascript;base64,${Buffer.from(rewriteImports(compiledScript.content), 'utf8').toString('base64')}`
  );
  const tplMod = await import(
    `data:text/javascript;base64,${Buffer.from(rewriteImports(compiledTemplate.code), 'utf8').toString('base64')}`
  );
  return {
    ...scriptMod.default,
    ssrRender: tplMod.ssrRender,
  };
}

/** 通用透明占位 Ant Design Vue 组件集合，供 SSR 渲染验证业务模板 */
const PASS_THROUGH_ANTD_STUBS = [
  'a-modal',
  'a-tag',
  'a-button',
  'a-select',
  'a-select-option',
  'a-input-number',
  'a-checkbox',
  'a-radio-group',
  'a-radio-button',
  'a-tooltip',
  'a-popconfirm',
  'a-input',
  'a-segmented',
];

function registerAntdStubs(app) {
  for (const tag of PASS_THROUGH_ANTD_STUBS) {
    app.component(tag, {
      inheritAttrs: false,
      setup(_props, { slots, attrs }) {
        return () => {
          const children = [];
          if (slots.title) children.push(h('div', { class: 'stub-title' }, slots.title()));
          if (slots.default) children.push(...slots.default());
          return h('div', { 'data-antd': tag, ...attrs }, children);
        };
      },
    });
  }
}

test('YuanbaoTransferModal 支持切换金币模式、设置保留金币数、提交 currency=gold 载荷并渲染结果视图', async () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const modalPath = path.resolve(testDir, '../src/components/YuanbaoTransferModal.vue');
  const iconNames = [
    'AlertTriangle',
    'ArrowRight',
    'CheckCircle2',
    'Coins',
    'Crown',
    'Gem',
    'Info',
    'Loader2',
    'Package',
    'RefreshCw',
    'Server',
    'ShieldCheck',
    'Users',
    'XCircle',
  ];
  const ModalComp = await loadCompiledSfcForSsr(modalPath, iconNames);

  const accounts = ref([
    {
      id: 'acc_main',
      label: '大号-逍遥',
      roleTag: 'main',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 1, nickname: '段誉', sect: 9, level: 88, yuanbao: 2000, money: 5_000_000 },
    },
    {
      id: 'acc_alt1',
      label: '金库小号1',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2, nickname: '虚竹', sect: 1, level: 70, yuanbao: 0, money: 1_500_000 },
    },
    {
      id: 'acc_alt2',
      label: '小金库2',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 3, nickname: '阿紫', sect: 6, level: 70, yuanbao: 300, money: 400_000 },
    },
  ]);

  const executedPayloads = [];
  const open = ref(false);
  const initialCurrency = ref('yuanbao');
  const props = reactive({
    get open() {
      return open.value;
    },
    get accounts() {
      return accounts.value;
    },
    get initialCurrency() {
      return initialCurrency.value;
    },
    async executor(payload) {
      executedPayloads.push(payload);
      return {
        ok: true,
        currency: 'gold',
        mainAccountId: payload.mainAccountId,
        totalGross: 1_000_000,
        totalFee: 50_000,
        totalNet: 950_000,
        claimedCopper: 950_000,
        autoSupply: { withdrawnFromWarehouse: 1, boughtFromShop: 0 },
        results: [
          {
            accountId: 'acc_alt1',
            label: '金库小号1',
            roleName: '虚竹',
            status: 'ok',
            grossCopper: 1_000_000,
            feeCopper: 50_000,
            netCopper: 950_000,
            reason: '',
          },
        ],
      };
    },
  });

  const scope = effectScope();
  let bindings;
  scope.run(() => {
    bindings = ModalComp.setup(props, { expose() {}, emit() {} });
  });

  try {
    // 1. 默认以元宝模式打开：仅 acc_alt2 有元宝
    open.value = true;
    await nextTick();
    assert.equal(bindings.currencyMode.value, 'yuanbao');
    assert.deepEqual(bindings.selectedAltIds.value, ['acc_alt2']);

    // 2. 手动切换至金币模式：清空错误并自动勾选全部有金币小号
    bindings.errorMessage.value = '上次失败';
    bindings.currencyMode.value = 'gold';
    await nextTick();
    assert.equal(bindings.errorMessage.value, '');
    assert.deepEqual(bindings.selectedAltIds.value, ['acc_alt1', 'acc_alt2']);

    // 3. WS 后台刷新 accounts 数组引用不得重置用户勾选
    accounts.value = accounts.value.map((a) => ({ ...a }));
    await nextTick();
    assert.deepEqual(bindings.selectedAltIds.value, ['acc_alt1', 'acc_alt2']);

    // 4. 设置小号保留金币数为 50 金（500,000 铜）：acc_alt2（40 金）被自动剔除，仅剩 acc_alt1 可转 100 金
    bindings.reserveGold.value = 50;
    await nextTick();
    assert.deepEqual(bindings.selectedAltIds.value, ['acc_alt1']);
    assert.equal(bindings.plan.value.reserveCopper, 500_000);
    assert.equal(bindings.plan.value.summary.totalGross, 1_000_000);
    assert.equal(bindings.plan.value.summary.totalFee, 50_000);
    assert.equal(bindings.plan.value.summary.totalNet, 950_000);
    assert.equal(bindings.plan.value.summary.projectedMainCopper, 5_950_000);

    // 5. 提交金币归集，验证严格契约载荷与结果汇总
    await bindings.handleExecuteTransfer();
    assert.equal(executedPayloads.length, 1);
    assert.deepEqual(executedPayloads[0], {
      mainAccountId: 'acc_main',
      altAccountIds: ['acc_alt1'],
      currency: 'gold',
      reserveCopper: 500_000,
    });
    assert.equal(bindings.resultMeta.value.isGold, true);
    assert.equal(bindings.resultMeta.value.taxRateText, '5%');
    assert.equal(bindings.resultMeta.value.headline, '小号金币归集已完成');
    assert.equal(bindings.resultMeta.value.claimedAmount, 950_000);
    assert.equal(bindings.resultMeta.value.rows[0].netAmount, 950_000);

    // 6. 验证以 initialCurrency='gold' 重新打开时直接进入金币模式并重置保留额
    open.value = false;
    await nextTick();
    initialCurrency.value = 'gold';
    open.value = true;
    await nextTick();
    assert.equal(bindings.currencyMode.value, 'gold');
    assert.equal(bindings.reserveGold.value, 0);
    assert.deepEqual(bindings.selectedAltIds.value, ['acc_alt1', 'acc_alt2']);
  } finally {
    scope.stop();
  }

  // 7. SSR 渲染预览态（initialCurrency='gold'）与结果态模板，确认无渲染异常且展示 5% 税与保留金币文案
  const previewApp = createSSRApp(ModalComp, {
    open: true,
    accounts: accounts.value,
    initialCurrency: 'gold',
    executor: async () => ({ ok: true }),
  });
  registerAntdStubs(previewApp);
  const previewHtml = await renderToString(previewApp);
  assert.match(previewHtml, /小号金币一键归集/);
  assert.match(previewHtml, /5% 商会税/);
  assert.match(previewHtml, /小号保留金币数/);
  assert.match(previewHtml, /开始归集金币/);
  assert.match(previewHtml, /150\.0金/);

  // 渲染执行结果视图（通过包装组件控制内部 transferResult 场景：模拟执行后展示结果明细）
  const resultOnlyComp = {
    ssrRender: ModalComp.ssrRender,
    setup() {
      const inner = ModalComp.setup(
        {
          open: true,
          accounts: accounts.value,
          initialCurrency: 'gold',
          executor: async () => ({ ok: true }),
        },
        { expose() {}, emit() {} },
      );
      inner.transferResult.value = {
        ok: true,
        currency: 'gold',
        mainAccountId: 'acc_main',
        totalGross: 1_000_000,
        totalFee: 50_000,
        totalNet: 950_000,
        claimedCopper: 950_000,
        autoSupply: { withdrawnFromWarehouse: 1, boughtFromShop: 0 },
        results: [
          {
            accountId: 'acc_alt1',
            label: '金库小号1',
            roleName: '虚竹',
            status: 'ok',
            grossCopper: 1_000_000,
            feeCopper: 50_000,
            netCopper: 950_000,
            reason: '',
          },
        ],
      };
      return inner;
    },
  };
  const resultApp = createSSRApp(resultOnlyComp);
  registerAntdStubs(resultApp);
  const resultHtml = await renderToString(resultApp);
  assert.match(resultHtml, /小号金币归集已完成/);
  assert.match(resultHtml, /大号实际到账金币/);
  assert.match(resultHtml, /95\.00金/);
  assert.match(resultHtml, /95金/);
  assert.match(resultHtml, /5% 商会手续费/);
  assert.match(resultHtml, /实收 \+95\.00金/);
});

test('AccountCard 紧凑模式同时展示金币徽标与元宝徽标，标准模式保留下方资产格并隐藏紧凑金币徽标', async () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const cardPath = path.resolve(testDir, '../src/components/AccountCard.vue');
  const iconNames = [
    'AlertTriangle',
    'AppWindow',
    'ArrowRightLeft',
    'Clock',
    'Coins',
    'Crown',
    'Edit3',
    'ExternalLink',
    'Gem',
    'KeyRound',
    'Loader2',
    'MapPin',
    'Pause',
    'Play',
    'Power',
    'RotateCcw',
    'Server',
    'ShieldAlert',
    'Swords',
    'Trash2',
    'Users',
    'WifiOff',
  ];
  const CardComp = await loadCompiledSfcForSsr(cardPath, iconNames);

  const sampleAccount = {
    id: 'acc_main',
    label: '主力大号',
    username: 'hero01',
    roleTag: 'main',
    serverUrl: 'https://tl2.jayczee.top:11212',
    connectionState: 'online',
    autopilotEnabled: true,
    battleStage: 'fighting',
    reason: '野外挂机中',
    role: {
      id: 1001,
      nickname: '乔峰',
      sect: 3,
      level: 88,
      money: 1_234_567,
      yuanbao: 888,
      mapName: '雁门关',
      combatPower: 98000,
    },
    incomePerHour: { exp: 500000, gold: 80000, potionCost: 10000, cotton: 2.5, mithril: 1.5 },
  };

  // 1. 紧凑模式：同时渲染 .gold-badge 与 .yuanbao-badge，并带有精确金银铜悬浮提示，隐藏 .metrics-grid
  const compactApp = createSSRApp(CardComp, {
    account: sampleAccount,
    selected: true,
    compact: true,
    busy: false,
    nowTick: Date.now(),
  });
  registerAntdStubs(compactApp);
  const compactHtml = await renderToString(compactApp);
  assert.match(compactHtml, /class="gold-badge"/);
  assert.match(compactHtml, /title="当前角色精确金币：123金 45银 67铜"/);
  assert.match(compactHtml, /123\.5金/);
  assert.match(compactHtml, /class="yuanbao-badge"/);
  assert.match(compactHtml, /888 元宝/);
  assert.doesNotMatch(compactHtml, /metrics-grid/);

  // 2. 紧凑模式零余额态：应用 .gold-badge--zero 与 .yuanbao-badge--zero 弱化样式
  const zeroApp = createSSRApp(CardComp, {
    account: {
      ...sampleAccount,
      role: { ...sampleAccount.role, money: 0, yuanbao: 0 },
    },
    selected: false,
    compact: true,
    busy: false,
    nowTick: Date.now(),
  });
  registerAntdStubs(zeroApp);
  const zeroHtml = await renderToString(zeroApp);
  assert.match(zeroHtml, /gold-badge--zero/);
  assert.match(zeroHtml, /yuanbao-badge--zero/);
  assert.match(zeroHtml, /title="当前角色精确金币：0铜"/);

  // 3. 标准模式：保留 .metrics-grid 与 .yuanbao-badge，顶部不重复渲染 .gold-badge
  const stdApp = createSSRApp(CardComp, {
    account: sampleAccount,
    selected: false,
    compact: false,
    busy: false,
    nowTick: Date.now(),
  });
  registerAntdStubs(stdApp);
  const stdHtml = await renderToString(stdApp);
  assert.match(stdHtml, /metrics-grid/);
  assert.match(stdHtml, /class="yuanbao-badge"/);
  assert.doesNotMatch(stdHtml, /gold-badge/);
});

test('AccountSidebar 归集入口聚合元宝与金币并按可归集币种智能传递初始模式，且本次改动零 Emoji', async () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const sidebarPath = path.resolve(testDir, '../src/components/AccountSidebar.vue');
  const src = fs.readFileSync(sidebarPath, 'utf8');
  const { descriptor } = parse(src, { filename: sidebarPath });
  const compiled = compileScript(descriptor, { id: 'account-sidebar-test' });
  const iconNames = [
    'ArrowRight',
    'Coins',
    'Filter',
    'Gem',
    'LayoutList',
    'Package',
    'Pause',
    'Play',
    'Plus',
    'Power',
    'RefreshCw',
    'Rows3',
    'Search',
    'Users',
    'WifiOff',
  ];
  const rewritten = compiled.content
    .replace(/from\s+['"]vue['"]/g, `from "${import.meta.resolve('vue')}"`)
    .replace(
      /from\s+['"]lucide-vue-next['"]/g,
      `from "data:text/javascript,${iconNames.map((n) => `export const ${n}={}`).join(';')}"`,
    )
    .replace(
      /from\s+['"]\.\/AccountCard\.vue['"]/g,
      'from "data:text/javascript,export default {}"',
    )
    .replace(
      /from\s+['"](\.[^'"]+)['"]/g,
      (_m, rel) => `from "${pathToFileURL(path.resolve(path.dirname(sidebarPath), rel)).href}"`,
    );

  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`
  );

  const accounts = ref([
    {
      id: 'acc_main',
      label: '大号',
      roleTag: 'main',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 1, nickname: '乔峰', yuanbao: 100, money: 100_000 },
    },
    {
      id: 'acc_alt1',
      label: '小号1',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2, nickname: '虚竹', yuanbao: 0, money: 850_000 },
    },
  ]);

  const emitted = [];
  const props = reactive({
    get accounts() {
      return accounts.value;
    },
    selectedAccountId: 'acc_main',
    loading: false,
    busyMap: {},
    batchBusy: false,
    nowTick: Date.now(),
    externalFilter: 'all',
  });

  const scope = effectScope();
  let bindings;
  scope.run(() => {
    bindings = mod.default.setup(props, {
      expose() {},
      emit(event, payload) {
        emitted.push({ event, payload });
      },
    });
  });

  try {
    // 元宝为 0 且金币 > 0 时，点击应向父组件传递 'gold'
    assert.equal(bindings.onlyGoldCollectable.value, true);
    assert.match(bindings.transferYuanbaoTooltip.value, /金币：1 个在线小号可归集 85\.00金/);
    bindings.handleOpenTransferCurrency();
    assert.deepEqual(emitted.at(-1), { event: 'open-transfer-yuanbao', payload: 'gold' });

    // 元宝与金币均有余额时，Tooltip 同时列出两者，默认打开 'yuanbao'
    accounts.value = [
      accounts.value[0],
      {
        ...accounts.value[1],
        role: { ...accounts.value[1].role, yuanbao: 500 },
      },
    ];
    await nextTick();
    assert.equal(bindings.onlyGoldCollectable.value, false);
    assert.match(bindings.transferYuanbaoTooltip.value, /元宝：1 个在线小号可归集 500 元宝/);
    assert.match(bindings.transferYuanbaoTooltip.value, /金币：1 个在线小号可归集 85\.00金/);
    bindings.handleOpenTransferCurrency();
    assert.deepEqual(emitted.at(-1), { event: 'open-transfer-yuanbao', payload: 'yuanbao' });
  } finally {
    scope.stop();
  }

  // 零 Emoji 守卫：校验本次涉及的全部前端源码
  const EMOJI_RE = /\p{Extended_Pictographic}/u;
  const checkedFiles = [
    '../src/utils/yuanbao-transfer.js',
    '../src/services/api.js',
    '../src/components/YuanbaoTransferModal.vue',
    '../src/components/AccountSidebar.vue',
    '../src/components/AccountCard.vue',
    '../src/App.vue',
  ];
  for (const rel of checkedFiles) {
    const content = fs.readFileSync(path.resolve(testDir, rel), 'utf8');
    const hit = content.match(EMOJI_RE);
    assert.equal(hit, null, `${rel} 不得包含 Emoji：${hit?.[0]}`);
  }
});

test('OAUTH_EXTRACT_COMMAND 同时支持旧版 sessionStorage 秒回与新版 tlbb-v2 内存会话重连提取', async () => {
  const vm = await import('node:vm');

  // 1. 旧版或已缓存 sessionStorage 快速返回
  let copied1 = '';
  const sb1 = {
    copy: (v) => {
      copied1 = v;
    },
    sessionStorage: {
      getItem: (k) => (k === 'game_session' ? '{"username":"u1","sessionToken":"tok_cached"}' : null),
      setItem() {},
    },
    document: { querySelector: () => null },
  };
  await vm.runInNewContext(`(async () => { ${OAUTH_EXTRACT_COMMAND}; })()`, sb1);
  assert.deepEqual(JSON.parse(copied1), { username: 'u1', sessionToken: 'tok_cached' });

  // 2. 新版 tlbb-v2 Pinia session 内存态始终实时重连提取最新 sessionToken（不读写陈旧 sessionStorage，也不泄漏 2.5s 定时器）
  let copied2 = '';
  const cache2 = new Map([
    ['game_session', '{"username":"stale_user","sessionToken":"stale_tok_should_be_ignored"}'],
  ]);
  let activePrimaryWs = null;
  let issuedSeq = 0;

  class MockV2Ws {
    constructor(url) {
      this.url = url;
      this.listeners = [];
    }
    send(data) {
      const pkt = JSON.parse(data);
      if (pkt.type === 'RECONNECT') {
        setTimeout(() => {
          issuedSeq += 1;
          const reply = JSON.stringify({
            type: 'RECONNECT_RESPONSE',
            success: true,
            data: {
              username: pkt.payload.username,
              sessionToken: `v2_fresh_tok_${issuedSeq}`,
              status: 'HAS_ROLE',
            },
          });
          for (const fn of this.listeners) fn({ data: reply });
        }, 5);
      }
    }
    addEventListener(type, fn) {
      if (type === 'message') this.listeners.push(fn);
    }
    close() {
      // 模拟 tlbb-v2 ZS.disconnected -> connect -> RECONNECT
      setTimeout(() => {
        const reconnectWs = new MockV2Ws('wss://tl2.jayczee.top:11212/ws?multi=1');
        activePrimaryWs = reconnectWs;
        reconnectWs.send(
          JSON.stringify({
            type: 'RECONNECT',
            requestId: 'r1',
            payload: { username: 'ld_main', sessionToken: `v2_mem_tok_${issuedSeq}` },
          }),
        );
      }, 5);
    }
  }
  activePrimaryWs = new MockV2Ws('wss://tl2.jayczee.top:11212/ws?multi=1');

  const activeTimers = new Set();
  const trackedSetTimeout = (fn, ms) => {
    const id = setTimeout(() => {
      activeTimers.delete(id);
      fn();
    }, ms);
    activeTimers.add(id);
    return id;
  };
  const trackedClearTimeout = (id) => {
    activeTimers.delete(id);
    clearTimeout(id);
  };

  const sb2 = {
    JSON,
    String,
    Error,
    Promise,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    WebSocket: MockV2Ws,
    copy: (v) => {
      copied2 = v;
    },
    sessionStorage: {
      getItem: (k) => cache2.get(k) ?? null,
      setItem: (k, v) => cache2.set(k, v),
    },
    document: {
      querySelector: (sel) =>
        sel === '#app'
          ? {
              __vue_app__: {
                config: {
                  globalProperties: {
                    $pinia: {
                      _s: new Map([
                        [
                          'session',
                          {
                            view: { phase: 'online' },
                            command(type, payload) {
                              activePrimaryWs.send(JSON.stringify({ type, payload }));
                              return true;
                            },
                          },
                        ],
                      ]),
                    },
                  },
                },
              },
            }
          : null,
    },
  };

  // 第一次提取：忽略残余旧 sessionStorage，拿到 v2_fresh_tok_1 且无悬空 2.5s 兜底定时器
  await vm.runInNewContext(`(async () => { ${OAUTH_EXTRACT_COMMAND}; })()`, sb2);
  assert.deepEqual(JSON.parse(copied2), {
    username: 'ld_main',
    sessionToken: 'v2_fresh_tok_1',
  });
  assert.equal(activeTimers.size, 0, '提取完成后所有超时与兜底定时器必须彻底清理');

  // 同一页面 token 轮换后第二次执行提取：必须拿到最新轮换的 v2_fresh_tok_2 而非上一次旧值
  await vm.runInNewContext(`(async () => { ${OAUTH_EXTRACT_COMMAND}; })()`, sb2);
  assert.deepEqual(JSON.parse(copied2), {
    username: 'ld_main',
    sessionToken: 'v2_fresh_tok_2',
  });
  assert.equal(activeTimers.size, 0);
});
