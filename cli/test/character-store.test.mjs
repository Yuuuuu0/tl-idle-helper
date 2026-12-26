import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CharacterStore, ShopStore, computeFinalAttributes } from '../src/character-store.mjs';

describe('character-store.mjs 精确属性公式与仓库行为', () => {
  it('精确复刻等级模板、强化、刻铭、11200001会心上限、鉴定、宝石、燕侯血玉3件套、套装与被动技能叠加顺序', () => {
    const shopStore = new ShopStore();
    const store = new CharacterStore(shopStore);

    // 3 件满 3 级血玉的燕侯装备（触发 1.1 倍攻击乘区）
    const yanhou1 = {
      id: 1,
      tmplId: 10401002,
      isEquipped: 1,
      enhanceLevel: 4, // +45%
      inscribed: true, // +10% => 合计 1.55x
      isAppraisal: true,
      appraisalStats: JSON.stringify({ extScore: 2000, intScore: 1500 }), // +20% extAtk, +15% intAtk of base
      extraStats: JSON.stringify({
        hp: 100,
        extAtk: 50,
        iceAtk: 40,
        precision: 20,
        critRate: 10,
      }),
      bloodJade: { hp: 3, extAtk: 3, iceAtk: 3, precision: 3, critRate: 3 }, // 每条 *1.3
      gemSlots: JSON.stringify([3001, 3002, -1]),
      equipTmpl: {
        id: 10401002,
        name: '燕侯剑',
        slotType: 1,
        reqLevel: 60,
        baseStats: JSON.stringify({ ext_atk: 200, int_atk: 100 }),
      },
    };
    const yanhou2 = {
      id: 2,
      tmplId: 10403002,
      isEquipped: 1,
      enhanceLevel: 1, // +10%
      inscribed: false,
      isAppraisal: false,
      extraStats: JSON.stringify({
        hp: 80,
        mp: 50,
        extDef: 30,
        intDef: 30,
        avoidance: 10,
      }),
      bloodJade: { hp: 3, mp: 3, extDef: 3, intDef: 3, avoidance: 3 },
      gemSlots: '[]',
      equipTmpl: {
        id: 10403002,
        name: '燕侯甲',
        slotType: 2,
        reqLevel: 60,
        baseStats: JSON.stringify({ hp: 500, ext_def: 100 }),
      },
    };
    const yanhou3 = {
      id: 3,
      tmplId: 10404002,
      isEquipped: 1,
      enhanceLevel: 0,
      inscribed: false,
      isAppraisal: false,
      extraStats: JSON.stringify({
        hp: 60,
        mp: 40,
        fireAtk: 20,
        poisonAtk: 10,
        holyAtk: 10,
      }),
      bloodJade: { hp: 3, mp: 3, fireAtk: 3, poisonAtk: 3, holyAtk: 3 },
      gemSlots: '[]',
      equipTmpl: {
        id: 10404002,
        name: '燕侯戒',
        slotType: 5,
        reqLevel: 60,
        baseStats: JSON.stringify({ hp: 200 }),
      },
    };
    // 特殊模板 11200001：基础 critRate 经强化后受 15 上限约束，且 reqLevel=40 (<50) 鉴定不生效
    const specialHidden = {
      id: 4,
      tmplId: 11200001,
      isEquipped: 1,
      enhanceLevel: 9, // +195% => 10 * 2.95 = 30，被上限截断为 15
      inscribed: false,
      isAppraisal: true,
      appraisalStats: JSON.stringify({ extScore: 5000, intScore: 5000 }),
      extraStats: '{}',
      gemSlots: '[]',
      equipTmpl: {
        id: 11200001,
        name: '飞蝗石',
        slotType: 12,
        reqLevel: 40,
        baseStats: JSON.stringify({ crit_rate: 10, ext_atk: 100 }),
      },
    };

    const payload = {
      viewVersion: 5,
      role: {
        id: 1001,
        nickname: '慕容测试',
        level: 60,
        sect: 9,
        mapId: 4,
        money: 50000,
        yuanbao: 200,
        combatPower: 12345,
        settings: JSON.stringify({
          hp: { enabled: true, threshold: 60, priority: [1, 0, 0, 0, 0, 0] },
          doubleExp: { buffExpireTime: Date.now() + 600000, lastClaim: '2026-12-03' },
        }),
      },
      levelTmpls: [
        {
          level: 60,
          upgradeExp: 100000,
          hp: 1000,
          mp: 500,
          extAtk: 100,
          intAtk: 80,
          extDef: 50,
          intDef: 50,
          critRate: 5,
          critDef: 5,
          avoidance: 10,
          precision: 20,
          iceAtk: 10,
          fireAtk: 0,
          poisonAtk: 0,
          holyAtk: 0,
          iceDef: 0,
          fireDef: 0,
          poisonDef: 0,
          holyDef: 0,
          iceIgnoreDef: 0,
          fireIgnoreDef: 0,
          poisonIgnoreDef: 0,
          holyIgnoreDef: 0,
        },
      ],
      gemInfo: [
        { id: 3001, subType: 3, value: 30 }, // ext_atk +30
        { id: 3002, gemAttributes: { 11: 25, 1: 120 } }, // ice_atk +25, hp +120
      ],
      equipments: [yanhou1, yanhou2, yanhou3, specialHidden],
      allEquipTemplates: [
        yanhou1.equipTmpl,
        yanhou2.equipTmpl,
        yanhou3.equipTmpl,
        specialHidden.equipTmpl,
      ],
      equipSets: [
        {
          id: 901,
          name: '燕侯战套',
          equipTmplIds: [10401002, 10403002, 10404002],
          bonusTiers: [
            { pieces: 2, effects: { ext_atk: 50, hp: 300 } },
            { pieces: 3, effects: { int_atk: 40, all_atk: 20 } },
          ],
        },
      ],
      skills: [
        {
          id: 701,
          currentLevel: 1,
          skillDetail: {
            unlockLevel: 30,
            type: 3,
            effectConfig: JSON.stringify([
              { type: 'PASSIVE_STAT', attr: 'EXT_ATK', calc: 'MULTIPLY', base: 0.1 },
              { type: 'PASSIVE_STAT', attr: 'HP', calc: 'PLUS', base: 200 },
              { type: 'PASSIVE_STAT', attr: 'HP', calc: 'MULTIPLY', base: 0.1 },
            ]),
          },
        },
      ],
      shopItems: [{ id: 1, name: '金创药', price: 100 }],
      maps: [{ id: 4, name: '洛阳', mapType: 1, npcs: '[]' }],
    };

    store.setCharacterData(payload);

    // 逐项手算核对（与 tl2_shared.js Cc() 顺序逐行一致）：
    // 1) extAtk:
    //    level 100
    //    + yanhou1 base: round(200 * 1.55) = 310
    //    + yanhou1 extra: round(50 * 1.3) = 65
    //    + yanhou1 gem(3001): +30
    //    + yanhou1 appraisal(reqLevel 60 >= 50): round(200 * 2000 / 10000) = 40
    //    + specialHidden base: round(100 * 2.95) = 295 (reqLevel 40 < 50，鉴定不加)
    //    小计 = 100 + 310 + 65 + 30 + 40 + 295 = 840
    //    + 套装 extAtk (+50，在血玉3件套和被动技能之前) => 890
    //    * 血玉3件套 1.1x => round(890 * 1.1) = 979
    //    * 被动技能 MULTIPLY +10% => ceil(979 * 1.1) = ceil(1076.9) = 1077
    const attrs = store.finalAttributes;
    assert.equal(attrs.extAtk, 1077);

    // 2) intAtk:
    //    level 80
    //    + yanhou1 base: round(100 * 1.55) = 155
    //    + yanhou1 appraisal: round(100 * 1500 / 10000) = 15
    //    + 套装 intAtk (+40) => 290
    //    * 血玉3件套 1.1x => round(290 * 1.1) = 319
    assert.equal(attrs.intAtk, 319);

    // 3) iceAtk:
    //    level 10 + yanhou1 extra round(40 * 1.3)=52 + gem 25 = 87
    //    * 血玉3件套 1.1x => round(87 * 1.1) = 96
    //    + 套装 all_atk (+20，除 extAtk/intAtk 外在血玉与被动之后叠加) => 116
    assert.equal(attrs.iceAtk, 116);

    // 4) hp:
    //    level 1000
    //    + yanhou1 extra round(100*1.3)=130 + gem 120
    //    + yanhou2 base round(500*1.1)=550 + extra round(80*1.3)=104
    //    + yanhou3 base 200 + extra round(60*1.3)=78
    //    小计 = 1000 + 130 + 120 + 550 + 104 + 200 + 78 = 2182
    //    + 被动 PLUS 200 => 2382
    //    * 被动 MULTIPLY 1.1 => ceil(2382 * 1.1) = ceil(2620.2) = 2621
    //    + 套装 hp (+300，在被动技能之后叠加!) => 2921
    assert.equal(attrs.hp, 2921);

    // 5) critRate:
    //    level 5 + yanhou1 extra round(10*1.3)=13 + specialHidden capped at 15 => 33
    assert.equal(attrs.critRate, 33);

    // 验证辅助计算函数直接调用结果一致
    const direct = computeFinalAttributes(
      60,
      store.levelTmpls,
      store.equipments,
      store.gemInfos,
      store.skills,
      store.equipSets,
      store.allEquipTemplates,
    );
    assert.deepEqual(direct, attrs);

    // 验证其他 Store 状态
    assert.equal(shopStore.items.length, 1);
    assert.equal(store.combatPower, 12345);
    assert.equal(store.autoPotionSettings.hp.threshold, 60);
    assert.equal(store.doubleExpStatus.isActive, true);
    // 地图 4 自动注入演武校尉，且自动补全 20060/20061 演武场
    assert.ok(store.maps.find((m) => m.id === 4).npcs.some((n) => n.id === 'npc_yanwu'));
    assert.ok(store.maps.some((m) => m.id === 20060));
    assert.ok(store.maps.some((m) => m.id === 20061));
  });

  it('applySale 精确校对 viewVersion / baseVersion、移除装备并更新背包数量与铜币', () => {
    const store = new CharacterStore();
    store.setCharacterData({
      viewVersion: 10,
      role: { id: 888, nickname: '小号', level: 30, money: 1000, moneyCopper: 1000 },
      equipments: [
        { id: 101, tmplId: 1, isEquipped: true, equipTmpl: { id: 1, slotType: 1 } },
        { id: 102, tmplId: 2, isEquipped: false, equipTmpl: { id: 2, slotType: 2 } },
        { id: 103, tmplId: 3, isEquipped: false, equipTmpl: { id: 3, slotType: 3 } },
      ],
      bagItems: [
        { id: 501, itemId: 10, count: 5, itemTmpl: { id: 10, type: 2 } },
        { id: 502, itemId: 11, count: 1, itemTmpl: { id: 11, type: 2 } },
      ],
    });

    // baseVersion 不匹配返回 false
    assert.equal(
      store.applySale({
        roleId: '888',
        baseVersion: 9,
        viewVersion: 11,
        removedEquipment: ['102'],
        bagCounts: {},
        moneyCopper: 1500,
      }),
      false,
    );
    assert.equal(store.equipments.length, 3);

    // 正常增量出售
    assert.equal(
      store.applySale({
        roleId: '888',
        baseVersion: 10,
        viewVersion: 11,
        removedEquipment: ['102'],
        bagCounts: { 501: 3, 502: 0 },
        moneyCopper: 2500,
      }),
      true,
    );
    assert.equal(store.viewVersion, 11);
    assert.equal(store.role.money, 2500);
    assert.deepEqual(
      store.equipments.map((e) => e.id),
      [101, 103],
    );
    assert.deepEqual(
      store.bagItems.map((i) => ({ id: i.id, count: i.count })),
      [{ id: 501, count: 3 }],
    );

    // 幂等重复包（viewVersion <= current）返回 true 且不破坏状态
    assert.equal(
      store.applySale({
        roleId: '888',
        baseVersion: 10,
        viewVersion: 11,
        removedEquipment: ['103'],
        bagCounts: {},
        moneyCopper: 9999,
      }),
      true,
    );
    assert.equal(store.role.money, 2500);
    assert.equal(store.equipments.length, 2);

    // 非本角色返回 false
    assert.equal(
      store.applySale({
        roleId: '999',
        baseVersion: 11,
        viewVersion: 12,
        removedEquipment: [],
        bagCounts: {},
        moneyCopper: 3000,
      }),
      false,
    );
  });

  it('setArtifactSkillConfigs、updateCombatPower 与 autoPotionSettings 读写正常', () => {
    const store = new CharacterStore();
    store.setCharacterData({
      role: { id: 7, nickname: '测试', level: 50, money: 0, settings: '{}' },
      equipments: [],
      bagItems: [],
    });

    store.setArtifactSkillConfigs([
      { weaponId: 1001, name: '神兵技能A' },
      { weaponId: 1002, name: '神兵技能B' },
    ]);
    assert.equal(store.artifactSkillConfigs.size, 2);
    assert.equal(store.artifactSkillConfigs.get(1001).name, '神兵技能A');

    store.updateCombatPower(66888);
    assert.equal(store.combatPower, 66888);

    store.autoPotionSettings = {
      hp: { enabled: true, threshold: 75, priority: [1, 2, 0, 0, 0, 0] },
      mp: { enabled: true, threshold: 40, priority: [3, 0, 0, 0, 0, 0] },
    };
    assert.equal(store.autoPotionSettings.hp.threshold, 75);
    assert.equal(store.autoPotionSettings.mp.threshold, 40);
  });

  it('兼容新版 tlbb-v2 协议：applyRewardDelta、applyWarehouseDelta、exactId 出售与重铸/秦武/灵装属性', () => {
    const store = new CharacterStore();
    store.setCharacterData({
      viewVersion: 20,
      role: { id: 320, nickname: '芷理', level: 60, currentExp: 1000, money: 5000, moneyCopper: 5000 },
      levelTmpls: [{ level: 60, hp: 1000, extAtk: 100 }],
      bagItems: [
        { id: 1, exactId: '90071992547409931', itemId: 4051, count: 2, itemTmpl: { id: 4051, name: '蓝晶石(3级)', type: 3 } },
      ],
      equipments: [
        {
          id: 10,
          exactId: '90071992547409999',
          tmplId: 661001,
          isEquipped: true,
          enhanceLevel: 2,
          inscribed: true,
          reforge: { key: 'iceAtk', value: 45 },
          qinwu: { affixes: [{ key: 'extAtk', value: 80 }] },
          spirit: { lines: [{ key: 'hp', value: 300 }] },
          equipTmpl: { id: 661001, slotType: 2, reqLevel: 60, baseStats: { hp: 500 } },
        },
        {
          id: 11,
          exactId: '90071992547410005',
          tmplId: 20001,
          isEquipped: false,
          equipTmpl: { id: 20001, slotType: 3, reqLevel: 30, baseStats: {} },
        },
      ],
      warehouse: { items: [], equips: [] },
    });

    // 1. 验证重铸(+10%基础+词条) + 强化2(+20%) + 刻铭(+10%) + 秦武词条 + 灵装词条：
    //    base hp = round(500 * (1 + 0.2 + 0.1 + 0.1)) = 700; total hp = 1000 + 700 + 300 = 2000
    const attrs = store.finalAttributes;
    assert.equal(attrs.hp, 2000);
    assert.equal(attrs.extAtk, 180);
    assert.equal(attrs.iceAtk, 45);

    // 2. 验证 applyWarehouseDelta 存入全部堆叠（bag: null, warehouse: 新增条目）
    assert.equal(
      store.applyWarehouseDelta({
        roleId: '320',
        baseVersion: 20,
        viewVersion: 21,
        items: {
          bagId: '90071992547409931',
          bag: null,
          warehouseId: '88001',
          warehouse: {
            id: 88001,
            exactId: '88001',
            itemId: 4051,
            count: 2,
            itemTmpl: { id: 4051, name: '蓝晶石(3级)', type: 3 },
          },
        },
      }),
      'applied',
    );
    assert.equal(store.viewVersion, 21);
    assert.equal(store.bagItems.length, 0);
    assert.equal(store.warehouseItems.length, 1);
    assert.equal(store.warehouseItems[0].count, 2);

    // baseVersion 失步或缺失时返回 resync，跨角色返回 ignore
    assert.equal(
      store.applyWarehouseDelta({
        roleId: '320',
        baseVersion: 19,
        viewVersion: 22,
        items: { bagId: '1', bag: null, warehouseId: '88001', warehouse: null },
      }),
      'resync',
    );
    assert.equal(
      store.applyWarehouseDelta({
        roleId: '999',
        baseVersion: 21,
        viewVersion: 22,
        items: { bagId: '1', bag: null, warehouseId: '88001', warehouse: null },
      }),
      'ignore',
    );

    // 3. 验证 applyRewardDelta 增量更新经验、铜币、新增掉落背包物品与装备
    assert.equal(
      store.applyRewardDelta({
        roleId: 320,
        baseVersion: 21,
        viewVersion: 22,
        currentExp: 1850,
        moneyCopper: '6200',
        bagItems: [
          { id: 2, exactId: '90071992547410088', itemId: 5007, count: 3, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
        ],
      }),
      'applied',
    );
    assert.equal(store.viewVersion, 22);
    assert.equal(store.role.currentExp, 1850);
    assert.equal(store.role.money, 6200);
    assert.equal(store.bagItems.length, 1);
    assert.equal(store.bagItems[0].itemId, 5007);

    // baseVersion 不一致返回 resync，且在 ROLE_SYNC 到达前的后续纯经验 rewardDelta 不会越过失步版本推进 viewVersion
    assert.equal(
      store.applyRewardDelta({
        roleId: 320,
        baseVersion: 20,
        viewVersion: 24,
        currentExp: 2000,
        moneyCopper: '7000',
      }),
      'resync',
    );
    assert.equal(store.viewVersion, 22);
    assert.equal(
      store.applyRewardDelta({
        roleId: 320,
        viewVersion: 25,
        currentExp: 2100,
      }),
      'resync',
    );
    assert.equal(store.viewVersion, 22, '失步期间纯经验奖励不得提前抬高 viewVersion 吞掉在途 ROLE_SYNC');

    // ROLE_SYNC（字符串 role.id + 局部快照）抵达后恢复同步，且不误清空静态表/现有背包装备
    store.setCharacterData({
      viewVersion: 25,
      role: { id: '320', nickname: '芷理', level: 60, currentExp: 2100, money: 7000, moneyCopper: 7000 },
    });
    assert.equal(store.viewVersion, 25);
    assert.equal(store.rewardSyncPending, false);
    assert.equal(store.levelTmpls.size, 1, '字符串与数字同值 role.id 不得误判切号清空静态表');
    assert.equal(store.bagItems.length, 1, '局部 roleInfo 快照未携带 bagItems 时应保留既有背包');
    assert.equal(store.equipments.length, 2, '局部 roleInfo 快照未携带 equipments 时应保留既有装备');

    // 4. 验证相邻 64 位雪花 ID（同 IEEE-754 Number 90071992547409920）在 applySale / applyWarehouseDelta 中零碰撞误删
    store.setCharacterData({
      viewVersion: 26,
      role: { id: 320, nickname: '芷理', level: 60, money: 7000, moneyCopper: 7000 },
      equipments: [
        {
          id: 90071992547409920,
          exactId: '90071992547409921',
          tmplId: 661002,
          isEquipped: true,
          reforge: { key: '', value: null },
          affixData: { qinwu: { affixes: [{ key: 'extAtk', value: 55 }] } },
          equipTmpl: { id: 661002, slotType: 2, reqLevel: 60, baseStats: { hp: 500 } },
        },
        {
          id: 90071992547409920,
          exactId: '90071992547409920',
          tmplId: 20001,
          isEquipped: false,
          equipTmpl: { id: 20001, slotType: 3, reqLevel: 30, baseStats: {} },
        },
      ],
    });
    // 空 reforge { key: '', value: null } 不应误加 +10% 基础属性（1000 + 500 = 1500），且 affixData.qinwu 正常生效（100 + 55 = 155）
    assert.equal(store.finalAttributes.hp, 1500);
    assert.equal(store.finalAttributes.extAtk, 155);

    assert.equal(
      store.applySale({
        roleId: '320',
        baseVersion: 26,
        viewVersion: 27,
        removedEquipment: ['90071992547409920'],
        bagCounts: {},
        moneyCopper: 7500,
      }),
      true,
    );
    assert.equal(store.equipments.length, 1);
    assert.equal(store.equipments[0].exactId, '90071992547409921');
    assert.equal(store.role.money, 7500);
  });
});
