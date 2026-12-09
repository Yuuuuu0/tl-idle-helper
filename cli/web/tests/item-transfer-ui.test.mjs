/**
 * 小号未绑定物品一键归集前端契约、纯函数工具、SFC 编译与防快照重置单元测试。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import { effectScope, nextTick, reactive, ref } from 'vue';
import { fetchTransferItemsPreview, transferMatrixItems } from '../src/services/api.js';
import {
  buildAggregatedTransferItems,
  buildCategoryCounts,
  buildSubKindCounts,
  buildTierFilterCounts,
  buildTransferItemsSubmission,
  filterSelectedAccountGroups,
  getInventorySlotSeverity,
  matchesItemFilter,
  pickDefaultMainAccountId,
  pickHighValueItemUids,
  pickInitialSourceAccountIds,
  pickRecommendedItemUids,
  reconcileSelectionOnRefresh,
  resolveItemTierMeta,
  resolveResultItemBadge,
  setSourceAccountsSelection,
  sortReceiverAccounts,
  summarizeTransferItemsResult,
  toggleSourceAccountSelection,
  buildTransferToast,
} from '../src/utils/item-transfer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = path.resolve(__dirname, '../src');
const EMOJI_RE = /\p{Extended_Pictographic}/u;

/**
 * 构造符合后端预览接口契约的模拟预览响应。
 * @param {object} [overrides] 局部覆写字段
 * @returns {object} 模拟预览数据
 */
function createMockPreview(overrides = {}) {
  return {
    ok: true,
    mainAccountId: 'acc_main',
    mainAccount: {
      accountId: 'acc_main',
      label: '主号',
      roleTag: 'main',
      serverUrl: 'https://tl2.jayczee.top:11212',
      onlineReady: true,
      takeoverActive: false,
      busy: false,
      role: {
        id: 1001,
        nickname: '乔峰',
        level: 80,
        sect: 3,
        money: 500000,
        yuanbao: 1200,
      },
      inventoryUsage: {
        equipUsed: 12,
        equipCap: 72,
        propUsed: 66,
        propCap: 72,
        matUsed: 72,
        matCap: 72,
      },
    },
    otherServerCount: 1,
    categories: [
      { key: 'material', label: '打造材料', slotCount: 2, unitCount: 45 },
      { key: 'gem', label: '宝石', slotCount: 1, unitCount: 4 },
      { key: 'consumable', label: '消耗道具', slotCount: 1, unitCount: 50 },
      { key: 'equip', label: '未绑装备', slotCount: 1, unitCount: 1 },
    ],
    sourceAccounts: [
      {
        accountId: 'acc_alt_1',
        label: '小号1',
        username: 'alt1',
        roleTag: 'alt',
        serverUrl: 'https://tl2.jayczee.top:11212',
        connectionState: 'online',
        onlineReady: true,
        eligible: true,
        defaultSelected: true,
        disabledReason: '',
        roleName: '虚竹',
        roleLevel: 65,
        roleSect: 1,
        tradableSlotCount: 3,
        tradableUnitCount: 89,
        lockedSlotCount: 1,
        boundFilteredCount: 9,
        items: [
          {
            uid: 'acc_alt_1:BAG:9001',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '9001',
            itemId: 30010,
            name: '棉布碎片',
            category: 'material',
            categoryLabel: '打造材料',
            count: 35,
            reqLevel: 1,
            gemLevel: 0,
            quality: 0,
            enhanceLevel: 0,
            starLevel: 0,
            subtitle: '打造材料',
            tradable: true,
            defaultChecked: true,
            disabledReason: '',
          },
          {
            uid: 'acc_alt_1:BAG:9002',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '9002',
            itemId: 40015,
            name: '红晶石(5级)',
            category: 'gem',
            categoryLabel: '宝石',
            count: 4,
            reqLevel: 1,
            gemLevel: 5,
            quality: 0,
            enhanceLevel: 0,
            starLevel: 0,
            subtitle: '5级宝石',
            tradable: true,
            defaultChecked: true,
            disabledReason: '',
          },
          {
            uid: 'acc_alt_1:BAG:9003',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '9003',
            itemId: 10002,
            name: '大还丹',
            category: 'consumable',
            categoryLabel: '消耗道具',
            count: 50,
            reqLevel: 1,
            gemLevel: 0,
            quality: 0,
            enhanceLevel: 0,
            starLevel: 0,
            subtitle: '挂机回血药品',
            tradable: true,
            defaultChecked: false,
            disabledReason: '',
          },
          {
            uid: 'acc_alt_1:EQUIP:7001',
            accountId: 'acc_alt_1',
            kind: 'EQUIP',
            id: '7001',
            itemId: 88010,
            name: '霜影剑',
            category: 'equip',
            categoryLabel: '未绑装备',
            count: 1,
            reqLevel: 50,
            gemLevel: 0,
            quality: 4,
            enhanceLevel: 3,
            starLevel: 5,
            subtitle: '50级 · 5星 · 强化+3',
            tradable: false,
            defaultChecked: false,
            disabledReason: '装备已加锁',
          },
        ],
      },
      {
        accountId: 'acc_alt_2',
        label: '小号2',
        username: 'alt2',
        roleTag: 'alt',
        serverUrl: 'https://tl2.jayczee.top:11212',
        connectionState: 'online',
        onlineReady: true,
        eligible: true,
        defaultSelected: false,
        disabledReason: '',
        roleName: '段誉',
        roleLevel: 70,
        roleSect: 7,
        tradableSlotCount: 2,
        tradableUnitCount: 11,
        lockedSlotCount: 0,
        boundFilteredCount: 0,
        items: [
          {
            uid: 'acc_alt_2:BAG:9101',
            accountId: 'acc_alt_2',
            kind: 'BAG',
            id: '9101',
            itemId: 30011,
            name: '秘银碎片',
            category: 'material',
            categoryLabel: '打造材料',
            count: 10,
            reqLevel: 1,
            gemLevel: 0,
            quality: 0,
            enhanceLevel: 0,
            starLevel: 0,
            subtitle: '打造材料',
            tradable: true,
            defaultChecked: true,
            disabledReason: '',
          },
          {
            uid: 'acc_alt_2:EQUIP:7202',
            accountId: 'acc_alt_2',
            kind: 'EQUIP',
            id: '7202',
            itemId: 88022,
            name: '燕侯玉佩',
            category: 'equip',
            categoryLabel: '未绑装备',
            count: 1,
            reqLevel: 60,
            gemLevel: 0,
            quality: 4,
            enhanceLevel: 2,
            starLevel: 6,
            subtitle: '60级 · 6星 · 强化+2',
            tradable: true,
            defaultChecked: true,
            disabledReason: '',
          },
        ],
      },
      {
        accountId: 'acc_alt_off',
        label: '离线小号',
        username: 'alt_off',
        roleTag: 'alt',
        serverUrl: 'https://tl2.jayczee.top:11212',
        connectionState: 'disconnected',
        onlineReady: false,
        eligible: false,
        defaultSelected: false,
        disabledReason: '未在线',
        roleName: '阿朱',
        roleLevel: 60,
        roleSect: 5,
        tradableSlotCount: 0,
        tradableUnitCount: 0,
        lockedSlotCount: 0,
        boundFilteredCount: 0,
        items: [],
      },
    ],
    ...overrides,
  };
}

test('fetchTransferItemsPreview 与 transferMatrixItems 请求路径、Query 编码与载荷严格对齐契约', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({
      url,
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : null,
    });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ ok: true });
      },
    };
  };

  try {
    await fetchTransferItemsPreview();
    await fetchTransferItemsPreview('   ');
    await fetchTransferItemsPreview('acc/main?1');
    const submitPayload = {
      mainAccountId: 'acc_main',
      items: [
        {
          accountId: 'acc_alt_1',
          kind: 'BAG',
          id: '9001',
          itemId: 30010,
          count: 35,
          name: '棉布碎片',
        },
      ],
    };
    await transferMatrixItems(submitPayload);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(calls.length, 4);
  assert.equal(calls[0].url, '/api/accounts/transfer-items/preview');
  assert.equal(calls[0].method, 'GET');

  assert.equal(calls[1].url, '/api/accounts/transfer-items/preview');
  assert.equal(calls[1].method, 'GET');

  assert.equal(calls[2].url, '/api/accounts/transfer-items/preview?mainAccountId=acc%2Fmain%3F1');
  assert.equal(calls[2].method, 'GET');

  assert.equal(calls[3].url, '/api/accounts/transfer-items');
  assert.equal(calls[3].method, 'POST');
  assert.equal(calls[3].headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[3].body, {
    mainAccountId: 'acc_main',
    items: [
      {
        accountId: 'acc_alt_1',
        kind: 'BAG',
        id: '9001',
        itemId: 30010,
        count: 35,
        name: '棉布碎片',
      },
    ],
  });
});

