/**
 * 小号未绑定物品一键归集（1 铜币九州商会定向交易）前端纯函数计算与筛选工具。
 * 涵盖目标账号排序、默认来源与推荐选品（排除消耗品）、增量刷新状态保留、
 * 分类统计与关键字过滤、提交载荷构造及执行结果摘要归类。
 */
import { isAccountOnlineReady, pickDefaultMainAccountId } from './yuanbao-transfer.js';

export { isAccountOnlineReady, pickDefaultMainAccountId };

/** 物品归集全部分类选项定义（与后端 preview.categories 顺序与键值严格一致） */
export const ITEM_TRANSFER_CATEGORIES = [
  { key: 'all', label: '全部' },
  { key: 'material', label: '打造材料' },
  { key: 'gem', label: '宝石' },
  { key: 'fragment', label: '秘籍残页' },
  { key: 'pet', label: '珍兽用品' },
  { key: 'consumable', label: '消耗道具' },
  { key: 'equip', label: '未绑装备' },
  { key: 'other', label: '其他物品' },
];

const KNOWN_CATEGORY_KEYS = new Set(
  ITEM_TRANSFER_CATEGORIES.filter((c) => c.key !== 'all').map((c) => c.key),
);

/** 各分类的默认展示名映射 */
export const ITEM_CATEGORY_LABEL_MAP = {
  material: '打造材料',
  gem: '宝石',
  fragment: '秘籍残页',
  pet: '珍兽用品',
  consumable: '消耗道具',
  equip: '未绑装备',
  other: '其他物品',
};

/**
 * 归一化物品分类键，未识别分类统一归入 other 保证计数与筛选闭环。
 * @param {string|null|undefined} category 原始分类键
 * @returns {string} 归一化后的分类键
 */
export function normalizeItemCategory(category) {
  const key = typeof category === 'string' ? category.trim() : '';
  return KNOWN_CATEGORY_KEYS.has(key) ? key : 'other';
}

/**
 * 为目标接收账号下拉框排序：大号优先、在线就绪优先，其余保持原序。
 * @param {Array<object>} accounts 全部账号摘要列表
 * @returns {Array<object>} 排序后的接收账号候选列表
 */
export function sortReceiverAccounts(accounts = []) {
  if (!Array.isArray(accounts)) return [];
  return [...accounts].sort((a, b) => {
    if (a?.roleTag !== b?.roleTag) return a?.roleTag === 'main' ? -1 : 1;
    const aReady = isAccountOnlineReady(a);
    const bReady = isAccountOnlineReady(b);
    if (aReady !== bReady) return aReady ? -1 : 1;
    return 0;
  });
}

/**
 * 提取预览结果中默认选中的同区服可用来源账号 ID 列表。
 * @param {Array<object>} sourceAccounts 预览返回的同区服来源账号列表
 * @returns {string[]} 默认勾选的来源账号 ID 列表
 */
export function pickInitialSourceAccountIds(sourceAccounts = []) {
  if (!Array.isArray(sourceAccounts)) return [];
  const ids = [];
  for (const acc of sourceAccounts) {
    if (acc?.accountId && acc.eligible && acc.defaultSelected === true) {
      ids.push(acc.accountId);
    }
  }
  return ids;
}

/**
 * 为当前已选来源账号生成「推荐勾选（排除消耗品）」的物品 uid 列表。
 * 仅选中 `tradable === true` 且 `defaultChecked === true` 的物品。
 * @param {Array<object>} sourceAccounts 同区服来源账号列表
 * @param {Array<string>|Set<string>} selectedSourceIds 当前已勾选的来源账号 ID 集合
 * @returns {string[]} 推荐勾选的物品 uid 列表
 */
export function pickRecommendedItemUids(sourceAccounts = [], selectedSourceIds = []) {
  if (!Array.isArray(sourceAccounts)) return [];
  const sourceSet = new Set(selectedSourceIds || []);
  const uids = [];
  const seen = new Set();

  for (const acc of sourceAccounts) {
    if (!acc?.eligible || !sourceSet.has(acc.accountId)) continue;
    const items = Array.isArray(acc.items) ? acc.items : [];
    for (const item of items) {
      if (!item?.uid || !item.tradable || item.defaultChecked !== true) continue;
      if (!seen.has(item.uid)) {
        seen.add(item.uid);
        uids.push(item.uid);
      }
    }
  }
  return uids;
}

