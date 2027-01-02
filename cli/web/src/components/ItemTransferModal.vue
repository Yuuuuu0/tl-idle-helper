<script setup>
/**
 * 小号未绑定物品一键归集给目标账号工作台弹窗（高密度 RPG 背包选品预览 + 执行结果战报二合一）。
 * 支持紧凑检视目标接收账号三栏背包容量、可折叠多小号来源勾选、
 * 跨账号「聚合清单」与「按账号分组」双视图无缝切换、
 * 一级分类 × 细分子类 × 多等级（碎片/1~5级+/≥2~4级）二维联动筛选、
 * 默认高价值精选（2级+宝石、宝石操作道具、2级+棉布秘银）与批量加减选，
 * 以及 1 铜币九州商会定向归集与逐号明细展示。
 */
import { computed, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import {
  AlertTriangle,
  ArrowRight,
  Backpack,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Coins,
  Crown,
  Gem,
  Inbox,
  Info,
  Layers,
  LayoutGrid,
  Loader2,
  Lock,
  Minus,
  Package,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  ShieldCheck,
  ShoppingBag,
  SlidersHorizontal,
  Sparkles,
  Users,
  XCircle,
} from 'lucide-vue-next';
import { fetchTransferItemsPreview } from '../services/api.js';
import {
  formatCoins,
  formatExactYuanbao,
  formatSectName,
  formatServerHost,
} from '../utils/format.js';
import {
  buildAggregatedTransferItems,
  buildCategoryCounts,
  buildSubKindCounts,
  buildTierFilterCounts,
  buildTransferItemsSubmission,
  buildTransferProgressView,
  filterSelectedAccountGroups,
  getInventorySlotSeverity,
  isAccountOnlineReady,
  pickDefaultMainAccountId,
  pickHighValueItemUids,
  pickInitialSourceAccountIds,
  pickRecommendedItemUids,
  reconcileSelectionOnRefresh,
  resolveResultItemBadge,
  setSourceAccountsSelection,
  sortReceiverAccounts,
  summarizeTransferItemsResult,
  toggleSourceAccountSelection,
  buildTransferToast,
} from '../utils/item-transfer.js';

const VIEW_MODE_OPTIONS = [
  { value: 'aggregated', title: '聚合清单' },
  { value: 'by_account', title: '按账号分组' },
];

const SHORT_CATEGORY_BADGE_MAP = {
  material: '材料',
  gem: '宝石',
  fragment: '残页',
  pet: '珍兽',
  consumable: '消耗',
  equip: '装备',
  other: '其他',
};

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  accounts: {
    type: Array,
    default: () => [],
  },
  progress: {
    type: Object,
    default: null,
  },
  previewFetcher: {
    type: Function,
    default: fetchTransferItemsPreview,
  },
  executor: {
    type: Function,
    required: true,
  },
});

const emit = defineEmits(['update:open']);

const mainAccountId = ref(null);
const preview = ref(null);
const loadingPreview = ref(false);
const submitting = ref(false);
const errorMessage = ref('');
const transferResult = ref(null);
const prePurchaseExpanded = ref(false);

const selectedSourceIds = ref([]);
const selectedItemUids = ref([]);
const viewMode = ref('aggregated');
const activeCategory = ref('all');
const activeSubKind = ref('all');
const activeTierFilter = ref('all');
const searchKeyword = ref('');
const sourceSectionCollapsed = ref(false);
const collapsedAccountIds = ref([]);

/** 预览请求递增序号，丢弃切换大号或快速刷新时滞后返回的旧响应 */
let previewRequestSeq = 0;
/** 记录最近一次发起预览的目标账号 ID，避免打开弹窗时触发重复拉取 */
let lastRequestedMainId = null;

/** 目标接收账号下拉候选项（大号与在线账号优先排序） */
const receiverOptions = computed(() => sortReceiverAccounts(props.accounts));

/** 当前目标接收账号状态视图（优先使用实时预览数据，加载期间回退至账号摘要防止闪烁） */
const receiverInfo = computed(() => {
  const targetId = mainAccountId.value;
  const previewMain = preview.value?.mainAccount;
  if (previewMain && (!targetId || previewMain.accountId === targetId)) {
    return previewMain;
  }
  const fallback = props.accounts.find((acc) => acc.id === targetId) || null;
  if (!fallback) return null;
  return {
    accountId: fallback.id,
    label: fallback.label || fallback.username || fallback.id,
    roleTag: fallback.roleTag || 'alt',
    serverUrl: fallback.serverUrl || '',
    onlineReady: isAccountOnlineReady(fallback),
    takeoverActive: Boolean(fallback.takeoverActive),
    busy: false,
    role: fallback.role || null,
    inventoryUsage: null,
  };
});

/** 接收账号三栏背包容量占用条目 */
const inventoryBars = computed(() => {
  const usage = receiverInfo.value?.inventoryUsage;
  if (!usage) return [];
  const defs = [
    { key: 'equip', label: '装备', used: Number(usage.equipUsed) || 0, cap: Number(usage.equipCap) || 0 },
    { key: 'prop', label: '道具', used: Number(usage.propUsed) || 0, cap: Number(usage.propCap) || 0 },
    { key: 'mat', label: '材料', used: Number(usage.matUsed) || 0, cap: Number(usage.matCap) || 0 },
  ];
  return defs.map((entry) => {
    const percent = entry.cap > 0 ? Math.min(100, Math.round((entry.used / entry.cap) * 100)) : 0;
    const free = Math.max(0, entry.cap - entry.used);
    return {
      ...entry,
      percent,
      free,
      severity: getInventorySlotSeverity(entry.used, entry.cap),
    };
  });
});

/** 接收账号是否存在已满或接近满格的背包分栏 */
const hasTightInventory = computed(() => {
  return inventoryBars.value.some((bar) => bar.severity === 'full' || bar.severity === 'warn');
});

/** 同区服来源账号完整列表 */
const sourceAccounts = computed(() => {
  return Array.isArray(preview.value?.sourceAccounts) ? preview.value.sourceAccounts : [];
});

/** 可勾选来源账号统计 */
const sourceStats = computed(() => {
  const list = sourceAccounts.value;
  const eligible = list.filter((acc) => acc.eligible);
  const eligibleAlts = eligible.filter((acc) => acc.roleTag === 'alt');
  return {
    totalCount: list.length,
    eligibleCount: eligible.length,
    eligibleIds: eligible.map((acc) => acc.accountId),
    eligibleAltIds: eligibleAlts.map((acc) => acc.accountId),
    selectedCount: selectedSourceIds.value.length,
  };
});

/** 每个来源账号当前的已选物品格数映射 */
const selectedCountByAccount = computed(() => {
  const uidSet = new Set(selectedItemUids.value);
  const map = {};
  for (const acc of sourceAccounts.value) {
    let count = 0;
    for (const item of Array.isArray(acc.items) ? acc.items : []) {
      if (item?.tradable && uidSet.has(item.uid)) count += 1;
    }
    map[acc.accountId] = count;
  }
  return map;
});

/** 当前已选来源账号下各一级分类的可选格数统计 */
const categoryCounts = computed(() => {
  return buildCategoryCounts(sourceAccounts.value, selectedSourceIds.value);
});

/** Ant Design Vue Segmented 分类筛选选项 */
const categorySegmentedOptions = computed(() => {
  return categoryCounts.value.map((cat) => ({
    value: cat.key,
    label: `${cat.label} ${cat.slotCount}`,
  }));
});

/** 当前一级分类下的细分子类胶囊计数列表 */
const subKindCounts = computed(() => {
  return buildSubKindCounts(sourceAccounts.value, selectedSourceIds.value, activeCategory.value);
});

/** 当前分类与细分子类下的等级筛选胶囊计数列表 */
const tierFilterCounts = computed(() => {
  return buildTierFilterCounts(
    sourceAccounts.value,
    selectedSourceIds.value,
    activeCategory.value,
    activeSubKind.value,
  );
});

/** 等级筛选中的阈值快捷项（>=2级 / >=3级 / >=4级） */
const tierRangeOptions = computed(() => {
  return tierFilterCounts.value.filter((opt) => opt.group === 'range');
});

/** 等级筛选中的精确等级项（碎片 / 1级~5级+） */
const tierExactOptions = computed(() => {
  return tierFilterCounts.value.filter((opt) => opt.group === 'exact');
});

/** 等级筛选的「全部等级」入口项 */
const tierAllOption = computed(() => {
  return tierFilterCounts.value.find((opt) => opt.key === 'all') || null;
});

/** 当前是否激活了任意筛选条件（分类、子类、等级或关键字） */
const hasActiveFilter = computed(() => {
  return (
    activeCategory.value !== 'all' ||
    activeSubKind.value !== 'all' ||
    activeTierFilter.value !== 'all' ||
    Boolean(String(searchKeyword.value || '').trim())
  );
});

/** 按已选来源账号分组并应用二维筛选与关键字后的完整分组列表 */
const visibleGroups = computed(() => {
  return filterSelectedAccountGroups({
    sourceAccounts: sourceAccounts.value,
    selectedSourceIds: selectedSourceIds.value,
    selectedItemUids: selectedItemUids.value,
    category: activeCategory.value,
    keyword: searchKeyword.value,
    subKind: activeSubKind.value,
    tierFilter: activeTierFilter.value,
  });
});

/** 跨已选来源账号合并后的聚合清单条目（与当前筛选条件实时联动） */
const aggregatedItems = computed(() => {
  return buildAggregatedTransferItems({
    sourceAccounts: sourceAccounts.value,
    selectedSourceIds: selectedSourceIds.value,
    selectedItemUids: selectedItemUids.value,
    category: activeCategory.value,
    keyword: searchKeyword.value,
    subKind: activeSubKind.value,
    tierFilter: activeTierFilter.value,
  });
});

/** 聚合清单面板头部统计指标与总控勾选状态 */
const aggregatedSummary = computed(() => {
  const items = aggregatedItems.value;
  let totalSlots = 0;
  let totalUnits = 0;
  let checkedKinds = 0;
  let partialKinds = 0;
  let checkedSlots = 0;
  let checkedUnits = 0;
  const tradableUids = [];
  const uidSeen = new Set();

  for (const agg of items) {
    totalSlots += agg.slotCount;
    totalUnits += agg.totalCount;
    checkedSlots += agg.checkedSlotCount;
    checkedUnits += agg.checkedUnitCount;
    if (agg.checked) checkedKinds += 1;
    else if (agg.indeterminate) partialKinds += 1;
    if (agg.tradable) {
      for (const uid of agg.tradableUids) {
        if (!uidSeen.has(uid)) {
          uidSeen.add(uid);
          tradableUids.push(uid);
        }
      }
    }
  }

  return {
    kindCount: items.length,
    totalSlots,
    totalUnits,
    checkedKinds,
    partialKinds,
    checkedSlots,
    checkedUnits,
    tradableUids,
    allChecked: tradableUids.length > 0 && checkedSlots === tradableUids.length,
    indeterminate: checkedSlots > 0 && checkedSlots < tradableUids.length,
  };
});

/** 实际渲染的账号分组：处于筛选态时自动隐藏无匹配物品的空账号分组 */
const displayedGroups = computed(() => {
  if (!hasActiveFilter.value) return visibleGroups.value;
  return visibleGroups.value.filter((group) => group.visibleItems.length > 0);
});

/** 筛选态下被自动折叠隐藏的空账号数量 */
const hiddenEmptyGroupCount = computed(() => {
  if (!hasActiveFilter.value) return 0;
  return Math.max(0, visibleGroups.value.length - displayedGroups.value.length);
});

/** 当前筛选条件下的全部可见可选物品统计 */
const visibleFilterStats = computed(() => {
  let visibleSlotCount = 0;
  let visibleTradableCount = 0;
  let visibleCheckedCount = 0;
  for (const group of visibleGroups.value) {
    visibleSlotCount += group.visibleItems.length;
    visibleTradableCount += group.visibleTradableUids.length;
    visibleCheckedCount += group.visibleCheckedCount;
  }
  return {
    visibleSlotCount,
    visibleTradableCount,
    visibleCheckedCount,
  };
});

/** 实时归集提交负载与底部核心指标汇总 */
const submission = computed(() => {
  return buildTransferItemsSubmission({
    mainAccountId: mainAccountId.value,
    sourceAccounts: sourceAccounts.value,
    selectedSourceIds: selectedSourceIds.value,
    selectedItemUids: selectedItemUids.value,
  });
});

const canExecute = computed(() => {
  return (
    !submitting.value &&
    !loadingPreview.value &&
    Boolean(mainAccountId.value) &&
    preview.value?.mainAccountId === mainAccountId.value &&
    Boolean(receiverInfo.value?.onlineReady) &&
    submission.value.selectedSlotCount > 0
  );
});

const primaryActionLabel = computed(() => {
  return receiverInfo.value?.roleTag === 'main' ? '一键归集给大号' : '一键归集给目标账号';
});

/** 执行结果明细展示元数据 */
const resultMeta = computed(() => summarizeTransferItemsResult(transferResult.value));

/** 归集执行中的 5 步实时进度可视化视图模型 */
const progressView = computed(() => {
  return buildTransferProgressView(props.progress, {
    mainAccountId: mainAccountId.value,
    mainLabel: receiverInfo.value?.label || mainAccountId.value || '',
    totalAccounts: submission.value.participatingAccountCount,
    totalRequestedSlots: submission.value.selectedSlotCount,
  });
});

/** 实时进度中的已领入包总数（取回执数与核验数较大值，确保领取与核验衔接平滑） */
const liveClaimedSlots = computed(() => {
  const s = progressView.value.stats;
  return Math.max(s.claimedSlots, s.claimedAckSlots);
});

/** 实时进度中的累计失败单数（含前置购买失败与本次归集失败） */
const liveFailedSlots = computed(() => {
  const s = progressView.value.stats;
  return s.failedSlots + s.preFailedSlots;
});

/** 主进度条可视化展示宽度（执行中保持至少 4% 起跑微光，避免 0% 静止感） */
const progressBarWidth = computed(() => {
  const pct = progressView.value.overallPercent;
  if (progressView.value.status === 'done') return 100;
  return Math.max(pct, progressView.value.status === 'running' ? 4 : 0);
});

/**
 * 将实时步骤状态映射为中文状态徽标文本。
 * @param {'done'|'active'|'pending'|'error'} status 步骤状态
 * @returns {string} 中文状态文案
 */
function getStepStatusLabel(status) {
  if (status === 'done') return '已完成';
  if (status === 'active') return '执行中';
  if (status === 'error') return '异常';
  return '等待中';
}

/**
 * 格式化前置 1 铜购入物品的类型标签。
 * @param {string} kind 物品类型编码（BAG / EQUIP / PET）
 * @returns {string} 中文类型标签
 */
function formatPrePurchaseKind(kind) {
  const upper = String(kind || '').toUpperCase();
  if (upper === 'EQUIP') return '装备';
  if (upper === 'PET') return '珍兽';
  if (upper === 'BAG') return '背包';
  return '物品';
}

/**
 * 格式化前置 1 铜购入记录的卖家展示名。
 * @param {object} item 前置购入明细项
 * @returns {string} 卖家名称
 */
function formatPrePurchaseSeller(item) {
  const name = String(item?.sellerName || '').trim();
  if (name) return name;
  if (item?.sellerId) return `角色#${item.sellerId}`;
  return '未知卖家';
}

/**
 * 切换结果视图中「前置交易行 1 铜指定物品清仓记录」的明细展开状态。
 */
function togglePrePurchaseExpanded() {
  prePurchaseExpanded.value = !prePurchaseExpanded.value;
}

/**
 * 格式化目标接收账号下拉框选项文本。
 * @param {object} acc 账号摘要
 * @returns {string} 下拉项文案
 */
function formatReceiverOption(acc) {
  const roleTag = acc.roleTag === 'main' ? '[大号]' : '[小号]';
  const roleName = acc.role?.nickname || acc.username || '未登录';
  const status = isAccountOnlineReady(acc) ? '在线' : '未在线';
  const moneyText = acc.role ? formatCoins(acc.role.money) : '0铜';
  return `${roleTag} ${acc.label}（${roleName} · ${status} · ${moneyText}）`;
}

/**
 * 格式化来源账号胶囊的悬浮提示详情。
 * @param {object} acc 来源账号条目
 * @returns {string} 提示文案
 */
function formatSourceTooltip(acc) {
  const identity = acc.roleName
    ? `${acc.label}（${acc.roleName}${acc.roleLevel > 0 ? ` Lv.${acc.roleLevel}` : ''}）`
    : acc.label || acc.accountId;
  if (!acc.eligible) {
    return `${identity} · ${acc.disabledReason || '不可选'}`;
  }
  const checked = selectedCountByAccount.value[acc.accountId] || 0;
  const lockedText = acc.lockedSlotCount > 0 ? ` · ${acc.lockedSlotCount} 格受限` : '';
  return `${identity} · 已选 ${checked}/${acc.tradableSlotCount} 格可交易物品${lockedText}`;
}