test('item-transfer.js 纯函数完整覆盖默认选品、分类检索、账号切换、刷新保留与载荷汇总', () => {
  const accounts = [
    { id: 'acc_alt_on', roleTag: 'alt', connectionState: 'online', role: { id: 2 } },
    { id: 'acc_main_off', roleTag: 'main', connectionState: 'disconnected', role: null },
    { id: 'acc_main_on', roleTag: 'main', connectionState: 'online', role: { id: 1 } },
  ];

  // 大号在线优先排序与默认主号挑选
  assert.deepEqual(
    sortReceiverAccounts(accounts).map((a) => a.id),
    ['acc_main_on', 'acc_main_off', 'acc_alt_on'],
  );
  assert.equal(pickDefaultMainAccountId(accounts), 'acc_main_on');

  const preview = createMockPreview();
  const sources = preview.sourceAccounts;

  // 默认来源账号仅选中 eligible && defaultSelected === true
  const initialSourceIds = pickInitialSourceAccountIds(sources);
  assert.deepEqual(initialSourceIds, ['acc_alt_1']);

  // 推荐勾选自动排除消耗品（defaultChecked: false）与已加锁装备（tradable: false）
  const recommendedUids = pickRecommendedItemUids(sources, initialSourceIds);
  assert.deepEqual(recommendedUids, ['acc_alt_1:BAG:9001', 'acc_alt_1:BAG:9002']);

  // 动态分类计数仅统计当前已选来源账号下的可交易格数
  const counts = buildCategoryCounts(sources, initialSourceIds);
  const byCat = Object.fromEntries(counts.map((c) => [c.key, c]));
  assert.equal(byCat.all.slotCount, 3);
  assert.equal(byCat.material.slotCount, 1);
  assert.equal(byCat.gem.slotCount, 1);
  assert.equal(byCat.consumable.slotCount, 1);
  assert.equal(byCat.equip.slotCount, 0); // 霜影剑已加锁不可交易，不计入可选格数
  assert.equal(byCat.equip.totalSlotCount, 1);

  // 分类 + 关键字匹配（名称 / 副标题 / 物品 ID）
  assert.equal(matchesItemFilter(sources[0].items[1], 'gem', '5级'), true);
  assert.equal(matchesItemFilter(sources[0].items[1], 'material', '5级'), false);
  assert.equal(matchesItemFilter(sources[0].items[0], 'all', '30010'), true);

  // 按已选来源账号分组与半选状态计算
  const groups = filterSelectedAccountGroups({
    sourceAccounts: sources,
    selectedSourceIds: ['acc_alt_1'],
    selectedItemUids: ['acc_alt_1:BAG:9001'],
    category: 'all',
    keyword: '',
  });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].allVisibleChecked, false);
  assert.equal(groups[0].indeterminateVisible, true);
  assert.equal(groups[0].totalCheckedCount, 1);
  assert.equal(groups[0].totalTradableCount, 3);
  assert.equal(groups[0].boundFilteredCount, 9);

  // 勾选新增来源账号 acc_alt_2：保留 acc_alt_1 手动物品勾选，同时自动勾上 acc_alt_2 的推荐物品
  const afterToggleOn = toggleSourceAccountSelection({
    sourceAccounts: sources,
    selectedSourceIds: ['acc_alt_1'],
    selectedItemUids: ['acc_alt_1:BAG:9003'],
    accountId: 'acc_alt_2',
  });
  assert.deepEqual(afterToggleOn.sourceIds, ['acc_alt_1', 'acc_alt_2']);
  assert.deepEqual(afterToggleOn.itemUids, [
    'acc_alt_1:BAG:9003',
    'acc_alt_2:BAG:9101',
    'acc_alt_2:EQUIP:7202',
  ]);

  // 取消来源账号 acc_alt_1：同步剔除该账号下的已选物品
  const afterToggleOff = toggleSourceAccountSelection({
    sourceAccounts: sources,
    selectedSourceIds: afterToggleOn.sourceIds,
    selectedItemUids: afterToggleOn.itemUids,
    accountId: 'acc_alt_1',
  });
  assert.deepEqual(afterToggleOff.sourceIds, ['acc_alt_2']);
  assert.deepEqual(afterToggleOff.itemUids, ['acc_alt_2:BAG:9101', 'acc_alt_2:EQUIP:7202']);

  // 批量切换来源账号自动过滤不可用账号 acc_alt_off
  const bulkSet = setSourceAccountsSelection({
    sourceAccounts: sources,
    prevSourceIds: ['acc_alt_2'],
    prevItemUids: ['acc_alt_2:BAG:9101'],
    nextSourceIds: ['acc_alt_1', 'acc_alt_2', 'acc_alt_off'],
  });
  assert.deepEqual(bulkSet.sourceIds, ['acc_alt_1', 'acc_alt_2']);
  assert.deepEqual(bulkSet.itemUids, [
    'acc_alt_2:BAG:9101',
    'acc_alt_1:BAG:9001',
    'acc_alt_1:BAG:9002',
  ]);

  // 批量切换来源账号支持 autoSelectMode: 'highValue' 与 'none'
  const bulkHighValue = setSourceAccountsSelection({
    sourceAccounts: sources,
    prevSourceIds: ['acc_alt_2'],
    prevItemUids: ['acc_alt_2:BAG:9101'],
    nextSourceIds: ['acc_alt_1', 'acc_alt_2'],
    autoSelectMode: 'highValue',
  });
  assert.deepEqual(bulkHighValue.sourceIds, ['acc_alt_1', 'acc_alt_2']);
  assert.deepEqual(bulkHighValue.itemUids, [
    'acc_alt_2:BAG:9101', // 保留存量账号手动勾选
    'acc_alt_1:BAG:9002', // 新增 acc_alt_1 仅自动带入高价值红晶石(5级)，不带棉布碎片
  ]);

  const toggleHighValueOn = toggleSourceAccountSelection({
    sourceAccounts: sources,
    selectedSourceIds: ['acc_alt_2'],
    selectedItemUids: [],
    accountId: 'acc_alt_1',
    autoSelectMode: 'highValue',
  });
  assert.deepEqual(toggleHighValueOn.itemUids, ['acc_alt_1:BAG:9002']);

  const toggleNoneOn = toggleSourceAccountSelection({
    sourceAccounts: sources,
    selectedSourceIds: ['acc_alt_2'],
    selectedItemUids: [],
    accountId: 'acc_alt_1',
    autoSelectMode: 'none',
  });
  assert.deepEqual(toggleNoneOn.itemUids, []);

  // 手动刷新背包：保留依然存在的账号与可交易 uid，自动清理已消失或变不可交易的项
  const refreshedSources = [
    {
      ...sources[0],
      items: [
        sources[0].items[0], // 9001 保留
        { ...sources[0].items[1], tradable: false }, // 9002 变为不可交易 -> 剔除
      ],
    },
    { ...sources[1], eligible: false }, // acc_alt_2 变为不可用 -> 剔除账号与其物品
  ];
  const reconciled = reconcileSelectionOnRefresh(
    refreshedSources,
    ['acc_alt_1', 'acc_alt_2'],
    ['acc_alt_1:BAG:9001', 'acc_alt_1:BAG:9002', 'acc_alt_2:BAG:9101', 'acc_alt_1:BAG:gone'],
  );
  assert.deepEqual(reconciled.sourceIds, ['acc_alt_1']);
  assert.deepEqual(reconciled.itemUids, ['acc_alt_1:BAG:9001']);

  // 提交负载构造与 1 铜币/单汇总
  const submission = buildTransferItemsSubmission({
    mainAccountId: 'acc_main',
    sourceAccounts: sources,
    selectedSourceIds: ['acc_alt_1', 'acc_alt_2'],
    selectedItemUids: ['acc_alt_1:BAG:9001', 'acc_alt_2:EQUIP:7202', 'acc_alt_1:EQUIP:7001'],
  });
  assert.equal(submission.participatingAccountCount, 2);
  assert.equal(submission.selectedSlotCount, 2); // 已加锁 7001 被自动忽略
  assert.equal(submission.selectedUnitCount, 36);
  assert.equal(submission.estimatedCopperCost, 2);
  assert.deepEqual(submission.payload, {
    mainAccountId: 'acc_main',
    items: [
      {
        accountId: 'acc_alt_1',
        kind: 'BAG',
        id: '9001',
        itemId: 30010,
        count: 35,
        name: '棉布碎片',
      },
      {
        accountId: 'acc_alt_2',
        kind: 'EQUIP',
        id: '7202',
        itemId: 88022,
        count: 1,
        name: '燕侯玉佩',
      },
    ],
  });

  // 背包容量告警级别
  assert.equal(getInventorySlotSeverity(12, 72), 'ok');
  assert.equal(getInventorySlotSeverity(66, 72), 'warn');
  assert.equal(getInventorySlotSeverity(72, 72), 'full');

  // 执行结果徽标与汇总元数据
  assert.deepEqual(resolveResultItemBadge({ status: 'ok', claimStatus: 'claimed' }), {
    label: '已到账',
    color: 'success',
    rowTone: 'ok',
  });
  assert.deepEqual(resolveResultItemBadge({ status: 'ok', claimStatus: 'pending_claim' }), {
    label: '未到账',
    color: 'warning',
    rowTone: 'pending',
  });
  assert.deepEqual(resolveResultItemBadge({ status: 'ok' }).label, '未到账', '缺省 claimStatus 不得视为已到账');
  assert.deepEqual(resolveResultItemBadge({ status: 'ok', claimStatus: 'unverified' }).label, '未核验');
  assert.deepEqual(resolveResultItemBadge({ status: 'skipped' }), {
    label: '跳过',
    color: 'warning',
    rowTone: 'skipped',
  });
  assert.deepEqual(resolveResultItemBadge({ status: 'failed' }), {
    label: '失败',
    color: 'error',
    rowTone: 'failed',
  });

  const summary = summarizeTransferItemsResult({
    ok: true,
    mainAccountId: 'acc_main',
    totalRequestedSlots: 3,
    transferredSlots: 2,
    transferredUnits: 39,
    claimedSlots: 1,
    pendingClaimSlots: 1,
    skippedSlots: 1,
    failedSlots: 0,
    copperSpent: 2,
    claimWarning: '材料栏已满，1 格暂存商会待领取',
    accountResults: [],
  });
  assert.equal(summary.tone, 'warn');
  assert.equal(summary.hasClaimNotice, true);
  assert.equal(summary.copperSpent, 2);

  // 全部跳过/失败（0 格到账）必须是错误态，绝不提示成功
  const allSkipped = {
    totalRequestedSlots: 2,
    transferredSlots: 0,
    claimedSlots: 0,
    skippedSlots: 2,
    failedSlots: 0,
    accountResults: [{ items: [{ status: 'skipped', reason: '物品不存在或已被消耗' }] }],
  };
  assert.equal(summarizeTransferItemsResult(allSkipped).tone, 'err');
  const skippedToast = buildTransferToast(allSkipped);
  assert.equal(skippedToast.type, 'error');
  assert.ok(skippedToast.text.includes('物品不存在或已被消耗'));

  // 商会成交但背包未到账同样是错误态
  const tradedNotArrived = { totalRequestedSlots: 1, transferredSlots: 1, claimedSlots: 0, pendingClaimSlots: 1 };
  assert.equal(summarizeTransferItemsResult(tradedNotArrived).tone, 'err');
  assert.equal(buildTransferToast(tradedNotArrived).type, 'error');

  // 部分到账为警告，全部到账才为成功
  assert.equal(buildTransferToast(summary).type, 'warning');
  const allArrived = { totalRequestedSlots: 3, transferredSlots: 3, claimedSlots: 3 };
  assert.equal(summarizeTransferItemsResult(allArrived).tone, 'ok');
  assert.equal(buildTransferToast(allArrived).type, 'success');
});

