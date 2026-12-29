import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AccountManager } from '../src/account-manager.mjs';
import { CharacterStore, ShopStore } from '../src/character-store.mjs';
import {
  ItemCatalog,
  extractBundleUrlsFromHtml,
  extractEquipmentsFromFrontendBundle,
  extractItemsFromFrontendBundle,
  extractSubChunkUrlsFromBundle,
} from '../src/item-catalog.mjs';
import {
  DEFAULT_SCRIPT_PATH,
  TRADE_MAX_RULES,
  createHeadlessRuntime,
  enhanceUserscriptTradeSource,
} from '../src/runtime-loader.mjs';
import { ScriptUpdater } from '../src/script-updater.mjs';
import { ControlServer } from '../src/server.mjs';
import { FileLocalStorage, FileLogStore, MemoryStorage } from '../src/storage.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-cli-test-catalog-'));

before(async () => {
  await new ScriptUpdater({ scriptPath: DEFAULT_SCRIPT_PATH }).ensureScriptReady();
});

after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('ItemCatalog 游戏物品清单采集、去重升级与持久化', () => {
  it('内置基准库覆盖全量 465 种宝石、棉布秘银、珍兽技能书与门派残页，且严格过滤装备模板', () => {
    const catalogPath = path.join(tempRoot, 'catalog-seed.json');
    const catalog = new ItemCatalog({ filePath: catalogPath });
    const snap = catalog.getSnapshot();

    assert.ok(snap.totalCount >= 515, `预期内置物品不少于 515 项，实际 ${snap.totalCount}`);
    const gemCat = snap.categories.find((c) => c.key === 'gem');
    assert.equal(gemCat.count, 465);

    // 验证代表性物品与新增五维宝石存在
    const byName = new Map(snap.items.map((i) => [i.name, i]));
    assert.equal(byName.get('棉布碎片')?.id, 5007);
    assert.equal(byName.get('秘银碎片')?.id, 5016);
    assert.equal(byName.get('猫眼石(1级)')?.id, 4000);
    assert.equal(byName.get('黄宝石(1级)')?.id, 98051011);
    assert.equal(byName.get('红宝石(3级)')?.id, 98051033);
    assert.equal(byName.get('绿宝石(9级)')?.id, 98051095);
    assert.ok(byName.has('珍兽技能书·猛击'));
    assert.ok(byName.has('少林技能秘籍残页'));

    // 尝试注入装备模板（type=1 或含 slotType），应被自动拒绝
    const addedEquip = catalog.ingestItems([
      { id: 10001, name: '清风扇', type: 1, slotType: 1 },
      { id: 98011, name: '重楼戒', type: 3 },
    ]);
    assert.equal(addedEquip, 0);

    // 验证五维洗髓丹（id=98051000, type=2）不会被误归入宝石分类，而保持消耗道具分类
    catalog.ingestItems([{ id: 98051000, name: '洗髓丹', type: 2, reqLevel: 30 }]);
    const xisui = catalog.getSnapshot().items.find((i) => i.id === 98051000);
    assert.equal(xisui?.category, 'consumable');
  });

  it('无 ID 种子条目在收到服务端协议包后原地升级为真实 itemId 且持久化恢复正常', () => {
    const catalogPath = path.join(tempRoot, 'catalog-upgrade.json');
    const catalog = new ItemCatalog({ filePath: catalogPath });
    const beforeTotal = catalog.getSnapshot().totalCount;

    // 1. 收到珍兽技能书协议包：无 ID 的「珍兽技能书·猛击」应升级为 id=6101，总条目数不重复膨胀
    catalog.ingestFromPacket({
      type: 'PET_RESPONSE',
      success: true,
      data: {
        state: {
          books: [{ itemId: 6101, skill: '猛击' }],
        },
      },
    });

    // 2. 收到商会列表协议包：升级「少林技能秘籍残页」为 id=7201，并新增全新活动道具「玄天寒玉」id=88001
    catalog.ingestFromPacket({
      type: 'MARKET_RESPONSE',
      success: true,
      data: {
        action: 'list',
        items: [
          {
            id: 1,
            assets: [
              {
                kind: 'BAG',
                bag: { id: 901, itemId: 7201, count: 2 },
                display: {
                  itemName: '少林技能秘籍残页',
                  itemTmpl: { id: 7201, name: '少林技能秘籍残页', type: 3, reqLevel: 20 },
                },
              },
            ],
          },
          {
            id: 2,
            assets: [
              {
                kind: 'BAG',
                bag: { id: 902, itemId: 88001, count: 1 },
                display: {
                  itemName: '玄天寒玉',
                  itemTmpl: { id: 88001, name: '玄天寒玉', type: 3, reqLevel: 60, descTpl: '极寒锻造奇物' },
                },
              },
            ],
          },
        ],
      },
    });
    catalog.flushSync();

    const afterSnap = catalog.getSnapshot();
    assert.equal(afterSnap.totalCount, beforeTotal + 1, '升级两条既有种子不增加总数，仅新增 1 条新物品');

    const fierceBook = afterSnap.items.find((i) => i.name === '珍兽技能书·猛击');
    assert.equal(fierceBook?.id, 6101);
    assert.equal(fierceBook?.key, 'id:6101');

    const shaolinFrag = afterSnap.items.find((i) => i.name === '少林技能秘籍残页');
    assert.equal(shaolinFrag?.id, 7201);

    // 重新从磁盘实例化验证恢复一致
    const reloaded = new ItemCatalog({ filePath: catalogPath });
    const reloadedSnap = reloaded.getSnapshot();
    assert.equal(reloadedSnap.items.find((i) => i.name === '玄天寒玉')?.id, 88001);
    assert.equal(reloadedSnap.items.find((i) => i.name === '珍兽技能书·猛击')?.id, 6101);
  });

  it('syncFromGameFrontend 可从前端首页与 JS bundle 提取新增内嵌物品模板', async () => {
    const fakeHtml = '<!doctype html><script type="module" src="/assets/index-Test9999.js"></script>';
    const fakeBundle = `
      const gems = [{"id":51001001,"name":"猫眼石(10级)","type":3,"gemLevel":10,"gemType":"希望宝石","descTpl":"内攻攻击+5000"}];
      const equip = [{"id":10001,"name":"铁剑","type":1,"slotType":1}];
      const charm = {id:30999999,name:"神级合成符",icon:"/a.png"};
    `;
    const parsedDirect = extractItemsFromFrontendBundle(fakeBundle);
    assert.equal(parsedDirect.length, 2);

    const mockFetch = async (url) => {
      if (String(url).endsWith('/assets/index-Test9999.js')) {
        return { ok: true, status: 200, text: async () => fakeBundle };
      }
      return { ok: true, status: 200, text: async () => fakeHtml };
    };

    const catalog = new ItemCatalog({
      filePath: path.join(tempRoot, 'catalog-fe.json'),
      fetchImpl: mockFetch,
    });
    const res = await catalog.syncFromGameFrontend('https://tl2.jayczee.top:11212');
    assert.equal(res.fetched, true);
    assert.equal(res.updatedCount, 2);
    assert.equal(catalog.getSnapshot().items.find((i) => i.id === 51001001)?.name, '猫眼石(10级)');
    assert.equal(catalog.getSnapshot().items.find((i) => i.id === 30999999)?.name, '神级合成符');
  });

  it('syncFromGameFrontend 兼容 CDN 绝对脚本地址、同源回退与变量常量道具 ID 解析', async () => {
    const cdnHtml =
      '<!doctype html><script type="module" crossorigin src="https://tlbb-cdn.jayczee.cn/assets/index-CdnHash1.js" onerror="const fallback=document.createElement(\'script\');fallback.type=\'module\';fallback.src=\'/assets/index-CdnHash1.js\';this.replaceWith(fallback)"></script>';
    const urls = extractBundleUrlsFromHtml(cdnHtml, 'https://tl2.jayczee.top:11212');
    assert.deepEqual(urls, [
      'https://tlbb-cdn.jayczee.cn/assets/index-CdnHash1.js',
      'https://tl2.jayczee.top:11212/assets/index-CdnHash1.js',
    ]);

    const bundleWithConstId = `
      const a=1,Eu=20319999,Dup=1001,Dup=1002;
      const pearl={id:Eu,name:"测试秦皇珠",icon:"/appearance/v1/icons/pearl.png"};
      const dupObj={id:Dup,name:"冲突变量不应解析"};
      const hair={id:0,name:"初始发型",slot:0};
    `;
    const direct = extractItemsFromFrontendBundle(bundleWithConstId);
    assert.deepEqual(direct, [{ id: 20319999, name: '测试秦皇珠', source: 'frontend' }]);

    const requestedUrls = [];
    const fallbackFetch = async (url) => {
      const target = String(url);
      requestedUrls.push(target);
      if (target === 'https://tl2.jayczee.top:11212/') {
        return { ok: true, status: 200, text: async () => cdnHtml };
      }
      if (target === 'https://tlbb-cdn.jayczee.cn/assets/index-CdnHash1.js') {
        return { ok: false, status: 503, text: async () => '' };
      }
      if (target === 'https://tl2.jayczee.top:11212/assets/index-CdnHash1.js') {
        return { ok: true, status: 200, text: async () => bundleWithConstId };
      }
      return { ok: false, status: 404, text: async () => '' };
    };

    const catalog = new ItemCatalog({
      filePath: path.join(tempRoot, 'catalog-cdn-fallback.json'),
      fetchImpl: fallbackFetch,
    });
    const res = await catalog.syncFromGameFrontend('https://tl2.jayczee.top:11212');
    assert.equal(res.fetched, true);
    assert.equal(res.extractedCount, 1);
    assert.equal(res.updatedCount, 1);
    assert.deepEqual(requestedUrls, [
      'https://tl2.jayczee.top:11212/',
      'https://tlbb-cdn.jayczee.cn/assets/index-CdnHash1.js',
      'https://tl2.jayczee.top:11212/assets/index-CdnHash1.js',
    ]);
    assert.equal(catalog.getSnapshot().items.find((i) => i.id === 20319999)?.name, '测试秦皇珠');
    assert.equal(catalog.getSnapshot().items.find((i) => i.id === 20310004)?.name, '秦皇珠');
    assert.equal(catalog.getSnapshot().items.find((i) => i.id === 20310004)?.category, 'material');
  });

  it('全服图鉴同步采集 allEquipTemplates、equipSets、QINWU_RESPONSE 与前端重楼卡片并支持磁盘持久化，且不污染可交易上架清单', () => {
    const catalogPath = path.join(tempRoot, 'catalog-compendium.json');
    const catalog = new ItemCatalog({ filePath: catalogPath });
    const baseBagCount = catalog.getSnapshot().totalCount;

    // 1. 前端 bundle 兜底提取重楼装备预览卡片
    const bundleEquips = extractEquipmentsFromFrontendBundle(
      'const list=[{id:98011,name:"重楼戒",icon:"ring",stats:"外攻+500 · 内攻+500",skill:"命中5%概率回血0.5%。"}];',
    );
    assert.equal(bundleEquips.length, 1);
    assert.equal(bundleEquips[0].id, 98011);
    assert.equal(bundleEquips[0].slotType, 7);
    catalog.ingestEquipments(bundleEquips);

    // 2. 模拟在线角色仓库包含秦武套装与重楼官方模板
    const shopStore = new ShopStore();
    const charStore = new CharacterStore(shopStore);
    charStore.setCharacterData({
      role: { id: 1, nickname: '图鉴号', level: 65 },
      allEquipTemplates: [
        {
          id: 661001,
          name: '秦武·焚天',
          slotType: 1,
          reqLevel: 62,
          qualityBase: 4,
          baseStats: '{"extAtk":867,"intAtk":867}',
          bindOnDrop: 1,
          bindOnEquip: 1,
          suitType: 6610,
          descTpl: '秦武套装',
        },
        {
          id: 661002,
          name: '秦武·碎月',
          slotType: 1,
          reqLevel: 62,
          qualityBase: 4,
          baseStats: '{"extAtk":867,"intAtk":867}',
          bindOnDrop: 1,
          bindOnEquip: 1,
          suitType: 6610,
          descTpl: '秦武套装',
        },
        {
          id: 98011,
          name: '重楼戒',
          slotType: 7,
          reqLevel: 56,
          qualityBase: 5,
          baseStats: '{"ext_atk":500,"int_atk":500,"crit_rate":11}',
          bindOnDrop: 1,
          bindOnEquip: 1,
          suitType: 0,
          descTpl: '重楼套装。何悦处兑换，获得即绑定。',
        },
      ],
      equipSets: [
        {
          id: 6610,
          name: '秦武',
          equipTmplIds: [661001, 661002],
          memberGroups: [[661001, 661002]],
          bonusTiers: [
            { pieces: 2, effects: { hp: 3000 } },
            {
              pieces: 5,
              effects: { all_atk: 22 },
              skill: { id: 6610, name: '秦武', finalDamagePercent: 5 },
            },
          ],
        },
      ],
    });
    catalog.ingestFromCharacterStore(charStore);

    // 3. 模拟收到 QINWU_RESPONSE 补充「秦武·灭」
    catalog.ingestFromPacket({
      type: 'QINWU_RESPONSE',
      success: true,
      data: {
        panel: {
          catalog: [
            {
              tmplId: 661004,
              equipTmpl: {
                id: 661004,
                name: '秦武·灭',
                slotType: 11,
                reqLevel: 62,
                qualityBase: 4,
                baseStats: '{"extDef":189,"intDef":189}',
                bindOnDrop: 1,
                bindOnEquip: 1,
                suitType: 6610,
                descTpl: '秦武套装',
              },
            },
          ],
        },
      },
    });
    catalog.flushSync();

    const snap = catalog.getSnapshot();
    assert.equal(snap.totalCount, baseBagCount, '装备模板绝不混入可交易上架清单 items');
    assert.equal(snap.equipmentCount, 4);
    assert.equal(snap.equipSetCount, 1);
    assert.equal(snap.compendiumCount, snap.totalCount + 4);

    const suiYue = snap.equipments.find((e) => e.id === 661002);
    assert.equal(suiYue?.name, '秦武·碎月');
    assert.equal(suiYue?.bindOnDrop, true);
    assert.equal(suiYue?.baseStats?.extAtk, 867);

    const chonglou = snap.equipments.find((e) => e.id === 98011);
    assert.equal(chonglou?.skill, '命中5%概率回血0.5%。');
    assert.equal(chonglou?.baseStats?.ext_atk, 500);

    // 重新实例化验证 v2 磁盘持久化完整恢复
    const reloaded = new ItemCatalog({ filePath: catalogPath });
    const reloadedSnap = reloaded.getSnapshot();
    assert.equal(reloadedSnap.equipmentCount, 4);
    assert.equal(reloadedSnap.equipSetCount, 1);
    assert.equal(reloadedSnap.equipments.find((e) => e.id === 661004)?.name, '秦武·灭');
    assert.equal(reloadedSnap.equipSets[0]?.bonusTiers?.[1]?.skill?.finalDamagePercent, 5);
  });
});