/**
 * 判断某来源账号的背包分组当前是否处于折叠状态。
 * @param {string} accountId 来源账号 ID
 * @returns {boolean} 是否折叠
 */
function isGroupCollapsed(accountId) {
  return collapsedAccountIds.value.includes(accountId);
}

/**
 * 切换来源账号背包分组的展开/折叠状态。
 * @param {string} accountId 来源账号 ID
 */
function toggleGroupCollapse(accountId) {
  if (isGroupCollapsed(accountId)) {
    collapsedAccountIds.value = collapsedAccountIds.value.filter((id) => id !== accountId);
  } else {
    collapsedAccountIds.value = [...collapsedAccountIds.value, accountId];
  }
}

/**
 * 折叠或展开区块 02「选择来源账号」，动态释放背包网格纵向可视高度。
 */
function toggleSourceSectionCollapse() {
  sourceSectionCollapsed.value = !sourceSectionCollapsed.value;
}

/**
 * 重置全部物品筛选条件（分类、细分子类、等级与搜索关键字）。
 */
function resetItemFilters() {
  activeCategory.value = 'all';
  activeSubKind.value = 'all';
  activeTierFilter.value = 'all';
  searchKeyword.value = '';
}

/**
 * 拉取同区服未绑定物品归集预览。
 * @param {{ targetMainId?: string|null, mode?: 'reset'|'preserve' }} [options]
 *   - `reset`: 首次打开弹窗、切换接收账号或继续归集时重置为默认「高价值精选」勾选
 *   - `preserve`: 手动点击刷新背包时保留用户此前已勾选但仍然有效的账号与物品 uid
 */
async function loadPreview({ targetMainId = mainAccountId.value, mode = 'reset' } = {}) {
  const seq = ++previewRequestSeq;
  lastRequestedMainId = targetMainId || null;
  loadingPreview.value = true;
  errorMessage.value = '';
  if (mode === 'reset') {
    preview.value = null;
    selectedSourceIds.value = [];
    selectedItemUids.value = [];
  }

  try {
    const data = await props.previewFetcher(targetMainId || undefined);
    if (seq !== previewRequestSeq) return;

    preview.value = data || null;
    if (data?.mainAccountId && data.mainAccountId !== mainAccountId.value) {
      lastRequestedMainId = data.mainAccountId;
      mainAccountId.value = data.mainAccountId;
    }

    const nextSources = Array.isArray(data?.sourceAccounts) ? data.sourceAccounts : [];
    if (mode === 'preserve') {
      const reconciled = reconcileSelectionOnRefresh(
        nextSources,
        selectedSourceIds.value,
        selectedItemUids.value,
      );
      selectedSourceIds.value = reconciled.sourceIds;
      selectedItemUids.value = reconciled.itemUids;
    } else {
      const initialSources = pickInitialSourceAccountIds(nextSources);
      selectedSourceIds.value = initialSources;
      selectedItemUids.value = pickHighValueItemUids(nextSources, initialSources);
    }
  } catch (err) {
    if (seq !== previewRequestSeq) return;
    errorMessage.value = err?.message || '读取同区服未绑定物品预览失败';
  } finally {
    if (seq === previewRequestSeq) {
      loadingPreview.value = false;
    }
  }
}

// 仅监听 props.open 原始布尔值，绝不因后台 WS ACCOUNTS_SNAPSHOT 刷新 props.accounts 而重置用户勾选
watch(
  () => props.open,
  (visible) => {
    if (!visible) {
      previewRequestSeq += 1;
      loadingPreview.value = false;
      return;
    }
    errorMessage.value = '';
    transferResult.value = null;
    prePurchaseExpanded.value = false;
    viewMode.value = 'aggregated';
    activeCategory.value = 'all';
    activeSubKind.value = 'all';
    activeTierFilter.value = 'all';
    searchKeyword.value = '';
    sourceSectionCollapsed.value = false;
    collapsedAccountIds.value = [];
    const defaultMain = pickDefaultMainAccountId(props.accounts);
    mainAccountId.value = defaultMain;
    void loadPreview({ targetMainId: defaultMain, mode: 'reset' });
  },
  { immediate: true },
);

// 仅在用户主动切换目标接收账号时重新拉取对应区服预览并初始化推荐勾选
watch(mainAccountId, (nextId, prevId) => {
  if (!props.open || transferResult.value || !nextId || nextId === prevId) return;
  if (nextId === lastRequestedMainId) return;
  activeCategory.value = 'all';
  activeSubKind.value = 'all';
  activeTierFilter.value = 'all';
  searchKeyword.value = '';
  collapsedAccountIds.value = [];
  void loadPreview({ targetMainId: nextId, mode: 'reset' });
});

// 切换一级分类时自动重置细分子类与等级筛选
watch(activeCategory, () => {
  activeSubKind.value = 'all';
  activeTierFilter.value = 'all';
});

// 切换细分子类或等级选项集合变化时，若当前等级筛选已不适用则自动重置
watch(
  [activeSubKind, () => tierFilterCounts.value.map((opt) => opt.key).join(',')],
  () => {
    if (activeTierFilter.value === 'all') return;
    const availableKeys = new Set(tierFilterCounts.value.map((opt) => opt.key));
    if (availableKeys.size === 0 || !availableKeys.has(activeTierFilter.value)) {
      activeTierFilter.value = 'all';
    }
  },
);

// 来源账号或数据刷新导致当前已选细分子类不可用时自动回退至全部子类
watch(
  () => subKindCounts.value.map((opt) => opt.key).join(','),
  () => {
    if (activeSubKind.value === 'all') return;
    const availableKeys = new Set(subKindCounts.value.map((opt) => opt.key));
    if (availableKeys.size === 0 || !availableKeys.has(activeSubKind.value)) {
      activeSubKind.value = 'all';
    }
  },
);

/**
 * 手动刷新同区服账号实时背包：已有预览时保留用户已勾选且依然存在的账号与物品 uid；
 * 若当前预览为空（如首次加载或切号失败后重试），则按默认推荐策略重新初始化勾选。
 */
function handleRefreshPreview() {
  if (submitting.value || loadingPreview.value) return;
  const mode = preview.value ? 'preserve' : 'reset';
  void loadPreview({ targetMainId: mainAccountId.value, mode });
}

/**
 * 勾选或取消单个来源账号（勾选时自动带入该号高价值精选物品，取消时清理该号物品）。
 * @param {object} acc 来源账号条目
 */
function toggleSourceAccount(acc) {
  if (!acc?.eligible || submitting.value) return;
  const next = toggleSourceAccountSelection({
    sourceAccounts: sourceAccounts.value,
    selectedSourceIds: selectedSourceIds.value,
    selectedItemUids: selectedItemUids.value,
    accountId: acc.accountId,
    autoSelectMode: 'highValue',
  });
  selectedSourceIds.value = next.sourceIds;
  selectedItemUids.value = next.itemUids;
}

/**
 * 快捷全选全部同区服可用小号（保留已选账号手动物品勾选，新增账号按高价值精选带入）。
 */
function selectAllEligibleAlts() {
  if (submitting.value) return;
  const next = setSourceAccountsSelection({
    sourceAccounts: sourceAccounts.value,
    prevSourceIds: selectedSourceIds.value,
    prevItemUids: selectedItemUids.value,
    nextSourceIds: sourceStats.value.eligibleAltIds,
    autoSelectMode: 'highValue',
  });
  selectedSourceIds.value = next.sourceIds;
  selectedItemUids.value = next.itemUids;
}

/**
 * 快捷全选全部同区服可用来源账号（含多主号场景下的其余可用账号，新增账号按高价值精选带入）。
 */
function selectAllEligibleSources() {
  if (submitting.value) return;
  const next = setSourceAccountsSelection({
    sourceAccounts: sourceAccounts.value,
    prevSourceIds: selectedSourceIds.value,
    prevItemUids: selectedItemUids.value,
    nextSourceIds: sourceStats.value.eligibleIds,
    autoSelectMode: 'highValue',
  });
  selectedSourceIds.value = next.sourceIds;
  selectedItemUids.value = next.itemUids;
}

/**
 * 清空全部已选来源账号与物品勾选。
 */
function clearSourceAccounts() {
  if (submitting.value) return;
  selectedSourceIds.value = [];
  selectedItemUids.value = [];
}

/**
 * 切换单件未绑定物品的勾选状态。
 * @param {object} item 物品记录
 */
function toggleItem(item) {
  if (!item?.tradable || !item?.uid || submitting.value) return;
  if (selectedItemUids.value.includes(item.uid)) {
    selectedItemUids.value = selectedItemUids.value.filter((uid) => uid !== item.uid);
  } else {
    selectedItemUids.value = [...selectedItemUids.value, item.uid];
  }
}

/**
 * 切换聚合清单中单个同名物品的跨账号批量勾选状态。
 * 已全选时批量移除其全部底层格子；未选或半选时一键补全全部可交易格子。
 * @param {object} aggItem 聚合清单物品条目
 */
function toggleAggregatedItem(aggItem) {
  if (
    !aggItem?.tradable ||
    submitting.value ||
    !Array.isArray(aggItem.tradableUids) ||
    aggItem.tradableUids.length === 0
  ) {
    return;
  }
  const targetSet = new Set(aggItem.tradableUids);
  if (aggItem.checked) {
    selectedItemUids.value = selectedItemUids.value.filter((uid) => !targetSet.has(uid));
  } else {
    const merged = new Set([...selectedItemUids.value, ...aggItem.tradableUids]);
    selectedItemUids.value = [...merged];
  }
}

/**
 * 切换聚合清单当前筛选可见全部可交易物品的全选/取消全选。
 */
function toggleAllAggregatedVisible() {
  const summary = aggregatedSummary.value;
  if (submitting.value || summary.tradableUids.length === 0) return;
  const targetSet = new Set(summary.tradableUids);
  if (summary.allChecked) {
    selectedItemUids.value = selectedItemUids.value.filter((uid) => !targetSet.has(uid));
  } else {
    const merged = new Set([...selectedItemUids.value, ...summary.tradableUids]);
    selectedItemUids.value = [...merged];
  }
}

/**
 * 切换单个来源账号下当前可见可交易物品的全选/取消全选。
 * @param {object} group 分组视图对象
 */
function toggleGroupVisibleItems(group) {
  if (!group || submitting.value || group.visibleTradableUids.length === 0) return;
  const groupUidSet = new Set(group.visibleTradableUids);
  if (group.allVisibleChecked) {
    selectedItemUids.value = selectedItemUids.value.filter((uid) => !groupUidSet.has(uid));
  } else {
    const merged = new Set([...selectedItemUids.value, ...group.visibleTradableUids]);
    selectedItemUids.value = [...merged];
  }
}

/**
 * 加选当前筛选：将当前筛选条件下全部可见可交易物品并入已选集合。
 */
function selectCurrentFilter() {
  if (submitting.value) return;
  const merged = new Set(selectedItemUids.value);
  for (const group of visibleGroups.value) {
    for (const uid of group.visibleTradableUids) {
      merged.add(uid);
    }
  }
  selectedItemUids.value = [...merged];
}

/**
 * 取消当前筛选：将当前筛选条件下全部可见可交易物品从已选集合中批量移除。
 */
function deselectCurrentFilter() {
  if (submitting.value) return;
  const removeSet = new Set();
  for (const group of visibleGroups.value) {
    for (const uid of group.visibleTradableUids) {
      removeSet.add(uid);
    }
  }
  if (removeSet.size === 0) return;
  selectedItemUids.value = selectedItemUids.value.filter((uid) => !removeSet.has(uid));
}

/**
 * 高价值精选：一键勾选 2级及以上宝石、宝石操作道具（摘除/镶嵌/合成等）以及 2级及以上棉布与秘银。
 */
function applyHighValueSelection() {
  if (submitting.value) return;
  selectedItemUids.value = pickHighValueItemUids(sourceAccounts.value, selectedSourceIds.value);
}

/**
 * 全选非消耗品：选中已选账号下全部 `defaultChecked === true` 的未绑定物品（排除挂机药水等消耗道具）。
 */
function applyRecommendedSelection() {
  if (submitting.value) return;
  selectedItemUids.value = pickRecommendedItemUids(sourceAccounts.value, selectedSourceIds.value);
}

/**
 * 清空全部已勾选物品（保留当前所选来源账号）。
 */
function clearSelectedItems() {
  if (submitting.value) return;
  selectedItemUids.value = [];
}

/**
 * 判断装备物品的星级与强化微标文案（如 `6星 +2`）。
 * @param {object} item 物品记录
 * @returns {string} 装备微标文案，非装备或无强化星级时返回空串
 */
function formatEquipBadge(item) {
  const parts = [];
  if (Number(item?.starLevel) > 0) parts.push(`${item.starLevel}星`);
  if (Number(item?.enhanceLevel) > 0) parts.push(`+${item.enhanceLevel}`);
  return parts.join(' ');
}

/**
 * 解析 RPG 背包小格左上角的分级或分类角标文本。
 * @param {object} item 附带分级元数据的物品记录
 * @returns {string} 角标文案
 */
function getSlotCornerBadge(item) {
  const badge = String(item?.tierBadge || '').trim();
  if (badge) return badge;
  return SHORT_CATEGORY_BADGE_MAP[item?.normalizedCategory] || '物品';
}

/**
 * 按物品分级与子类映射 RPG 背包小格的色彩品质层级。
 * @param {object} item 附带分级元数据的物品记录
 * @returns {'mythic'|'epic'|'rare'|'common'|'piece'|'scroll'|'charm'|'pet'|'equip'|'muted'} 品质色调键
 */
function resolveSlotTierTone(item) {
  if (!item) return 'muted';
  if (item.isPiece) return 'piece';
  if (item.hasTier) {
    const lv = Number(item.tierLevel) || 0;
    if (lv >= 5) return 'mythic';
    if (lv === 4) return 'epic';
    if (lv === 3) return 'rare';
    if (lv >= 1) return 'common';
  }
  if (item.normalizedCategory === 'fragment' || item.subKind === 'pet_book') {
    return 'scroll';
  }
  if (item.subKind === 'gem_charm' || item.subKind === 'enhance_charm') {
    return 'charm';
  }
  if (item.normalizedCategory === 'pet') {
    return 'pet';
  }
  if (item.normalizedCategory === 'equip') {
    return 'equip';
  }
  return 'muted';
}

/**
 * 判断悬浮提示中是否需要额外展示副标题（避免与分类名完全重复）。
 * @param {object} item 物品记录
 * @returns {boolean} 是否展示副标题
 */
function shouldShowSubtitle(item) {
  const sub = String(item?.subtitle || '').trim();
  const cat = String(item?.categoryLabel || '').trim();
  return Boolean(sub && sub !== cat);
}

/**
 * 提交未绑定物品一键归集请求并切换至执行结果明细视图。
 */
async function handleExecuteTransfer() {
  if (!mainAccountId.value) {
    message.warning('请先选择目标接收账号');
    return;
  }
  if (!receiverInfo.value?.onlineReady) {
    message.warning('目标接收账号当前未在线，请先连接账号后再执行归集');
    return;
  }
  if (submission.value.selectedSlotCount === 0) {
    message.warning('请至少勾选一件可交易的未绑定物品');
    return;
  }

  submitting.value = true;
  errorMessage.value = '';
  prePurchaseExpanded.value = false;
  try {
    const res = await props.executor(submission.value.payload);
    transferResult.value = res;
    const pre = res?.prePurchase;
    prePurchaseExpanded.value = Boolean(
      pre && ((Number(pre.failedSlots) || 0) > 0 || (Number(pre.pendingClaimSlots) || 0) > 0),
    );
    const toast = buildTransferToast(res);
    message[toast.type](toast.text);
  } catch (err) {
    const msg = err?.message || '物品归集执行失败';
    errorMessage.value = msg;
    message.error(`物品归集失败：${msg}`);
  } finally {
    submitting.value = false;
  }
}

/**
 * 从执行结果明细返回配置选品视图，重置筛选条件与折叠状态，并重新拉取最新背包预览。
 */
function handleContinueTransfer() {
  transferResult.value = null;
  prePurchaseExpanded.value = false;
  errorMessage.value = '';
  resetItemFilters();
  collapsedAccountIds.value = [];
  void loadPreview({ targetMainId: mainAccountId.value, mode: 'reset' });
}

/**
 * 关闭弹窗（归集执行期间锁定防误关闭）。
 */
function handleClose() {
  if (submitting.value) return;
  emit('update:open', false);
}
</script>