test('ItemTransferModal / AccountSidebar / App SFC 编译无误且全量变更文件零 Emoji', () => {
  const sfcFiles = [
    'components/ItemTransferModal.vue',
    'components/AccountSidebar.vue',
    'App.vue',
  ];

  for (const rel of sfcFiles) {
    const abs = path.join(WEB_SRC_DIR, rel);
    const source = fs.readFileSync(abs, 'utf8');
    assert.equal(EMOJI_RE.test(source), false, `${rel} 不得包含任何 Emoji`);

    const { descriptor, errors } = parse(source, { filename: rel });
    assert.equal(errors.length, 0, `${rel} SFC 解析不应报错`);

    const script = compileScript(descriptor, { id: rel });
    assert.ok(script.content.length > 0);

    const tpl = compileTemplate({
      source: descriptor.template.content,
      filename: rel,
      id: rel,
      compilerOptions: { bindingMetadata: script.bindings },
    });
    assert.equal(tpl.errors.length, 0, `${rel} 模板编译不应报错`);
  }

  const allCheckedFiles = [
    'components/ItemTransferModal.vue',
    'components/AccountSidebar.vue',
    'App.vue',
    'utils/item-transfer.js',
    'services/api.js',
    'composables/useMatrixStore.js',
  ];
  for (const rel of allCheckedFiles) {
    const content = fs.readFileSync(path.join(WEB_SRC_DIR, rel), 'utf8');
    const hit = content.match(EMOJI_RE);
    assert.equal(hit, null, `${rel} 不得包含任何 Emoji：${hit?.[0]}`);
  }
});

test('ItemTransferModal 打开初始化推荐选品、防 ACCOUNTS_SNAPSHOT 重置勾选、增量刷新保留并完成归集', async () => {
  const modalPath = path.resolve(WEB_SRC_DIR, 'components/ItemTransferModal.vue');
  const src = fs.readFileSync(modalPath, 'utf8');

  // 静态护栏：只监听 () => props.open 原始值，严禁监听 props.accounts 重置用户勾选
  assert.equal(src.includes('() => props.open'), true);
  assert.equal(src.includes('watch(() => props.accounts'), false);
  assert.equal(src.includes('watch(props.accounts'), false);

  const { descriptor } = parse(src, { filename: modalPath });
  const compiled = compileScript(descriptor, { id: 'item-transfer-modal-test' });
  const iconNames = [
    'AlertTriangle',
    'ArrowRight',
    'Backpack',
    'Check',
    'CheckCircle2',
    'ChevronDown',
    'ChevronRight',
    'ChevronUp',
    'Coins',
    'Crown',
    'Gem',
    'Inbox',
    'Info',
    'Layers',
    'LayoutGrid',
    'Loader2',
    'Lock',
    'Minus',
    'Package',
    'RefreshCw',
    'RotateCcw',
    'Search',
    'Server',
    'ShieldCheck',
    'SlidersHorizontal',
    'Sparkles',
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
      label: '主号',
      roleTag: 'main',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 1001, nickname: '乔峰', sect: 3, level: 80, money: 500000, yuanbao: 1200 },
    },
    {
      id: 'acc_alt_1',
      label: '小号1',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2001, nickname: '虚竹', sect: 1, level: 65, money: 10000, yuanbao: 0 },
    },
    {
      id: 'acc_alt_2',
      label: '小号2',
      roleTag: 'alt',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 2002, nickname: '段誉', sect: 7, level: 70, money: 20000, yuanbao: 0 },
    },
  ]);

  const previewCalls = [];
  const executeCalls = [];
  let previewVersion = 1;
  let pendingSlowResolve = null;

  const open = ref(false);
  const props = reactive({
    get open() {
      return open.value;
    },
    get accounts() {
      return accounts.value;
    },
    async previewFetcher(targetMainId) {
      previewCalls.push(targetMainId);
      if (previewVersion === 99) {
        throw new Error('预览接口网络异常');
      }
      if (previewVersion === 98) {
        return new Promise((resolve) => {
          pendingSlowResolve = () => resolve(createMockPreview({ mainAccountId: targetMainId || 'acc_main' }));
        });
      }
      if (previewVersion === 1) {
        return createMockPreview({ mainAccountId: targetMainId || 'acc_main' });
      }
      // 刷新版本 2：9002 被消耗，保留 9001 与 9003
      const base = createMockPreview({ mainAccountId: targetMainId || 'acc_main' });
      base.sourceAccounts[0].items = base.sourceAccounts[0].items.filter(
        (it) => it.uid !== 'acc_alt_1:BAG:9002',
      );
      return base;
    },
    async executor(payload) {
      executeCalls.push(payload);
      return {
        ok: true,
        mainAccountId: payload.mainAccountId,
        totalRequestedSlots: payload.items.length,
        transferredSlots: payload.items.length,
        transferredUnits: payload.items.reduce((sum, i) => sum + i.count, 0),
        claimedSlots: 1,
        pendingClaimSlots: Math.max(0, payload.items.length - 1),
        skippedSlots: 0,
        failedSlots: 0,
        copperSpent: payload.items.length,
        claimWarning: '材料栏接近满格，1 格物品已暂存商会待领取',
        accountResults: [
          {
            accountId: 'acc_alt_1',
            label: '小号1',
            roleName: '虚竹',
            transferredSlots: payload.items.length,
            transferredUnits: payload.items.reduce((sum, i) => sum + i.count, 0),
            skippedSlots: 0,
            failedSlots: 0,
            items: payload.items.map((it, idx) => ({
              uid: `${it.accountId}:${it.kind}:${it.id}`,
              ...it,
              requestedCount: it.count,
              transferredCount: it.count,
              status: 'ok',
              claimStatus: idx === 0 ? 'claimed' : 'pending_claim',
              reason: idx === 0 ? '' : '背包材料栏已满，暂存商会待领',
            })),
          },
        ],
        accounts: accounts.value,
        seq: 42,
      };
    },
  });

  const scope = effectScope();
  let bindings;
  scope.run(() => {
    bindings = mod.default.setup(props, { expose() {}, emit() {} });
  });

  try {
    // 1. 打开弹窗 -> 仅请求一次预览，默认进入聚合清单视图并按「高价值精选」初始化勾选（仅选中 5级红晶石 9002，排除棉布碎片与大还丹）
    open.value = true;
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));

    assert.deepEqual(previewCalls, ['acc_main']);
    assert.equal(bindings.mainAccountId.value, 'acc_main');
    assert.equal(bindings.viewMode.value, 'aggregated');
    assert.deepEqual(bindings.selectedSourceIds.value, ['acc_alt_1']);
    assert.deepEqual(bindings.selectedItemUids.value, ['acc_alt_1:BAG:9002']);

    // 点击「全选非消耗品」可一键扩展勾选至全部 defaultChecked 物品（含棉布碎片 9001）
    bindings.applyRecommendedSelection();
    assert.deepEqual(bindings.selectedItemUids.value, ['acc_alt_1:BAG:9001', 'acc_alt_1:BAG:9002']);

    // 2. 用户手动加选大还丹(9003)，期间收到多次 WS ACCOUNTS_SNAPSHOT 替换 accounts 引用 -> 严禁重置勾选或重复请求
    bindings.toggleItem(bindings.preview.value.sourceAccounts[0].items[2]);
    assert.deepEqual(bindings.selectedItemUids.value, [
      'acc_alt_1:BAG:9001',
      'acc_alt_1:BAG:9002',
      'acc_alt_1:BAG:9003',
    ]);

    accounts.value = accounts.value.map((a) => ({ ...a, role: { ...a.role, money: a.role.money + 100 } }));
    await nextTick();
    accounts.value = accounts.value.map((a) => ({ ...a }));
    await nextTick();

    assert.equal(previewCalls.length, 1);
    assert.deepEqual(bindings.selectedItemUids.value, [
      'acc_alt_1:BAG:9001',
      'acc_alt_1:BAG:9002',
      'acc_alt_1:BAG:9003',
    ]);

    // 3. 手动点击「刷新背包」 -> 保留依然存在的 9001 与用户手动勾选的 9003，自动清理消失的 9002
    previewVersion = 2;
    bindings.handleRefreshPreview();
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(previewCalls.length, 2);
    assert.deepEqual(bindings.selectedSourceIds.value, ['acc_alt_1']);
    assert.deepEqual(bindings.selectedItemUids.value, ['acc_alt_1:BAG:9001', 'acc_alt_1:BAG:9003']);

    // 4. 提交归集 -> 验证精确载荷与结果明细视图（含商会待领提醒）
    await bindings.handleExecuteTransfer();
    assert.equal(executeCalls.length, 1);
    assert.deepEqual(executeCalls[0], {
      mainAccountId: 'acc_main',
      items: [
        {
          accountId: 'acc_alt_1',
          kind: 'BAG',
          id: '9001',
          itemId: 30010,
          count: 35,
          name: '棉布碎片',
        },
        {
          accountId: 'acc_alt_1',
          kind: 'BAG',
          id: '9003',
          itemId: 10002,
          count: 50,
          name: '大还丹',
        },
      ],
    });
    assert.equal(bindings.resultMeta.value.transferredSlots, 2);
    assert.equal(bindings.resultMeta.value.transferredUnits, 85);
    assert.equal(bindings.resultMeta.value.claimedSlots, 1);
    assert.equal(bindings.resultMeta.value.pendingClaimSlots, 1);
    assert.equal(bindings.resultMeta.value.hasClaimNotice, true);

    // 5. 点击「继续归集其余物品」 -> 清空结果视图并按高价值精选重新初始化（版本 2 已无 9002，故为空）
    bindings.handleContinueTransfer();
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(bindings.transferResult.value, null);
    assert.equal(previewCalls.length, 3);
    assert.deepEqual(bindings.selectedItemUids.value, []);

    // 6. 主动切换目标接收账号 -> 触发新账号预览并按高价值精选策略重置勾选
    previewVersion = 1;
    bindings.mainAccountId.value = 'acc_alt_2';
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(previewCalls.length, 4);
    assert.equal(previewCalls[3], 'acc_alt_2');
    assert.deepEqual(bindings.selectedItemUids.value, ['acc_alt_1:BAG:9002']);
    assert.equal(bindings.canExecute.value, true);

    // 7. 切换目标接收账号时若预览请求失败 -> 立即清空旧账号预览与勾选，严禁带着旧选品可点击提交
    previewVersion = 99;
    bindings.mainAccountId.value = 'acc_main';
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(bindings.preview.value, null);
    assert.deepEqual(bindings.selectedSourceIds.value, []);
    assert.deepEqual(bindings.selectedItemUids.value, []);
    assert.equal(bindings.canExecute.value, false);
    assert.ok(bindings.errorMessage.value.includes('网络异常'));

    // 8. 乱序慢响应防护：先发起慢预览请求，再切换到另一账号快速返回，随后慢响应才到达 -> 慢响应必须被丢弃
    previewVersion = 98;
    bindings.mainAccountId.value = 'acc_alt_1';
    await nextTick();
    const resolveSlow = pendingSlowResolve;
    assert.equal(typeof resolveSlow, 'function');

    previewVersion = 1;
    bindings.mainAccountId.value = 'acc_main';
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(bindings.preview.value.mainAccountId, 'acc_main');
    assert.deepEqual(bindings.selectedItemUids.value, ['acc_alt_1:BAG:9002']);

    resolveSlow();
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(bindings.preview.value.mainAccountId, 'acc_main', '滞后返回的旧预览响应不得覆盖当前目标账号');
    assert.deepEqual(bindings.selectedItemUids.value, ['acc_alt_1:BAG:9002']);
  } finally {
    scope.stop();
  }
});

