import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import { fetchItemCatalog, syncItemCatalog } from '../src/services/api.js';
import {
  buildCatalogLookup,
  computeAccountTradableStock,
  formatCustomSellTextLines,
  isSameSellTarget,
  parseCustomSellTextLines,
  parseSellItemInput,
  resolveSellItemDisplayName,
} from '../src/utils/trade-helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_SRC_DIR = path.resolve(__dirname, '../src');

test('buildCatalogLookup、parseSellItemInput 与 isSameSellTarget 精确互转 ID、名称与大类', () => {
  const lookup = buildCatalogLookup([
    { id: 5007, name: '棉布碎片', category: 'material' },
    { id: 4004, name: '红晶石(1级)', category: 'gem' },
    { id: null, name: '珍兽技能书·猛击', category: 'pet' },
  ]);

  // 已知唯一 ID 的物品名自动归一为标准数字 ID（兼容原版配置）
  assert.equal(parseSellItemInput('棉布碎片', lookup), 5007);
  assert.equal(parseSellItemInput('5007', lookup), 5007);
  assert.equal(resolveSellItemDisplayName(5007, null, lookup), '棉布碎片');
  assert.equal(isSameSellTarget(5007, '棉布碎片', lookup), true);

  // 大类识别
  assert.equal(parseSellItemInput('宝石（大类）', lookup), 'gem');
  assert.equal(parseSellItemInput('gem', lookup), 'gem');
  assert.equal(resolveSellItemDisplayName('gem', null, lookup), '宝石（大类）');

  // 暂无 ID 的目录物品或纯自定义物品名原样保留精确名称
  assert.equal(parseSellItemInput('珍兽技能书·猛击', lookup), '珍兽技能书·猛击');
  assert.equal(parseSellItemInput('未收录神秘新材料', lookup), '未收录神秘新材料');
});

test('computeAccountTradableStock 仅统计非绑定库存并支持按开关合并仓库', () => {
  const state = {
    bagItems: [
      { id: 1, itemId: 5007, count: 6, isBound: 0, itemTmpl: { id: 5007, name: '棉布碎片' } },
      { id: 2, itemId: 5007, count: 9, isBound: 1, itemTmpl: { id: 5007, name: '棉布碎片' } },
    ],
    warehouseItems: [
      { id: 3, itemId: 5007, count: 14, isBound: 0, itemTmpl: { id: 5007, name: '棉布碎片' } },
    ],
  };

  const bagOnly = computeAccountTradableStock(state, false);
  assert.equal(bagOnly.byId.get(5007).totalCount, 6);

  const withWarehouse = computeAccountTradableStock(state, true);
  assert.equal(withWarehouse.byId.get(5007).totalCount, 20);
  assert.equal(withWarehouse.byName.get('棉布碎片').totalCount, 20);
});

test('parseCustomSellTextLines 支持纯名称、金/铜换算、元宝、自留数与错误行定位', () => {
  const lookup = buildCatalogLookup([
    { id: 5007, name: '棉布碎片' },
    { id: 4072, name: '红晶石(3级)' },
  ]);

  const rawText = [
    '# 注释行自动忽略',
    '棉布碎片 5金 10 2',
    '红晶石(3级) 25 元宝 1',
    '少林技能秘籍残页',
    '珍兽技能书·痛击, 120元宝, 1, 0',
  ].join('\n');

  const { rules, errors } = parseCustomSellTextLines(
    rawText,
    {
      priceMode: 'unit',
      unitPrice: 88000,
      currency: 1,
      count: 5,
      maxMode: true,
      minCount: 1,
      keep: 0,
    },
    lookup,
  );

  assert.equal(errors.length, 0);
  assert.equal(rules.length, 4);

  // 1. 棉布碎片 -> id 5007, 5金 = 50000 铜, 数量 10, 保留 2
  assert.equal(rules[0].item, 5007);
  assert.equal(rules[0].unitPrice, 50000);
  assert.equal(rules[0].currency, 1);
  assert.equal(rules[0].count, 10);
  assert.equal(rules[0].keep, 2);

  // 2. 红晶石(3级) -> id 4072, 25 元宝
  assert.equal(rules[1].item, 4072);
  assert.equal(rules[1].unitPrice, 25);
  assert.equal(rules[1].currency, 2);
  assert.equal(rules[1].count, 1);

  // 3. 少林技能秘籍残页 -> 使用默认参数
  assert.equal(rules[2].item, '少林技能秘籍残页');
  assert.equal(rules[2].unitPrice, 88000);
  assert.equal(rules[2].count, 5);

  // 4. 紧凑元宝后缀
  assert.equal(rules[3].item, '珍兽技能书·痛击');
  assert.equal(rules[3].unitPrice, 120);
  assert.equal(rules[3].currency, 2);

  // 导出再解析往返一致
  const exported = formatCustomSellTextLines(rules, null, lookup);
  assert.match(exported, /棉布碎片 50000 铜 10 2/);
  assert.match(exported, /红晶石\(3级\) 25 元宝 1/);

  // 非法价格报错定位行号
  const bad = parseCustomSellTextLines('棉布碎片 abc', {}, lookup);
  assert.equal(bad.errors.length, 1);
  assert.equal(bad.errors[0].line, 1);
});

test('fetchItemCatalog 与 syncItemCatalog REST 请求契约正确', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, items: [], totalCount: 0 }),
    };
  };

  try {
    await fetchItemCatalog();
    await syncItemCatalog({ accountId: 'acc_1' });
    assert.equal(calls[0].url, '/api/item-catalog');
    assert.equal(calls[1].url, '/api/item-catalog/sync');
    assert.equal(calls[1].options.method, 'POST');
    assert.deepEqual(JSON.parse(calls[1].options.body), { accountId: 'acc_1' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('TradeCatalogModal.vue 与 TlPanelStage.vue SFC 编译无误且零 Emoji', () => {
  const sfcFiles = [
    'components/TradeCatalogModal.vue',
    'components/TlPanelStage.vue',
    'App.vue',
  ];

  for (const rel of sfcFiles) {
    const filePath = path.resolve(WEB_SRC_DIR, rel);
    const source = fs.readFileSync(filePath, 'utf8');
    const { descriptor, errors } = parse(source, { filename: filePath });
    assert.equal(errors.length, 0, `${rel} SFC 解析不应报错`);

    const tpl = compileTemplate({
      source: descriptor.template.content,
      filename: filePath,
      id: `test-${rel}`,
    });
    assert.equal(tpl.errors.length, 0, `${rel} 模板编译不应报错`);

    const script = compileScript(descriptor, { id: `test-${rel}` });
    assert.ok(script.content.length > 0);
  }

  const emojiCheckFiles = [
    'utils/trade-helpers.js',
    'bridge/trade-panel-patch.js',
    'bridge/panel-embed.css.js',
    'services/api.js',
    'composables/useMatrixStore.js',
    'components/TradeCatalogModal.vue',
    'components/TlPanelStage.vue',
    'App.vue',
  ];
  const emojiRegex = /\p{Extended_Pictographic}/u;
  for (const rel of emojiCheckFiles) {
    const content = fs.readFileSync(path.resolve(WEB_SRC_DIR, rel), 'utf8');
    const hit = content.match(emojiRegex);
    assert.equal(hit, null, `${rel} 不得包含任何 Emoji 字符：${hit?.[0]}`);
  }
});
