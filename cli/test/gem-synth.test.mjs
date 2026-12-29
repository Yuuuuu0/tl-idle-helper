import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocketServer } from 'ws';
import { AccountManager } from '../src/account-manager.mjs';
import { CharacterStore } from '../src/character-store.mjs';
import {
  GEM_FAMILY_CATALOG,
  HIGH_SYNTH_CHARM_ID,
  LOW_SYNTH_CHARM_ID,
  SECT_GEM_PRESETS,
  appendRunToGemSynthHistory,
  buildGemSynthPreview,
  getOptimalStepPlan,
  normalizeGemSynthConfig,
  parseSynthesizableBagGem,
  selectNextSynthCandidate,
  summarizeGemSynthHistory,
} from '../src/gem-synth.mjs';
import { DEFAULT_SCRIPT_PATH } from '../src/runtime-loader.mjs';
import { ScriptUpdater } from '../src/script-updater.mjs';
import { ControlServer } from '../src/server.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-cli-test-gemsynth-'));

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
 * @param {number} [timeoutMs=4000] 超时毫秒
 * @param {string} [label='条件'] 提示标签
 */
async function waitFor(predicate, timeoutMs = 4000, label = '条件') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`等待超时：${label}`);
}

/** 构造测试用宝石模板（支持 1~6 级红晶石、蓝晶石及双属性冥晶石） */
const GEM_TEMPLATES = new Map([
  [4004, { id: 4004, name: '红晶石(1级)', type: 3, gemLevel: 1, gemType: '智慧宝石' }],
  [4028, { id: 4028, name: '红晶石(2级)', type: 3, gemLevel: 2, gemType: '智慧宝石' }],
  [4052, { id: 4052, name: '红晶石(3级)', type: 3, gemLevel: 3, gemType: '智慧宝石' }],
  [4076, { id: 4076, name: '红晶石(4级)', type: 3, gemLevel: 4, gemType: '智慧宝石' }],
  [4100, { id: 4100, name: '红晶石(5级)', type: 3, gemLevel: 5, gemType: '智慧宝石' }],
  [50602003, { id: 50602003, name: '红晶石(6级)', type: 3, gemLevel: 6, gemType: '智慧宝石' }],
  [4051, { id: 4051, name: '蓝晶石(3级)', type: 3, gemLevel: 3, gemType: '智慧宝石' }],
  [4075, { id: 4075, name: '蓝晶石(4级)', type: 3, gemLevel: 4, gemType: '智慧宝石' }],
  [50321303, { id: 50321303, name: '红冥晶石(3级·3级)', type: 3, gemLevel: 3, gemType: '胜利宝石', gemAttributes: { 12: 60, 20: 20 } }],
  [LOW_SYNTH_CHARM_ID, { id: LOW_SYNTH_CHARM_ID, name: '低级宝石合成符', type: 3, functionType: 3 }],
  [HIGH_SYNTH_CHARM_ID, { id: HIGH_SYNTH_CHARM_ID, name: '高级宝石合成符', type: 3, functionType: 3 }],
]);

/** 下一级红晶石/蓝晶石映射 */
const NEXT_GEM_ID = new Map([
  [4052, 4076],
  [4076, 4100],
  [4100, 50602003],
  [4051, 4075],
]);

/**
 * 启动高仿真宝石合成 Mock 游戏服务端，真实模拟主城切换、商店买符、宝石合成成功/失败与背包状态同步。
 *
 * @param {object} options 配置项
 */