/**
 * 构造包含棉布/秘银/宝石操作道具/万灵石/宝石/冥晶石/秘籍/装备/消耗品及跨账号同名物品的多小号预览数据。
 * @returns {object} 分级筛选与聚合清单测试用预览响应
 */
function createTieredMockPreview() {
  const base = createMockPreview();
  return {
    ...base,
    sourceAccounts: [
      {
        accountId: 'acc_alt_1',
        label: '小号1',
        username: 'alt1',
        roleTag: 'alt',
        serverUrl: 'https://tl2.jayczee.top:11212',
        connectionState: 'online',
        onlineReady: true,
        eligible: true,
        defaultSelected: true,
        disabledReason: '',
        roleName: '虚竹',
        roleLevel: 65,
        roleSect: 1,
        tradableSlotCount: 13,
        tradableUnitCount: 89,
        lockedSlotCount: 1,
        boundFilteredCount: 4,
        items: [
          {
            uid: 'acc_alt_1:BAG:101',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '101',
            itemId: 5011,
            name: '4级棉布',
            category: 'material',
            categoryLabel: '打造材料',
            count: 2,
            reqLevel: 1,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:102',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '102',
            itemId: 5008,
            name: '1级棉布',
            category: 'material',
            categoryLabel: '打造材料',
            count: 5,
            reqLevel: 1,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:103',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '103',
            itemId: 5007,
            name: '棉布碎片',
            category: 'material',
            categoryLabel: '打造材料',
            count: 18,
            reqLevel: 1,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:104',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '104',
            itemId: 5019,
            name: '3级秘银',
            category: 'material',
            categoryLabel: '打造材料',
            count: 3,
            reqLevel: 1,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:105',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '105',
            itemId: 5275,
            name: '万灵石3级',
            category: 'material',
            categoryLabel: '打造材料',
            count: 4,
            reqLevel: 30,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:106',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '106',
            itemId: 5050,
            name: '地煞强化精华',
            category: 'material',
            categoryLabel: '打造材料',
            count: 6,
            reqLevel: 1,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:107',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '107',
            itemId: 5061,
            name: '低级宝石摘除符',
            category: 'material',
            categoryLabel: '打造材料',
            count: 4,
            reqLevel: 1,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:108',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '108',
            itemId: 5069,
            name: '金刚锉',
            category: 'material',
            categoryLabel: '打造材料',
            count: 3,
            reqLevel: 1,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:201',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '201',
            itemId: 4100,
            name: '红晶石(5级)',
            category: 'gem',
            categoryLabel: '宝石',
            count: 2,
            gemLevel: 5,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:202',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '202',
            itemId: 50321202,
            name: '蓝冥晶石(3级·2级)',
            category: 'gem',
            categoryLabel: '宝石',
            count: 1,
            gemLevel: 3,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:203',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '203',
            itemId: 4042,
            name: '纯净黄玉(2级)',
            category: 'gem',
            categoryLabel: '宝石',
            count: 3,
            gemLevel: 2,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:204',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '204',
            itemId: 50121001,
            name: '黄冥石(1级)',
            category: 'gem',
            categoryLabel: '宝石',
            count: 8,
            gemLevel: 0,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:BAG:301',
            accountId: 'acc_alt_1',
            kind: 'BAG',
            id: '301',
            itemId: 77001,
            name: '心法碎片：九阳天书',
            category: 'fragment',
            categoryLabel: '秘籍残页',
            count: 4,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_1:EQUIP:401',
            accountId: 'acc_alt_1',
            kind: 'EQUIP',
            id: '401',
            itemId: 88010,
            name: '霜影剑',
            category: 'equip',
            categoryLabel: '未绑装备',
            count: 1,
            reqLevel: 50,
            quality: 4,
            enhanceLevel: 3,
            starLevel: 5,
            tradable: false,
            defaultChecked: false,
            disabledReason: '装备已加锁',
          },
        ],
      },
      {
        accountId: 'acc_alt_2',
        label: '小号2',
        username: 'alt2',
        roleTag: 'alt',
        serverUrl: 'https://tl2.jayczee.top:11212',
        connectionState: 'online',
        onlineReady: true,
        eligible: true,
        defaultSelected: true,
        disabledReason: '',
        roleName: '段誉',
        roleLevel: 70,
        roleSect: 7,
        tradableSlotCount: 5,
        tradableUnitCount: 31,
        lockedSlotCount: 0,
        boundFilteredCount: 0,
        items: [
          {
            uid: 'acc_alt_2:BAG:500',
            accountId: 'acc_alt_2',
            kind: 'BAG',
            id: '500',
            itemId: 5011,
            name: '4级棉布',
            category: 'material',
            categoryLabel: '打造材料',
            count: 5,
            reqLevel: 1,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_2:BAG:504',
            accountId: 'acc_alt_2',
            kind: 'BAG',
            id: '504',
            itemId: 4100,
            name: '红晶石(5级)',
            category: 'gem',
            categoryLabel: '宝石',
            count: 4,
            gemLevel: 5,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_2:BAG:501',
            accountId: 'acc_alt_2',
            kind: 'BAG',
            id: '501',
            itemId: 10002,
            name: '大还丹',
            category: 'consumable',
            categoryLabel: '消耗道具',
            count: 20,
            tradable: true,
            defaultChecked: false,
          },
          {
            uid: 'acc_alt_2:BAG:502',
            accountId: 'acc_alt_2',
            kind: 'BAG',
            id: '502',
            itemId: 77002,
            name: '秘籍：九阳天书',
            category: 'fragment',
            categoryLabel: '秘籍残页',
            count: 1,
            tradable: true,
            defaultChecked: true,
          },
          {
            uid: 'acc_alt_2:EQUIP:503',
            accountId: 'acc_alt_2',
            kind: 'EQUIP',
            id: '503',
            itemId: 88022,
            name: '燕侯玉佩',
            category: 'equip',
            categoryLabel: '未绑装备',
            count: 1,
            reqLevel: 60,
            quality: 4,
            enhanceLevel: 2,
            starLevel: 6,
            tradable: true,
            defaultChecked: true,
          },
        ],
      },
    ],
  };
}