/**
 * 手动刷新背包预览后，在最新数据上保留用户此前已勾选且依然有效/可交易的账号与物品 uid。
 * @param {Array<object>} nextSourceAccounts 刷新后最新的来源账号列表
 * @param {Array<string>} prevSourceIds 刷新前用户已勾选的来源账号 ID 列表
 * @param {Array<string>} prevItemUids 刷新前用户已勾选的物品 uid 列表
 * @returns {{ sourceIds: string[], itemUids: string[] }} 保留并清理失效项后的勾选集合
 */
export function reconcileSelectionOnRefresh(
  nextSourceAccounts = [],
  prevSourceIds = [],
  prevItemUids = [],
) {
  const list = Array.isArray(nextSourceAccounts) ? nextSourceAccounts : [];
  const eligibleMap = new Map();
  for (const acc of list) {
    if (acc?.accountId && acc.eligible) {
      eligibleMap.set(acc.accountId, acc);
    }
  }

  const keptSourceIds = [];
  const keptSourceSet = new Set();
  for (const id of Array.isArray(prevSourceIds) ? prevSourceIds : []) {
    if (eligibleMap.has(id) && !keptSourceSet.has(id)) {
      keptSourceSet.add(id);
      keptSourceIds.push(id);
    }
  }

  const validTradableUids = new Set();
  for (const id of keptSourceIds) {
    const acc = eligibleMap.get(id);
    const items = Array.isArray(acc?.items) ? acc.items : [];
    for (const item of items) {
      if (item?.uid && item.tradable) {
        validTradableUids.add(item.uid);
      }
    }
  }

  const keptItemUids = [];
  const seenUids = new Set();
  for (const uid of Array.isArray(prevItemUids) ? prevItemUids : []) {
    if (validTradableUids.has(uid) && !seenUids.has(uid)) {
      seenUids.add(uid);
      keptItemUids.push(uid);
    }
  }

  return {
    sourceIds: keptSourceIds,
    itemUids: keptItemUids,
  };
}

/**
 * 批量切换来源账号集合：保留存量账号的手动物品勾选，剔除取消账号的物品，
 * 并为新加入的来源账号自动勾选推荐物品（`defaultChecked === true`）。
 * @param {object} params 切换参数
 * @param {Array<object>} params.sourceAccounts 同区服来源账号列表
 * @param {Array<string>} params.prevSourceIds 原已选来源账号 ID 列表
 * @param {Array<string>} params.prevItemUids 原已选物品 uid 列表
 * @param {Array<string>} params.nextSourceIds 目标来源账号 ID 列表
 * @param {boolean} [params.autoSelectRecommended=true] 是否为新增账号自动勾选推荐物品
 * @returns {{ sourceIds: string[], itemUids: string[] }} 更新后的账号与物品勾选集合
 */
export function setSourceAccountsSelection({
  sourceAccounts = [],
  prevSourceIds = [],
  prevItemUids = [],
  nextSourceIds = [],
  autoSelectRecommended = true,
}) {
  const list = Array.isArray(sourceAccounts) ? sourceAccounts : [];
  const eligibleMap = new Map();
  for (const acc of list) {
    if (acc?.accountId && acc.eligible) {
      eligibleMap.set(acc.accountId, acc);
    }
  }

  const prevSourceSet = new Set(Array.isArray(prevSourceIds) ? prevSourceIds : []);
  const finalSourceIds = [];
  const finalSourceSet = new Set();
  for (const id of Array.isArray(nextSourceIds) ? nextSourceIds : []) {
    if (eligibleMap.has(id) && !finalSourceSet.has(id)) {
      finalSourceSet.add(id);
      finalSourceIds.push(id);
    }
  }

  // 先保留仍处于勾选集合中的账号下原本勾选的有效可交易物品
  const keptValidUids = new Set();
  for (const id of finalSourceIds) {
    const acc = eligibleMap.get(id);
    for (const item of Array.isArray(acc?.items) ? acc.items : []) {
      if (item?.uid && item.tradable) {
        keptValidUids.add(item.uid);
      }
    }
  }

  const nextItemUids = [];
  const seenUidSet = new Set();
  for (const uid of Array.isArray(prevItemUids) ? prevItemUids : []) {
    if (keptValidUids.has(uid) && !seenUidSet.has(uid)) {
      seenUidSet.add(uid);
      nextItemUids.push(uid);
    }
  }

  // 对新勾选进来的来源账号自动附加其推荐勾选物品
  if (autoSelectRecommended) {
    for (const id of finalSourceIds) {
      if (prevSourceSet.has(id)) continue;
      const acc = eligibleMap.get(id);
      for (const item of Array.isArray(acc?.items) ? acc.items : []) {
        if (!item?.uid || !item.tradable || item.defaultChecked !== true) continue;
        if (!seenUidSet.has(item.uid)) {
          seenUidSet.add(item.uid);
          nextItemUids.push(item.uid);
        }
      }
    }
  }

  return {
    sourceIds: finalSourceIds,
    itemUids: nextItemUids,
  };
}