async function startGemSynthMockServer({
  initialMapId = 101,
  initialYuanbao = 5000,
  initialBagItems = [],
  synthOutcomes = [],
} = {}) {
  let nextBagId = 9000;
  let synthSeq = 0;

  const shopItems = [
    { id: 8001, itemId: LOW_SYNTH_CHARM_ID, name: '低级宝石合成符', price: 180, currencyType: 2, type: 3 },
    { id: 8002, itemId: HIGH_SYNTH_CHARM_ID, name: '高级宝石合成符', price: 500, currencyType: 2, type: 3 },
  ];

  const maps = [
    {
      id: 4,
      name: '洛阳',
      mapType: 1,
      reqLevel: 1,
      npcs: JSON.stringify([{ id: 'npc_gem_merchant', name: '宝石商人' }]),
    },
    {
      id: 101,
      name: '敦煌',
      mapType: 2,
      reqLevel: 10,
      npcs: '[]',
    },
  ];

  const state = {
    role: {
      id: 1001,
      nickname: '逍遥大号',
      level: 55,
      sect: 9,
      mapId: initialMapId,
      money: 500000,
      yuanbao: initialYuanbao,
      currentExp: 10000,
      combatPower: 50000,
      settings: '{}',
    },
    bagItems: structuredClone(initialBagItems),
    events: [],
    activeSockets: new Set(),
  };

  const buildRolePayload = () => ({
    role: structuredClone(state.role),
    bagItems: structuredClone(state.bagItems),
    warehouseItems: [],
    equipments: [],
    maps,
    shopItems,
    allEquipTemplates: [],
    levelTmpls: [],
    equipSets: [],
    skills: [],
    gemInfos: Array.from(GEM_TEMPLATES.values()).filter((g) => g.gemLevel > 0),
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    state.activeSockets.add(ws);
    ws.on('close', () => state.activeSockets.delete(ws));

    const url = new URL(req.url || '/ws', 'http://127.0.0.1');
    if (url.searchParams.get('lane')) {
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type === 'CHANNEL_BIND') {
            ws.send(JSON.stringify({ type: 'CHANNEL_READY', success: true }));
          }
        } catch {
          // ignore
        }
      });
      return;
    }

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const type = msg.type;
      const data = msg.payload || msg.data || {};

      if (type === 'LOGIN') {
        ws.send(JSON.stringify({
          type: 'LOGIN_RESPONSE',
          success: true,
          data: {
            username: data.username || 'xiaoyao_main',
            sessionToken: 'tok_gem_test',
            hasRole: true,
          },
        }));
        return;
      }

      if (type === 'ENTER_GAME' || type === 'ROLE_SYNC') {
        ws.send(JSON.stringify({
          type: type === 'ENTER_GAME' ? 'ENTER_GAME_RESPONSE' : 'ROLE_SYNC_RESPONSE',
          success: true,
          data: buildRolePayload(),
        }));
        return;
      }

      if (type === 'COMBAT_STOP') {
        state.events.push({ type: 'COMBAT_STOP' });
        ws.send(JSON.stringify({ type: 'COMBAT_STATE', data: { stage: 'idle', sequence: 1 } }));
        return;
      }

      if (type === 'ENTER_MAP') {
        const target = maps.find((m) => m.id === Number(data.mapId));
        state.events.push({ type: 'ENTER_MAP', mapId: Number(data.mapId) });
        if (!target) {
          ws.send(JSON.stringify({ type: 'ENTER_MAP_RESPONSE', success: false, message: '地图不存在' }));
          return;
        }
        state.role.mapId = target.id;
        ws.send(JSON.stringify({ type: 'ENTER_MAP_RESPONSE', success: true, data: target }));
        return;
      }

      if (type === 'SHOP_BUY') {
        const offer = shopItems.find((s) => s.id === Number(data.shopItemId));
        const count = Math.floor(Number(data.count) || 0);
        state.events.push({ type: 'SHOP_BUY', shopItemId: Number(data.shopItemId), count });
        if (!offer || count <= 0) {
          ws.send(JSON.stringify({ type: 'SHOP_BUY_RESPONSE', success: false, message: '商品不存在' }));
          return;
        }
        const total = offer.price * count;
        if (state.role.yuanbao < total) {
          ws.send(JSON.stringify({ type: 'SHOP_BUY_RESPONSE', success: false, message: '元宝不足' }));
          return;
        }
        state.role.yuanbao -= total;
        const existing = state.bagItems.find((b) => b.itemId === offer.itemId && !b.isBound);
        if (existing) {
          existing.count += count;
        } else {
          state.bagItems.push({
            id: nextBagId++,
            itemId: offer.itemId,
            count,
            isBound: 0,
            itemTmpl: GEM_TEMPLATES.get(offer.itemId),
          });
        }
        ws.send(JSON.stringify({
          type: 'SHOP_BUY_RESPONSE',
          success: true,
          data: buildRolePayload(),
        }));
        return;
      }

      if (type === 'GEM_SYNTH') {
        const gemBagItemIds = Array.isArray(data.gemBagItemIds) ? data.gemBagItemIds.map(Number) : [];
        const charmBagItemId = data.charmBagItemId != null ? Number(data.charmBagItemId) : null;
        state.events.push({
          type: 'GEM_SYNTH',
          mapId: state.role.mapId,
          gemBagItemIds,
          charmBagItemId,
        });

        if (state.role.mapId !== 4) {
          ws.send(JSON.stringify({ type: 'GEM_SYNTH_RESPONSE', success: false, message: '请先前往洛阳宝石商人处合成' }));
          return;
        }

        // 校验并扣除宝石
        const needByBagId = new Map();
        for (const bid of gemBagItemIds) {
          needByBagId.set(bid, (needByBagId.get(bid) || 0) + 1);
        }
        let firstItemId = null;
        let anyBound = false;
        for (const [bid, needCount] of needByBagId.entries()) {
          const bag = state.bagItems.find((b) => b.id === bid);
          if (!bag || bag.count < needCount) {
            ws.send(JSON.stringify({ type: 'GEM_SYNTH_RESPONSE', success: false, message: '宝石数量不足' }));
            return;
          }
          if (firstItemId == null) firstItemId = bag.itemId;
          if (bag.itemId !== firstItemId) {
            ws.send(JSON.stringify({ type: 'GEM_SYNTH_RESPONSE', success: false, message: '宝石模板不一致' }));
            return;
          }
          if (bag.isBound) anyBound = true;
        }

        // 校验合成符
        let charmBag = null;
        if (charmBagItemId != null) {
          charmBag = state.bagItems.find((b) => b.id === charmBagItemId);
          if (!charmBag || charmBag.count < 1) {
            ws.send(JSON.stringify({ type: 'GEM_SYNTH_RESPONSE', success: false, message: '合成符不足' }));
            return;
          }
          if (charmBag.isBound) anyBound = true;
        }

        // 扣除宝石与合成符
        for (const [bid, needCount] of needByBagId.entries()) {
          const bag = state.bagItems.find((b) => b.id === bid);
          bag.count -= needCount;
        }
        if (charmBag) charmBag.count -= 1;
        state.bagItems = state.bagItems.filter((b) => b.count > 0);

        const outcome = synthOutcomes[synthSeq] !== undefined ? Boolean(synthOutcomes[synthSeq]) : true;
        synthSeq += 1;

        if (outcome) {
          const nextId = NEXT_GEM_ID.get(firstItemId);
          const nextTmpl = GEM_TEMPLATES.get(nextId);
          const boundFlag = anyBound ? 1 : 0;
          const existingNext = state.bagItems.find((b) => b.itemId === nextId && Boolean(b.isBound) === Boolean(boundFlag));
          if (existingNext) {
            existingNext.count += 1;
          } else {
            state.bagItems.push({
              id: nextBagId++,
              itemId: nextId,
              count: 1,
              isBound: boundFlag,
              itemTmpl: nextTmpl,
            });
          }
          ws.send(JSON.stringify({
            type: 'GEM_SYNTH_RESPONSE',
            success: true,
            message: `合成成功，获得 ${nextTmpl.name}`,
            data: buildRolePayload(),
          }));
        } else {
          ws.send(JSON.stringify({
            type: 'GEM_SYNTH_RESPONSE',
            success: false,
            message: '很遗憾，宝石合成失败',
            data: buildRolePayload(),
          }));
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    state,
    close: () =>
      new Promise((resolve) => {
        for (const s of state.activeSockets) {
          try {
            s.terminate();
          } catch {
            // ignore
          }
        }
        wss.close(() => server.close(() => resolve()));
      }),
  };
}