test('resolveItemTierMeta 精准解析细分子类与新版高价值精选规则（2级+宝石/宝石道具/2级+棉布秘银）', () => {
  // 棉布系列（碎片 / 1级 -> false；2级 / 4级 -> true）
  assert.deepEqual(resolveItemTierMeta({ name: '棉布碎片', category: 'material' }), {
    shortName: '棉布',
    subKind: 'cotton',
    subKindLabel: '棉布',
    tierLevel: 0,
    subTierLevel: 0,
    isPiece: true,
    hasTier: true,
    tierBadge: '碎片',
    highValue: false,
  });
  assert.deepEqual(resolveItemTierMeta({ name: '1级棉布', category: 'material' }), {
    shortName: '棉布',
    subKind: 'cotton',
    subKindLabel: '棉布',
    tierLevel: 1,
    subTierLevel: 0,
    isPiece: false,
    hasTier: true,
    tierBadge: '1级',
    highValue: false,
  });
  assert.deepEqual(resolveItemTierMeta({ name: '2级棉布', category: 'material' }), {
    shortName: '棉布',
    subKind: 'cotton',
    subKindLabel: '棉布',
    tierLevel: 2,
    subTierLevel: 0,
    isPiece: false,
    hasTier: true,
    tierBadge: '2级',
    highValue: true,
  });
  assert.deepEqual(resolveItemTierMeta({ name: '4级棉布', category: 'material' }), {
    shortName: '棉布',
    subKind: 'cotton',
    subKindLabel: '棉布',
    tierLevel: 4,
    subTierLevel: 0,
    isPiece: false,
    hasTier: true,
    tierBadge: '4级',
    highValue: true,
  });

  // 秘银与精铁（秘银 2级+ 为 true，碎片/1级秘银与全部精铁为 false）
  assert.equal(resolveItemTierMeta({ name: '秘银碎片', category: 'material' }).highValue, false);
  assert.equal(resolveItemTierMeta({ name: '1级秘银', category: 'material' }).highValue, false);
  const mithril3 = resolveItemTierMeta({ name: '3级秘银', category: 'material' });
  assert.equal(mithril3.subKind, 'mithril');
  assert.equal(mithril3.shortName, '秘银');
  assert.equal(mithril3.tierLevel, 3);
  assert.equal(mithril3.tierBadge, '3级');
  assert.equal(mithril3.highValue, true);
  assert.equal(resolveItemTierMeta({ name: '3级精铁', category: 'material' }).highValue, false);

  // 宝石操作道具（gem_charm 全部为 highValue: true，低/中/高级前缀自动提纯）
  const gemRemove = resolveItemTierMeta({ name: '低级宝石摘除符', category: 'material' });
  assert.equal(gemRemove.subKind, 'gem_charm');
  assert.equal(gemRemove.subKindLabel, '宝石道具');
  assert.equal(gemRemove.tierBadge, '低级');
  assert.equal(gemRemove.shortName, '宝石摘除符');
  assert.equal(gemRemove.highValue, true);

  const gemEmbed = resolveItemTierMeta({ name: '低级宝石镶嵌符', category: 'material' });
  assert.equal(gemEmbed.subKind, 'gem_charm');
  assert.equal(gemEmbed.tierBadge, '低级');
  assert.equal(gemEmbed.shortName, '宝石镶嵌符');
  assert.equal(gemEmbed.highValue, true);

  const gemSynth = resolveItemTierMeta({ name: '高级宝石合成符', category: 'material' });
  assert.equal(gemSynth.subKind, 'gem_charm');
  assert.equal(gemSynth.highValue, true);

  const fileTool = resolveItemTierMeta({ name: '金刚锉', category: 'material' });
  assert.equal(fileTool.subKind, 'gem_charm');
  assert.equal(fileTool.shortName, '金刚锉');
  assert.equal(fileTool.tierBadge, '');
  assert.equal(fileTool.highValue, true);

  const sandTool = resolveItemTierMeta({ name: '金刚砂', category: 'material' });
  assert.equal(sandTool.subKind, 'gem_charm');
  assert.equal(sandTool.highValue, true);

  // 万灵石 1~5 级全部为 highValue: false
  for (let lv = 1; lv <= 5; lv += 1) {
    const wl = resolveItemTierMeta({ name: `万灵石${lv}级`, category: 'material' });
    assert.equal(wl.subKind, 'wanling');
    assert.equal(wl.tierLevel, lv);
    assert.equal(wl.highValue, false, `万灵石${lv}级不应属于高价值`);
  }

  // 强化·进阶（enhance_charm）全部为 highValue: false
  const lowEssence = resolveItemTierMeta({ name: '低级强化精华', category: 'material' });
  assert.equal(lowEssence.subKind, 'enhance_charm');
  assert.equal(lowEssence.subKindLabel, '强化·进阶');
  assert.equal(lowEssence.highValue, false);

  const dishaEssence = resolveItemTierMeta({ name: '地煞强化精华', category: 'material' });
  assert.equal(dishaEssence.subKind, 'enhance_charm');
  assert.equal(dishaEssence.tierBadge, '地煞');
  assert.equal(dishaEssence.shortName, '强化精华');
  assert.equal(dishaEssence.highValue, false);

  // 宝石系列（1级为 false；2级及以上普通/纯净/冥石/冥晶石全为 true；不可交易强制为 false）
  const mingshi1 = resolveItemTierMeta({ name: '黄冥石(1级)', category: 'gem' });
  assert.equal(mingshi1.subKind, 'mingshi');
  assert.equal(mingshi1.shortName, '黄冥石');
  assert.equal(mingshi1.tierLevel, 1);
  assert.equal(mingshi1.tierBadge, '1级');
  assert.equal(mingshi1.highValue, false);

  const pure2 = resolveItemTierMeta({ name: '纯净黄玉(2级)', category: 'gem', gemLevel: 2 });
  assert.equal(pure2.subKind, 'pure_gem');
  assert.equal(pure2.shortName, '纯净黄玉');
  assert.equal(pure2.tierLevel, 2);
  assert.equal(pure2.highValue, true);

  const dualMingjing = resolveItemTierMeta({
    name: '蓝冥晶石(3级·2级)',
    category: 'gem',
    gemLevel: 3,
  });
  assert.equal(dualMingjing.subKind, 'mingjing');
  assert.equal(dualMingjing.shortName, '蓝冥晶石');
  assert.equal(dualMingjing.tierLevel, 3);
  assert.equal(dualMingjing.subTierLevel, 2);
  assert.equal(dualMingjing.tierBadge, '3·2级');
  assert.equal(dualMingjing.hasTier, true);
  assert.equal(dualMingjing.highValue, true);

  const gem9 = resolveItemTierMeta({ name: '红宝石(9级)', category: 'gem', gemLevel: 9 });
  assert.equal(gem9.subKind, 'normal_gem');
  assert.equal(gem9.tierLevel, 9);
  assert.equal(gem9.tierBadge, '9级');
  assert.equal(gem9.highValue, true);

  const untradableGem = resolveItemTierMeta({
    name: '红宝石(5级)',
    category: 'gem',
    gemLevel: 5,
    tradable: false,
  });
  assert.equal(untradableGem.highValue, false);

  // 秘籍/心法碎片/门派残页/珍兽/未绑装备/消耗品全部为 highValue: false
  const skillFrag = resolveItemTierMeta({ name: '心法碎片：九阳天书', category: 'fragment' });
  assert.equal(skillFrag.subKind, 'skill_frag');
  assert.equal(skillFrag.tierBadge, '心法');
  assert.equal(skillFrag.shortName, '九阳天书');
  assert.equal(skillFrag.highValue, false);

  const manual = resolveItemTierMeta({ name: '秘籍：九阳天书', category: 'fragment' });
  assert.equal(manual.subKind, 'manual');
  assert.equal(manual.tierBadge, '秘籍');
  assert.equal(manual.shortName, '九阳天书');
  assert.equal(manual.highValue, false);

  const sectPage = resolveItemTierMeta({ name: '峨眉技能秘籍残页', category: 'fragment' });
  assert.equal(sectPage.subKind, 'sect_page');
  assert.equal(sectPage.highValue, false);

  assert.equal(resolveItemTierMeta({ name: '珍兽技能书·猛击', category: 'pet' }).highValue, false);
  assert.equal(
    resolveItemTierMeta({
      name: '燕侯玉佩',
      category: 'equip',
      reqLevel: 60,
      starLevel: 6,
      enhanceLevel: 2,
      quality: 4,
      tradable: true,
    }).highValue,
    false,
  );
  assert.equal(resolveItemTierMeta({ name: '大还丹', category: 'consumable' }).highValue, false);

  // 通用材料等级兜底边界：>=10 级打造图保留 tierBadge 与 shortName，但 hasTier 必须为 false，不误命中等级筛选
  const blueprintPre = resolveItemTierMeta({ name: '40级打造图', category: 'material' });
  assert.equal(blueprintPre.subKind, 'other_mat');
  assert.equal(blueprintPre.shortName, '打造图');
  assert.equal(blueprintPre.tierLevel, 40);
  assert.equal(blueprintPre.tierBadge, '40级');
  assert.equal(blueprintPre.hasTier, false);
  assert.equal(matchesItemFilter({ name: '40级打造图', category: 'material' }, 'material', '', { tierFilter: 'gte2' }), false);
  assert.equal(matchesItemFilter({ name: '40级打造图', category: 'material' }, 'material', '', { tierFilter: 'lv5plus' }), false);

  const blueprintPost = resolveItemTierMeta({ name: '护符打造图(50级)', category: 'material' });
  assert.equal(blueprintPost.subKind, 'other_mat');
  assert.equal(blueprintPost.shortName, '护符打造图');
  assert.equal(blueprintPost.tierLevel, 50);
  assert.equal(blueprintPost.tierBadge, '50级');
  assert.equal(blueprintPost.hasTier, false);

  const normalTieredMat = resolveItemTierMeta({ name: '3级玄铁', category: 'material' });
  assert.equal(normalTieredMat.subKind, 'other_mat');
  assert.equal(normalTieredMat.tierLevel, 3);
  assert.equal(normalTieredMat.hasTier, true);

  // 后端已有字段优先复用（含显式空串 tierBadge、false highValue 与 false hasTier）
  const backendProvided = resolveItemTierMeta({
    name: '4级棉布',
    category: 'material',
    shortName: '特级棉布',
    subKind: 'cotton',
    subKindLabel: '特制棉布',
    tierLevel: 4,
    subTierLevel: 0,
    isPiece: false,
    hasTier: false,
    tierBadge: '',
    highValue: false,
  });
  assert.equal(backendProvided.shortName, '特级棉布');
  assert.equal(backendProvided.subKindLabel, '特制棉布');
  assert.equal(backendProvided.hasTier, false);
  assert.equal(backendProvided.tierBadge, '');
  assert.equal(backendProvided.highValue, false);
});