<template>
  <a-modal
    :open="open"
    :width="1040"
    :style="{ top: '24px', maxWidth: 'calc(100vw - 32px)' }"
    :footer="null"
    :closable="!submitting"
    :mask-closable="!submitting"
    :keyboard="!submitting"
    destroy-on-close
    @cancel="handleClose"
  >
    <template #title>
      <div class="modal-title-row">
        <span class="title-crate-seal">
          <Package :size="15" />
        </span>
        <span class="title-main">小号未绑物品一键归集</span>
        <a-tag color="gold" class="title-tag">1 铜币定向商会 · 零元宝损耗</a-tag>
      </div>
    </template>

    <!-- 视图三：执行结果战报视图 -->
    <div v-if="transferResult && resultMeta" class="transfer-layout">
      <section class="result-hero" :class="`result-hero--${resultMeta.tone}`">
        <div class="result-hero-left">
          <CheckCircle2 v-if="resultMeta.tone === 'ok'" :size="20" class="hero-icon-jade" />
          <AlertTriangle v-else-if="resultMeta.tone === 'warn'" :size="20" class="hero-icon-amber" />
          <XCircle v-else :size="20" class="hero-icon-err" />
          <div>
            <strong class="result-headline">{{ resultMeta.headline }}</strong>
            <div class="result-subline">
              目标接收账号：{{ receiverInfo?.label || transferResult.mainAccountId }}
              <template v-if="receiverInfo?.role?.nickname">
                （{{ receiverInfo.role.nickname }} · {{ formatSectName(receiverInfo.role.sect) }} Lv.{{ receiverInfo.role.level }}）
              </template>
            </div>
          </div>
        </div>

        <div class="result-tags tabular-nums">
          <a-tag :color="resultMeta.claimedSlots > 0 ? 'success' : 'error'">
            已到账 {{ resultMeta.claimedSlots }} / {{ resultMeta.totalRequestedSlots }} 格
          </a-tag>
          <a-tag v-if="resultMeta.pendingClaimSlots > 0" color="warning">
            已成交未到账 {{ resultMeta.pendingClaimSlots }} 格
          </a-tag>
          <a-tag v-if="resultMeta.skippedSlots > 0" color="warning">
            跳过 {{ resultMeta.skippedSlots }} 格
          </a-tag>
          <a-tag v-if="resultMeta.failedSlots > 0" color="error">
            失败 {{ resultMeta.failedSlots }} 格
          </a-tag>
        </div>
      </section>

      <!-- 商会待领取醒目提醒横幅 -->
      <div v-if="resultMeta.hasClaimNotice" class="claim-warning-banner">
        <Inbox :size="16" class="claim-warning-icon" />
        <div class="claim-warning-copy">
          <strong v-if="resultMeta.claimWarning">{{ resultMeta.claimWarning }}</strong>
          <span class="claim-warning-reassure">
            以上物品未在接收账号背包中查到，请进游戏核对接收账号九州商会「待领取」并手动领取。
          </span>
        </div>
      </div>

      <!-- 4 项核心指标卡片 -->
      <div class="kpi-grid tabular-nums">
        <div class="kpi-card kpi-card--jade">
          <span class="kpi-label">确认到账格数</span>
          <strong class="kpi-value kpi-value--jade">{{ resultMeta.claimedSlots }}</strong>
          <span class="kpi-unit">共请求 {{ resultMeta.totalRequestedSlots }} 格</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">商会成交件数</span>
          <strong class="kpi-value">{{ formatExactYuanbao(resultMeta.transferredUnits) }}</strong>
          <span class="kpi-unit">件 · 成交 {{ resultMeta.transferredSlots }} 格</span>
        </div>
        <div
          class="kpi-card"
          :class="{ 'kpi-card--amber': resultMeta.pendingClaimSlots > 0 }"
        >
          <span class="kpi-label">背包已到账 / 未到账</span>
          <strong
            class="kpi-value"
            :class="resultMeta.pendingClaimSlots > 0 ? 'kpi-value--amber' : 'kpi-value--jade'"
          >
            {{ resultMeta.claimedSlots }} / {{ resultMeta.pendingClaimSlots }}
          </strong>
          <span class="kpi-unit">
            {{ resultMeta.pendingClaimSlots > 0 ? '部分已成交物品未在背包查到' : '以接收账号背包实况核验' }}
          </span>
        </div>
        <div class="kpi-card kpi-card--gold">
          <span class="kpi-label">总消耗铜币</span>
          <strong class="kpi-value kpi-value--gold">{{ formatCoins(resultMeta.totalCopperSpent) }}</strong>
          <span class="kpi-unit">
            <template v-if="resultMeta.prePurchase.copperSpent > 0">
              归集 {{ formatCoins(resultMeta.copperSpent) }} + 前置 {{ formatCoins(resultMeta.prePurchase.copperSpent) }}
            </template>
            <template v-else>
              1 铜/单 · 零元宝损耗
            </template>
          </span>
        </div>
      </div>

      <!-- 前置交易行 1 铜指定物品清仓成果卡片 -->
      <section
        v-if="resultMeta.prePurchase.hasPrePurchase"
        class="pre-purchase-panel"
        :class="{
          'pre-purchase-panel--warn':
            resultMeta.prePurchase.failedSlots > 0 || resultMeta.prePurchase.pendingClaimSlots > 0,
        }"
      >
        <div class="pre-purchase-head">
          <div class="pre-purchase-title-group">
            <span class="pre-purchase-seal">
              <ShoppingBag :size="15" />
            </span>
            <div class="pre-purchase-heading">
              <div class="pre-purchase-title-row">
                <strong class="pre-purchase-title">前置交易行 1 铜指定物品清仓记录</strong>
                <span class="pre-purchase-badge">释放 25 单上架上限</span>
              </div>
              <span class="pre-purchase-sub">
                归集前已自动扫货买下交易行中指定给接收账号的 1 铜挂单
              </span>
            </div>
          </div>

          <div class="pre-purchase-metrics tabular-nums">
            <span class="pre-stat-pill">
              发现 <strong>{{ resultMeta.prePurchase.foundSlots }}</strong> 单
            </span>
            <span class="pre-stat-pill pre-stat-pill--jade">
              已购 <strong>{{ resultMeta.prePurchase.boughtSlots }}</strong> 单
              <template v-if="resultMeta.prePurchase.boughtUnits > 0">
                （{{ formatExactYuanbao(resultMeta.prePurchase.boughtUnits) }} 件）
              </template>
            </span>
            <span class="pre-stat-pill">
              已领入包 <strong>{{ resultMeta.prePurchase.claimedSlots }}</strong> 单
            </span>
            <span class="pre-stat-pill pre-stat-pill--gold">
              消耗 <strong>{{ formatCoins(resultMeta.prePurchase.copperSpent) }}</strong>
            </span>
            <a-tag
              v-if="resultMeta.prePurchase.pendingClaimSlots > 0"
              color="warning"
              class="compact-tag"
            >
              暂留待领 {{ resultMeta.prePurchase.pendingClaimSlots }} 单
            </a-tag>
            <a-tag
              v-if="resultMeta.prePurchase.failedSlots > 0"
              color="error"
              class="compact-tag"
            >
              失败 {{ resultMeta.prePurchase.failedSlots }} 单
            </a-tag>

            <a-button
              v-if="resultMeta.prePurchase.items.length > 0"
              size="small"
              type="text"
              class="pre-expand-btn"
              @click="togglePrePurchaseExpanded"
            >
              <span>
                {{ prePurchaseExpanded ? '收起明细' : `展开明细 (${resultMeta.prePurchase.items.length})` }}
              </span>
              <ChevronUp v-if="prePurchaseExpanded" :size="13" />
              <ChevronDown v-else :size="13" />
            </a-button>
          </div>
        </div>

        <div
          v-if="prePurchaseExpanded && resultMeta.prePurchase.items.length > 0"
          class="pre-purchase-body"
        >
          <div class="pre-purchase-items-grid">
            <a-tooltip
              v-for="(item, idx) in resultMeta.prePurchase.items"
              :key="`${item.listingId || idx}:${item.name}`"
              :title="
                item.reason
                  ? `${item.name} ×${item.count} · 卖家：${formatPrePurchaseSeller(item)} · ${item.reason}`
                  : `${item.name} ×${item.count} · 卖家：${formatPrePurchaseSeller(item)}`
              "
            >
              <div
                class="pre-item-card"
                :class="item.status === 'ok' ? 'pre-item-card--ok' : 'pre-item-card--failed'"
              >
                <div class="pre-item-top">
                  <strong class="pre-item-name">{{ item.name }}</strong>
                  <span class="pre-item-qty tabular-nums">×{{ item.count }}</span>
                </div>
                <div class="pre-item-meta">
                  <span class="pre-item-kind">{{ formatPrePurchaseKind(item.kind) }}</span>
                  <span class="pre-item-seller">卖家：{{ formatPrePurchaseSeller(item) }}</span>
                </div>
                <div class="pre-item-foot">
                  <a-tag
                    :color="item.status === 'ok' ? 'success' : 'error'"
                    class="compact-tag"
                  >
                    {{ item.status === 'ok' ? '已购买' : '失败' }}
                  </a-tag>
                  <span v-if="item.reason" class="pre-item-reason">{{ item.reason }}</span>
                </div>
              </div>
            </a-tooltip>
          </div>
        </div>
      </section>

      <!-- 按账号分组的执行明细多列网格 -->
      <section class="panel-section">
        <div class="section-head">
          <span class="step-index">明细</span>
          <strong class="section-title">
            逐号物品执行记录（共 {{ resultMeta.accountResults.length }} 个来源账号）
          </strong>
        </div>

        <div v-if="resultMeta.accountResults.length > 0" class="result-account-list">
          <div
            v-for="accRes in resultMeta.accountResults"
            :key="accRes.accountId"
            class="result-account-block"
          >
            <div class="result-account-head">
              <div class="result-account-identity">
                <strong class="row-label">{{ accRes.label || accRes.accountId }}</strong>
                <span v-if="accRes.roleName" class="row-role">{{ accRes.roleName }}</span>
              </div>
              <div class="result-account-stats tabular-nums">
                <span class="acc-stat-ok">
                  成交 {{ accRes.transferredSlots }} 格 · {{ formatExactYuanbao(accRes.transferredUnits) }} 件
                </span>
                <span v-if="accRes.skippedSlots > 0" class="acc-stat-warn">跳过 {{ accRes.skippedSlots }}</span>
                <span v-if="accRes.failedSlots > 0" class="acc-stat-err">失败 {{ accRes.failedSlots }}</span>
              </div>
            </div>

            <div class="result-items-grid">
              <a-tooltip
                v-for="item in accRes.items || []"
                :key="item.uid || `${accRes.accountId}:${item.id}`"
                :title="item.reason ? `${item.name} · ${item.reason}` : item.name"
              >
                <div
                  class="result-item-card"
                  :class="`result-item-card--${resolveResultItemBadge(item).rowTone}`"
                >
                  <div class="result-item-card-top">
                    <strong class="result-item-name">{{ item.name }}</strong>
                    <span class="result-item-qty tabular-nums">
                      <template v-if="item.status === 'ok' && item.transferredCount !== item.requestedCount">
                        {{ item.transferredCount }}/{{ item.requestedCount }}
                      </template>
                      <template v-else-if="item.status === 'ok'">
                        ×{{ item.transferredCount }}
                      </template>
                      <template v-else>
                        ×{{ item.requestedCount }}
                      </template>
                    </span>
                  </div>
                  <div class="result-item-card-foot">
                    <a-tag :color="resolveResultItemBadge(item).color" class="compact-tag">
                      {{ resolveResultItemBadge(item).label }}
                    </a-tag>
                    <span v-if="item.reason" class="result-item-reason">{{ item.reason }}</span>
                  </div>
                </div>
              </a-tooltip>
            </div>
          </div>
        </div>

        <div v-else class="empty-state-box">
          <Package :size="18" class="empty-icon" />
          <span>本次未产生逐项归集记录。</span>
        </div>
      </section>

      <div class="result-footer-bar">
        <a-button @click="handleContinueTransfer">
          <RefreshCw :size="13" />
          <span>继续归集其余物品</span>
        </a-button>
        <a-button type="primary" @click="handleClose">
          <ShieldCheck :size="14" />
          <span>完成关闭</span>
        </a-button>
      </div>
    </div>

    <!-- 视图二：执行中 5 步实时进度工作台视图 -->
    <div v-else-if="submitting" class="transfer-layout progress-workbench">
      <!-- 顶部实时主状态英雄卡 -->
      <section
        class="progress-hero"
        :class="{
          'progress-hero--done': progressView.status === 'done',
          'progress-hero--error': progressView.status === 'error',
        }"
      >
        <div class="progress-hero-top">
          <div class="progress-hero-left">
            <div
              class="progress-orbital"
              :class="`progress-orbital--${progressView.status}`"
            >
              <CheckCircle2 v-if="progressView.status === 'done'" :size="20" />
              <XCircle v-else-if="progressView.status === 'error'" :size="20" />
              <Loader2 v-else :size="20" class="icon-spin" />
            </div>

            <div class="progress-hero-copy">
              <div class="progress-step-kicker tabular-nums">
                <span class="progress-step-chip">
                  步骤 {{ progressView.activeStep.code }} / 05
                </span>
                <span class="progress-phase-name">{{ progressView.activeStep.title }}</span>
              </div>
              <strong class="progress-live-message">{{ progressView.message }}</strong>
            </div>
          </div>

          <div class="progress-hero-right tabular-nums">
            <div class="progress-percent-readout">
              <span class="progress-percent-num">{{ progressView.overallPercent }}</span>
              <span class="progress-percent-sym">%</span>
            </div>
            <span class="progress-sub-counter">
              <template v-if="progressView.total > 0">
                当前步骤 {{ progressView.current }} / {{ progressView.total }}
              </template>
              <template v-else>
                实时同步执行中
              </template>
            </span>
          </div>
        </div>

        <!-- 实时焦点上下文徽标条：接收账号 / 正在处理的来源账号 / 正在处理的物品 -->
        <div class="progress-focus-strip tabular-nums">
          <span class="focus-chip focus-chip--receiver">
            <Crown v-if="receiverInfo?.roleTag === 'main'" :size="11" />
            <Users v-else :size="11" />
            <span>接收目标：{{ progressView.mainLabel || receiverInfo?.label || mainAccountId }}</span>
          </span>

          <span
            v-if="progressView.currentAccountLabel || progressView.currentAccountIndex > 0"
            class="focus-chip focus-chip--account"
          >
            <Users :size="11" />
            <span>
              当前账号
              <template v-if="progressView.totalAccounts > 0 && progressView.currentAccountIndex > 0">
                {{ progressView.currentAccountIndex }}/{{ progressView.totalAccounts }}
              </template>
              <template v-if="progressView.currentAccountLabel">
                · {{ progressView.currentAccountLabel }}
              </template>
            </span>
          </span>

          <span v-if="progressView.currentItemName" class="focus-chip focus-chip--item">
            <Package :size="11" />
            <span>正在处理：{{ progressView.currentItemName }}</span>
          </span>

          <span
            v-else-if="progressView.stats.totalRequestedSlots > 0"
            class="focus-chip focus-chip--muted"
          >
            <Layers :size="11" />
            <span>
              本次计划归集 {{ progressView.stats.totalRequestedSlots }} 格
              <template v-if="progressView.totalAccounts > 0">
                （{{ progressView.totalAccounts }} 个参与账号）
              </template>
            </span>
          </span>
        </div>

        <!-- 定制鎏金流体主进度条 -->
        <div class="progress-master-block">
          <div class="progress-master-track">
            <div
              class="progress-master-fill"
              :class="{
                'progress-master-fill--active': progressView.status === 'running',
                'progress-master-fill--done': progressView.status === 'done',
                'progress-master-fill--error': progressView.status === 'error',
              }"
              :style="{ width: `${progressBarWidth}%` }"
            />
          </div>
          <div class="progress-master-ticks tabular-nums">
            <span
              v-for="step in progressView.steps"
              :key="step.key"
              class="progress-tick"
              :class="`progress-tick--${step.status}`"
            >
              {{ step.code }}
            </span>
          </div>
        </div>
      </section>

      <!-- 5 步执行流水线轨道卡片 -->
      <section class="panel-section progress-pipeline-section">
        <div class="section-head">
          <span class="step-index">流水线</span>
          <strong class="section-title">归集 5 步实时执行进度</strong>
          <span class="pipeline-hint">按序自动执行：停战 · 清仓 1 铜单 · 逐格归集 · 自动入包 · 核验复工</span>
        </div>

        <div class="progress-pipeline">
          <div
            v-for="(step, idx) in progressView.steps"
            :key="step.key"
            class="pipeline-step"
            :class="`pipeline-step--${step.status}`"
          >
            <div class="pipeline-rail">
              <span class="pipeline-node" :class="`pipeline-node--${step.status}`">
                <Check v-if="step.status === 'done'" :size="12" :stroke-width="3" />
                <Loader2 v-else-if="step.status === 'active'" :size="12" class="icon-spin" />
                <XCircle v-else-if="step.status === 'error'" :size="12" />
                <span v-else class="tabular-nums">{{ step.code }}</span>
              </span>
              <span
                v-if="idx < progressView.steps.length - 1"
                class="pipeline-connector"
                :class="{
                  'pipeline-connector--done': step.status === 'done',
                  'pipeline-connector--active': step.status === 'active',
                }"
              />
            </div>

            <div class="pipeline-content">
              <div class="pipeline-row-top">
                <div class="pipeline-title-group">
                  <span class="pipeline-code tabular-nums">{{ step.code }}</span>
                  <strong class="pipeline-title">{{ step.title }}</strong>
                  <span class="pipeline-state-pill" :class="`pipeline-state-pill--${step.status}`">
                    {{ getStepStatusLabel(step.status) }}
                  </span>
                </div>
                <span
                  class="pipeline-counter tabular-nums"
                  :class="`pipeline-counter--${step.status}`"
                >
                  {{ step.counterText }}
                </span>
              </div>

              <div class="pipeline-detail tabular-nums">{{ step.detail }}</div>

              <div
                v-if="step.status === 'active' && progressView.total > 0"
                class="pipeline-subbar-row tabular-nums"
              >
                <div class="pipeline-subbar-track">
                  <div
                    class="pipeline-subbar-fill"
                    :style="{ width: `${Math.max(step.percent, 3)}%` }"
                  />
                </div>
                <span class="pipeline-subbar-pct">{{ step.percent }}%</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 底部实时战况 4 格紧凑指标条 -->
      <div class="progress-kpi-grid tabular-nums">
        <div
          class="progress-kpi-card"
          :class="{ 'progress-kpi-card--gold': progressView.stats.preBoughtSlots > 0 }"
        >
          <span class="progress-kpi-label">
            <ShoppingBag :size="11" />
            <span>前置已购 1 铜单</span>
          </span>
          <strong
            class="progress-kpi-value"
            :class="{ 'progress-kpi-value--gold': progressView.stats.preBoughtSlots > 0 }"
          >
            {{ progressView.stats.preBoughtSlots }}
          </strong>
          <span class="progress-kpi-sub">
            <template v-if="progressView.stats.preFoundSlots > 0">
              发现 {{ progressView.stats.preFoundSlots }} 单 · 已领 {{ progressView.stats.preClaimedSlots }} 单
            </template>
            <template v-else>
              自动清仓释放 25 单上限
            </template>
          </span>
        </div>

        <div
          class="progress-kpi-card"
          :class="{ 'progress-kpi-card--jade': progressView.stats.transferredSlots > 0 }"
        >
          <span class="progress-kpi-label">
            <Package :size="11" />
            <span>本次归集成交</span>
          </span>
          <strong
            class="progress-kpi-value"
            :class="{ 'progress-kpi-value--jade': progressView.stats.transferredSlots > 0 }"
          >
            {{ progressView.stats.transferredSlots }}
          </strong>
          <span class="progress-kpi-sub">
            共请求 {{ progressView.stats.totalRequestedSlots }} 格 · {{ formatExactYuanbao(progressView.stats.transferredUnits) }} 件
          </span>
        </div>

        <div class="progress-kpi-card">
          <span class="progress-kpi-label">
            <Inbox :size="11" />
            <span>已领入包单数</span>
          </span>
          <strong class="progress-kpi-value progress-kpi-value--jade">
            {{ liveClaimedSlots }}
          </strong>
          <span class="progress-kpi-sub">
            <template v-if="progressView.stats.preClaimedSlots > 0">
              前置已领 {{ progressView.stats.preClaimedSlots }} 单 · 商会入包同步中
            </template>
            <template v-else>
              接收账号商会待领自动入包
            </template>
          </span>
        </div>

        <div
          class="progress-kpi-card"
          :class="{
            'progress-kpi-card--err': liveFailedSlots > 0,
            'progress-kpi-card--amber': liveFailedSlots === 0 && progressView.stats.skippedSlots > 0,
          }"
        >
          <span class="progress-kpi-label">
            <AlertTriangle :size="11" />
            <span>跳过 / 失败</span>
          </span>
          <strong
            class="progress-kpi-value"
            :class="{
              'progress-kpi-value--err': liveFailedSlots > 0,
              'progress-kpi-value--amber': liveFailedSlots === 0 && progressView.stats.skippedSlots > 0,
            }"
          >
            {{ progressView.stats.skippedSlots }} / {{ liveFailedSlots }}
          </strong>
          <span class="progress-kpi-sub">
            {{ liveFailedSlots > 0 ? '部分单据异常，完成后可查明细' : '全程 1 铜定向交易保障安全' }}
          </span>
        </div>
      </div>

      <!-- 防误关锁死提示脚栏 -->
      <div class="progress-lock-footer">
        <div class="progress-lock-copy">
          <Lock :size="13" class="progress-lock-icon" />
          <span>归集执行期间已锁定弹窗防误关，全部步骤结束后将自动核验到账并恢复原托管状态。</span>
        </div>
        <span class="progress-lock-badge">
          <ShieldCheck :size="13" />
          <span>正在安全执行</span>
        </span>
      </div>
    </div>

    <!-- 视图一：配置选品预览视图 -->
    <div v-else class="transfer-layout transfer-layout--compact">
      <!-- 区块 01 · 目标接收账号单行紧凑栏 -->
      <section class="panel-section panel-section--receiver">
        <div class="receiver-compact-bar">
          <div class="receiver-select-slot">
            <span class="step-index">01</span>
            <span class="receiver-slot-label">接收</span>
            <a-select
              v-model:value="mainAccountId"
              size="small"
              placeholder="选择目标接收账号"
              class="receiver-select-control"
              :disabled="submitting"
            >
              <a-select-option
                v-for="acc in receiverOptions"
                :key="acc.id"
                :value="acc.id"
              >
                {{ formatReceiverOption(acc) }}
              </a-select-option>
            </a-select>
          </div>

          <div v-if="receiverInfo" class="receiver-compact-status">
            <span
              class="mini-role-badge"
              :class="receiverInfo.roleTag === 'main' ? 'mini-role-badge--main' : 'mini-role-badge--alt'"
            >
              <Crown v-if="receiverInfo.roleTag === 'main'" :size="10" />
              <Users v-else :size="10" />
              <span>{{ receiverInfo.roleTag === 'main' ? '大号' : '小号' }}</span>
            </span>
            <span
              class="online-dot"
              :class="receiverInfo.onlineReady ? 'online-dot--on' : 'online-dot--off'"
              :title="receiverInfo.onlineReady ? '在线就绪' : '未在线'"
            />
            <strong class="receiver-compact-role" :title="receiverInfo.role?.nickname || receiverInfo.label">
              {{
                receiverInfo.role
                  ? `${receiverInfo.role.nickname} · ${formatSectName(receiverInfo.role.sect)} Lv.${receiverInfo.role.level}`
                  : receiverInfo.label || '未加载角色'
              }}
            </strong>
            <span class="receiver-compact-meta tabular-nums">
              <Server :size="11" />
              <span>{{ formatServerHost(receiverInfo.serverUrl) }}</span>
            </span>
            <span class="receiver-compact-coins tabular-nums">
              <Coins :size="11" class="coin-inline" />
              <span>{{ formatCoins(receiverInfo.role?.money) }}</span>
            </span>
          </div>

          <div class="receiver-compact-right">
            <div v-if="inventoryBars.length > 0" class="usage-inline-pills tabular-nums">
              <a-tooltip
                v-for="bar in inventoryBars"
                :key="bar.key"
                :title="`${bar.label}栏已用 ${bar.used}/${bar.cap}（剩余 ${bar.free} 空位${bar.severity === 'full' ? ' · 满格将暂存商会待领' : ''}）`"
              >
                <div class="usage-pill" :class="`usage-pill--${bar.severity}`">
                  <div class="usage-pill-row">
                    <span class="usage-pill-name">{{ bar.label }}</span>
                    <strong class="usage-pill-val">{{ bar.used }}/{{ bar.cap }}</strong>
                  </div>
                  <div class="usage-pill-track">
                    <div class="usage-pill-fill" :style="{ width: `${bar.percent}%` }" />
                  </div>
                </div>
              </a-tooltip>
              <a-tooltip
                v-if="hasTightInventory"
                title="接收账号部分背包分栏接近或已满格，超出部分将安全存放在九州商会「待领取」"
              >
                <span class="usage-warn-badge">
                  <Backpack :size="12" />
                </span>
              </a-tooltip>
            </div>

            <a-tooltip title="重新扫描同区服账号实时背包与接收方格位（保留已勾选物品）">
              <a-button
                size="small"
                :loading="loadingPreview"
                :disabled="submitting"
                @click="handleRefreshPreview"
              >
                <RefreshCw v-if="!loadingPreview" :size="12" />
                <span>刷新背包</span>
              </a-button>
            </a-tooltip>
          </div>
        </div>

        <div v-if="receiverInfo && !receiverInfo.onlineReady" class="inline-alert inline-alert--warn">
          <AlertTriangle :size="14" />
          <span>目标接收账号当前未在线或未完成角色加载，请先在左侧列表连接该账号后再执行归集。</span>
        </div>
      </section>

      <!-- 区块 02 · 可折叠高密度来源账号胶囊区 -->
      <section class="panel-section panel-section--source">
        <div class="section-head">
          <span class="step-index">02</span>
          <strong class="section-title">
            选择来源账号
            <span class="title-count tabular-nums">
              （已选 {{ sourceStats.selectedCount }} / 可用 {{ sourceStats.eligibleCount }} / 共 {{ sourceStats.totalCount }}）
            </span>
          </strong>
          <a-tooltip
            v-if="(preview?.otherServerCount || 0) > 0"
            :title="`已自动过滤 ${preview.otherServerCount} 个非同区服账号（九州商会定向交易仅限同区服）`"
          >
            <span class="cross-server-pill tabular-nums">
              已滤异服 {{ preview.otherServerCount }}
            </span>
          </a-tooltip>

          <div class="head-actions">
            <a-button
              size="small"
              :disabled="sourceStats.eligibleAltIds.length === 0 || submitting"
              @click="selectAllEligibleAlts"
            >
              全选小号 ({{ sourceStats.eligibleAltIds.length }})
            </a-button>
            <a-button
              size="small"
              type="primary"
              ghost
              :disabled="sourceStats.eligibleIds.length === 0 || submitting"
              @click="selectAllEligibleSources"
            >
              全选可用 ({{ sourceStats.eligibleIds.length }})
            </a-button>
            <a-button
              size="small"
              :disabled="selectedSourceIds.length === 0 || submitting"
              @click="clearSourceAccounts"
            >
              清空
            </a-button>
            <a-button
              type="text"
              size="small"
              class="section-collapse-btn"
              @click="toggleSourceSectionCollapse"
            >
              <ChevronDown v-if="sourceSectionCollapsed" :size="13" />
              <ChevronUp v-else :size="13" />
              <span>{{ sourceSectionCollapsed ? '展开' : '折叠' }}</span>
            </a-button>
          </div>
        </div>

        <template v-if="!sourceSectionCollapsed">
          <div v-if="loadingPreview && !preview" class="loading-box loading-box--compact">
            <Loader2 :size="15" class="icon-spin loading-icon" />
            <span>正在扫描同区服来源账号背包未绑定物品…</span>
          </div>

          <div v-else-if="sourceAccounts.length > 0" class="source-capsule-grid">
            <a-tooltip
              v-for="acc in sourceAccounts"
              :key="acc.accountId"
              :mouse-enter-delay="0.3"
              :title="formatSourceTooltip(acc)"
            >
              <div
                class="source-capsule"
                :class="{
                  'source-capsule--selected': selectedSourceIds.includes(acc.accountId),
                  'source-capsule--disabled': !acc.eligible,
                }"
                @click="toggleSourceAccount(acc)"
              >
                <span
                  class="source-capsule-check"
                  :class="{
                    'source-capsule-check--on': selectedSourceIds.includes(acc.accountId),
                    'source-capsule-check--off': !acc.eligible,
                  }"
                >
                  <Check v-if="selectedSourceIds.includes(acc.accountId)" :size="10" :stroke-width="3" />
                </span>
                <span
                  class="online-dot"
                  :class="acc.onlineReady ? 'online-dot--on' : 'online-dot--off'"
                />
                <span class="source-capsule-name">{{ acc.label }}</span>
                <span v-if="acc.roleTag === 'main'" class="source-main-pill">主</span>
                <span v-else-if="acc.roleName" class="source-capsule-role">{{ acc.roleName }}</span>
                <span
                  v-if="acc.eligible"
                  class="source-slot-chip tabular-nums"
                  :class="{ 'source-slot-chip--active': selectedSourceIds.includes(acc.accountId) }"
                >
                  <template v-if="selectedSourceIds.includes(acc.accountId)">
                    {{ selectedCountByAccount[acc.accountId] || 0 }}/{{ acc.tradableSlotCount }}
                  </template>
                  <template v-else>
                    {{ acc.tradableSlotCount }}格
                  </template>
                </span>
                <span v-else class="source-disabled-chip">
                  {{ acc.disabledReason || '离线' }}
                </span>
              </div>
            </a-tooltip>
          </div>

          <div v-else class="empty-state-box empty-state-box--compact">
            <Users :size="15" class="empty-icon" />
            <span>当前目标账号所在区服暂无其他可用来源账号。</span>
          </div>
        </template>
      </section>

      <!-- 区块 03 · 背包未绑定物品清单（默认跨账号聚合清单 + 按账号分组双视图） -->
      <section class="panel-section panel-section--vault">
        <div class="section-head">
          <span class="step-index">03</span>
          <strong class="section-title">
            背包未绑定物品清单
            <span class="title-count tabular-nums">
              <template v-if="viewMode === 'aggregated'">
                （{{ aggregatedSummary.kindCount }} 种 · {{ visibleFilterStats.visibleSlotCount }} 格 · 已选 {{ submission.selectedSlotCount }} 格）
              </template>
              <template v-else>
                （筛选可见 {{ visibleFilterStats.visibleSlotCount }} 格 · 已选 {{ submission.selectedSlotCount }} 格）
              </template>
            </span>
          </strong>

          <div class="head-actions">
            <a-segmented
              v-model:value="viewMode"
              :options="VIEW_MODE_OPTIONS"
              size="small"
              :disabled="submitting"
              class="view-mode-segmented"
            >
              <template #label="{ value, title }">
                <span class="view-mode-option">
                  <LayoutGrid v-if="value === 'aggregated'" :size="11" />
                  <Users v-else :size="11" />
                  <span>{{ title }}</span>
                </span>
              </template>
            </a-segmented>
            <span class="head-actions-sep" />
            <a-tooltip title="默认精选：2级及以上宝石、宝石操作道具（摘除/镶嵌/合成等）、2级及以上棉布与秘银">
              <a-button
                size="small"
                type="primary"
                ghost
                class="vault-action-btn"
                :disabled="selectedSourceIds.length === 0 || submitting"
                @click="applyHighValueSelection"
              >
                <Gem :size="11" />
                <span>高价值精选</span>
              </a-button>
            </a-tooltip>
            <a-tooltip title="一键勾选全部非消耗类未绑定物品，避免误转小号挂机药水">
              <a-button
                size="small"
                class="vault-action-btn"
                :disabled="selectedSourceIds.length === 0 || submitting"
                @click="applyRecommendedSelection"
              >
                <Sparkles :size="11" />
                <span>全选非消耗品</span>
              </a-button>
            </a-tooltip>
            <a-tooltip title="将当前筛选条件下全部可见可交易物品并入已选">
              <a-button
                size="small"
                class="vault-action-btn"
                :disabled="visibleFilterStats.visibleTradableCount === 0 || submitting"
                @click="selectCurrentFilter"
              >
                加选当前筛选
              </a-button>
            </a-tooltip>
            <a-tooltip title="将当前筛选条件下已勾选的物品批量取消勾选（例如快速剔除碎片或低级宝石）">
              <a-button
                size="small"
                class="vault-action-btn"
                :disabled="visibleFilterStats.visibleCheckedCount === 0 || submitting"
                @click="deselectCurrentFilter"
              >
                取消当前筛选
              </a-button>
            </a-tooltip>
            <a-button
              size="small"
              class="vault-action-btn"
              :disabled="selectedItemUids.length === 0 || submitting"
              @click="clearSelectedItems"
            >
              清空已选
            </a-button>
          </div>
        </div>

        <!-- 多维筛选控制台：一级分类 + 关键字 + 细分子类 + 多等级 -->
        <div class="filter-dock">
          <div class="filter-row-primary">
            <div class="category-segmented-scroll">
              <a-segmented
                v-model:value="activeCategory"
                :options="categorySegmentedOptions"
                size="small"
                :disabled="submitting"
              />
            </div>

            <a-input
              v-model:value="searchKeyword"
              size="small"
              allow-clear
              :disabled="submitting"
              placeholder="搜物品名 / 子类 / 等级 / ID"
              class="item-search-input"
            >
              <template #prefix>
                <Search :size="13" class="search-prefix-icon" />
              </template>
            </a-input>
          </div>

          <!-- 二级细分子类胶囊条 -->
          <div v-if="subKindCounts.length > 1" class="filter-pill-row">
            <span class="filter-row-label">
              <Layers :size="11" />
              <span>子类</span>
            </span>
            <div class="filter-pills-wrap">
              <button
                v-for="sub in subKindCounts"
                :key="sub.key"
                type="button"
                class="filter-pill tabular-nums"
                :class="{
                  'filter-pill--active': activeSubKind === sub.key,
                  'filter-pill--empty': sub.key !== 'all' && sub.totalSlotCount === 0,
                }"
                :disabled="submitting"
                @click="activeSubKind = sub.key"
              >
                <span>{{ sub.label }}</span>
                <span class="filter-pill-count">{{ sub.slotCount }}</span>
              </button>
            </div>
          </div>

          <!-- 多等级二维筛选胶囊条（仅在当前范围包含可分级系列物品时出现） -->
          <div v-if="tierFilterCounts.length > 0" class="filter-pill-row">
            <span class="filter-row-label">
              <SlidersHorizontal :size="11" />
              <span>等级</span>
            </span>
            <div class="filter-pills-wrap">
              <button
                v-if="tierAllOption"
                type="button"
                class="filter-pill tabular-nums"
                :class="{ 'filter-pill--active': activeTierFilter === 'all' }"
                :disabled="submitting"
                @click="activeTierFilter = 'all'"
              >
                <span>{{ tierAllOption.label }}</span>
                <span class="filter-pill-count">{{ tierAllOption.slotCount }}</span>
              </button>

              <button
                v-for="opt in tierRangeOptions"
                :key="opt.key"
                type="button"
                class="filter-pill filter-pill--range tabular-nums"
                :class="{
                  'filter-pill--active': activeTierFilter === opt.key,
                  'filter-pill--empty': opt.totalSlotCount === 0,
                }"
                :disabled="submitting"
                @click="activeTierFilter = opt.key"
              >
                <span>{{ opt.label }}</span>
                <span class="filter-pill-count">{{ opt.slotCount }}</span>
              </button>

              <span v-if="tierExactOptions.length > 0" class="filter-pill-divider" />

              <button
                v-for="opt in tierExactOptions"
                :key="opt.key"
                type="button"
                class="filter-pill tabular-nums"
                :class="{
                  'filter-pill--active': activeTierFilter === opt.key,
                  'filter-pill--empty': opt.totalSlotCount === 0,
                  'filter-pill--mythic': opt.key === 'lv5plus',
                }"
                :disabled="submitting"
                @click="activeTierFilter = opt.key"
              >
                <span>{{ opt.label }}</span>
                <span class="filter-pill-count">{{ opt.slotCount }}</span>
              </button>

              <button
                v-if="hasActiveFilter"
                type="button"
                class="filter-reset-chip"
                :disabled="submitting"
                @click="resetItemFilters"
              >
                <RotateCcw :size="11" />
                <span>重置</span>
              </button>
            </div>
          </div>

          <div
            v-else-if="hasActiveFilter"
            class="filter-active-strip"
          >
            <span class="filter-active-hint">已应用筛选条件</span>
            <button
              type="button"
              class="filter-reset-chip"
              :disabled="submitting"
              @click="resetItemFilters"
            >
              <RotateCcw :size="11" />
              <span>重置筛选</span>
            </button>
          </div>
        </div>

        <!-- 视图渲染区：默认跨账号「聚合清单」 / 可一键切换「按账号分组」 -->
        <div v-if="loadingPreview && !preview" class="loading-box loading-box--tall">
          <Loader2 :size="18" class="icon-spin loading-icon" />
          <span>正在加载背包未绑定物品明细…</span>
        </div>

        <div v-else-if="visibleGroups.length === 0" class="empty-state-box">
          <Package :size="18" class="empty-icon" />
          <span>请在上方「选择来源账号」中勾选至少一个同区服可用账号，即可按背包检视并挑选物品。</span>
        </div>

        <!-- 聚合清单视图（默认） -->
        <template v-else-if="viewMode === 'aggregated'">
          <div v-if="aggregatedItems.length === 0 && hasActiveFilter" class="empty-state-box empty-state-box--filter">
            <Package :size="18" class="empty-icon" />
            <span>当前筛选条件下暂无匹配的未绑定物品。</span>
            <a-button size="small" type="primary" ghost @click="resetItemFilters">
              <RotateCcw :size="12" />
              <span>重置筛选</span>
            </a-button>
          </div>

          <div v-else-if="aggregatedItems.length === 0" class="empty-state-box">
            <Package :size="18" class="empty-icon" />
            <span>当前已选来源账号背包暂无未绑定可归集物品。</span>
          </div>

          <div
            v-else
            class="bag-groups-scroll"
            :class="{ 'bag-groups-scroll--expanded': sourceSectionCollapsed }"
          >
            <div class="bag-group-panel bag-group-panel--aggregated">
              <div class="bag-group-head bag-group-head--aggregated">
                <div class="bag-group-head-left">
                  <a-checkbox
                    :checked="aggregatedSummary.allChecked"
                    :indeterminate="aggregatedSummary.indeterminate"
                    :disabled="aggregatedSummary.tradableUids.length === 0 || submitting"
                    @change="toggleAllAggregatedVisible"
                  />
                  <LayoutGrid :size="13" class="agg-head-icon" />
                  <strong class="group-acc-label">跨账号聚合</strong>
                  <span class="group-role-name tabular-nums">
                    共 {{ aggregatedSummary.kindCount }} 种物品（占 {{ aggregatedSummary.totalSlots }} 格 · 合计 {{ formatExactYuanbao(aggregatedSummary.totalUnits) }} 件）
                  </span>
                  <span class="group-progress-pill tabular-nums">
                    已选 {{ aggregatedSummary.checkedSlots }} / {{ aggregatedSummary.tradableUids.length }} 格
                  </span>
                  <span
                    v-if="aggregatedSummary.partialKinds > 0"
                    class="group-partial-pill tabular-nums"
                  >
                    {{ aggregatedSummary.partialKinds }} 种半选
                  </span>
                </div>

                <span class="agg-source-hint tabular-nums">
                  覆盖 {{ selectedSourceIds.length }} 个来源账号
                </span>
              </div>

              <div class="bag-group-body">
                <div class="items-rpg-grid">
                  <a-tooltip
                    v-for="aggItem in aggregatedItems"
                    :key="aggItem.aggKey"
                    :mouse-enter-delay="0.2"
                    placement="top"
                  >
                    <template #title>
                      <div class="slot-tooltip">
                        <div class="slot-tooltip-head">
                          <strong class="slot-tooltip-name">{{ aggItem.name }}</strong>
                          <span v-if="aggItem.highValue" class="slot-tooltip-hv">高价值</span>
                        </div>
                        <div class="slot-tooltip-meta">
                          <span>{{ aggItem.categoryLabel }}</span>
                          <template v-if="aggItem.subKindLabel && aggItem.subKindLabel !== aggItem.categoryLabel">
                            <span>·</span>
                            <span>{{ aggItem.subKindLabel }}</span>
                          </template>
                          <template v-if="aggItem.tierBadge">
                            <span>·</span>
                            <span>{{ aggItem.tierBadge }}</span>
                          </template>
                        </div>
                        <div v-if="shouldShowSubtitle(aggItem)" class="slot-tooltip-sub">
                          {{ aggItem.subtitle }}
                        </div>
                        <div class="slot-tooltip-foot tabular-nums">
                          <span>总数量 ×{{ aggItem.totalCount }}</span>
                          <span>共 {{ aggItem.slotCount }} 格 · 来自 {{ aggItem.accountCount }} 个账号</span>
                        </div>
                        <div v-if="aggItem.indeterminate" class="slot-tooltip-partial tabular-nums">
                          已选 {{ aggItem.checkedSlotCount }}/{{ aggItem.slotCount }} 格（点击一键全选）
                        </div>
                        <div v-if="aggItem.accountBreakdown.length > 0" class="slot-tooltip-breakdown tabular-nums">
                          <div
                            v-for="entry in aggItem.accountBreakdown.slice(0, 5)"
                            :key="entry.accountId"
                            class="slot-tooltip-breakdown-row"
                          >
                            <span class="slot-tooltip-breakdown-acc">
                              {{ entry.label }}<template v-if="entry.roleName">（{{ entry.roleName }}）</template>
                            </span>
                            <span class="slot-tooltip-breakdown-qty">×{{ entry.count }}</span>
                          </div>
                          <div v-if="aggItem.accountBreakdown.length > 5" class="slot-tooltip-breakdown-more">
                            等 {{ aggItem.accountBreakdown.length }} 个账号
                          </div>
                        </div>
                        <div v-if="!aggItem.tradable" class="slot-tooltip-locked">
                          不可选：{{ aggItem.disabledReason || '不可交易' }}
                        </div>
                      </div>
                    </template>

                    <div
                      class="rpg-slot"
                      :class="[
                        `rpg-slot--${resolveSlotTierTone(aggItem)}`,
                        {
                          'rpg-slot--checked': aggItem.checked,
                          'rpg-slot--partial': aggItem.indeterminate,
                          'rpg-slot--disabled': !aggItem.tradable,
                        },
                      ]"
                      @click="toggleAggregatedItem(aggItem)"
                    >
                      <div class="rpg-slot-top">
                        <span
                          class="rpg-tier-badge"
                          :class="`rpg-tier-badge--${resolveSlotTierTone(aggItem)}`"
                        >
                          {{ getSlotCornerBadge(aggItem) }}
                        </span>
                        <span
                          class="rpg-slot-check"
                          :class="{
                            'rpg-slot-check--checked': aggItem.checked,
                            'rpg-slot-check--partial': aggItem.indeterminate,
                            'rpg-slot-check--locked': !aggItem.tradable,
                          }"
                        >
                          <Lock v-if="!aggItem.tradable" :size="9" />
                          <Check v-else-if="aggItem.checked" :size="9" :stroke-width="3" />
                          <Minus v-else-if="aggItem.indeterminate" :size="9" :stroke-width="3" />
                        </span>
                      </div>

                      <div class="rpg-slot-name">
                        {{ aggItem.shortName || aggItem.name }}
                      </div>

                      <div class="rpg-slot-foot tabular-nums">
                        <span
                          v-if="aggItem.highValue && aggItem.tradable"
                          class="rpg-hv-gem"
                          title="高价值精选"
                        />
                        <template v-if="aggItem.kind === 'EQUIP' && formatEquipBadge(aggItem)">
                          <span class="rpg-equip-badge">{{ formatEquipBadge(aggItem) }}</span>
                          <span v-if="aggItem.totalCount > 1" class="rpg-qty-badge">×{{ aggItem.totalCount }}</span>
                        </template>
                        <span v-else class="rpg-qty-badge">×{{ aggItem.totalCount }}</span>
                      </div>
                    </div>
                  </a-tooltip>
                </div>
              </div>
            </div>
          </div>
        </template>

        <!-- 按账号分组视图 -->
        <template v-else>
          <div v-if="displayedGroups.length === 0" class="empty-state-box empty-state-box--filter">
            <Package :size="18" class="empty-icon" />
            <span>当前筛选条件下暂无匹配的未绑定物品。</span>
            <a-button size="small" type="primary" ghost @click="resetItemFilters">
              <RotateCcw :size="12" />
              <span>重置筛选</span>
            </a-button>
          </div>

          <div
            v-else
            class="bag-groups-scroll"
            :class="{ 'bag-groups-scroll--expanded': sourceSectionCollapsed }"
          >
            <div
              v-for="group in displayedGroups"
              :key="group.accountId"
              class="bag-group-panel"
            >
              <div class="bag-group-head">
                <div class="bag-group-head-left">
                  <a-checkbox
                    :checked="group.allVisibleChecked"
                    :indeterminate="group.indeterminateVisible"
                    :disabled="group.visibleTradableUids.length === 0 || submitting"
                    @change="toggleGroupVisibleItems(group)"
                  />
                  <strong class="group-acc-label">{{ group.label }}</strong>
                  <span v-if="group.roleName" class="group-role-name">
                    {{ group.roleName }}
                    <template v-if="group.roleLevel > 0">Lv.{{ group.roleLevel }}</template>
                  </span>
                  <span class="group-progress-pill tabular-nums">
                    已选 {{ group.totalCheckedCount }} / {{ group.totalTradableCount }} 格
                  </span>
                  <span
                    v-if="hasActiveFilter"
                    class="group-match-pill tabular-nums"
                  >
                    命中 {{ group.visibleItems.length }} 格
                  </span>
                  <span
                    v-if="group.boundFilteredCount > 0"
                    class="group-subtle-meta tabular-nums"
                  >
                    过滤绑定 {{ group.boundFilteredCount }}
                  </span>
                  <a-tag v-if="group.lockedSlotCount > 0" color="warning" class="compact-tag tabular-nums">
                    {{ group.lockedSlotCount }} 格受限
                  </a-tag>
                </div>

                <a-button
                  type="text"
                  size="small"
                  class="group-collapse-btn"
                  @click="toggleGroupCollapse(group.accountId)"
                >
                  <ChevronRight v-if="isGroupCollapsed(group.accountId)" :size="13" />
                  <ChevronDown v-else :size="13" />
                  <span>{{ isGroupCollapsed(group.accountId) ? '展开' : '收起' }}</span>
                </a-button>
              </div>

              <div v-if="!isGroupCollapsed(group.accountId)" class="bag-group-body">
                <div v-if="group.visibleItems.length > 0" class="items-rpg-grid">
                  <a-tooltip
                    v-for="item in group.visibleItems"
                    :key="item.uid"
                    :mouse-enter-delay="0.22"
                    placement="top"
                  >
                    <template #title>
                      <div class="slot-tooltip">
                        <div class="slot-tooltip-head">
                          <strong class="slot-tooltip-name">{{ item.name }}</strong>
                          <span v-if="item.highValue" class="slot-tooltip-hv">高价值</span>
                        </div>
                        <div class="slot-tooltip-meta">
                          <span>{{ item.categoryLabel }}</span>
                          <template v-if="item.subKindLabel && item.subKindLabel !== item.categoryLabel">
                            <span>·</span>
                            <span>{{ item.subKindLabel }}</span>
                          </template>
                          <template v-if="item.tierBadge">
                            <span>·</span>
                            <span>{{ item.tierBadge }}</span>
                          </template>
                        </div>
                        <div v-if="shouldShowSubtitle(item)" class="slot-tooltip-sub">
                          {{ item.subtitle }}
                        </div>
                        <div class="slot-tooltip-foot tabular-nums">
                          <span>数量 ×{{ item.count }}</span>
                          <span>ID {{ item.itemId }}</span>
                        </div>
                        <div v-if="!item.tradable" class="slot-tooltip-locked">
                          不可选：{{ item.disabledReason || '不可交易' }}
                        </div>
                      </div>
                    </template>

                    <div
                      class="rpg-slot"
                      :class="[
                        `rpg-slot--${resolveSlotTierTone(item)}`,
                        {
                          'rpg-slot--checked': item.checked,
                          'rpg-slot--disabled': !item.tradable,
                        },
                      ]"
                      @click="toggleItem(item)"
                    >
                      <div class="rpg-slot-top">
                        <span
                          class="rpg-tier-badge"
                          :class="`rpg-tier-badge--${resolveSlotTierTone(item)}`"
                        >
                          {{ getSlotCornerBadge(item) }}
                        </span>
                        <span
                          class="rpg-slot-check"
                          :class="{
                            'rpg-slot-check--checked': item.checked,
                            'rpg-slot-check--locked': !item.tradable,
                          }"
                        >
                          <Lock v-if="!item.tradable" :size="9" />
                          <Check v-else-if="item.checked" :size="9" :stroke-width="3" />
                        </span>
                      </div>

                      <div class="rpg-slot-name">
                        {{ item.shortName || item.name }}
                      </div>

                      <div class="rpg-slot-foot tabular-nums">
                        <span
                          v-if="item.highValue && item.tradable"
                          class="rpg-hv-gem"
                          title="高价值精选"
                        />
                        <span
                          v-if="item.kind === 'EQUIP' && formatEquipBadge(item)"
                          class="rpg-equip-badge"
                        >
                          {{ formatEquipBadge(item) }}
                        </span>
                        <span v-else class="rpg-qty-badge">×{{ item.count }}</span>
                      </div>
                    </div>
                  </a-tooltip>
                </div>

                <div v-else class="group-filter-empty">
                  该账号背包暂无未绑定可归集物品。
                </div>
              </div>
            </div>

            <div v-if="hiddenEmptyGroupCount > 0" class="hidden-groups-banner">
              <span>已自动折叠 {{ hiddenEmptyGroupCount }} 个当前筛选无匹配物品的账号</span>
              <button
                type="button"
                class="hidden-groups-reset"
                :disabled="submitting"
                @click="resetItemFilters"
              >
                显示全部账号
              </button>
            </div>
          </div>
        </template>
      </section>

      <!-- 异常告警 -->
      <div v-if="errorMessage" class="inline-alert inline-alert--err">
        <AlertTriangle :size="15" />
        <span>{{ errorMessage }}</span>
      </div>

      <!-- 底部紧凑统计与操作栏 -->
      <div class="modal-compact-footer">
        <div class="footer-metrics-strip tabular-nums">
          <div class="footer-metric">
            <span class="footer-metric-label">参与账号</span>
            <strong class="footer-metric-value">{{ submission.participatingAccountCount }}</strong>
          </div>
          <span class="footer-metric-sep" />
          <div class="footer-metric">
            <span class="footer-metric-label">已选格数</span>
            <strong class="footer-metric-value">{{ submission.selectedSlotCount }}</strong>
          </div>
          <span class="footer-metric-sep" />
          <div class="footer-metric">
            <span class="footer-metric-label">合计件数</span>
            <strong class="footer-metric-value">{{ formatExactYuanbao(submission.selectedUnitCount) }}</strong>
          </div>
          <span class="footer-metric-sep" />
          <div class="footer-metric footer-metric--gold">
            <span class="footer-metric-label">预计花费</span>
            <strong class="footer-metric-value footer-metric-value--gold">
              {{ formatCoins(submission.estimatedCopperCost) }}
            </strong>
          </div>
          <a-tooltip title="归集前自动购买交易行所有指定给目标账号的 1 铜物品以释放 25 单上架上限；随后小号逐格以 1 铜币定向上架九州商会，接收账号即时买下并自动领入背包，全程自动暂停并在完成后恢复挂机（零元宝损耗）">
            <span class="footer-policy-chip">
              <Info :size="12" />
              <span>1 铜/单 · 零元宝</span>
            </span>
          </a-tooltip>
        </div>

        <div class="footer-actions">
          <a-button :disabled="submitting" @click="handleClose">取消</a-button>
          <a-button
            type="primary"
            :loading="submitting"
            :disabled="!canExecute"
            @click="handleExecuteTransfer"
          >
            <Package v-if="!submitting" :size="14" />
            <span>{{ primaryActionLabel }}</span>
            <ArrowRight v-if="!submitting" :size="13" />
          </a-button>
        </div>
      </div>
    </div>
  </a-modal>