describe('背包高阶宝石一键最优合成：纯策略与筛选单元测试', () => {
  it('严格跳过 1~2 级宝石，并按数学最优公式返回 3~8 级方案', () => {
    assert.equal(getOptimalStepPlan(1, 'optimal_2'), null);
    assert.equal(getOptimalStepPlan(2, 'optimal_2'), null);

    assert.deepEqual(getOptimalStepPlan(3, 'optimal_2'), {
      units: 2,
      useCharm: true,
      charmId: LOW_SYNTH_CHARM_ID,
      charmName: '低级宝石合成符',
      successRate: 40,
    });
    assert.deepEqual(getOptimalStepPlan(3, 'save_charm_5'), {
      units: 5,
      useCharm: true,
      charmId: LOW_SYNTH_CHARM_ID,
      charmName: '低级宝石合成符',
      successRate: 85,
    });
    assert.equal(getOptimalStepPlan(4, 'optimal_2').units, 2);
    assert.equal(getOptimalStepPlan(4, 'optimal_2').charmId, LOW_SYNTH_CHARM_ID);
    assert.equal(getOptimalStepPlan(5, 'optimal_2').units, 2);
    assert.equal(getOptimalStepPlan(5, 'optimal_2').charmId, HIGH_SYNTH_CHARM_ID);
    assert.equal(getOptimalStepPlan(9, 'optimal_2'), null);
  });

  it('过滤未勾选宝石（如冰攻蓝晶石）、1~2 级宝石、双属性冥晶石，并遵守不混搭绑定规则', () => {
    const config = normalizeGemSynthConfig(
      {
        enabledFamilies: ['红晶石'],
        targetMaxLevel: 6,
        level3Strategy: 'optimal_2',
        avoidMixBound: true,
      },
      9,
    );

    const bagItems = [
      { id: 1, itemId: 4004, count: 20, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4004) },
      { id: 2, itemId: 4028, count: 10, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4028) },
      { id: 3, itemId: 4051, count: 10, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4051) }, // 未勾选蓝晶石
      { id: 4, itemId: 50321303, count: 4, isBound: 0, itemTmpl: GEM_TEMPLATES.get(50321303) }, // 冥晶石不可合
      { id: 5, itemId: 4052, count: 1, isBound: 1, itemTmpl: GEM_TEMPLATES.get(4052) }, // 1 绑
      { id: 6, itemId: 4052, count: 1, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4052) }, // 1 非绑
    ];

    // avoidMixBound=true 时，1 绑 + 1 非绑不混搭，应返回 null
    assert.equal(selectNextSynthCandidate({ bagItems, config }), null);

    // 关闭 avoidMixBound 时，允许 1 绑 + 1 非绑配对
    const mixConfig = { ...config, avoidMixBound: false };
    const candidate = selectNextSynthCandidate({ bagItems, config: mixConfig });
    assert.ok(candidate);
    assert.equal(candidate.family, '红晶石');
    assert.deepEqual(candidate.gemBagItemIds, [5, 6]);
    assert.equal(candidate.mixedBound, true);
  });

  it('支持五维类新宝石目录、九大门派内外功智能预设及无 itemTmpl 增量回包内置兜底识别', () => {
    const primaryCatalog = GEM_FAMILY_CATALOG.filter((item) => item.group === 'primary');
    assert.deepEqual(
      primaryCatalog.map((item) => [item.family, item.attrLabel, item.gemType]),
      [
        ['红宝石', '体力', '命运宝石'],
        ['黄宝石', '力量', '命运宝石'],
        ['蓝宝石', '灵气', '命运宝石'],
        ['绿宝石', '身法', '命运宝石'],
        ['黑宝石', '定力', '命运宝石'],
      ],
    );

    // 外功门派（少林/明教/丐帮/天山）：红宝石 + 黄宝石 + 绿宝石，不含蓝宝石与黑宝石
    for (const sectId of [1, 2, 3, 8]) {
      const families = SECT_GEM_PRESETS[sectId].families;
      assert.equal(families.includes('红宝石'), true);
      assert.equal(families.includes('黄宝石'), true);
      assert.equal(families.includes('绿宝石'), true);
      assert.equal(families.includes('蓝宝石'), false);
      assert.equal(families.includes('黑宝石'), false);
    }

    // 内功门派（武当/峨眉/星宿/逍遥）：红宝石 + 蓝宝石 + 绿宝石，不含黄宝石与黑宝石
    for (const sectId of [4, 5, 6, 9]) {
      const families = SECT_GEM_PRESETS[sectId].families;
      assert.equal(families.includes('红宝石'), true);
      assert.equal(families.includes('蓝宝石'), true);
      assert.equal(families.includes('绿宝石'), true);
      assert.equal(families.includes('黄宝石'), false);
      assert.equal(families.includes('黑宝石'), false);
    }

    // 双修门派（天龙）：红 + 黄 + 蓝 + 绿全含，黑宝石留作手选
    assert.equal(SECT_GEM_PRESETS[7].families.includes('红宝石'), true);
    assert.equal(SECT_GEM_PRESETS[7].families.includes('黄宝石'), true);
    assert.equal(SECT_GEM_PRESETS[7].families.includes('蓝宝石'), true);
    assert.equal(SECT_GEM_PRESETS[7].families.includes('绿宝石'), true);
    assert.equal(SECT_GEM_PRESETS[7].families.includes('黑宝石'), false);

    // 增量背包条目缺少 itemTmpl（或为空对象 {}）且 gemInfos 未下发时，仍可通过内置表准确识别五维宝石并过滤 9 级/冥晶石
    const parsedRuby3 = parseSynthesizableBagGem(
      { id: 701, itemId: 98051033, count: 4, isBound: 1, itemTmpl: {} },
      new Map(),
    );
    assert.deepEqual(parsedRuby3, {
      bagId: 701,
      itemId: 98051033,
      name: '红宝石(3级)',
      family: '红宝石',
      level: 3,
      count: 4,
      isBound: true,
    });
    assert.equal(parseSynthesizableBagGem({ id: 702, itemId: 98051093, count: 2 }, new Map()), null);
    assert.equal(parseSynthesizableBagGem({ id: 703, itemId: 50321303, count: 2 }, new Map()), null);

    // 默认明教（外功，sectId=2）配置可直接选中 3 级黄宝石与 3 级红宝石合成，自动跳过 1~2 级五维宝石与未勾选的蓝宝石/黑宝石
    const mingjiaoCfg = normalizeGemSynthConfig(null, 2);
    const next = selectNextSynthCandidate({
      bagItems: [
        { id: 801, itemId: 98051013, count: 10, isBound: 0 }, // 1级红宝石（跳过）
        { id: 802, itemId: 98051021, count: 10, isBound: 0 }, // 2级黄宝石（跳过）
        { id: 803, itemId: 98051032, count: 6, isBound: 0 }, // 3级蓝宝石（明教默认未勾）
        { id: 804, itemId: 98051034, count: 6, isBound: 0 }, // 3级黑宝石（默认手选未勾）
        { id: 805, itemId: 98051031, count: 3, isBound: 1 }, // 3级黄宝石 ×3（命中！）
      ],
      gemInfos: new Map(),
      config: mingjiaoCfg,
    });
    assert.ok(next);
    assert.equal(next.family, '黄宝石');
    assert.equal(next.level, 3);
    assert.deepEqual(next.gemBagItemIds, [805, 805]);
  });
});