describe('商会上架规则扩容（200 条）与无背包盲选/按名称匹配执行验证', () => {
  it('支持保存超过 10 条混合 ID/精确名称/大类的上架规则，并在打到物品后自动取仓、上架且防存仓回流', () => {
    const storageDir = path.join(tempRoot, 'vm-trade-test');
    fs.mkdirSync(storageDir, { recursive: true });
    const shopStore = new ShopStore();
    const characterStore = new CharacterStore(shopStore);

    const runtime = createHeadlessRuntime({
      localStorage: new FileLocalStorage(path.join(storageDir, 'ls.json')),
      sessionStorage: new MemoryStorage(),
      logStore: new FileLogStore(path.join(storageDir, 'logs.json')),
      characterStore,
      shopStore,
      getBattleState: () => ({ stage: 'idle', monsterSlots: [] }),
      setBattle: () => {},
      scriptPath: DEFAULT_SCRIPT_PATH,
    });

    try {
      const { TLPolicy } = runtime;
      assert.equal(TLPolicy.TRADE_MAX_RULES, TRADE_MAX_RULES);
      assert.equal(TRADE_MAX_RULES, 200);

      // 构造 35 条上架规则（远超旧版 10 条限制），混合数字 ID、纯物品名称与兜底大类
      const rawSellRules = [];
      for (let i = 1; i <= 32; i += 1) {
        rawSellRules.push({
          on: true,
          item: `自定义稀世材料_${i}`,
          priceMode: 'unit',
          unitPrice: 1000 * i,
          currency: 1,
          count: 5,
          maxMode: true,
          minCount: 1,
          keep: 0,
        });
      }
      // 第 33 条：按精确名称匹配「少林技能秘籍残页」（配置时背包完全为空）
      rawSellRules.push({
        on: true,
        item: '少林技能秘籍残页',
        priceMode: 'unit',
        unitPrice: 18,
        currency: 2,
        count: 10,
        maxMode: true,
        minCount: 1,
        keep: 1,
      });
      // 第 34 条：具体「1级棉布」(id: 5008) 公开卖高价，排在棉布大类前面
      rawSellRules.push({
        on: true,
        item: 5008,
        priceMode: 'unit',
        unitPrice: 60000,
        currency: 1,
        count: 10,
        maxMode: true,
        minCount: 1,
        keep: 0,
      });
      // 第 35 条：其余棉布（大类）指定给大号转移
      rawSellRules.push({
        on: true,
        item: 'cotton',
        priceMode: 'lot',
        price: 100,
        currency: 1,
        count: 50,
        maxMode: true,
        minCount: 1,
        keep: 0,
        targetName: '接收大号',
      });

      const prefs = TLPolicy.config({
        warehouse: { enabled: true, items: true },
        trade: {
          enabled: true,
          fromWarehouse: true,
          scanSeconds: 60,
          sell: rawSellRules,
        },
      });

      assert.equal(prefs.trade.sell.length, 35, '全部 35 条上架规则均应完整保留，不被截断为 10 条');
      assert.equal(prefs.trade.sell[32].item, '少林技能秘籍残页');
      assert.equal(prefs.trade.sell[32].on, true);

      // 模拟角色后续在仓库与背包中获得了「少林技能秘籍残页」、「1级棉布」与「棉布碎片」
      const mockState = {
        role: { id: 101, nickname: '打宝小号', level: 55, mapId: 4, money: 500000, yuanbao: 100 },
        maps: [{ id: 4, name: '洛阳', mapType: 1 }],
        bagItems: [
          {
            id: 9001,
            itemId: 7201,
            count: 4,
            isBound: 0,
            itemTmpl: { id: 7201, name: '少林技能秘籍残页', type: 3 },
          },
          {
            id: 9002,
            itemId: 5008,
            count: 3,
            isBound: 0,
            itemTmpl: { id: 5008, name: '1级棉布', type: 3 },
          },
          {
            id: 9003,
            itemId: 5007,
            count: 12,
            isBound: 0,
            itemTmpl: { id: 5007, name: '棉布碎片', type: 3 },
          },
        ],
        warehouseItems: [
          {
            id: 9501,
            itemId: 7201,
            count: 1, // 仓库也有同种物品，用于验证自动存仓不会把待上架的少林残页存回仓库
            isBound: 1,
            itemTmpl: { id: 7201, name: '少林技能秘籍残页', type: 3 },
          },
          {
            id: 9502,
            itemId: 66001,
            count: 5,
            isBound: 0,
            itemTmpl: { id: 66001, name: '自定义稀世材料_1', type: 3 },
          },
        ],
        trade: {
          mine: { at: Date.now(), listings: [], claims: [], records: [] },
          inventory: {
            at: Date.now(),
            assets: [
              {
                kind: 'BAG',
                bag: { id: 9001, itemId: 7201, count: 4, isBound: 0 },
                display: {
                  itemName: '少林技能秘籍残页',
                  itemTmpl: { id: 7201, name: '少林技能秘籍残页', type: 3 },
                },
              },
              {
                kind: 'BAG',
                bag: { id: 9002, itemId: 5008, count: 3, isBound: 0 },
                display: {
                  itemName: '1级棉布',
                  itemTmpl: { id: 5008, name: '1级棉布', type: 3 },
                },
              },
              {
                kind: 'BAG',
                bag: { id: 9003, itemId: 5007, count: 12, isBound: 0 },
                display: {
                  itemName: '棉布碎片',
                  itemTmpl: { id: 5007, name: '棉布碎片', type: 3 },
                },
              },
            ],
          },
        },
      };

      const sellPlans = TLPolicy.tradeSells(mockState, prefs.trade);
      assert.equal(sellPlans.length, 3, '应生成 3 单上架计划，且 1级棉布 不会与 cotton 大类重复生成两单');

      // 1. 按精确名称配置的「少林技能秘籍残页」：背包 4 个（仓库那 1 个为绑定不计入未绑库存），保留 1 个 -> 上架 3 个，单价 18 元宝 -> 54 元宝
      const fragPlan = sellPlans.find((p) => p.payload.assets[0].id === '9001');
      assert.ok(fragPlan, '按名称配置的少林技能秘籍残页应命中上架');
      assert.equal(fragPlan.payload.assets[0].count, 3);
      assert.equal(fragPlan.payload.price, 54);
      assert.equal(fragPlan.payload.currency, 2);

      // 2. 「1级棉布」命中排前面的具体规则（公开出售 3×60000=180000 铜），而非排后面的大类转移
      const clothPlan = sellPlans.find((p) => p.payload.assets[0].id === '9002');
      assert.ok(clothPlan);
      assert.equal(clothPlan.payload.price, 180000);
      assert.equal(clothPlan.payload.targetId, null);
      assert.equal(clothPlan.payload.targetNickname, undefined);

      // 3. 「棉布碎片」走兜底的 cotton 大类规则（指定给「接收大号」）
      const scrapPlan = sellPlans.find((p) => p.payload.assets[0].id === '9003');
      assert.ok(scrapPlan);
      assert.equal(scrapPlan.payload.price, 100);
      assert.equal(scrapPlan.payload.targetNickname, '接收大号');

      // 4. 全量 plans 验证：仓库里的未绑定「自定义稀世材料_1」应按名称触发自动取仓准备上架，且背包里的待售物不会被存回仓库
      const allPlans = TLPolicy.plans(mockState, prefs, TLPolicy.freshLedger(Date.now()), Date.now());
      const withdrawAction = allPlans.find((a) => a.type === 'WAREHOUSE_WITHDRAW');
      assert.ok(withdrawAction, '按名称配置的仓库物品应自动生成 WAREHOUSE_WITHDRAW 取出计划');
      assert.equal(withdrawAction.payload.warehouseItemId, 9502);
      assert.equal(withdrawAction.payload.count, 5);

      const depositAction = allPlans.find((a) => a.type === 'WAREHOUSE_DEPOSIT');
      assert.equal(depositAction, undefined, '命中按名称上架规则的物品不应被自动存回仓库');
    } finally {
      runtime.dispose();
    }
  });

  it('REST API GET /api/item-catalog、POST /api/item-catalog/sync 与超 10 条配置保存端到端正常', async () => {
    const apiDir = path.join(tempRoot, 'api-catalog-test');
    fs.mkdirSync(apiDir, { recursive: true });

    const accountManager = new AccountManager({
      dataDir: apiDir,
      scriptPath: DEFAULT_SCRIPT_PATH,
      catalogFetch: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          '<script type="module" src="/assets/index-Mock1.js"></script>{"id":59999,"name":"测试同步奇珍","type":2,"descTpl":"接口测试"}',
      }),
    });
    const server = new ControlServer({ accountManager, scriptPath: DEFAULT_SCRIPT_PATH });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      // 1. GET /api/item-catalog（含图鉴扩展字段）
      const getRes = await fetch(`${url}/api/item-catalog`);
      assert.equal(getRes.status, 200);
      const getBody = await getRes.json();
      assert.ok(getBody.totalCount >= 470);
      assert.ok(Array.isArray(getBody.equipments));
      assert.ok(Array.isArray(getBody.equipSets));
      assert.equal(getBody.compendiumCount, getBody.totalCount + getBody.equipmentCount);

      // 2. POST /api/item-catalog/sync
      const syncRes = await fetch(`${url}/api/item-catalog/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(syncRes.status, 200);
      const syncBody = await syncRes.json();
      assert.equal(syncBody.ok, true);
      assert.ok(syncBody.items.some((i) => i.name === '测试同步奇珍' && i.id === 59999));

      // 3. 创建账号并保存 25 条自定义上架列表
      const createRes = await fetch(`${url}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '商会列表测试号',
          authType: 'password',
          username: 'catalog_tester',
          password: 'pw',
          autoConnect: false,
        }),
      });
      const { account } = await createRes.json();

      const customSell = Array.from({ length: 25 }, (_, idx) => ({
        on: true,
        item: idx === 0 ? 5007 : `测试上架物品_${idx}`,
        priceMode: 'unit',
        unitPrice: 5000 + idx,
        currency: 1,
        count: 10,
      }));

      const cfgRes = await fetch(`${url}/api/accounts/${account.id}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: {
            trade: {
              enabled: true,
              fromWarehouse: true,
              sell: customSell,
            },
          },
        }),
      });
      assert.equal(cfgRes.status, 200);
      const cfgBody = await cfgRes.json();
      assert.equal(cfgBody.prefs.trade.sell.length, 25);
      assert.equal(cfgBody.prefs.trade.sell[0].item, 5007);
      assert.equal(cfgBody.prefs.trade.sell[24].item, '测试上架物品_24');
    } finally {
      await server.close();
      accountManager.shutdown();
    }
  });

  it('ItemCatalog.sync 自动挑选在线会话时避开忙碌或有在途请求的大号，且匹配 ERROR 回包不阻塞', async () => {
    const catalog = new ItemCatalog({
      filePath: path.join(tempRoot, 'catalog-pick-idle.json'),
      protocolQueryTimeoutMs: 2000,
    });
    const makeSession = (id, label, roleTag, extra = {}) => {
      const client = new EventEmitter();
      client.isConnected = true;
      const sent = [];
      client.send = (type, payload) => {
        sent.push({ type, payload });
        setImmediate(() => {
          if (type === 'MARKET_COMMAND' && payload.category === 'other') {
            client.emit('packet', {
              type: 'ERROR',
              requestId: payload.requestId,
              message: '分类暂时限流',
            });
            return;
          }
          client.emit('packet', {
            type: `${type.replace(/_COMMAND$/, '')}_RESPONSE`,
            success: true,
            requestId: payload.requestId,
            data: { requestId: payload.requestId, items: [] },
          });
        });
        return true;
      };
      return {
        config: { id, label, roleTag, serverUrl: 'https://tl2.jayczee.top:11212' },
        connectionState: 'online',
        characterStore: new CharacterStore(new ShopStore()),
        bridge: { waiter: null, queryWaiters: new Map(), cache: { potions: [{ id: 3001, name: '首乌丹', type: 2 }] } },
        controller: { busy: false },
        gameClient: client,
        sent,
        ...extra,
      };
    };

    const busyMain = makeSession('main1', '大号', 'main', {
      bridge: {
        waiter: { type: 'SHOP_SELL' },
        queryWaiters: new Map([['q1', {}]]),
        cache: { potions: [{ id: 3001, name: '首乌丹', type: 2 }] },
      },
    });
    const idleAlt = makeSession('alt1', '空闲小号', 'alt');

    const t0 = Date.now();
    const syncRes = await catalog.sync({
      sessions: [busyMain, idleAlt],
      skipFrontend: true,
    });
    assert.ok(Date.now() - t0 < 500, '遇到 ERROR 回包应立即结束单条查询而不等待 2000ms 超时');
    assert.equal(syncRes.summary.onlineAccountLabel, '空闲小号');
    assert.equal(busyMain.sent.length, 0, '不应向有在途请求的大号连接叠发商会扫描查询');
    assert.ok(idleAlt.sent.some((s) => s.type === 'MARKET_COMMAND'));
  });

  it('syncFromGameFrontend 适配新版 tlbb-v2 一/二级 Vite 分包提取，排除 Icon_/SW，且兼容上游 2.4.x 语法', async () => {
    const mainBundle =
      'const sw=new URL("/static-cache-sw.js",location.origin);const __vite__mapDeps=["assets/art-C3N0LyKd.js","assets/Icon_GoldenLock-fzn80gAD.js","assets/model-viewer-BCOxnbDB.js","assets/service-window-B_0NPMwc.js","assets/utility-sources-CLQfCJAs.js"];';
    const subUrls = extractSubChunkUrlsFromBundle(
      mainBundle,
      'https://tl2.jayczee.top:11212/assets/index-Djr7_eTw.js',
    );
    assert.deepEqual(subUrls, [
      'https://tl2.jayczee.top:11212/assets/utility-sources-CLQfCJAs.js',
      'https://tl2.jayczee.top:11212/assets/service-window-B_0NPMwc.js',
    ]);

    const mockFetch = async (targetUrl) => {
      const u = String(targetUrl);
      if (u.endsWith('/')) {
        return {
          ok: true,
          status: 200,
          text: async () => '<script type="module" src="/assets/index-Djr7_eTw.js"></script>',
        };
      }
      if (u.endsWith('/assets/index-Djr7_eTw.js')) {
        return { ok: true, status: 200, text: async () => mainBundle };
      }
      if (u.endsWith('/assets/utility-sources-CLQfCJAs.js')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            'const e={items:[{id:20307999,name:"新版流彩发型图",price:398}]};export{e as h};',
        };
      }
      if (u.endsWith('/assets/service-window-B_0NPMwc.js')) {
        return {
          ok: true,
          status: 200,
          text: async () => 'import("./workshop-panel-Deo10lLv.js");',
        };
      }
      if (u.endsWith('/assets/workshop-panel-Deo10lLv.js')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            'const Eu=20319998,it={id:Eu,name:"新版秦皇秘珠",desc:"测试二级分包常量道具"};',
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    };

    const catalog = new ItemCatalog({ fetchImpl: mockFetch });
    const res = await catalog.syncFromGameFrontend('https://tl2.jayczee.top:11212');
    assert.equal(res.fetched, true);
    assert.equal(res.extractedCount, 2);
    const snapItems = catalog.getSnapshot().items;
    assert.ok(snapItems.some((i) => i.id === 20307999 && i.name === '新版流彩发型图'));
    assert.ok(snapItems.some((i) => i.id === 20319998 && i.name === '新版秦皇秘珠'));

    const upstream24Sample =
      "const tradeSellMatches = (rule, entry) => !isExtractionCharm(entry.id) && (typeof rule.item === 'number'\n      ? rule.item === entry.id : rule.item === tradeCategory(entry.template));";
    const enhanced = enhanceUserscriptTradeSource(upstream24Sample);
    assert.ok(
      enhanced.includes('!isExtractionCharm(entry.id) && (') &&
        enhanced.includes('Boolean(rule.item) && tradeNameMatches(rule.item, entry));'),
    );
  });
});