</template>

<style scoped>
.modal-title-row {
  display: flex;
  align-items: center;
  gap: 9px;
}

.title-crate-seal {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  color: var(--gold-bright);
  background: linear-gradient(145deg, rgba(242, 211, 138, 0.24), rgba(108, 203, 95, 0.1));
  border: 1px solid rgba(242, 211, 138, 0.44);
  box-shadow: inset 0 1px 0 rgba(255, 245, 220, 0.18);
}

.title-main {
  font-size: 15px;
  font-weight: 700;
  color: var(--text-primary);
  letter-spacing: 0.01em;
}

.title-tag {
  margin-inline-end: 0;
  font-size: 11px;
  font-weight: 500;
}

.transfer-layout {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.transfer-layout--compact {
  gap: 8px;
}

.panel-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  background: rgba(12, 13, 17, 0.72);
  border: 1px solid var(--border-subtle);
}

.panel-section--receiver {
  padding: 9px 12px;
  background:
    radial-gradient(420px 110px at 0% 50%, rgba(226, 189, 107, 0.09), transparent 70%),
    rgba(13, 14, 19, 0.84);
  border-color: rgba(226, 189, 107, 0.24);
}

.panel-section--source {
  padding: 8px 12px;
  gap: 7px;
}

.panel-section--vault {
  padding: 10px 12px;
  gap: 8px;
}