describe('背包高阶宝石一键最优合成：端到端协议与 REST API 测试', () => {
  it('完整验证：自动回城/切回原图、跳过 1~2 级与未选宝石、不买符优雅停、开启买符后链式合成至 6 级（含失败状态同步）', async () => {
    const mock = await startGemSynthMockServer({
      initialMapId: 101,
      initialYuanbao: 2000,
      initialBagItems: [
        { id: 101, itemId: 4004, count: 15, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4004) }, // 1级红晶石（跳过）
        { id: 102, itemId: 4028, count: 10, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4028) }, // 2级红晶石（跳过）
        { id: 103, itemId: 4051, count: 8, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4051) }, // 3级蓝晶石（未勾选，跳过）
        { id: 104, itemId: 4052, count: 6, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4052) }, // 3级红晶石 ×6
        { id: 105, itemId: 4100, count: 1, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4100) }, // 5级红晶石 ×1
        { id: 201, itemId: LOW_SYNTH_CHARM_ID, count: 1, isBound: 1, itemTmpl: GEM_TEMPLATES.get(LOW_SYNTH_CHARM_ID) }, // 仅 1 张绑定低级符
      ],
      // 第 1 次成功(3->4)，第 2 次失败(3->4 消耗2颗)，第 3 次成功(3->4)，第 4 次成功(4->5)，第 5 次成功(5->6)
      synthOutcomes: [true, false, true, true, true],
    });

    const dataDir = path.join(tempRoot, 'e2e-chain');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 30,
      },
    });
    const control = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url: apiBase } = await control.listen({ host: '127.0.0.1', port: 0 });

    try {
      const created = manager.createAccount({
        label: '逍遥主号',
        roleTag: 'main',
        serverUrl: mock.baseUrl,
        authType: 'password',
        username: 'xiaoyao_main',
        password: 'pwd',
      });
      const session = manager.requireSession(created.id);
      session.connect();
      await waitFor(() => session.connectionState === 'online' && session.characterStore.role?.id === 1001, 4000, '角色上线');

      // 1. GET preview：校验 1~2 级被忽略、门派默认勾选含红晶石不含蓝晶石
      const previewRes = await fetch(`${apiBase}/api/accounts/${created.id}/gem-synth/preview`);
      assert.equal(previewRes.status, 200);
      const preview = await previewRes.json();
      assert.equal(preview.onlineReady, true);
      assert.equal(preview.summary.ignoredLowLevelCount, 25);
      assert.equal(preview.config.enabledFamilies.includes('红晶石'), true);
      assert.equal(preview.config.enabledFamilies.includes('蓝晶石'), false);
      assert.equal(preview.charms.low.bagTotal, 1);
      assert.equal(preview.charms.low.shopOffer.price, 180);

      // 2. PUT config：保存仅合成红晶石、关闭自动买符，执行一次应仅合 1 次后优雅停（不调用 SHOP_BUY）
      const saveRes = await fetch(`${apiBase}/api/accounts/${created.id}/gem-synth/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabledFamilies: ['红晶石'],
          targetMaxLevel: 6,
          level3Strategy: 'optimal_2',
          autoBuyCharm: false,
          avoidMixBound: false,
        }),
      });
      assert.equal(saveRes.status, 200);

      const run1Res = await fetch(`${apiBase}/api/accounts/${created.id}/gem-synth/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(run1Res.status, 200);
      const run1 = await run1Res.json();
      assert.equal(run1.totalAttempts, 1);
      assert.equal(run1.successCount, 1);
      assert.equal(run1.charmsUsed.low, 1);
      assert.equal(run1.charmsBought.low, 0);
      assert.equal(run1.switchedTown, true);
      assert.equal(run1.restoredMap, true);
      assert.equal(mock.state.role.mapId, 101); // 已切回敦煌
      assert.equal(mock.state.events.filter((e) => e.type === 'SHOP_BUY').length, 0);

      // 3. 开启 autoBuyCharm=true 再次执行：
      // 剩余 3级红晶石 ×4、4级红晶石 ×1、5级红晶石 ×1
      // 第2次(3->4 失败，买1低符)，第3次(3->4 成功，买1低符)，第4次(4->5 成功，买1低符)，第5次(5->6 成功，买1高符)
      const run2Res = await fetch(`${apiBase}/api/accounts/${created.id}/gem-synth/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabledFamilies: ['红晶石'],
          targetMaxLevel: 6,
          level3Strategy: 'optimal_2',
          autoBuyCharm: true,
          avoidMixBound: false,
        }),
      });
      assert.equal(run2Res.status, 200);
      const run2 = await run2Res.json();
      assert.equal(run2.totalAttempts, 4);
      assert.equal(run2.successCount, 3);
      assert.equal(run2.failCount, 1);
      assert.equal(run2.producedGemsByName['红晶石(6级)'], 1);
      assert.equal(run2.charmsBought.low, 3);
      assert.equal(run2.charmsBought.high, 1);
      assert.equal(run2.charmsBought.yuanbaoSpent, 3 * 180 + 500);
      assert.equal(mock.state.role.yuanbao, 2000 - (3 * 180 + 500));

      // 验证 1 级红晶石、2 级红晶石、未勾选的 3 级蓝晶石一颗未动！
      assert.equal(mock.state.bagItems.find((b) => b.itemId === 4004)?.count, 15);
      assert.equal(mock.state.bagItems.find((b) => b.itemId === 4028)?.count, 10);
      assert.equal(mock.state.bagItems.find((b) => b.itemId === 4051)?.count, 8);
      assert.equal(mock.state.bagItems.find((b) => b.itemId === 50602003)?.count, 1);
    } finally {
      await control.close();
      manager.shutdown();
      await mock.close();
    }
  });

  it('支持 save_charm_5（3->4 五颗+符省元宝版）并在元宝不足无法买符时优雅停止', async () => {
    const mock = await startGemSynthMockServer({
      initialMapId: 4,
      initialYuanbao: 100, // 不够买 180 元宝低级符
      initialBagItems: [
        { id: 301, itemId: 4052, count: 10, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4052) },
        { id: 302, itemId: LOW_SYNTH_CHARM_ID, count: 1, isBound: 0, itemTmpl: GEM_TEMPLATES.get(LOW_SYNTH_CHARM_ID) },
      ],
      synthOutcomes: [true],
    });

    const dataDir = path.join(tempRoot, 'e2e-save-charm');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 30,
      },
    });

    try {
      const created = manager.createAccount({
        label: '省符测试号',
        roleTag: 'main',
        serverUrl: mock.baseUrl,
        authType: 'password',
        username: 'save_charm_user',
        password: 'pwd',
      });
      const session = manager.requireSession(created.id);
      session.connect();
      await waitFor(() => session.connectionState === 'online' && session.characterStore.role?.id === 1001, 4000, '角色上线');

      const res = await manager.executeGemSynth(created.id, {
        enabledFamilies: ['红晶石'],
        targetMaxLevel: 6,
        level3Strategy: 'save_charm_5',
        autoBuyCharm: true,
        avoidMixBound: true,
      });

      // 第 1 次用 5 颗 3 级红晶石 + 背包 1 张符成功；第 2 次缺符且元宝仅 100 < 180，应优雅停止
      assert.equal(res.totalAttempts, 1);
      assert.equal(res.successCount, 1);
      assert.equal(res.steps[0].units, 5);
      assert.equal(res.steps[0].successRate, 85);
      assert.equal(res.charmsBought.low, 0);
      assert.equal(res.warnings.some((w) => w.includes('元宝不足')), true);
      assert.equal(mock.state.bagItems.find((b) => b.itemId === 4052)?.count, 5);
      assert.equal(mock.state.bagItems.find((b) => b.itemId === 4076)?.count, 1);
    } finally {
      manager.shutdown();
      await mock.close();
    }
  });

  it('秦皇地宫一层/二层（20054/20055）不误判为受限副本，新三环（20100）仍受保护', () => {
    const makeFakeSession = (mapId) => ({
      config: { id: 'acc_map_test', label: '测试号' },
      connectionState: 'online',
      _disposed: false,
      gameClient: { isConnected: true },
      characterStore: {
        role: { id: 1, nickname: '测试', sect: 9, level: 90, mapId, yuanbao: 1000, money: 1000 },
        bagItems: [],
        gemInfos: GEM_TEMPLATES,
        maps: [{ id: 4, name: '洛阳', mapType: 1, reqLevel: 1, npcs: [{ id: 'npc_gem_merchant' }] }],
      },
      shopStore: { items: [] },
      getGemSynthConfig: () => null,
    });

    assert.equal(buildGemSynthPreview(makeFakeSession(20054)).inRestrictedMap, false);
    assert.equal(buildGemSynthPreview(makeFakeSession(20055)).inRestrictedMap, false);
    assert.equal(buildGemSynthPreview(makeFakeSession(20100)).inRestrictedMap, true);
  });

  it('合成历史数学期望与 Z 分数统计精确对齐泊松二项分布，且支持持久化与清空', async () => {
    // 1. 纯数学期望验证：3->4(40%) 做 10 次成 6 次（期望 4，+2 颗），4->5(37.5%) 做 4 次成 2 次（期望 1.5，+0.5 颗）
    const steps = [];
    for (let i = 0; i < 10; i += 1) {
      steps.push({
        seq: i + 1,
        at: 1733560000000 + i * 1000,
        family: '红晶石',
        sourceName: '红晶石(3级)',
        targetName: '红晶石(4级)',
        fromLevel: 3,
        toLevel: 4,
        units: 2,
        successRate: 40,
        charmName: '低级宝石合成符',
        boughtCharm: false,
        success: i < 6,
      });
    }
    for (let i = 0; i < 4; i += 1) {
      steps.push({
        seq: 11 + i,
        at: 1733560020000 + i * 1000,
        family: '红晶石',
        sourceName: '红晶石(4级)',
        targetName: '红晶石(5级)',
        fromLevel: 4,
        toLevel: 5,
        units: 2,
        successRate: 37.5,
        charmName: '低级宝石合成符',
        boughtCharm: i === 0,
        success: i < 2,
      });
    }

    const hist = appendRunToGemSynthHistory(null, {
      steps,
      charmsUsed: { low: 14, high: 0 },
      charmsBought: { low: 1, high: 0, yuanbaoSpent: 180, copperSpent: 0 },
      at: 1733560025000,
    });
    const view = summarizeGemSynthHistory(hist);
    assert.equal(view.overall.runs, 1);
    assert.equal(view.overall.totalAttempts, 14);
    assert.equal(view.overall.totalSuccesses, 8);
    assert.equal(view.overall.totalFails, 6);
    assert.equal(view.overall.expectedSuccesses, 5.5);
    assert.equal(view.overall.deltaSuccesses, 2.5);
    assert.equal(view.overall.verdictTone, 'lucky');
    assert.equal(view.overall.yuanbaoSpent, 180);
    assert.equal(view.byTier.length, 2);
    assert.equal(view.byTier[0].fromLevel, 3);
    assert.equal(view.byTier[0].expectedSuccesses, 4);
    assert.equal(view.byTier[0].deltaSuccesses, 2);
    assert.equal(view.byTier[1].fromLevel, 4);
    assert.equal(view.byTier[1].expectedSuccesses, 1.5);
    assert.equal(view.records.length, 14);

    // 2. REST API 端到端持久化、读取与清空验证
    const mock = await startGemSynthMockServer({
      initialMapId: 4,
      initialYuanbao: 500,
      initialBagItems: [
        { id: 401, itemId: 4052, count: 4, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4052) },
        { id: 402, itemId: LOW_SYNTH_CHARM_ID, count: 2, isBound: 1, itemTmpl: GEM_TEMPLATES.get(LOW_SYNTH_CHARM_ID) },
      ],
      synthOutcomes: [false, false],
    });

    const dataDir = path.join(tempRoot, 'e2e-history');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 30,
      },
    });
    const control = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url: apiBase } = await control.listen({ host: '127.0.0.1', port: 0 });

    try {
      const created = manager.createAccount({
        label: '历史测试号',
        roleTag: 'main',
        serverUrl: mock.baseUrl,
        authType: 'password',
        username: 'hist_user',
        password: 'pwd',
      });
      const session = manager.requireSession(created.id);
      session.connect();
      await waitFor(() => session.connectionState === 'online' && session.characterStore.role?.id === 1001, 4000, '角色上线');

      const execRes = await fetch(`${apiBase}/api/accounts/${created.id}/gem-synth/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabledFamilies: ['红晶石'],
          targetMaxLevel: 6,
          level3Strategy: 'optimal_2',
          autoBuyCharm: false,
          avoidMixBound: true,
        }),
      }).then((r) => r.json());
      assert.equal(execRes.totalAttempts, 2);
      assert.equal(execRes.expectedSuccesses, 0.8);
      assert.equal(execRes.deltaSuccesses, -0.8);
      assert.equal(execRes.preview.history.overall.totalAttempts, 2);
      assert.equal(execRes.preview.history.overall.verdictTone, 'unlucky');

      const histRes = await fetch(`${apiBase}/api/accounts/${created.id}/gem-synth/history`).then((r) => r.json());
      assert.equal(histRes.ok, true);
      assert.equal(histRes.overall.totalAttempts, 2);
      assert.equal(histRes.records.length, 2);

      const clearRes = await fetch(`${apiBase}/api/accounts/${created.id}/gem-synth/history`, {
        method: 'DELETE',
      }).then((r) => r.json());
      assert.equal(clearRes.ok, true);
      assert.equal(clearRes.overall.totalAttempts, 0);
      assert.equal(clearRes.records.length, 0);
    } finally {
      await control.close();
      manager.shutdown();
      await mock.close();
    }
  });

  it('兼容 tlbb-v2：64 位 exactId 精度保留、懒加载地图/商城自动补符、SHOP_BUY roleInfo 回包与幽灵背包自愈不污染失败统计', async () => {
    const exactGemId1 = '9007199254740993';
    const exactGemId2 = '9007199254740995';
    const exactCharmId = '9007199254740997';
    const ghostGemId = '9007199254740999';

    // 纯函数校验：64 位 exactId 不得被 Number() 舍入为 9007199254740992
    const exactCandidate = selectNextSynthCandidate({
      bagItems: [
        { id: 9007199254740992, exactId: exactGemId1, itemId: 4052, count: 1, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4052) },
        { id: 9007199254740996, exactId: exactGemId2, itemId: 4052, count: 1, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4052) },
      ],
      config: normalizeGemSynthConfig({ enabledFamilies: ['红晶石'], avoidMixBound: true }, 9),
    });
    assert.deepEqual(exactCandidate.gemBagItemIds, [exactGemId1, exactGemId2]);

    // 懒加载地图校验：苏州(5)/大理(6) 在 npcs:[] 未加载详情时不得误判为宝石工坊主城
    const lazyTownSession = {
      config: { id: 'acc_lazy_town', label: '懒加载地图号' },
      connectionState: 'online',
      _disposed: false,
      gameClient: { isConnected: true },
      characterStore: {
        role: { id: 1, nickname: '测试', sect: 9, level: 65, mapId: 5, yuanbao: 1000, money: 1000 },
        bagItems: [],
        gemInfos: GEM_TEMPLATES,
        maps: [
          { id: 5, name: '苏州', mapType: 1, reqLevel: 1, npcs: [] },
          { id: 6, name: '大理', mapType: 1, reqLevel: 1, npcs: [] },
          { id: 4, name: '洛阳', mapType: 1, reqLevel: 1, npcs: [] },
        ],
      },
      shopStore: { items: [] },
      getGemSynthConfig: () => null,
    };
    assert.equal(buildGemSynthPreview(lazyTownSession).inGemTown, false);

    // 启动 tlbb-v2 协议风格 Mock 服务端：初始位于苏州(5)且 npcs:[]、shopItems:[]，通过 GET_DISPLAY_DATA 懒加载商城
    let roleMapId = 5;
    let roleYuanbao = 1000;
    const realBag = [
      { id: 9007199254740992, exactId: exactGemId1, itemId: 4052, count: 1, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4052) },
      { id: 9007199254740996, exactId: exactGemId2, itemId: 4052, count: 1, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4052) },
    ];
    const events = [];
    const activeSockets = new Set();

    const lazyMaps = [
      { id: 5, name: '苏州', mapType: 1, reqLevel: 1, npcs: [] },
      { id: 4, name: '洛阳', mapType: 1, reqLevel: 1, npcs: [] },
    ];
    const lazyShopItems = [
      { id: 8001, itemId: LOW_SYNTH_CHARM_ID, name: '低级宝石合成符', price: 180, currencyType: 2, type: 3 },
    ];
    const buildV2RoleInfo = (bagList = realBag) => ({
      role: {
        id: '1001',
        nickname: '新版测试号',
        level: 65,
        sect: '9',
        mapId: roleMapId,
        money: 500000,
        yuanbao: roleYuanbao,
        currentExp: 10000,
        combatPower: 50000,
        settings: '{}',
      },
      viewVersion: 10,
      bagItems: structuredClone(bagList),
      equipments: [],
      maps: lazyMaps,
      shopItems: [],
      gemInfo: Array.from(GEM_TEMPLATES.values()).filter((g) => g.gemLevel > 0),
    });

    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const wss = new WebSocketServer({ server, path: '/ws' });
    wss.on('connection', (ws, req) => {
      activeSockets.add(ws);
      ws.on('close', () => activeSockets.delete(ws));
      const url = new URL(req.url || '/ws', 'http://127.0.0.1');
      if (url.searchParams.get('lane')) return;

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        const type = msg.type;
        const data = msg.payload || {};
        events.push({ type, data });

        if (type === 'LOGIN') {
          ws.send(JSON.stringify({
            type: 'LOGIN_RESPONSE',
            success: true,
            data: { username: 'v2_user', sessionToken: 'tok_v2', status: 'HAS_ROLE' },
          }));
          return;
        }
        if (type === 'ENTER_GAME') {
          // 初始快照里故意混入一组已被存仓的幽灵 3 级红晶石（模拟旧缓存失步）
          ws.send(JSON.stringify({
            type: 'ENTER_GAME_RESPONSE',
            success: true,
            data: buildV2RoleInfo([
              { id: 9007199254740998, exactId: ghostGemId, itemId: 4052, count: 2, isBound: 1, itemTmpl: GEM_TEMPLATES.get(4052) },
              ...realBag,
            ]),
          }));
          return;
        }
        if (type === 'ROLE_SYNC') {
          ws.send(JSON.stringify({
            type: 'ROLE_SYNC_RESPONSE',
            success: true,
            data: buildV2RoleInfo(realBag),
          }));
          return;
        }
        if (type === 'ENTER_MAP') {
          roleMapId = Number(data.mapId);
          ws.send(JSON.stringify({
            type: 'ENTER_MAP_RESPONSE',
            success: true,
            data: lazyMaps.find((m) => m.id === roleMapId) || { id: roleMapId, mapType: 1 },
          }));
          return;
        }
        if (type === 'GET_DISPLAY_DATA' && data.scope === 'shop') {
          ws.send(JSON.stringify({
            type: 'GET_DISPLAY_DATA_RESPONSE',
            requestId: msg.requestId || data.requestId,
            success: true,
            data: {
              scope: 'shop',
              requestId: msg.requestId || data.requestId,
              shopItems: lazyShopItems,
              page: 0,
              total: 1,
            },
          }));
          return;
        }
        if (type === 'SHOP_BUY') {
          roleYuanbao -= 180;
          const existingCharm = realBag.find((b) => b.exactId === exactCharmId);
          if (existingCharm) {
            existingCharm.count += 1;
          } else {
            realBag.push({
              id: 9007199254740996,
              exactId: exactCharmId,
              itemId: LOW_SYNTH_CHARM_ID,
              count: 1,
              isBound: 0,
              itemTmpl: GEM_TEMPLATES.get(LOW_SYNTH_CHARM_ID),
            });
          }
          // tlbb-v2 新格式：返回嵌套 roleInfo 而非顶层 role
          ws.send(JSON.stringify({
            type: 'SHOP_BUY_RESPONSE',
            success: true,
            data: { roleInfo: buildV2RoleInfo(realBag) },
          }));
          return;
        }
        if (type === 'GEM_SYNTH') {
          if (roleMapId !== 4) {
            ws.send(JSON.stringify({ type: 'ERROR', success: false, message: '请前往洛阳宝石工坊' }));
            return;
          }
          const gemIds = data.gemBagItemIds || [];
          if (gemIds.includes(ghostGemId)) {
            // 幽灵背包物品在服务端不存在，返回 ERROR（无材料消耗）
            ws.send(JSON.stringify({ type: 'ERROR', success: false, message: '背包中不存在该宝石' }));
            return;
          }
          assert.deepEqual(gemIds, [exactGemId1, exactGemId2]);
          assert.equal(data.charmBagItemId, exactCharmId);
          realBag.length = 0;
          realBag.push({
            id: 9007199254741001,
            exactId: '9007199254741001',
            itemId: 4076,
            count: 1,
            isBound: 0,
            itemTmpl: GEM_TEMPLATES.get(4076),
          });
          ws.send(JSON.stringify({
            type: 'GEM_SYNTH_RESPONSE',
            success: true,
            message: '宝石合成成功！',
            data: { roleInfo: buildV2RoleInfo(realBag) },
          }));
        }
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const dataDir = path.join(tempRoot, 'e2e-v2-compat');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 30,
      },
    });

    try {
      const created = manager.createAccount({
        label: 'v2兼容测试号',
        roleTag: 'main',
        serverUrl: baseUrl,
        authType: 'password',
        username: 'v2_user',
        password: 'pwd',
      });
      const session = manager.requireSession(created.id);
      session.connect();
      await waitFor(() => session.connectionState === 'online' && session.characterStore.role != null, 4000, 'v2上线');

      const res = await manager.executeGemSynth(created.id, {
        enabledFamilies: ['红晶石'],
        targetMaxLevel: 6,
        level3Strategy: 'optimal_2',
        autoBuyCharm: true,
        avoidMixBound: true,
      });

      // 验证：
      // 1) 从苏州(5)自动切到洛阳(4)，结束后切回苏州(5)
      assert.equal(res.switchedTown, true);
      assert.equal(res.restoredMap, true);
      assert.equal(roleMapId, 5);
      // 2) 首次命中幽灵宝石报错后通过 ROLE_SYNC 自愈，不计入 failCount，随后真实 64 位 exactId 宝石合成成功！
      assert.equal(res.totalAttempts, 1);
      assert.equal(res.successCount, 1);
      assert.equal(res.failCount, 0);
      assert.equal(res.producedGemsByName['红晶石(4级)'], 1);
      assert.equal(res.preview.history.overall.totalAttempts, 1);
      assert.equal(res.preview.history.overall.totalFails, 0);
      // 3) 商城懒加载 GET_DISPLAY_DATA(scope=shop) 被按需触发，且回包携带空 shopItems:[] 后未清空 shopStore
      assert.equal(events.some((e) => e.type === 'GET_DISPLAY_DATA' && e.data?.scope === 'shop'), true);
      assert.equal(res.preview.charms.low.shopOffer?.price, 180);
    } finally {
      manager.shutdown();
      for (const s of activeSockets) {
        try {
          s.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => wss.close(() => server.close(() => resolve())));
    }
  });

  it('真实 CharacterStore 虚拟 npc_yanwu 不干扰洛阳判定、shop-index 跨分类懒加载连续买符、省略 success 及非白名单拒绝防空打循环', async () => {
    // 1. 真实 CharacterStore.setMaps 会为洛阳(4)注入虚拟 npc_yanwu，验证未加载真实详情时洛阳仍识别为 inGemTown=true，苏州为 false
    const realStore = new CharacterStore();
    realStore.setCharacterData({
      role: { id: '2001', nickname: '洛阳号', level: 65, sect: '9', mapId: 4, moneyCopper: '880000' },
      maps: [
        { id: 5, name: '苏州', mapType: 1, reqLevel: 1, npcs: [] },
        { id: 4, name: '洛阳', mapType: 1, reqLevel: 1, npcs: [] },
      ],
      bagItems: [],
    });
    assert.equal(realStore.role.money, 880000);
    const luoyangFakeSess = {
      config: { id: 'acc_luoyang_real', label: '洛阳真实Store' },
      connectionState: 'online',
      _disposed: false,
      gameClient: { isConnected: true },
      characterStore: realStore,
      shopStore: realStore.shopStore,
      getGemSynthConfig: () => null,
    };
    assert.equal(buildGemSynthPreview(luoyangFakeSess).inGemTown, true);
    realStore.role.mapId = 5;
    assert.equal(buildGemSynthPreview(luoyangFakeSess).inGemTown, false);

    // 2. 启动模拟服务端：
    // - 珍宝分类无合成符，需经 shop-index 找到「元宝商城 -> 宝石斋」并忽略混入的 warehouse GET_DISPLAY_DATA_RESPONSE
    // - 连续合成 2 次（每次买 1 张符，SHOP_BUY_RESPONSE 带空 shopItems:[] 且省略顶层 success）
    // - 第 3 次返回非白名单前置拒绝（如「角色存档已更新，请重新登录后重试」且无 roleInfo），验证立即中止不触发 200 次空打循环
    let roleYuanbao = 2000;
    let shopQueryCount = 0;
    let gemSynthCalls = 0;
    const bag = [
      { id: 501, itemId: 4052, count: 6, isBound: 0, itemTmpl: GEM_TEMPLATES.get(4052) },
    ];
    const activeSockets = new Set();
    const buildSnap = () => ({
      role: { id: '2002', nickname: '连续买符号', level: 65, sect: '9', mapId: 4, moneyCopper: '500000', yuanbao: roleYuanbao },
      viewVersion: 20 + gemSynthCalls + shopQueryCount,
      bagItems: structuredClone(bag),
      equipments: [],
      maps: [{ id: 4, name: '洛阳', mapType: 1, reqLevel: 1, npcs: [] }],
      shopItems: [],
      gemInfo: Array.from(GEM_TEMPLATES.values()).filter((g) => g.gemLevel > 0),
    });

    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const wss = new WebSocketServer({ server, path: '/ws' });
    wss.on('connection', (ws, req) => {
      activeSockets.add(ws);
      ws.on('close', () => activeSockets.delete(ws));
      const url = new URL(req.url || '/ws', 'http://127.0.0.1');
      if (url.searchParams.get('lane')) return;

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        const type = msg.type;
        const data = msg.payload || {};

        if (type === 'LOGIN') {
          // 省略 success 字段（默认 true）
          ws.send(JSON.stringify({
            type: 'LOGIN_RESPONSE',
            data: { username: 'multi_user', sessionToken: 'tok_m', status: 'HAS_ROLE' },
          }));
          return;
        }
        if (type === 'ENTER_GAME' || type === 'ROLE_SYNC') {
          ws.send(JSON.stringify({
            type: type === 'ENTER_GAME' ? 'ENTER_GAME_RESPONSE' : 'ROLE_SYNC_RESPONSE',
            data: buildSnap(),
          }));
          return;
        }
        if (type === 'GET_DISPLAY_DATA') {
          // 先混入一条无关 scope=warehouse 的在途响应，测试 requestId/scope 过滤
          ws.send(JSON.stringify({
            type: 'GET_DISPLAY_DATA_RESPONSE',
            requestId: 'unrelated-warehouse-req',
            data: { scope: 'warehouse', requestId: 'unrelated-warehouse-req', warehouse: { items: [], equips: [] } },
          }));
          if (data.scope === 'shop' && data.category2 === '珍宝') {
            shopQueryCount += 1;
            ws.send(JSON.stringify({
              type: 'GET_DISPLAY_DATA_RESPONSE',
              requestId: msg.requestId || data.requestId,
              data: { scope: 'shop', requestId: msg.requestId || data.requestId, shopItems: [], page: 0, total: 0 },
            }));
            return;
          }
          if (data.scope === 'shop-index') {
            ws.send(JSON.stringify({
              type: 'GET_DISPLAY_DATA_RESPONSE',
              requestId: msg.requestId || data.requestId,
              data: {
                scope: 'shop-index',
                requestId: msg.requestId || data.requestId,
                categories: [{ category1: '元宝商城', category2: '宝石斋' }],
              },
            }));
            return;
          }
          if (data.scope === 'shop' && data.category2 === '宝石斋') {
            shopQueryCount += 1;
            ws.send(JSON.stringify({
              type: 'GET_DISPLAY_DATA_RESPONSE',
              requestId: msg.requestId || data.requestId,
              data: {
                scope: 'shop',
                requestId: msg.requestId || data.requestId,
                shopItems: [{ id: 8011, itemId: LOW_SYNTH_CHARM_ID, name: '低级宝石合成符', price: 180, currencyType: 2 }],
                page: 0,
                total: 1,
              },
            }));
            return;
          }
        }
        if (type === 'SHOP_BUY') {
          roleYuanbao -= 180;
          bag.push({
            id: 600 + gemSynthCalls,
            itemId: LOW_SYNTH_CHARM_ID,
            count: 1,
            isBound: 0,
            itemTmpl: GEM_TEMPLATES.get(LOW_SYNTH_CHARM_ID),
          });
          // 省略 success 且携带空 shopItems:[]
          ws.send(JSON.stringify({
            type: 'SHOP_BUY_RESPONSE',
            data: { roleInfo: buildSnap() },
          }));
          return;
        }
        if (type === 'GEM_SYNTH') {
          gemSynthCalls += 1;
          if (gemSynthCalls <= 2) {
            bag[0].count -= 2;
            const charmIdx = bag.findIndex((b) => b.itemId === LOW_SYNTH_CHARM_ID);
            if (charmIdx >= 0) bag.splice(charmIdx, 1);
            // 省略 success（tlbb-v2 默认 true）
            ws.send(JSON.stringify({
              type: 'GEM_SYNTH_RESPONSE',
              message: '宝石合成成功！',
              data: { roleInfo: buildSnap() },
            }));
          } else {
            // 第 3 次模拟非白名单前置拒绝（未扣材料、无 roleInfo）
            ws.send(JSON.stringify({
              type: 'GEM_SYNTH_RESPONSE',
              success: false,
              message: '角色存档已更新，请重新登录后重试',
            }));
          }
        }
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const dataDir = path.join(tempRoot, 'e2e-v2-edge');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 30,
      },
    });

    try {
      const created = manager.createAccount({
        label: 'v2边界测试号',
        roleTag: 'main',
        serverUrl: baseUrl,
        authType: 'password',
        username: 'multi_user',
        password: 'pwd',
      });
      const session = manager.requireSession(created.id);
      session.connect();
      await waitFor(() => session.connectionState === 'online' && session.characterStore.role != null, 4000, '上线');

      const res = await manager.executeGemSynth(created.id, {
        enabledFamilies: ['红晶石'],
        targetMaxLevel: 6,
        level3Strategy: 'optimal_2',
        autoBuyCharm: true,
        avoidMixBound: true,
      });

      // 身处洛阳(4)无需切图；前 2 次省略 success 均记为成功，第 2/3 次买符未重复请求商店（shopQueryCount === 2：珍宝 1 次 + 宝石斋 1 次）
      assert.equal(res.switchedTown, false);
      assert.equal(shopQueryCount, 2);
      // 第 3 次非白名单拒绝立即中止（gemSynthCalls === 3 而非 200），且不污染 failCount 与历史统计
      assert.equal(gemSynthCalls, 3);
      assert.equal(res.totalAttempts, 2);
      assert.equal(res.successCount, 2);
      assert.equal(res.failCount, 0);
      assert.equal(res.preview.history.overall.totalAttempts, 2);
      assert.equal(res.preview.history.overall.totalFails, 0);
      assert.ok(res.stopReason.includes('角色存档已更新'));
    } finally {
      manager.shutdown();
      for (const s of activeSockets) {
        try {
          s.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => wss.close(() => server.close(() => resolve())));
    }
  });
});