/**
 * 切换单个来源账号的选中状态，并同步增删该账号下的物品勾选集合。
 * @param {object} params 切换参数
 * @param {Array<object>} params.sourceAccounts 同区服来源账号列表
 * @param {Array<string>} params.selectedSourceIds 当前已选来源账号 ID 列表
 * @param {Array<string>} params.selectedItemUids 当前已选物品 uid 列表
 * @param {string} params.accountId 目标切换的来源账号 ID
 * @param {boolean} [params.autoSelectRecommended=true] 勾选账号时是否自动勾选推荐物品
 * @returns {{ sourceIds: string[], itemUids: string[] }} 更新后的账号与物品勾选集合
 */
export function toggleSourceAccountSelection({
  sourceAccounts = [],
  selectedSourceIds = [],
  selectedItemUids = [],
  accountId,
  autoSelectRecommended = true,
}) {
  const prev = Array.isArray(selectedSourceIds) ? selectedSourceIds : [];
  const nextSourceIds = prev.includes(accountId)
    ? prev.filter((id) => id !== accountId)
    : [...prev, accountId];
  return setSourceAccountsSelection({
    sourceAccounts,
    prevSourceIds: prev,
    prevItemUids: selectedItemUids,
    nextSourceIds,
    autoSelectRecommended,
  });
}

/**
 * 判断单件物品是否匹配当前分类与关键字筛选条件（匹配名称、分类、副标题或模板 ID）。
 * @param {object} item 物品记录
 * @param {string} [category='all'] 当前分类筛选键
 * @param {string} [keyword=''] 搜索关键字
 * @returns {boolean} 是否匹配
 */
export function matchesItemFilter(item, category = 'all', keyword = '') {
  if (!item) return false;
  const normalizedCat = normalizeItemCategory(item.category);
  if (category && category !== 'all' && normalizedCat !== category) {
    return false;
  }

  const q = String(keyword || '').trim().toLowerCase();
  if (!q) return true;

  const fields = [
    item.name,
    item.categoryLabel || ITEM_CATEGORY_LABEL_MAP[normalizedCat],
    item.subtitle,
    normalizedCat,
    item.itemId != null ? String(item.itemId) : '',
  ];
  return fields.some((val) => String(val || '').toLowerCase().includes(q));
}

/**
 * 动态统计当前已选来源账号下各分类的可选未绑定物品格数与总件数。
 * @param {Array<object>} sourceAccounts 同区服来源账号列表
 * @param {Array<string>} selectedSourceIds 当前已选来源账号 ID 列表
 * @returns {Array<{ key: string, label: string, slotCount: number, totalSlotCount: number, unitCount: number }>} 各分类统计数组
 */
export function buildCategoryCounts(sourceAccounts = [], selectedSourceIds = []) {
  const sourceSet = new Set(Array.isArray(selectedSourceIds) ? selectedSourceIds : []);
  const counter = new Map(
    ITEM_TRANSFER_CATEGORIES.map((c) => [
      c.key,
      { key: c.key, label: c.label, slotCount: 0, totalSlotCount: 0, unitCount: 0 },
    ]),
  );
  const allBucket = counter.get('all');

  for (const acc of Array.isArray(sourceAccounts) ? sourceAccounts : []) {
    if (!acc?.accountId || !sourceSet.has(acc.accountId)) continue;
    for (const item of Array.isArray(acc.items) ? acc.items : []) {
      const cat = normalizeItemCategory(item?.category);
      const bucket = counter.get(cat) || counter.get('other');
      bucket.totalSlotCount += 1;
      allBucket.totalSlotCount += 1;
      if (item?.tradable) {
        const qty = Math.max(1, Math.floor(Number(item.count) || 1));
        bucket.slotCount += 1;
        bucket.unitCount += qty;
        allBucket.slotCount += 1;
        allBucket.unitCount += qty;
      }
    }
  }

  return ITEM_TRANSFER_CATEGORIES.map((c) => counter.get(c.key));
}