test('二维筛选计数与分组过滤：subKind × tierFilter 精准联动、gem_charm 拆分及新版高价值精选', () => {
  const preview = createTieredMockPreview();
  const sources = preview.sourceAccounts;
  const selectedIds = ['acc_alt_1', 'acc_alt_2'];

  // 打造材料下细分子类计数（gem_charm 与 enhance_charm 清晰分离，无精铁时不显示精铁胶囊）
  const matSubKinds = buildSubKindCounts(sources, selectedIds, 'material');
  const matByKey = Object.fromEntries(matSubKinds.map((entry) => [entry.key, entry]));
  assert.equal(matByKey.all.slotCount, 9);
  assert.equal(matByKey.cotton.slotCount, 4);
  assert.equal(matByKey.mithril.slotCount, 1);
  assert.equal(matByKey.gem_charm.slotCount, 2);
  assert.equal(matByKey.gem_charm.label, '宝石道具');
  assert.equal(matByKey.wanling.slotCount, 1);
  assert.equal(matByKey.enhance_charm.slotCount, 1);
  assert.equal(matByKey.enhance_charm.label, '强化·进阶');
  assert.equal(matByKey.iron, undefined);

  // 棉布子类下的等级筛选统计（含碎片与 >=2级，跨两个小号）
  const cottonTiers = buildTierFilterCounts(sources, selectedIds, 'material', 'cotton');
  const cottonTierMap = Object.fromEntries(cottonTiers.map((entry) => [entry.key, entry]));
  assert.equal(cottonTierMap.all.slotCount, 4);
  assert.equal(cottonTierMap.piece.slotCount, 1);
  assert.equal(cottonTierMap.lv1.slotCount, 1);
  assert.equal(cottonTierMap.lv4.slotCount, 2);
  assert.equal(cottonTierMap.gte2.slotCount, 2);
  assert.equal(cottonTierMap.gte4.slotCount, 2);

  // 无等级子类（宝石道具 / 强化·进阶）与装备分类不展示等级胶囊条
  assert.deepEqual(buildTierFilterCounts(sources, selectedIds, 'material', 'gem_charm'), []);
  assert.deepEqual(buildTierFilterCounts(sources, selectedIds, 'material', 'enhance_charm'), []);
  assert.deepEqual(buildTierFilterCounts(sources, selectedIds, 'equip', 'all'), []);

  // cotton + gte2 命中双小号的 4级棉布
  const cottonGte2Groups = filterSelectedAccountGroups({
    sourceAccounts: sources,
    selectedSourceIds: selectedIds,
    selectedItemUids: [],
    category: 'material',
    subKind: 'cotton',
    tierFilter: 'gte2',
  });
  assert.deepEqual(
    cottonGte2Groups.flatMap((g) => g.visibleItems.map((it) => it.uid)),
    ['acc_alt_1:BAG:101', 'acc_alt_2:BAG:500'],
  );
  assert.equal(cottonGte2Groups[0].visibleItems[0].tierBadge, '4级');
  assert.equal(cottonGte2Groups[0].visibleItems[0].shortName, '棉布');

  // cotton + piece 仅命中棉布碎片
  const cottonPieceGroups = filterSelectedAccountGroups({
    sourceAccounts: sources,
    selectedSourceIds: selectedIds,
    selectedItemUids: [],
    category: 'material',
    subKind: 'cotton',
    tierFilter: 'piece',
  });
  assert.deepEqual(
    cottonPieceGroups[0].visibleItems.map((it) => it.name),
    ['棉布碎片'],
  );

  // gem + gte3 精准命中 5级红晶石（2号）与 3·2级蓝冥晶石
  const gemGte3Groups = filterSelectedAccountGroups({
    sourceAccounts: sources,
    selectedSourceIds: selectedIds,
    selectedItemUids: [],
    category: 'gem',
    subKind: 'all',
    tierFilter: 'gte3',
  });
  assert.deepEqual(
    gemGte3Groups[0].visibleItems.map((it) => it.name),
    ['红晶石(5级)', '蓝冥晶石(3级·2级)'],
  );

  // 全分类下 lv5plus 不得误伤 reqLevel=60 的未绑装备燕侯玉佩
  const allLv5Groups = filterSelectedAccountGroups({
    sourceAccounts: sources,
    selectedSourceIds: selectedIds,
    selectedItemUids: [],
    category: 'all',
    subKind: 'all',
    tierFilter: 'lv5plus',
  });
  assert.deepEqual(
    allLv5Groups.flatMap((g) => g.visibleItems.map((it) => it.name)),
    ['红晶石(5级)', '红晶石(5级)'],
  );

  // 新版高价值精选仅包含：2级+棉布/秘银、宝石操作道具、2级+宝石；严格排除 1级棉布、碎片、万灵石、强化精华、1级宝石、秘籍残页、未绑装备与消耗品
  const highValueUids = pickHighValueItemUids(sources, selectedIds);
  assert.deepEqual(highValueUids, [
    'acc_alt_1:BAG:101', // 4级棉布
    'acc_alt_1:BAG:104', // 3级秘银
    'acc_alt_1:BAG:107', // 低级宝石摘除符
    'acc_alt_1:BAG:108', // 金刚锉
    'acc_alt_1:BAG:201', // 红晶石(5级)
    'acc_alt_1:BAG:202', // 蓝冥晶石(3级·2级)
    'acc_alt_1:BAG:203', // 纯净黄玉(2级)
    'acc_alt_2:BAG:500', // 4级棉布（小号2）
    'acc_alt_2:BAG:504', // 红晶石(5级)（小号2）
  ]);

  // 关键字支持搜索 shortName / subKindLabel / tierBadge
  assert.equal(matchesItemFilter(sources[0].items[9], 'all', '3·2级'), true);
  assert.equal(matchesItemFilter(sources[0].items[9], 'all', '冥晶石'), true);
  assert.equal(matchesItemFilter(sources[0].items[6], 'all', '宝石道具'), true);
  assert.equal(matchesItemFilter(sources[0].items[12], 'all', '绝学碎片'), true);
});