.section-head {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.step-index {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--gold-bright);
  background: var(--gold-soft);
  border: 1px solid var(--border-gold-soft);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.section-title {
  font-size: 12.5px;
  color: var(--text-primary);
}

.title-count {
  font-weight: 400;
  font-size: 11px;
  color: var(--text-secondary);
}

.head-actions {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.head-actions-sep {
  width: 1px;
  height: 14px;
  background: rgba(255, 255, 255, 0.14);
  margin: 0 2px;
  flex-shrink: 0;
}

.view-mode-segmented {
  font-size: 11.5px;
  flex-shrink: 0;
}

.view-mode-option {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  line-height: 1;
}

.vault-action-btn {
  font-size: 11.5px;
  padding-inline: 7px !important;
}

/* 区块 01：单行紧凑接收账号栏 */
.receiver-compact-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: nowrap;
  min-height: 36px;
}

.receiver-select-slot {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.receiver-slot-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  flex-shrink: 0;
}

.receiver-select-control {
  width: 218px;
}

.receiver-compact-status {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
  overflow: hidden;
}

.mini-role-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 700;
  flex-shrink: 0;
}

.mini-role-badge--main {
  color: #1c1403;
  background: linear-gradient(135deg, #f3d58c, #d4ab53);
}

.mini-role-badge--alt {
  color: #b5d8c8;
  background: rgba(108, 203, 95, 0.16);
}

.receiver-compact-role {
  font-size: 12px;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 0 1 auto;
}

.receiver-compact-meta {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 0 1 auto;
}

.receiver-compact-coins {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  color: var(--gold-bright);
  background: rgba(226, 189, 107, 0.12);
  border: 1px solid rgba(226, 189, 107, 0.24);
  flex-shrink: 0;
}

.coin-inline {
  color: var(--gold);
  flex-shrink: 0;
}

.receiver-compact-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  margin-left: auto;
}