/**
 * 按已选来源账号分组，应用分类与关键字筛选，并计算各分组的勾选/半选状态。
 * @param {object} params 筛选参数
 * @param {Array<object>} params.sourceAccounts 同区服来源账号列表
 * @param {Array<string>} params.selectedSourceIds 当前已选来源账号 ID 列表
 * @param {Array<string>} params.selectedItemUids 当前已选物品 uid 列表
 * @param {string} [params.category='all'] 分类筛选键
 * @param {string} [params.keyword=''] 搜索关键字
 * @returns {Array<object>} 分账号整理后的展示分组列表
 */
export function filterSelectedAccountGroups({
  sourceAccounts = [],
  selectedSourceIds = [],
  selectedItemUids = [],
  category = 'all',
  keyword = '',
}) {
  const sourceSet = new Set(Array.isArray(selectedSourceIds) ? selectedSourceIds : []);
  const uidSet = new Set(Array.isArray(selectedItemUids) ? selectedItemUids : []);
  const groups = [];

  for (const acc of Array.isArray(sourceAccounts) ? sourceAccounts : []) {
    if (!acc?.accountId || !sourceSet.has(acc.accountId)) continue;
    const rawItems = Array.isArray(acc.items) ? acc.items : [];
    const totalTradableCount = rawItems.filter((it) => Boolean(it?.tradable)).length;
    const totalCheckedCount = rawItems.filter(
      (it) => Boolean(it?.tradable && uidSet.has(it.uid)),
    ).length;

    const visibleItems = [];
    const visibleTradableUids = [];
    let visibleCheckedCount = 0;

    for (const item of rawItems) {
      if (!matchesItemFilter(item, category, keyword)) continue;
      const checked = Boolean(item?.tradable && uidSet.has(item.uid));
      if (item?.tradable && item.uid) {
        visibleTradableUids.push(item.uid);
        if (checked) visibleCheckedCount += 1;
      }
      visibleItems.push({
        ...item,
        normalizedCategory: normalizeItemCategory(item.category),
        checked,
      });
    }

    const allVisibleChecked =
      visibleTradableUids.length > 0 && visibleCheckedCount === visibleTradableUids.length;
    const indeterminateVisible =
      visibleCheckedCount > 0 && visibleCheckedCount < visibleTradableUids.length;

    groups.push({
      account: acc,
      accountId: acc.accountId,
      label: acc.label || acc.username || acc.accountId,
      roleName: acc.roleName || '',
      roleLevel: Number(acc.roleLevel) || 0,
      roleTag: acc.roleTag || 'alt',
      boundFilteredCount: Number(acc.boundFilteredCount) || 0,
      lockedSlotCount: Number(acc.lockedSlotCount) || 0,
      totalTradableCount,
      totalCheckedCount,
      visibleItems,
      visibleTradableUids,
      visibleCheckedCount,
      allVisibleChecked,
      indeterminateVisible,
    });
  }

  return groups;
}

/**
 * 构造符合 `POST /api/accounts/transfer-items` 契约的提交负载与底部实时统计汇总。
 * @param {object} params 构造参数
 * @param {string|null} params.mainAccountId 目标接收账号 ID
 * @param {Array<object>} params.sourceAccounts 同区服来源账号列表
 * @param {Array<string>} params.selectedSourceIds 当前已选来源账号 ID 列表
 * @param {Array<string>} params.selectedItemUids 当前已选物品 uid 列表
 * @returns {{
 *   payload: { mainAccountId: string|null, items: Array<object> },
 *   participatingAccountCount: number,
 *   selectedSlotCount: number,
 *   selectedUnitCount: number,
 *   estimatedCopperCost: number
 * }} 提交负载与汇总指标
 */