test('buildAggregatedTransferItems 跨账号同名物品合并总数量、半选态与后端一致排序', () => {
  const preview = createTieredMockPreview();
  // 在 acc_alt_1 增加第二格 4级棉布（测试同号多格合并）与同配置/不同配置装备
  const sources = structuredClone(preview.sourceAccounts);
  sources[0].items.push({
    uid: 'acc_alt_1:BAG:199',
    accountId: 'acc_alt_1',
    kind: 'BAG',
    id: '199',
    itemId: 5011,
    name: '4级棉布',
    category: 'material',
    categoryLabel: '打造材料',
    count: 3,
    reqLevel: 1,
    tradable: true,
    defaultChecked: true,
  });

  // 4级棉布仅选中 acc_alt_1:BAG:101（3格中选1格 -> 半选）；红晶石(5级)全选 2 格 -> 全选
  const aggregated = buildAggregatedTransferItems({
    sourceAccounts: sources,
    selectedSourceIds: ['acc_alt_1', 'acc_alt_2'],
    selectedItemUids: ['acc_alt_1:BAG:101', 'acc_alt_1:BAG:201', 'acc_alt_2:BAG:504'],
  });

  const byKey = new Map(aggregated.map((item) => [item.aggKey, item]));

  // 4级棉布跨 2 个账号 3 格合并：小号1 (2+3=5) + 小号2 (5) = 总数 10
  const cotton4 = byKey.get('BAG:id:5011:1');
  assert.ok(cotton4);
  assert.equal(cotton4.totalCount, 10);
  assert.equal(cotton4.slotCount, 3);
  assert.equal(cotton4.accountCount, 2);
  assert.deepEqual(cotton4.tradableUids, ['acc_alt_1:BAG:101', 'acc_alt_1:BAG:199', 'acc_alt_2:BAG:500']);
  assert.equal(cotton4.checkedSlotCount, 1);
  assert.equal(cotton4.checkedUnitCount, 2);
  assert.equal(cotton4.checked, false);
  assert.equal(cotton4.indeterminate, true);
  assert.equal(cotton4.highValue, true);
  assert.equal(cotton4.accountBreakdown.length, 2);
  assert.equal(cotton4.accountBreakdown[0].count, 5);
  assert.equal(cotton4.accountBreakdown[1].count, 5);

  // 红晶石(5级)跨 2 个账号合并：小号2 (4) 排在小号1 (2) 之前（按持有数量降序）
  const ruby5 = byKey.get('BAG:id:4100:1');
  assert.ok(ruby5);
  assert.equal(ruby5.totalCount, 6);
  assert.equal(ruby5.slotCount, 2);
  assert.equal(ruby5.accountCount, 2);
  assert.equal(ruby5.checked, true);
  assert.equal(ruby5.indeterminate, false);
  assert.equal(ruby5.checkedSlotCount, 2);
  assert.equal(ruby5.checkedUnitCount, 6);
  assert.deepEqual(
    ruby5.accountBreakdown.map((e) => ({ accountId: e.accountId, count: e.count })),
    [
      { accountId: 'acc_alt_2', count: 4 },
      { accountId: 'acc_alt_1', count: 2 },
    ],
  );

  // 排序严格与后端一致：可交易优先，末尾才是锁定装备；材料内按 cotton(等级降序) -> mithril -> gem_charm -> wanling -> enhance_charm；宝石内按等级降序
  const namesOrder = aggregated.map((it) => it.name);
  assert.equal(namesOrder[0], '4级棉布');
  assert.equal(namesOrder[1], '1级棉布');
  assert.equal(namesOrder[2], '棉布碎片');
  assert.equal(namesOrder[3], '3级秘银');
  assert.ok(namesOrder.indexOf('低级宝石摘除符') < namesOrder.indexOf('万灵石3级'));
  assert.ok(namesOrder.indexOf('万灵石3级') < namesOrder.indexOf('地煞强化精华'));
  assert.ok(namesOrder.indexOf('地煞强化精华') < namesOrder.indexOf('红晶石(5级)'));
  assert.ok(namesOrder.indexOf('红晶石(5级)') < namesOrder.indexOf('蓝冥晶石(3级·2级)'));
  assert.ok(namesOrder.indexOf('蓝冥晶石(3级·2级)') < namesOrder.indexOf('纯净黄玉(2级)'));
  assert.ok(namesOrder.indexOf('纯净黄玉(2级)') < namesOrder.indexOf('黄冥石(1级)'));
  assert.ok(namesOrder.indexOf('秘籍：九阳天书') < namesOrder.indexOf('心法碎片：九阳天书'));
  assert.ok(namesOrder.indexOf('大还丹') < namesOrder.indexOf('燕侯玉佩'));
  assert.equal(namesOrder[namesOrder.length - 1], '霜影剑'); // 锁定不可交易排在最后

  // 边界验证：无 itemId 的 BAG 物品按分类+名称兜底合并；EQUIP 仅在星级/强化/品质/可交易/原因全一致时合并
  const edgeAgg = buildAggregatedTransferItems({
    sourceAccounts: [
      {
        accountId: 'a1',
        label: '号1',
        roleName: '甲',
        eligible: true,
        items: [
          {
            uid: 'a1:BAG:1',
            kind: 'BAG',
            itemId: 0,
            name: '神秘图纸',
            category: 'other',
            count: 2,
            tradable: true,
          },
          {
            uid: 'a1:EQUIP:10',
            kind: 'EQUIP',
            itemId: 88099,
            name: '玄铁护腕',
            category: 'equip',
            count: 1,
            reqLevel: 50,
            starLevel: 5,
            enhanceLevel: 1,
            quality: 4,
            tradable: true,
          },
          {
            uid: 'a1:EQUIP:11',
            kind: 'EQUIP',
            itemId: 88099,
            name: '玄铁护腕',
            category: 'equip',
            count: 1,
            reqLevel: 50,
            starLevel: 6,
            enhanceLevel: 1,
            quality: 4,
            tradable: true,
          },
        ],
      },
      {
        accountId: 'a2',
        label: '号2',
        roleName: '乙',
        eligible: true,
        items: [
          {
            uid: 'a2:BAG:2',
            kind: 'BAG',
            itemId: 0,
            name: '神秘图纸',
            category: 'other',
            count: 3,
            tradable: true,
          },
          {
            uid: 'a2:EQUIP:20',
            kind: 'EQUIP',
            itemId: 88099,
            name: '玄铁护腕',
            category: 'equip',
            count: 1,
            reqLevel: 50,
            starLevel: 5,
            enhanceLevel: 1,
            quality: 4,
            tradable: true,
          },
        ],
      },
    ],
    selectedSourceIds: ['a1', 'a2'],
    selectedItemUids: ['a1:BAG:1'],
  });

  const edgeByKey = new Map(edgeAgg.map((it) => [it.aggKey, it]));
  const noIdBag = edgeByKey.get('BAG:name:other:神秘图纸:1');
  assert.ok(noIdBag);
  assert.equal(noIdBag.totalCount, 5);
  assert.equal(noIdBag.accountCount, 2);
  assert.equal(noIdBag.indeterminate, true);

  const eqStar5 = edgeByKey.get('EQUIP:id:88099:s5:e1:q4:t1:');
  const eqStar6 = edgeByKey.get('EQUIP:id:88099:s6:e1:q4:t1:');
  assert.ok(eqStar5 && eqStar6);
  assert.equal(eqStar5.totalCount, 2);
  assert.equal(eqStar5.accountCount, 2);
  assert.equal(eqStar6.totalCount, 1);
  assert.equal(eqStar6.accountCount, 1);
});