.usage-inline-pills {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.usage-pill {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 62px;
  padding: 3px 6px;
  border-radius: 6px;
  background: rgba(10, 11, 16, 0.78);
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.usage-pill--warn {
  background: rgba(255, 180, 84, 0.11);
  border-color: rgba(255, 180, 84, 0.42);
}

.usage-pill--full {
  background: rgba(255, 107, 122, 0.14);
  border-color: rgba(255, 107, 122, 0.5);
}

.usage-pill-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px;
  font-size: 10.5px;
  line-height: 1.2;
}

.usage-pill-name {
  color: var(--text-secondary);
}

.usage-pill-val {
  color: var(--text-primary);
  font-weight: 600;
}

.usage-pill--warn .usage-pill-val {
  color: var(--amber);
}

.usage-pill--full .usage-pill-val {
  color: var(--cinnabar);
}

.usage-pill-track {
  height: 2.5px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.09);
  overflow: hidden;
}

.usage-pill-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #b49249, #e2bd6b);
  transition: width 0.25s var(--ease-out-expo);
}

.usage-pill--warn .usage-pill-fill {
  background: linear-gradient(90deg, #d88f32, #ffb454);
}

.usage-pill--full .usage-pill-fill {
  background: linear-gradient(90deg, #e04f5f, #ff8c98);
}

.usage-warn-badge {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: grid;
  place-items: center;
  color: var(--amber);
  background: rgba(255, 180, 84, 0.14);
  border: 1px solid rgba(255, 180, 84, 0.4);
}

.compact-tag {
  margin-inline-end: 0;
  font-size: 10.5px;
  line-height: 17px;
  padding-inline: 5px;
}

.online-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.online-dot--on {
  background: var(--jade);
  box-shadow: 0 0 6px rgba(108, 203, 95, 0.65);
}

.online-dot--off {
  background: var(--slate-muted);
}

/* 区块 02：高密度单行来源账号胶囊网格 */
.cross-server-pill {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.section-collapse-btn {
  color: var(--text-secondary) !important;
  font-size: 11.5px;
  padding-inline: 6px !important;
}

.section-collapse-btn:hover {
  color: var(--gold-bright) !important;
}

.source-capsule-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
  gap: 6px;
  max-height: 82px;
  overflow-y: auto;
  padding-right: 2px;
}

.source-capsule {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 34px;
  padding: 0 8px;
  border-radius: 7px;
  background: rgba(19, 21, 28, 0.88);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
  min-width: 0;
  user-select: none;
  transition:
    background-color 0.14s var(--ease-out-expo),
    border-color 0.14s var(--ease-out-expo),
    box-shadow 0.14s var(--ease-out-expo);
}

.source-capsule:not(.source-capsule--disabled):hover {
  background: rgba(29, 32, 42, 0.96);
  border-color: rgba(226, 189, 107, 0.42);
}

.source-capsule--selected {
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.16), rgba(22, 24, 32, 0.94));
  border-color: rgba(242, 211, 138, 0.54);
  box-shadow: inset 2px 0 0 var(--gold);
}

.source-capsule--disabled {
  opacity: 0.48;
  cursor: not-allowed;
  background: rgba(14, 15, 20, 0.65);
}

.source-capsule-check {
  width: 14px;
  height: 14px;
  border-radius: 4px;
  display: grid;
  place-items: center;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(10, 11, 15, 0.7);
  flex-shrink: 0;
  transition: all 0.14s var(--ease-out-expo);
}

.source-capsule-check--on {
  background: linear-gradient(145deg, #f3d58c, #d9ab4d);
  border-color: #f3d58c;
  color: #1a1203;
}

.source-capsule-check--off {
  border-color: rgba(255, 255, 255, 0.1);
}

.source-capsule-name {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.source-capsule-role {
  font-size: 10.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
  min-width: 0;
}

.source-main-pill {
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9.5px;
  font-weight: 700;
  color: #1c1403;
  background: var(--gold);
  flex-shrink: 0;
}

.source-slot-chip {
  margin-left: auto;
  padding: 0 5px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  color: var(--text-secondary);
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.1);
  flex-shrink: 0;
}

.source-slot-chip--active {
  color: #fff3cf;
  background: rgba(226, 189, 107, 0.22);
  border-color: rgba(242, 211, 138, 0.48);
}

.source-disabled-chip {
  margin-left: auto;
  font-size: 10px;
  color: var(--text-muted);
  flex-shrink: 0;
}

/* 区块 03：二维筛选控制台 */
.filter-dock {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 9px;
  border-radius: 8px;
  background: rgba(16, 18, 24, 0.85);
  border: 1px solid rgba(255, 255, 255, 0.065);
}

.filter-row-primary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.category-segmented-scroll {
  overflow-x: auto;
  max-width: 100%;
  padding-bottom: 1px;
}

.item-search-input {
  width: 218px;
  flex-shrink: 0;
}

.search-prefix-icon {
  color: var(--text-muted);
}

.filter-pill-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding-top: 5px;
  border-top: 1px solid rgba(255, 255, 255, 0.05);
}

.filter-row-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-muted);
  white-space: nowrap;
  flex-shrink: 0;
  width: 40px;
}

.filter-pills-wrap {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  min-width: 0;
  flex: 1;
}

.filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 500;
  color: #c2beb4;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.09);
  cursor: pointer;
  transition: all 0.14s var(--ease-out-expo);
}

.filter-pill:hover:not(:disabled) {
  color: #fff4d6;
  border-color: rgba(226, 189, 107, 0.45);
  background: rgba(226, 189, 107, 0.1);
}

.filter-pill--range {
  border-color: rgba(226, 189, 107, 0.24);
  color: #dfd0ac;
  background: rgba(226, 189, 107, 0.06);
}

.filter-pill--mythic:not(.filter-pill--empty) {
  border-color: rgba(216, 166, 255, 0.34);
  color: #ead3ff;
}

.filter-pill--empty {
  opacity: 0.44;
}

.filter-pill--active {
  opacity: 1;
  color: #191203 !important;
  font-weight: 700;
  background: linear-gradient(180deg, #f1d489 0%, #dab057 100%) !important;
  border-color: #f3d78f !important;
  box-shadow: 0 1px 8px rgba(226, 189, 107, 0.25);
}

.filter-pill-count {
  font-size: 10px;
  opacity: 0.82;
}

.filter-pill--active .filter-pill-count {
  color: #2c1f04;
  opacity: 0.92;
}

.filter-pill-divider {
  width: 1px;
  height: 14px;
  background: rgba(255, 255, 255, 0.12);
  margin: 0 2px;
  flex-shrink: 0;
}

.filter-active-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 4px;
  border-top: 1px solid rgba(255, 255, 255, 0.05);
}

.filter-active-hint {
  font-size: 11px;
  color: var(--text-muted);
}

.filter-reset-chip {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 22px;
  padding: 0 7px;
  border-radius: 5px;
  font-size: 10.5px;
  color: var(--gold-bright);
  background: rgba(226, 189, 107, 0.1);
  border: 1px solid rgba(226, 189, 107, 0.28);
  cursor: pointer;
  transition: all 0.14s var(--ease-out-expo);
}

.filter-reset-chip:hover:not(:disabled) {
  background: rgba(226, 189, 107, 0.2);
  border-color: rgba(242, 211, 138, 0.56);
}

/* 区块 03：背包分组滚动区（显式防止 Flexbox 挤压） */
.bag-groups-scroll {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 440px;
  overflow-y: auto;
  padding-right: 3px;
  transition: max-height 0.2s var(--ease-out-expo);
}

.bag-groups-scroll--expanded {
  max-height: 520px;
}

.bag-group-panel {
  flex-shrink: 0;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  background: rgba(10, 11, 16, 0.78);
  overflow: hidden;
}

.bag-group-panel--aggregated {
  border-color: rgba(226, 189, 107, 0.24);
}

.bag-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 10px;
  background: linear-gradient(90deg, rgba(255, 255, 255, 0.042), rgba(255, 255, 255, 0.018));
  border-bottom: 1px solid var(--border-subtle);
}

.bag-group-head--aggregated {
  background:
    radial-gradient(360px 80px at 0% 50%, rgba(226, 189, 107, 0.12), transparent 72%),
    linear-gradient(90deg, rgba(255, 255, 255, 0.048), rgba(255, 255, 255, 0.018));
}

.agg-head-icon {
  color: var(--gold-bright);
  flex-shrink: 0;
}

.agg-source-hint {
  font-size: 10.5px;
  color: var(--text-muted);
  white-space: nowrap;
  flex-shrink: 0;
}

.group-partial-pill {
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  line-height: 17px;
  color: #ffd591;
  background: rgba(255, 180, 84, 0.14);
  border: 1px solid rgba(255, 180, 84, 0.4);
}

.bag-group-head-left {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  min-width: 0;
}

.group-acc-label {
  font-size: 12px;
  color: var(--text-primary);
}

.group-role-name {
  font-size: 11px;
  color: var(--text-secondary);
}

.group-progress-pill {
  padding: 0 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 18px;
  color: var(--gold-bright);
  background: rgba(226, 189, 107, 0.14);
  border: 1px solid rgba(226, 189, 107, 0.3);
}

.group-match-pill {
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  line-height: 17px;
  color: #9ae4ff;
  background: rgba(120, 213, 255, 0.12);
  border: 1px solid rgba(120, 213, 255, 0.28);
}

.group-subtle-meta {
  font-size: 10.5px;
  color: var(--text-muted);
}

.group-collapse-btn {
  color: var(--text-secondary) !important;
  font-size: 11px;
  padding-inline: 5px !important;
  flex-shrink: 0;
}

.group-collapse-btn:hover {
  color: var(--gold-bright) !important;
}

.bag-group-body {
  padding: 8px 9px;
}

/* 高密度 RPG 背包方格矩阵（一行 11~12 格） */
.items-rpg-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(78px, 1fr));
  gap: 6px;
}

.rpg-slot {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  height: 70px;
  padding: 4px 5px 4px;
  border-radius: 7px;
  background: linear-gradient(180deg, #1b1e28 0%, #11131a 100%);
  border: 1px solid rgba(255, 255, 255, 0.09);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.06),
    inset 0 -1px 0 rgba(0, 0, 0, 0.55);
  cursor: pointer;
  user-select: none;
  overflow: hidden;
  transition:
    transform 0.15s var(--ease-out-expo),
    border-color 0.15s var(--ease-out-expo),
    box-shadow 0.15s var(--ease-out-expo),
    background 0.15s var(--ease-out-expo);
}

/* 顶部稀有度暗金/玉色微光脊线 */
.rpg-slot::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  opacity: 0.72;
  pointer-events: none;
}

