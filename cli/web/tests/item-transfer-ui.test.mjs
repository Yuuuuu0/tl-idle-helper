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
  buildCategoryCounts,
  buildTransferItemsSubmission,
  filterSelectedAccountGroups,
  getInventorySlotSeverity,
  matchesItemFilter,
  pickDefaultMainAccountId,
  pickInitialSourceAccountIds,
  pickRecommendedItemUids,
  reconcileSelectionOnRefresh,
  resolveResultItemBadge,
  setSourceAccountsSelection,
  sortReceiverAccounts,
  summarizeTransferItemsResult,
  toggleSourceAccountSelection,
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
    label: '已入包',
    color: 'success',
    rowTone: 'ok',
  });
  assert.deepEqual(resolveResultItemBadge({ status: 'ok', claimStatus: 'pending_claim' }), {
    label: '商会待领',
    color: 'warning',
    rowTone: 'pending',
  });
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
    'CheckCircle2',
    'ChevronDown',
    'ChevronRight',
    'Coins',
    'Crown',
    'Inbox',
    'Info',
    'Loader2',
    'Lock',
    'Package',
    'RefreshCw',
    'Search',
    'Server',
    'ShieldCheck',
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
    // 1. 打开弹窗 -> 仅请求一次预览，自动选中默认主号、defaultSelected 小号及非消耗品推荐物品
    open.value = true;
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));

    assert.deepEqual(previewCalls, ['acc_main']);
    assert.equal(bindings.mainAccountId.value, 'acc_main');
    assert.deepEqual(bindings.selectedSourceIds.value, ['acc_alt_1']);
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

    // 5. 点击「继续归集其余物品」 -> 清空结果视图并重新拉取最新预览
    bindings.handleContinueTransfer();
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(bindings.transferResult.value, null);
    assert.equal(previewCalls.length, 3);
    assert.deepEqual(bindings.selectedItemUids.value, ['acc_alt_1:BAG:9001']);

    // 6. 主动切换目标接收账号 -> 触发新账号预览并按新默认策略重置勾选
    previewVersion = 1;
    bindings.mainAccountId.value = 'acc_alt_2';
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(previewCalls.length, 4);
    assert.equal(previewCalls[3], 'acc_alt_2');
    assert.deepEqual(bindings.selectedItemUids.value, ['acc_alt_1:BAG:9001', 'acc_alt_1:BAG:9002']);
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

    previewVersion = 2;
    bindings.mainAccountId.value = 'acc_main';
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(bindings.preview.value.mainAccountId, 'acc_main');
    assert.deepEqual(bindings.selectedItemUids.value, ['acc_alt_1:BAG:9001']);

    resolveSlow();
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(bindings.preview.value.mainAccountId, 'acc_main', '滞后返回的旧预览响应不得覆盖当前目标账号');
    assert.deepEqual(bindings.selectedItemUids.value, ['acc_alt_1:BAG:9001']);
  } finally {
    scope.stop();
  }
});