test('ItemTransferModal 组件交互：二维筛选联动重置、空分组折叠、批量减选与高价值精选及样式防挤压回归', async () => {
  const modalPath = path.resolve(WEB_SRC_DIR, 'components/ItemTransferModal.vue');
  const src = fs.readFileSync(modalPath, 'utf8');

  // 样式回归断言：防止多小号下 Flexbox 挤压显示异常
  const bagPanelBlock = src.match(/\.bag-group-panel\s*\{[^}]*\}/);
  assert.ok(bagPanelBlock, '应存在 .bag-group-panel 样式定义');
  assert.match(bagPanelBlock[0], /flex-shrink:\s*0\s*;/, '.bag-group-panel 必须显式声明 flex-shrink: 0');

  const resultBlock = src.match(/\.result-account-block\s*\{[^}]*\}/);
  assert.ok(resultBlock, '应存在 .result-account-block 样式定义');
  assert.match(
    resultBlock[0],
    /flex-shrink:\s*0\s*;/,
    '.result-account-block 必须显式声明 flex-shrink: 0',
  );

  const { descriptor } = parse(src, { filename: modalPath });
  const compiled = compileScript(descriptor, { id: 'item-transfer-modal-tier-test' });
  const iconNames = [
    'AlertTriangle',
    'ArrowRight',
    'Backpack',
    'Check',
    'CheckCircle2',
    'ChevronDown',
    'ChevronRight',
    'ChevronUp',
    'Coins',
    'Crown',
    'Gem',
    'Inbox',
    'Info',
    'Layers',
    'LayoutGrid',
    'Loader2',
    'Lock',
    'Minus',
    'Package',
    'RefreshCw',
    'RotateCcw',
    'Search',
    'Server',
    'ShieldCheck',
    'SlidersHorizontal',
    'Sparkles',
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

  const open = ref(false);
  const accounts = ref([
    {
      id: 'acc_main',
      label: '主号',
      roleTag: 'main',
      serverUrl: 'https://tl2.jayczee.top:11212',
      connectionState: 'online',
      role: { id: 1001, nickname: '乔峰', sect: 3, level: 80, money: 500000, yuanbao: 1200 },
    },
  ]);

  let shouldFailPreview = false;
  const props = reactive({
    get open() {
      return open.value;
    },
    get accounts() {
      return accounts.value;
    },
    async previewFetcher() {
      if (shouldFailPreview) {
        throw new Error('模拟预览网络抖动');
      }
      return createTieredMockPreview();
    },
    async executor() {
      return {
        ok: true,
        mainAccountId: 'acc_main',
        totalRequestedSlots: 1,
        transferredSlots: 1,
        transferredUnits: 2,
        claimedSlots: 1,
        pendingClaimSlots: 0,
        skippedSlots: 0,
        failedSlots: 0,
        copperSpent: 1,
        accountResults: [],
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
    await new Promise((r) => setTimeout(r, 0));

    // 默认进入「聚合清单」视图，且默认按新版「高价值精选」初始化勾选
    assert.equal(bindings.viewMode.value, 'aggregated');
    assert.equal(bindings.displayedGroups.value.length, 2);
    assert.equal(bindings.hiddenEmptyGroupCount.value, 0);
    assert.deepEqual(bindings.selectedItemUids.value, [
      'acc_alt_1:BAG:101', // 4级棉布
      'acc_alt_1:BAG:104', // 3级秘银
      'acc_alt_1:BAG:107', // 低级宝石摘除符
      'acc_alt_1:BAG:108', // 金刚锉
      'acc_alt_1:BAG:201', // 红晶石(5级)
      'acc_alt_1:BAG:202', // 蓝冥晶石(3级·2级)
      'acc_alt_1:BAG:203', // 纯净黄玉(2级)
      'acc_alt_2:BAG:500', // 4级棉布（小号2）
      'acc_alt_2:BAG:504', // 红晶石(5级)（小号2）
    ]);
    assert.equal(bindings.resolveSlotTierTone({ subKind: 'gem_charm' }), 'charm');

    // 聚合视图验证：4级棉布合并 2 个账号共 7 件、2 格，初始为全选态
    const findAgg = (name) => bindings.aggregatedItems.value.find((it) => it.name === name);
    const cotton4Agg = findAgg('4级棉布');
    assert.ok(cotton4Agg);
    assert.equal(cotton4Agg.totalCount, 7);
    assert.equal(cotton4Agg.slotCount, 2);
    assert.equal(cotton4Agg.accountCount, 2);
    assert.equal(cotton4Agg.checked, true);
    assert.equal(cotton4Agg.indeterminate, false);

    // 点击已全选的聚合小格 -> 批量取消两个小号的 4级棉布
    bindings.toggleAggregatedItem(cotton4Agg);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:101'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:500'), false);
    assert.equal(findAgg('4级棉布').checked, false);

    // 手动只勾其中一个小号的 4级棉布 -> 聚合小格进入半选态，再次点击聚合小格应一键补全全选
    bindings.toggleItem(bindings.preview.value.sourceAccounts[0].items[0]);
    const cotton4Partial = findAgg('4级棉布');
    assert.equal(cotton4Partial.checked, false);
    assert.equal(cotton4Partial.indeterminate, true);
    assert.equal(cotton4Partial.checkedSlotCount, 1);

    bindings.toggleAggregatedItem(cotton4Partial);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:101'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:500'), true);
    assert.equal(findAgg('4级棉布').checked, true);
    assert.equal(findAgg('4级棉布').indeterminate, false);

    // 聚合视图头部总控复选框：全选可见全部聚合项 -> 再次点击全部取消 -> 恢复高价值精选
    assert.equal(bindings.aggregatedSummary.value.indeterminate, true);
    bindings.toggleAllAggregatedVisible();
    assert.equal(bindings.aggregatedSummary.value.allChecked, true);
    assert.equal(bindings.aggregatedSummary.value.indeterminate, false);
    bindings.toggleAllAggregatedVisible();
    assert.equal(bindings.selectedItemUids.value.length, 0);
    assert.equal(bindings.aggregatedSummary.value.allChecked, false);
    bindings.applyHighValueSelection();

    // 切换至「按账号分组」视图 -> 底层勾选状态实时同步一致
    bindings.viewMode.value = 'by_account';
    await nextTick();
    assert.equal(bindings.displayedGroups.value[0].visibleItems[0].checked, true);
    assert.equal(bindings.displayedGroups.value[1].visibleItems[0].checked, true);

    // 清空来源账号后使用「全选小号」与「全选可用」均按 highValue 策略自动带入
    bindings.clearSourceAccounts();
    assert.deepEqual(bindings.selectedSourceIds.value, []);
    assert.deepEqual(bindings.selectedItemUids.value, []);
    bindings.selectAllEligibleAlts();
    assert.deepEqual(bindings.selectedSourceIds.value, ['acc_alt_1', 'acc_alt_2']);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:107'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:105'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:EQUIP:503'), false);

    // 取消小号2后再重新勾回 -> 弹窗内增选账号必须按 highValue 策略带入（带入 500/504，不带入 501/502/503）
    bindings.toggleSourceAccount(bindings.preview.value.sourceAccounts[1]);
    assert.deepEqual(bindings.selectedSourceIds.value, ['acc_alt_1']);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:500'), false);
    bindings.toggleSourceAccount(bindings.preview.value.sourceAccounts[1]);
    assert.deepEqual(bindings.selectedSourceIds.value, ['acc_alt_1', 'acc_alt_2']);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:500'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:504'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:502'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:EQUIP:503'), false);

    // 点击「全选非消耗品」可一键扩展至全部非消耗可交易物品（含棉布碎片、万灵石、秘籍、未绑装备）
    bindings.applyRecommendedSelection();
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:103'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:105'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:EQUIP:503'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:501'), false);

    // 1. 筛出「打造材料 -> 棉布 -> 碎片」，此时小号2无棉布碎片，应自动折叠隐藏
    bindings.activeCategory.value = 'material';
    await nextTick();
    bindings.activeSubKind.value = 'cotton';
    await nextTick();
    bindings.activeTierFilter.value = 'piece';
    await nextTick();

    assert.equal(bindings.displayedGroups.value.length, 1);
    assert.equal(bindings.displayedGroups.value[0].accountId, 'acc_alt_1');
    assert.equal(bindings.hiddenEmptyGroupCount.value, 1);
    assert.deepEqual(
      bindings.displayedGroups.value[0].visibleItems.map((it) => it.uid),
      ['acc_alt_1:BAG:103'],
    );

    // 2. 点击「取消当前筛选」批量减选棉布碎片，其余已选物品保持不变
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:103'), true);
    bindings.deselectCurrentFilter();
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:103'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:101'), true);

    // 3. 切换细分子类到无等级的 gem_charm -> 自动重置 activeTierFilter 为 all
    bindings.activeSubKind.value = 'gem_charm';
    await nextTick();
    assert.equal(bindings.activeTierFilter.value, 'all');

    // 4. 切换一级分类到 gem -> 自动重置 activeSubKind 与 activeTierFilter
    bindings.activeCategory.value = 'gem';
    await nextTick();
    assert.equal(bindings.activeSubKind.value, 'all');
    assert.equal(bindings.activeTierFilter.value, 'all');

    // 5. 筛出 1级宝石并执行「取消当前筛选」，再切回「加选当前筛选」验证加减选闭环
    bindings.activeTierFilter.value = 'lv1';
    await nextTick();
    bindings.deselectCurrentFilter();
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:204'), false);
    bindings.selectCurrentFilter();
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:204'), true);

    // 6. 点击「高价值精选」 -> 精准仅保留新版高价值项（2级+宝石、宝石道具、2级+棉布秘银）
    bindings.applyHighValueSelection();
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:101'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:104'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:107'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:108'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:201'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:202'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:203'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:500'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:504'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:102'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:103'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:105'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:106'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:204'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:301'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:501'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:502'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:EQUIP:503'), false);

    // 7. 回归：执行归集后点击「继续归集其余物品」必须重置筛选条件与账号折叠状态，并恢复高价值精选
    bindings.activeCategory.value = 'material';
    await nextTick();
    bindings.activeSubKind.value = 'cotton';
    await nextTick();
    bindings.activeTierFilter.value = 'gte2';
    bindings.searchKeyword.value = '棉布';
    bindings.collapsedAccountIds.value = ['acc_alt_1'];
    await nextTick();

    await bindings.handleExecuteTransfer();
    assert.ok(bindings.transferResult.value);

    bindings.handleContinueTransfer();
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(bindings.transferResult.value, null);
    assert.equal(bindings.activeCategory.value, 'all');
    assert.equal(bindings.activeSubKind.value, 'all');
    assert.equal(bindings.activeTierFilter.value, 'all');
    assert.equal(bindings.searchKeyword.value, '');
    assert.deepEqual(bindings.collapsedAccountIds.value, []);
    assert.equal(bindings.displayedGroups.value.length, 2);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:101'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:105'), false);

    // 8. 回归：首次打开失败（preview === null）后点击「刷新背包」重试成功应自动恢复默认高价值精选
    open.value = false;
    await nextTick();
    shouldFailPreview = true;
    open.value = true;
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(bindings.viewMode.value, 'aggregated');
    assert.equal(bindings.preview.value, null);
    assert.deepEqual(bindings.selectedSourceIds.value, []);
    assert.deepEqual(bindings.selectedItemUids.value, []);

    shouldFailPreview = false;
    bindings.handleRefreshPreview();
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));

    assert.ok(bindings.preview.value);
    assert.deepEqual(bindings.selectedSourceIds.value, ['acc_alt_1', 'acc_alt_2']);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:101'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:107'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:203'), true);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_1:BAG:105'), false);
    assert.equal(bindings.selectedItemUids.value.includes('acc_alt_2:BAG:501'), false);
  } finally {
    scope.stop();
  }
});