.rpg-slot--mythic::before {
  background: linear-gradient(90deg, #e7c068, #f7df9d, #d89eff);
  opacity: 0.95;
}

.rpg-slot--epic::before {
  background: linear-gradient(90deg, #c287ff, #f0bc74);
  opacity: 0.88;
}

.rpg-slot--rare::before {
  background: linear-gradient(90deg, #5ec7f5, #7fe8db);
  opacity: 0.82;
}

.rpg-slot--common::before {
  background: linear-gradient(90deg, #7c89a1, #aeb9cc);
  opacity: 0.45;
}

.rpg-slot--piece::before {
  background: linear-gradient(90deg, #8f7054, #bfa081);
  opacity: 0.45;
}

.rpg-slot--scroll::before {
  background: linear-gradient(90deg, #62d4c2, #e9c979);
  opacity: 0.85;
}

.rpg-slot--charm::before {
  background: linear-gradient(90deg, #d89c54, #f0c980);
  opacity: 0.78;
}

.rpg-slot--pet::before {
  background: linear-gradient(90deg, #62bf57, #9ae590);
  opacity: 0.72;
}

.rpg-slot--equip::before {
  background: linear-gradient(90deg, #d6aa4e, #f7dc94);
  opacity: 0.85;
}

.rpg-slot--muted::before {
  background: rgba(138, 143, 155, 0.35);
}

.rpg-slot:not(.rpg-slot--disabled):hover {
  transform: translateY(-1.5px);
  border-color: rgba(242, 211, 138, 0.56);
  background: linear-gradient(180deg, #232735 0%, #151822 100%);
  box-shadow:
    0 4px 12px rgba(0, 0, 0, 0.45),
    inset 0 1px 0 rgba(255, 244, 214, 0.14);
}

.rpg-slot--checked {
  background:
    radial-gradient(90px 64px at 50% 10%, rgba(235, 198, 114, 0.24), transparent 76%),
    linear-gradient(180deg, #25221a 0%, #151412 100%) !important;
  border-color: rgba(242, 211, 138, 0.84) !important;
  box-shadow:
    inset 0 0 12px rgba(226, 189, 107, 0.22),
    inset 0 1px 0 rgba(255, 245, 214, 0.22),
    0 0 0 1px rgba(226, 189, 107, 0.22);
}

.rpg-slot--partial {
  background:
    radial-gradient(90px 64px at 50% 10%, rgba(255, 180, 84, 0.16), transparent 76%),
    linear-gradient(180deg, #211e19 0%, #141418 100%) !important;
  border-color: rgba(255, 180, 84, 0.74) !important;
  box-shadow:
    inset 0 0 10px rgba(255, 180, 84, 0.15),
    inset 0 1px 0 rgba(255, 224, 172, 0.16);
}

.rpg-slot--disabled {
  opacity: 0.46;
  cursor: not-allowed;
  border-style: dashed;
  border-color: rgba(255, 255, 255, 0.14);
  background: rgba(13, 15, 20, 0.72);
}

.rpg-slot-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 3px;
  min-width: 0;
}

.rpg-tier-badge {
  display: inline-block;
  max-width: calc(100% - 17px);
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9.5px;
  font-weight: 700;
  line-height: 15px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  letter-spacing: 0.01em;
}

.rpg-tier-badge--mythic {
  color: #fff2c2;
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.34), rgba(190, 128, 255, 0.34));
  border: 1px solid rgba(245, 213, 134, 0.62);
}

.rpg-tier-badge--epic {
  color: #ebd0ff;
  background: rgba(178, 122, 255, 0.22);
  border: 1px solid rgba(202, 154, 255, 0.46);
}

.rpg-tier-badge--rare {
  color: #9de4ff;
  background: rgba(94, 199, 245, 0.2);
  border: 1px solid rgba(114, 210, 255, 0.42);
}

.rpg-tier-badge--common {
  color: #c7d1e2;
  background: rgba(140, 154, 178, 0.18);
  border: 1px solid rgba(164, 178, 204, 0.32);
}

.rpg-tier-badge--piece {
  color: #ccb091;
  background: rgba(158, 126, 94, 0.18);
  border: 1px solid rgba(176, 142, 108, 0.32);
}

.rpg-tier-badge--scroll {
  color: #9cf2e3;
  background: rgba(98, 212, 194, 0.18);
  border: 1px solid rgba(126, 224, 206, 0.42);
}

.rpg-tier-badge--charm {
  color: #f6cd92;
  background: rgba(218, 158, 86, 0.2);
  border: 1px solid rgba(232, 176, 104, 0.4);
}

.rpg-tier-badge--pet {
  color: #a6ed9e;
  background: rgba(108, 203, 95, 0.18);
  border: 1px solid rgba(126, 218, 114, 0.38);
}

.rpg-tier-badge--equip {
  color: #fae19e;
  background: rgba(226, 189, 107, 0.22);
  border: 1px solid rgba(242, 211, 138, 0.44);
}

.rpg-tier-badge--muted {
  color: #a8aebc;
  background: rgba(138, 143, 155, 0.14);
  border: 1px solid rgba(138, 143, 155, 0.26);
}

.rpg-slot-check {
  width: 14px;
  height: 14px;
  border-radius: 4px;
  display: grid;
  place-items: center;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(8, 9, 13, 0.68);
  flex-shrink: 0;
  transition: all 0.14s var(--ease-out-expo);
}

.rpg-slot-check--checked {
  background: linear-gradient(145deg, #f5d88f, #d6a547);
  border-color: #f7df9d;
  color: #181102;
  box-shadow: 0 0 8px rgba(242, 211, 138, 0.45);
}

.rpg-slot-check--partial {
  background: rgba(255, 180, 84, 0.24);
  border-color: rgba(255, 180, 84, 0.86);
  color: #ffd591;
  box-shadow: 0 0 6px rgba(255, 180, 84, 0.35);
}

.rpg-slot-check--locked {
  background: rgba(255, 180, 84, 0.16);
  border-color: rgba(255, 180, 84, 0.42);
  color: #ffd699;
}

.rpg-slot-name {
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.2;
  color: var(--text-primary);
  text-align: center;
  padding: 0 1px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-all;
}

.rpg-slot--checked .rpg-slot-name {
  color: #fff8e6;
}

.rpg-slot-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 3px;
  min-height: 14px;
}

.rpg-hv-gem {
  margin-right: auto;
  width: 5px;
  height: 5px;
  border-radius: 1px;
  transform: rotate(45deg);
  background: var(--gold-bright);
  box-shadow: 0 0 6px rgba(242, 211, 138, 0.75);
  opacity: 0.88;
}

.rpg-qty-badge {
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1;
  color: #ebd59c;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.7);
}

.rpg-equip-badge {
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9.5px;
  font-weight: 700;
  line-height: 14px;
  color: #1b1303;
  background: linear-gradient(135deg, #f4d68c, #d9a749);
}

/* 悬浮详情提示卡片排版 */
.slot-tooltip {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 150px;
}

.slot-tooltip-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.slot-tooltip-name {
  font-size: 12.5px;
  color: #fff6de;
}

.slot-tooltip-hv {
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9.5px;
  font-weight: 700;
  color: #1a1203;
  background: var(--gold-bright);
  flex-shrink: 0;
}

.slot-tooltip-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: #c2beb4;
}

.slot-tooltip-sub {
  font-size: 11px;
  color: var(--gold-bright);
}

.slot-tooltip-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 3px;
  margin-top: 2px;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
  font-size: 11px;
  color: #a8a49b;
}

.slot-tooltip-partial {
  font-size: 11px;
  font-weight: 600;
  color: #ffd591;
}

.slot-tooltip-breakdown {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-top: 4px;
  margin-top: 2px;
  border-top: 1px dashed rgba(255, 255, 255, 0.12);
  font-size: 11px;
}

.slot-tooltip-breakdown-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.slot-tooltip-breakdown-acc {
  color: #d6d2c9;
  max-width: 170px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.slot-tooltip-breakdown-qty {
  color: var(--gold-bright);
  font-weight: 600;
  flex-shrink: 0;
}

.slot-tooltip-breakdown-more {
  font-size: 10.5px;
  color: var(--text-muted);
  text-align: right;
  padding-top: 1px;
}

.slot-tooltip-locked {
  font-size: 11px;
  color: #ffb454;
}

.hidden-groups-banner {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px dashed rgba(255, 255, 255, 0.1);
  font-size: 11px;
  color: var(--text-muted);
}

.hidden-groups-reset {
  padding: 0;
  border: none;
  background: transparent;
  color: var(--gold-bright);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

.hidden-groups-reset:hover {
  text-decoration: underline;
}

.group-filter-empty {
  padding: 12px 8px;
  text-align: center;
  font-size: 11.5px;
  color: var(--text-muted);
}

.loading-box,
.empty-state-box {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 20px 14px;
  border-radius: 8px;
  border: 1px dashed var(--border-default);
  color: var(--text-muted);
  font-size: 12px;
}

.loading-box--compact,
.empty-state-box--compact {
  padding: 10px 12px;
}

.loading-box--tall {
  padding: 40px 14px;
}

.empty-state-box--filter {
  padding: 36px 14px;
}

.loading-icon,
.empty-icon {
  color: var(--gold);
  flex-shrink: 0;
}

/* 底部紧凑统计与操作栏 */
.modal-compact-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-radius: 10px;
  background:
    radial-gradient(320px 90px at 0% 50%, rgba(226, 189, 107, 0.12), transparent 72%),
    linear-gradient(180deg, rgba(24, 23, 21, 0.96) 0%, rgba(15, 16, 22, 0.98) 100%);
  border: 1px solid rgba(226, 189, 107, 0.32);
}

.footer-metrics-strip {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.footer-metric {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
}

.footer-metric-label {
  font-size: 11px;
  color: var(--text-muted);
}

.footer-metric-value {
  font-size: 14px;
  font-weight: 700;
  color: var(--text-primary);
}

.footer-metric-value--gold {
  color: var(--gold-bright);
}

.footer-metric-sep {
  width: 1px;
  height: 14px;
  background: rgba(255, 255, 255, 0.12);
}

.footer-policy-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  color: var(--text-secondary);
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.09);
  cursor: help;
}

.footer-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

/* 提示条 */
.inline-alert {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 11px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.45;
}

.inline-alert--warn {
  background: rgba(255, 180, 84, 0.12);
  border: 1px solid rgba(255, 180, 84, 0.36);
  color: #ffd8a4;
}

.inline-alert--running {
  background: rgba(226, 189, 107, 0.12);
  border: 1px solid rgba(226, 189, 107, 0.38);
  color: #fff0c6;
}

.inline-alert--err {
  background: var(--cinnabar-soft);
  border: 1px solid rgba(255, 140, 152, 0.38);
  color: #ffc5cc;
}

/* 视图二：执行中 5 步实时进度工作台 */
.progress-workbench {
  gap: 10px;
}

.progress-hero {
  position: relative;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding: 15px 16px 13px;
  border-radius: 11px;
  background:
    radial-gradient(520px 160px at 0% 0%, rgba(226, 189, 107, 0.16), transparent 68%),
    radial-gradient(380px 140px at 100% 100%, rgba(108, 203, 95, 0.08), transparent 72%),
    linear-gradient(155deg, rgba(24, 24, 30, 0.96) 0%, rgba(13, 14, 19, 0.98) 100%);
  border: 1px solid rgba(226, 189, 107, 0.38);
  box-shadow:
    inset 0 1px 0 rgba(255, 246, 222, 0.09),
    0 12px 32px rgba(0, 0, 0, 0.36);
}

.progress-hero::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  background: linear-gradient(
    90deg,
    transparent 0%,
    rgba(226, 189, 107, 0.72) 25%,
    #f6dc99 52%,
    rgba(226, 189, 107, 0.6) 78%,
    transparent 100%
  );
}

.progress-hero--done {
  border-color: rgba(108, 203, 95, 0.44);
}

.progress-hero--done::before {
  background: linear-gradient(90deg, transparent 0%, #6ccb5f 35%, #a2eb98 65%, transparent 100%);
}

.progress-hero--error {
  border-color: rgba(255, 107, 122, 0.48);
}

.progress-hero--error::before {
  background: linear-gradient(90deg, transparent 0%, #ff6b7a 40%, #ff9ea8 70%, transparent 100%);
}

.progress-hero-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}

.progress-hero-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1;
}

.progress-orbital {
  position: relative;
  width: 42px;
  height: 42px;
  border-radius: 11px;
  display: grid;
  place-items: center;
  flex-shrink: 0;
  color: var(--gold-bright);
  background: linear-gradient(145deg, rgba(242, 211, 138, 0.22), rgba(226, 189, 107, 0.08));
  border: 1px solid rgba(242, 211, 138, 0.48);
  box-shadow:
    0 0 20px rgba(226, 189, 107, 0.16),
    inset 0 1px 0 rgba(255, 246, 222, 0.22);
}

.progress-orbital--running::after {
  content: '';
  position: absolute;
  inset: -4px;
  border-radius: 14px;
  border: 1px solid rgba(242, 211, 138, 0.36);
  animation: orbital-breathe 2.2s var(--ease-out-expo) infinite;
}

.progress-orbital--done {
  color: var(--jade);
  background: rgba(108, 203, 95, 0.16);
  border-color: rgba(108, 203, 95, 0.48);
  box-shadow: 0 0 18px rgba(108, 203, 95, 0.18);
}

.progress-orbital--error {
  color: var(--cinnabar-strong);
  background: rgba(255, 107, 122, 0.16);
  border-color: rgba(255, 107, 122, 0.5);
  box-shadow: 0 0 18px rgba(255, 107, 122, 0.2);
}

.progress-hero-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}

.progress-step-kicker {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.progress-step-chip {
  display: inline-flex;
  align-items: center;
  height: 19px;
  padding: 0 7px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.03em;
  color: #191203;
  background: linear-gradient(135deg, #f3d58c, #d9ab4d);
}

.progress-phase-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--gold-bright);
}

.progress-live-message {
  font-size: 14.5px;
  font-weight: 700;
  color: #faf7ef;
  line-height: 1.38;
  letter-spacing: 0.01em;
  word-break: break-word;
}

.progress-hero-right {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  flex-shrink: 0;
}

.progress-percent-readout {
  display: flex;
  align-items: baseline;
  gap: 2px;
  line-height: 1;
}

.progress-percent-num {
  font-size: 28px;
  font-weight: 800;
  letter-spacing: -0.02em;
  color: var(--gold-bright);
  text-shadow: 0 0 18px rgba(226, 189, 107, 0.28);
}

.progress-percent-sym {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--gold);
}

.progress-sub-counter {
  font-size: 11px;
  color: var(--text-secondary);
}

.progress-focus-strip {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.focus-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.focus-chip--receiver {
  color: #f6e7c4;
  background: rgba(226, 189, 107, 0.13);
  border: 1px solid rgba(226, 189, 107, 0.32);
}

.focus-chip--account {
  color: #c8f2c2;
  background: rgba(108, 203, 95, 0.12);
  border: 1px solid rgba(108, 203, 95, 0.32);
}

.focus-chip--item {
  color: #fff6dd;
  font-weight: 600;
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.24), rgba(255, 180, 84, 0.14));
  border: 1px solid rgba(242, 211, 138, 0.54);
  box-shadow: 0 0 12px rgba(226, 189, 107, 0.16);
}

.focus-chip--muted {
  color: var(--text-secondary);
  background: rgba(255, 255, 255, 0.045);
  border: 1px solid rgba(255, 255, 255, 0.1);
}

.progress-master-block {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.progress-master-track {
  position: relative;
  height: 8px;
  border-radius: 999px;
  background: rgba(7, 8, 12, 0.85);
  border: 1px solid rgba(255, 255, 255, 0.08);
  overflow: hidden;
  box-shadow: inset 0 1px 3px rgba(0, 0, 0, 0.65);
}

.progress-master-fill {
  position: relative;
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #b58d3e 0%, #e4be6c 55%, #f8e2a3 100%);
  box-shadow: 0 0 14px rgba(226, 189, 107, 0.42);
  transition: width 0.36s var(--ease-out-expo);
  overflow: hidden;
}

.progress-master-fill--active::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(
    110deg,
    transparent 20%,
    rgba(255, 251, 235, 0.52) 48%,
    transparent 76%
  );
  animation: progress-shimmer 1.65s linear infinite;
}

.progress-master-fill--done {
  background: linear-gradient(90deg, #4fa945 0%, #6ccb5f 60%, #9de993 100%);
  box-shadow: 0 0 14px rgba(108, 203, 95, 0.42);
}

.progress-master-fill--error {
  background: linear-gradient(90deg, #c74251 0%, #ff6b7a 100%);
  box-shadow: 0 0 14px rgba(255, 107, 122, 0.4);
}

.progress-master-ticks {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 2px;
}

.progress-tick {
  font-size: 10px;
  font-weight: 600;
  color: var(--text-muted);
  transition: color 0.2s ease;
}

.progress-tick--done {
  color: var(--jade);
}

.progress-tick--active {
  color: var(--gold-bright);
}

.progress-tick--error {
  color: var(--cinnabar-strong);
}

/* 5 步执行流水线列表 */
.progress-pipeline-section {
  padding: 11px 13px;
  gap: 9px;
}

.pipeline-hint {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-muted);
}

.progress-pipeline {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pipeline-step {
  flex-shrink: 0;
  display: flex;
  align-items: stretch;
  gap: 11px;
  padding: 9px 11px;
  border-radius: 9px;
  background: rgba(16, 18, 24, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.065);
  transition:
    background-color 0.22s var(--ease-out-expo),
    border-color 0.22s var(--ease-out-expo),
    box-shadow 0.22s var(--ease-out-expo);
}

.pipeline-step--done {
  background: linear-gradient(90deg, rgba(108, 203, 95, 0.08), rgba(16, 18, 24, 0.72) 55%);
  border-color: rgba(108, 203, 95, 0.24);
}

.pipeline-step--active {
  background:
    radial-gradient(360px 100px at 0% 50%, rgba(226, 189, 107, 0.16), transparent 72%),
    linear-gradient(135deg, rgba(28, 26, 20, 0.94), rgba(17, 19, 25, 0.92));
  border-color: rgba(242, 211, 138, 0.56);
  box-shadow:
    inset 3px 0 0 var(--gold-bright),
    0 6px 20px rgba(0, 0, 0, 0.32);
}

.pipeline-step--error {
  background: linear-gradient(90deg, rgba(255, 107, 122, 0.12), rgba(17, 18, 24, 0.85) 60%);
  border-color: rgba(255, 107, 122, 0.45);
  box-shadow: inset 3px 0 0 var(--cinnabar-strong);
}

.pipeline-step--pending {
  opacity: 0.66;
}

.pipeline-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 24px;
  flex-shrink: 0;
  padding-top: 1px;
}

.pipeline-node {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 10px;
  font-weight: 700;
  flex-shrink: 0;
}

.pipeline-node--done {
  color: #10200d;
  background: var(--jade);
  box-shadow: 0 0 10px rgba(108, 203, 95, 0.4);
}

.pipeline-node--active {
  color: var(--gold-bright);
  background: rgba(226, 189, 107, 0.2);
  border: 1.5px solid var(--gold-bright);
  box-shadow: 0 0 12px rgba(242, 211, 138, 0.36);
}

.pipeline-node--error {
  color: #fff;
  background: var(--cinnabar-strong);
  box-shadow: 0 0 10px rgba(255, 107, 122, 0.42);
}

.pipeline-node--pending {
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.14);
}

.pipeline-connector {
  width: 2px;
  flex: 1;
  min-height: 8px;
  margin-top: 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
}

.pipeline-connector--done {
  background: linear-gradient(180deg, rgba(108, 203, 95, 0.7), rgba(108, 203, 95, 0.22));
}

.pipeline-connector--active {
  background: linear-gradient(180deg, rgba(242, 211, 138, 0.75), rgba(226, 189, 107, 0.16));
}

.pipeline-content {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 0;
}

.pipeline-row-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.pipeline-title-group {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.pipeline-code {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--text-muted);
}

.pipeline-step--active .pipeline-code {
  color: var(--gold-bright);
}

.pipeline-step--done .pipeline-code {
  color: var(--jade);
}

.pipeline-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.pipeline-step--active .pipeline-title {
  color: #fff6de;
}

.pipeline-state-pill {
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
}

.pipeline-state-pill--done {
  color: #b7f2af;
  background: rgba(108, 203, 95, 0.16);
  border: 1px solid rgba(108, 203, 95, 0.36);
}

.pipeline-state-pill--active {
  color: #191203;
  background: linear-gradient(135deg, #f3d58c, #d9ab4d);
}

.pipeline-state-pill--error {
  color: #ffd0d5;
  background: rgba(255, 107, 122, 0.22);
  border: 1px solid rgba(255, 107, 122, 0.45);
}

.pipeline-state-pill--pending {
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.pipeline-counter {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 8px;
  border-radius: 999px;
  flex-shrink: 0;
}

.pipeline-counter--done {
  color: var(--jade);
  background: rgba(108, 203, 95, 0.1);
  border: 1px solid rgba(108, 203, 95, 0.25);
}

.pipeline-counter--active {
  color: #fff3cf;
  background: rgba(226, 189, 107, 0.2);
  border: 1px solid rgba(242, 211, 138, 0.45);
}

.pipeline-counter--error {
  color: var(--cinnabar);
  background: rgba(255, 107, 122, 0.14);
  border: 1px solid rgba(255, 107, 122, 0.35);
}

.pipeline-counter--pending {
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.07);
}

.pipeline-detail {
  font-size: 11.5px;
  color: var(--text-secondary);
  line-height: 1.45;
}

.pipeline-step--active .pipeline-detail {
  color: #eae4d5;
}

.pipeline-subbar-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
}

.pipeline-subbar-track {
  flex: 1;
  height: 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  overflow: hidden;
}

.pipeline-subbar-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #caa14e, #f5da93);
  transition: width 0.28s var(--ease-out-expo);
}

.pipeline-subbar-pct {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--gold-bright);
  min-width: 30px;
  text-align: right;
}

/* 底部实时战况 4 格紧凑指标条 */
.progress-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}

.progress-kpi-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 9px 11px;
  border-radius: 8px;
  background: rgba(13, 14, 19, 0.84);
  border: 1px solid var(--border-subtle);
}