export function buildTransferItemsSubmission({
  mainAccountId = null,
  sourceAccounts = [],
  selectedSourceIds = [],
  selectedItemUids = [],
}) {
  const sourceSet = new Set(Array.isArray(selectedSourceIds) ? selectedSourceIds : []);
  const uidSet = new Set(Array.isArray(selectedItemUids) ? selectedItemUids : []);
  const participatingAccounts = new Set();
  const items = [];
  let selectedUnitCount = 0;

  for (const acc of Array.isArray(sourceAccounts) ? sourceAccounts : []) {
    if (!acc?.eligible || !sourceSet.has(acc.accountId)) continue;
    for (const item of Array.isArray(acc.items) ? acc.items : []) {
      if (!item?.uid || !item.tradable || !uidSet.has(item.uid)) continue;
      const count = Math.max(1, Math.floor(Number(item.count) || 1));
      const accountId = item.accountId || acc.accountId;
      participatingAccounts.add(accountId);
      selectedUnitCount += count;
      items.push({
        accountId,
        kind: item.kind,
        id: String(item.id),
        itemId: Number(item.itemId),
        count,
        name: String(item.name || ''),
      });
    }
  }

  return {
    payload: {
      mainAccountId,
      items,
    },
    participatingAccountCount: participatingAccounts.size,
    selectedSlotCount: items.length,
    selectedUnitCount,
    estimatedCopperCost: items.length,
  };
}

/**
 * 评估目标接收账号某栏背包容量占用程度，用于容量提示色标。
 * @param {number} used 已占用格数
 * @param {number} cap 总容量格数
 * @returns {'ok'|'warn'|'full'} 占用级别
 */
export function getInventorySlotSeverity(used, cap) {
  const safeUsed = Math.max(0, Number(used) || 0);
  const safeCap = Math.max(0, Number(cap) || 0);
  if (safeCap <= 0) return 'ok';
  if (safeUsed >= safeCap) return 'full';
  const free = safeCap - safeUsed;
  if (free <= 8 || safeUsed / safeCap >= 0.85) return 'warn';
  return 'ok';
}

/**
 * 解析执行结果单条物品的状态标签与色彩类型。
 * @param {object} item 执行结果中的单件物品记录
 * @returns {{ label: string, color: string, rowTone: 'ok'|'pending'|'skipped'|'failed' }} 状态徽标配置
 */
export function resolveResultItemBadge(item) {
  if (item?.status === 'ok') {
    const claimStatus = String(item.claimStatus || 'claimed').trim();
    if (claimStatus === 'claimed') {
      return { label: '已入包', color: 'success', rowTone: 'ok' };
    }
    return { label: '商会待领', color: 'warning', rowTone: 'pending' };
  }
  if (item?.status === 'skipped') {
    return { label: '跳过', color: 'warning', rowTone: 'skipped' };
  }
  return { label: '失败', color: 'error', rowTone: 'failed' };
}

/**
 * 归整物品归集接口响应，生成结果视图头部状态与核心统计摘要。
 * @param {object|null} result `POST /api/accounts/transfer-items` 返回对象
 * @returns {object|null} 结果展示元数据
 */
export function summarizeTransferItemsResult(result) {
  if (!result) return null;
  const totalRequestedSlots = Number(result.totalRequestedSlots) || 0;
  const transferredSlots = Number(result.transferredSlots) || 0;
  const transferredUnits = Number(result.transferredUnits) || 0;
  const claimedSlots = Number(result.claimedSlots) || 0;
  const pendingClaimSlots = Number(result.pendingClaimSlots) || 0;
  const skippedSlots = Number(result.skippedSlots) || 0;
  const failedSlots = Number(result.failedSlots) || 0;
  const copperSpent = Number(result.copperSpent) || 0;
  const claimWarning = String(result.claimWarning || '').trim();
  const accountResults = Array.isArray(result.accountResults) ? result.accountResults : [];
  const hasClaimNotice = Boolean(claimWarning || pendingClaimSlots > 0);

  let tone = 'ok';
  let headline = '小号未绑物品归集已完成';

  if (failedSlots > 0 && transferredSlots === 0) {
    tone = 'err';
    headline = '物品归集未能完成';
  } else if (failedSlots > 0 || skippedSlots > 0) {
    tone = 'warn';
    headline = transferredSlots > 0 ? '物品归集部分完成' : '本次无可归集的物品项';
  } else if (pendingClaimSlots > 0) {
    tone = 'warn';
    headline = '物品归集已完成（部分待商会领取）';
  } else if (transferredSlots === 0) {
    tone = 'warn';
    headline = '本次无可归集的物品项';
  }

  return {
    totalRequestedSlots,
    transferredSlots,
    transferredUnits,
    claimedSlots,
    pendingClaimSlots,
    skippedSlots,
    failedSlots,
    copperSpent,
    claimWarning,
    hasClaimNotice,
    accountResults,
    tone,
    headline,
  };
}