.progress-kpi-card--gold {
  background: linear-gradient(140deg, rgba(226, 189, 107, 0.14), rgba(14, 15, 20, 0.88));
  border-color: rgba(226, 189, 107, 0.36);
}

.progress-kpi-card--jade {
  background: linear-gradient(140deg, rgba(108, 203, 95, 0.13), rgba(14, 15, 20, 0.88));
  border-color: rgba(108, 203, 95, 0.36);
}

.progress-kpi-card--amber {
  background: linear-gradient(140deg, rgba(255, 180, 84, 0.13), rgba(14, 15, 20, 0.88));
  border-color: rgba(255, 180, 84, 0.4);
}

.progress-kpi-card--err {
  background: linear-gradient(140deg, rgba(255, 107, 122, 0.14), rgba(14, 15, 20, 0.88));
  border-color: rgba(255, 107, 122, 0.42);
}

.progress-kpi-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--text-secondary);
}

.progress-kpi-value {
  font-size: 18px;
  font-weight: 800;
  line-height: 1.2;
  color: var(--text-primary);
}

.progress-kpi-value--gold {
  color: var(--gold-bright);
}

.progress-kpi-value--jade {
  color: var(--jade);
}

.progress-kpi-value--amber {
  color: var(--amber);
}

.progress-kpi-value--err {
  color: var(--cinnabar-strong);
}

.progress-kpi-sub {
  font-size: 10.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.progress-lock-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-radius: 9px;
  background: rgba(226, 189, 107, 0.08);
  border: 1px solid rgba(226, 189, 107, 0.24);
}

.progress-lock-copy {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 11.5px;
  color: #e4dac1;
}

.progress-lock-icon {
  color: var(--gold-bright);
  flex-shrink: 0;
}

.progress-lock-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  color: var(--gold-bright);
  background: rgba(226, 189, 107, 0.16);
  border: 1px solid rgba(242, 211, 138, 0.36);
  flex-shrink: 0;
}

/* 视图三：前置交易行 1 铜指定物品清仓记录卡片 */
.pre-purchase-panel {
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  background:
    radial-gradient(420px 120px at 0% 0%, rgba(226, 189, 107, 0.14), transparent 72%),
    rgba(14, 15, 20, 0.86);
  border: 1px solid rgba(226, 189, 107, 0.36);
  overflow: hidden;
}

.pre-purchase-panel--warn {
  background:
    radial-gradient(420px 120px at 0% 0%, rgba(255, 180, 84, 0.16), transparent 72%),
    rgba(16, 15, 19, 0.88);
  border-color: rgba(255, 180, 84, 0.48);
}

.pre-purchase-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  flex-wrap: wrap;
}

.pre-purchase-title-group {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.pre-purchase-seal {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--gold-bright);
  background: linear-gradient(145deg, rgba(242, 211, 138, 0.22), rgba(226, 189, 107, 0.08));
  border: 1px solid rgba(242, 211, 138, 0.44);
  flex-shrink: 0;
}

.pre-purchase-heading {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.pre-purchase-title-row {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.pre-purchase-title {
  font-size: 12.5px;
  font-weight: 700;
  color: #fff4d6;
}

.pre-purchase-badge {
  padding: 0 6px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  line-height: 17px;
  color: var(--gold-bright);
  background: rgba(226, 189, 107, 0.16);
  border: 1px solid rgba(226, 189, 107, 0.34);
}

.pre-purchase-sub {
  font-size: 11px;
  color: var(--text-secondary);
}

.pre-purchase-metrics {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.pre-stat-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 11px;
  color: var(--text-secondary);
  background: rgba(255, 255, 255, 0.045);
  border: 1px solid rgba(255, 255, 255, 0.09);
}

.pre-stat-pill strong {
  color: var(--text-primary);
  font-weight: 700;
}

.pre-stat-pill--jade {
  color: #b7f2af;
  background: rgba(108, 203, 95, 0.12);
  border-color: rgba(108, 203, 95, 0.3);
}

.pre-stat-pill--jade strong {
  color: var(--jade);
}

.pre-stat-pill--gold {
  color: #f4dc9d;
  background: rgba(226, 189, 107, 0.12);
  border-color: rgba(226, 189, 107, 0.3);
}

.pre-stat-pill--gold strong {
  color: var(--gold-bright);
}

.pre-expand-btn {
  color: var(--gold-bright) !important;
  font-size: 11.5px;
  font-weight: 600;
  padding-inline: 7px !important;
}

.pre-expand-btn:hover {
  background: rgba(226, 189, 107, 0.12) !important;
}

.pre-purchase-body {
  padding: 9px 12px 11px;
  border-top: 1px solid rgba(226, 189, 107, 0.16);
  background: rgba(9, 10, 14, 0.56);
}

.pre-purchase-items-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(196px, 1fr));
  gap: 6px;
  max-height: 220px;
  overflow-y: auto;
  padding-right: 2px;
}

.pre-item-card {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(20, 22, 29, 0.9);
  border: 1px solid rgba(255, 255, 255, 0.07);
  min-width: 0;
}

.pre-item-card--ok {
  border-left: 3px solid var(--jade);
}

.pre-item-card--failed {
  border-left: 3px solid var(--cinnabar-strong);
}

.pre-item-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.pre-item-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pre-item-qty {
  font-size: 11px;
  font-weight: 700;
  color: var(--gold-bright);
  flex-shrink: 0;
}

.pre-item-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 10.5px;
  color: var(--text-muted);
}

.pre-item-kind {
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9.5px;
  font-weight: 600;
  color: #dfd0ac;
  background: rgba(226, 189, 107, 0.14);
  border: 1px solid rgba(226, 189, 107, 0.26);
  flex-shrink: 0;
}

.pre-item-seller {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.pre-item-foot {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.pre-item-reason {
  font-size: 10.5px;
  color: var(--cinnabar);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

@keyframes orbital-breathe {
  0% {
    transform: scale(0.96);
    opacity: 0.78;
  }
  70%,
  100% {
    transform: scale(1.16);
    opacity: 0;
  }
}

@keyframes progress-shimmer {
  from {
    transform: translateX(-100%);
  }
  to {
    transform: translateX(100%);
  }
}

/* 视图三：执行结果明细 */
.result-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--border-subtle);
  flex-wrap: wrap;
}

.result-hero--ok {
  background: linear-gradient(135deg, rgba(108, 203, 95, 0.14), rgba(16, 18, 22, 0.88));
  border-color: rgba(108, 203, 95, 0.36);
}

.result-hero--warn {
  background: linear-gradient(135deg, rgba(255, 180, 84, 0.14), rgba(16, 18, 22, 0.88));
  border-color: rgba(255, 180, 84, 0.38);
}

.result-hero--err {
  background: linear-gradient(135deg, rgba(255, 107, 122, 0.15), rgba(16, 18, 22, 0.88));
  border-color: rgba(255, 107, 122, 0.4);
}

.result-hero-left {
  display: flex;
  align-items: center;
  gap: 10px;
}

.hero-icon-jade {
  color: var(--jade);
  flex-shrink: 0;
}

.hero-icon-amber {
  color: var(--amber);
  flex-shrink: 0;
}

.hero-icon-err {
  color: var(--cinnabar-strong);
  flex-shrink: 0;
}

.result-headline {
  display: block;
  font-size: 14px;
  color: var(--text-primary);
}

.result-subline {
  font-size: 12px;
  color: var(--text-secondary);
  margin-top: 2px;
}

.result-tags {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.claim-warning-banner {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 13px;
  border-radius: 9px;
  background: linear-gradient(135deg, rgba(255, 180, 84, 0.16), rgba(28, 22, 14, 0.88));
  border: 1px solid rgba(255, 180, 84, 0.48);
  color: #ffe2b8;
  font-size: 12px;
  line-height: 1.55;
}

.claim-warning-icon {
  color: var(--amber);
  flex-shrink: 0;
  margin-top: 2px;
}

.claim-warning-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.claim-warning-reassure {
  color: #f4d3a1;
}

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}

.kpi-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(12, 13, 17, 0.72);
  border: 1px solid var(--border-subtle);
}

.kpi-card--jade {
  background: linear-gradient(135deg, rgba(108, 203, 95, 0.14), rgba(15, 17, 22, 0.85));
  border-color: rgba(108, 203, 95, 0.38);
}

.kpi-card--amber {
  background: linear-gradient(135deg, rgba(255, 180, 84, 0.14), rgba(15, 17, 22, 0.85));
  border-color: rgba(255, 180, 84, 0.4);
}

.kpi-card--gold {
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.15), rgba(15, 17, 22, 0.85));
  border-color: rgba(242, 211, 138, 0.38);
}

.kpi-label {
  font-size: 11px;
  color: var(--text-muted);
}

.kpi-value {
  font-size: 16px;
  font-weight: 700;
  color: var(--text-primary);
}

.kpi-value--jade {
  color: var(--jade);
}

.kpi-value--amber {
  color: var(--amber);
}

.kpi-value--gold {
  color: var(--gold-bright);
}

.kpi-unit {
  font-size: 10.5px;
  color: var(--text-muted);
}

.result-account-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 360px;
  overflow-y: auto;
  padding-right: 2px;
}

.result-account-block {
  flex-shrink: 0;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  background: rgba(10, 11, 16, 0.76);
  overflow: hidden;
}

.result-account-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 10px;
  background: rgba(255, 255, 255, 0.035);
  border-bottom: 1px solid var(--border-subtle);
  flex-wrap: wrap;
}

.result-account-identity {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.row-label {
  font-size: 12.5px;
  color: var(--text-primary);
}

.row-role {
  font-size: 11px;
  color: var(--text-muted);
}

.result-account-stats {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
}

.acc-stat-ok {
  color: var(--jade);
  font-weight: 600;
}

.acc-stat-warn {
  color: var(--amber);
}

.acc-stat-err {
  color: var(--cinnabar);
}

.result-items-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 6px;
  padding: 8px 10px;
}

.result-item-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(20, 22, 29, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.065);
  min-width: 0;
}

.result-item-card--ok {
  border-left: 3px solid var(--jade);
}

.result-item-card--pending,
.result-item-card--skipped {
  border-left: 3px solid var(--amber);
}

.result-item-card--failed {
  border-left: 3px solid var(--cinnabar-strong);
}

.result-item-card-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.result-item-name {
  font-size: 12px;
  color: var(--text-primary);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.result-item-qty {
  font-size: 11px;
  color: var(--gold-bright);
  font-weight: 700;
  flex-shrink: 0;
}

.result-item-card-foot {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.result-item-reason {
  font-size: 10.5px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.result-footer-bar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--border-subtle);
}

@media (max-width: 920px) {
  .receiver-compact-bar {
    flex-wrap: wrap;
  }

  .receiver-select-control {
    width: 100%;
  }

  .receiver-select-slot {
    width: 100%;
  }

  .receiver-compact-right {
    width: 100%;
    justify-content: space-between;
  }

  .item-search-input {
    width: 100%;
  }

  .head-actions-sep {
    display: none;
  }

  .agg-source-hint {
    display: none;
  }

  .kpi-grid,
  .progress-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .pipeline-hint {
    display: none;
  }
}

@media (max-width: 560px) {
  .kpi-grid,
  .progress-kpi-grid {
    grid-template-columns: 1fr;
  }

  .usage-inline-pills {
    flex-wrap: wrap;
  }
}

@media (prefers-reduced-motion: reduce) {
  .progress-orbital--running::after,
  .progress-master-fill--active::after {
    animation: none !important;
  }
}
</style>
