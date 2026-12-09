<script setup>
/**
 * 小号未绑定物品一键归集给目标账号工作台弹窗（配置选品预览 + 执行结果明细二合一）。
 * 支持选择目标接收账号并实时检视三栏背包容量、按同区服勾选来源账号、
 * 按分类与关键字筛选背包未绑定物品、1 铜币九州商会定向归集并展示逐项入包/待领战报。
 */
import { computed, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import {
  AlertTriangle,
  ArrowRight,
  Backpack,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Coins,
  Crown,
  Inbox,
  Info,
  Loader2,
  Lock,
  Package,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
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
  buildCategoryCounts,
  buildTransferItemsSubmission,
  filterSelectedAccountGroups,
  getInventorySlotSeverity,
  isAccountOnlineReady,
  pickDefaultMainAccountId,
  pickInitialSourceAccountIds,
  pickRecommendedItemUids,
  reconcileSelectionOnRefresh,
  resolveResultItemBadge,
  setSourceAccountsSelection,
  sortReceiverAccounts,
  summarizeTransferItemsResult,
  toggleSourceAccountSelection,
} from '../utils/item-transfer.js';

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  accounts: {
    type: Array,
    default: () => [],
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

const selectedSourceIds = ref([]);
const selectedItemUids = ref([]);
const activeCategory = ref('all');
const searchKeyword = ref('');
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

/** 当前已选来源账号下各分类的可选格数统计 */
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

/** 按已选来源账号分组并应用分类与关键字筛选后的物品列表 */
const visibleGroups = computed(() => {
  return filterSelectedAccountGroups({
    sourceAccounts: sourceAccounts.value,
    selectedSourceIds: selectedSourceIds.value,
    selectedItemUids: selectedItemUids.value,
    category: activeCategory.value,
    keyword: searchKeyword.value,
  });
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
 * 拉取同区服未绑定物品归集预览。
 * @param {{ targetMainId?: string|null, mode?: 'reset'|'preserve' }} [options]
 *   - `reset`: 首次打开弹窗、切换接收账号或继续归集时重置为默认勾选（排除消耗品）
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
      selectedItemUids.value = pickRecommendedItemUids(nextSources, initialSources);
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
    activeCategory.value = 'all';
    searchKeyword.value = '';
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
  searchKeyword.value = '';
  collapsedAccountIds.value = [];
  void loadPreview({ targetMainId: nextId, mode: 'reset' });
});

/**
 * 手动刷新同区服账号实时背包，同时保留用户已勾选且依然存在的账号与物品 uid。
 */
function handleRefreshPreview() {
  if (submitting.value || loadingPreview.value) return;
  void loadPreview({ targetMainId: mainAccountId.value, mode: 'preserve' });
}

/**
 * 勾选或取消单个来源账号（勾选时自动带入该号推荐物品，取消时清理该号物品）。
 * @param {object} acc 来源账号条目
 */
function toggleSourceAccount(acc) {
  if (!acc?.eligible || submitting.value) return;
  const next = toggleSourceAccountSelection({
    sourceAccounts: sourceAccounts.value,
    selectedSourceIds: selectedSourceIds.value,
    selectedItemUids: selectedItemUids.value,
    accountId: acc.accountId,
    autoSelectRecommended: true,
  });
  selectedSourceIds.value = next.sourceIds;
  selectedItemUids.value = next.itemUids;
}

/**
 * 快捷全选全部同区服可用小号（保留已选账号手动物品勾选）。
 */
function selectAllEligibleAlts() {
  if (submitting.value) return;
  const next = setSourceAccountsSelection({
    sourceAccounts: sourceAccounts.value,
    prevSourceIds: selectedSourceIds.value,
    prevItemUids: selectedItemUids.value,
    nextSourceIds: sourceStats.value.eligibleAltIds,
  });
  selectedSourceIds.value = next.sourceIds;
  selectedItemUids.value = next.itemUids;
}

/**
 * 快捷全选全部同区服可用来源账号（含多主号场景下的其余可用账号）。
 */
function selectAllEligibleSources() {
  if (submitting.value) return;
  const next = setSourceAccountsSelection({
    sourceAccounts: sourceAccounts.value,
    prevSourceIds: selectedSourceIds.value,
    prevItemUids: selectedItemUids.value,
    nextSourceIds: sourceStats.value.eligibleIds,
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
 * 将当前所选账号下符合当前分类与搜索条件的全部可交易物品加入已选集合。
 */
function selectAllVisibleItems() {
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
 * 应用「推荐勾选（排除消耗品）」策略，选中已选账号下全部 defaultChecked === true 的物品。
 */
function selectRecommendedItems() {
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
 * 判断物品是否需要显示装备徽标（强化等级 / 星级）。
 * @param {object} item 物品记录
 * @returns {string} 装备徽标文案，非装备或无强化星级时返回空串
 */
function formatEquipBadge(item) {
  const parts = [];
  if (Number(item?.starLevel) > 0) parts.push(`${item.starLevel}星`);
  if (Number(item?.enhanceLevel) > 0) parts.push(`+${item.enhanceLevel}`);
  return parts.join(' ');
}

/**
 * 判断副标题是否需要与分类标签分开展示（避免两者完全相同时重复渲染）。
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
  try {
    const res = await props.executor(submission.value.payload);
    transferResult.value = res;
    const slots = Number(res?.transferredSlots) || 0;
    const units = Number(res?.transferredUnits) || 0;
    const pending = Number(res?.pendingClaimSlots) || 0;
    const failed = Number(res?.failedSlots) || 0;
    if (failed > 0) {
      message.warning(`物品归集执行完毕：成功 ${slots} 格（${units} 件），${failed} 格未成功`);
    } else if (pending > 0) {
      message.warning(
        `物品归集完成：共 ${slots} 格（${units} 件），其中 ${pending} 格暂存商会待领取`,
      );
    } else {
      message.success(`物品归集完成：共归集 ${slots} 格（${units} 件）至目标账号`);
    }
  } catch (err) {
    const msg = err?.message || '物品归集执行失败';
    errorMessage.value = msg;
    message.error(`物品归集失败：${msg}`);
  } finally {
    submitting.value = false;
  }
}

/**
 * 从执行结果明细返回配置选品视图，并重新拉取最新背包预览。
 */
function handleContinueTransfer() {
  transferResult.value = null;
  errorMessage.value = '';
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
    :width="920"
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

    <!-- 视图二：执行结果明细视图 -->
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
          <a-tag color="success">成功 {{ resultMeta.transferredSlots }} 格</a-tag>
          <a-tag v-if="resultMeta.pendingClaimSlots > 0" color="warning">
            商会待领 {{ resultMeta.pendingClaimSlots }} 格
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
            未自动领入背包的物品已安全存放在接收账号九州商会「待领取」中，清理背包空位后即可领取，无任何物品丢失风险。
          </span>
        </div>
      </div>

      <!-- 4 项核心指标卡片 -->
      <div class="kpi-grid tabular-nums">
        <div class="kpi-card kpi-card--jade">
          <span class="kpi-label">成功归集格数</span>
          <strong class="kpi-value kpi-value--jade">{{ resultMeta.transferredSlots }}</strong>
          <span class="kpi-unit">共请求 {{ resultMeta.totalRequestedSlots }} 格</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">归集总件数</span>
          <strong class="kpi-value">{{ formatExactYuanbao(resultMeta.transferredUnits) }}</strong>
          <span class="kpi-unit">件未绑定物品</span>
        </div>
        <div
          class="kpi-card"
          :class="{ 'kpi-card--amber': resultMeta.pendingClaimSlots > 0 }"
        >
          <span class="kpi-label">已领入背包 / 商会待领</span>
          <strong
            class="kpi-value"
            :class="resultMeta.pendingClaimSlots > 0 ? 'kpi-value--amber' : 'kpi-value--jade'"
          >
            {{ resultMeta.claimedSlots }} / {{ resultMeta.pendingClaimSlots }}
          </strong>
          <span class="kpi-unit">
            {{ resultMeta.pendingClaimSlots > 0 ? '部分物品存放于商会待领' : '已全部自动领入背包' }}
          </span>
        </div>
        <div class="kpi-card kpi-card--gold">
          <span class="kpi-label">总消耗铜币</span>
          <strong class="kpi-value kpi-value--gold">{{ formatCoins(resultMeta.copperSpent) }}</strong>
          <span class="kpi-unit">1 铜/单 · 零元宝损耗</span>
        </div>
      </div>

      <!-- 按账号分组的执行明细列表 -->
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
                <span class="acc-stat-ok">成功 {{ accRes.transferredSlots }} 格 · {{ formatExactYuanbao(accRes.transferredUnits) }} 件</span>
                <span v-if="accRes.skippedSlots > 0" class="acc-stat-warn">跳过 {{ accRes.skippedSlots }}</span>
                <span v-if="accRes.failedSlots > 0" class="acc-stat-err">失败 {{ accRes.failedSlots }}</span>
              </div>
            </div>

            <div class="result-items-list">
              <div
                v-for="item in accRes.items || []"
                :key="item.uid || `${accRes.accountId}:${item.id}`"
                class="result-item-row"
                :class="`result-item-row--${resolveResultItemBadge(item).rowTone}`"
              >
                <div class="result-item-main">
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

                <div class="result-item-right">
                  <span v-if="item.reason" class="result-item-reason">{{ item.reason }}</span>
                  <a-tag :color="resolveResultItemBadge(item).color" class="compact-tag">
                    {{ resolveResultItemBadge(item).label }}
                  </a-tag>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div v-else class="empty-state-box">
          <Package :size="18" class="empty-icon" />
          <span>本次未产生逐项归集记录。</span>
        </div>
      </section>

      <div class="modal-footer-bar">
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

    <!-- 视图一：配置选品预览视图 -->
    <div v-else class="transfer-layout">
      <!-- 区块 01 · 选择目标接收账号 -->
      <section class="panel-section">
        <div class="section-head">
          <span class="step-index">01</span>
          <strong class="section-title">选择目标接收账号</strong>
          <div class="head-actions">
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

        <a-select
          v-model:value="mainAccountId"
          placeholder="请选择接收未绑定物品的目标账号"
          style="width: 100%"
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

        <div v-if="receiverInfo" class="receiver-stage">
          <div class="receiver-identity">
            <div class="receiver-name-row">
              <span
                class="mini-role-badge"
                :class="receiverInfo.roleTag === 'main' ? 'mini-role-badge--main' : 'mini-role-badge--alt'"
              >
                <Crown v-if="receiverInfo.roleTag === 'main'" :size="10" />
                <Users v-else :size="10" />
                <span>{{ receiverInfo.roleTag === 'main' ? '大号' : '小号' }}</span>
              </span>
              <strong class="receiver-role">
                {{
                  receiverInfo.role
                    ? `${receiverInfo.role.nickname} · ${formatSectName(receiverInfo.role.sect)} Lv.${receiverInfo.role.level}`
                    : receiverInfo.label || '尚未加载角色'
                }}
              </strong>
              <a-tag :color="receiverInfo.onlineReady ? 'success' : 'error'" class="compact-tag">
                {{ receiverInfo.onlineReady ? '在线就绪' : '未在线' }}
              </a-tag>
            </div>
            <div class="receiver-meta-row">
              <span class="receiver-server">
                <Server :size="11" />
                <span>{{ formatServerHost(receiverInfo.serverUrl) }}</span>
              </span>
              <span class="meta-dot">·</span>
              <span class="receiver-coins tabular-nums">
                <Coins :size="11" class="coin-inline" />
                <span>当前铜币 {{ formatCoins(receiverInfo.role?.money) }}</span>
              </span>
            </div>
          </div>

          <!-- 接收账号三栏背包容量占用 -->
          <div v-if="inventoryBars.length > 0" class="inventory-usage-cluster tabular-nums">
            <div class="usage-header-line">
              <span class="usage-caption">
                <Backpack :size="11" />
                <span>接收背包容量</span>
              </span>
              <span v-if="hasTightInventory" class="usage-tight-hint">
                满格物品将暂存商会待领
              </span>
            </div>
            <div class="usage-pills-row">
              <a-tooltip
                v-for="bar in inventoryBars"
                :key="bar.key"
                :title="`${bar.label}栏已用 ${bar.used}/${bar.cap}（剩余 ${bar.free} 空位）`"
              >
                <div class="usage-meter" :class="`usage-meter--${bar.severity}`">
                  <div class="usage-meter-top">
                    <span class="usage-meter-name">{{ bar.label }}</span>
                    <strong class="usage-meter-val">{{ bar.used }}/{{ bar.cap }}</strong>
                  </div>
                  <div class="usage-meter-track">
                    <div
                      class="usage-meter-fill"
                      :style="{ width: `${bar.percent}%` }"
                    />
                  </div>
                </div>
              </a-tooltip>
            </div>
          </div>
        </div>

        <div v-if="receiverInfo && !receiverInfo.onlineReady" class="inline-alert inline-alert--warn">
          <AlertTriangle :size="14" />
          <span>目标接收账号当前未在线或未完成角色加载，请先在左侧列表连接该账号后再执行归集。</span>
        </div>
      </section>

      <!-- 区块 02 · 选择来源账号 -->
      <section class="panel-section">
        <div class="section-head">
          <span class="step-index">02</span>
          <strong class="section-title">
            选择来源账号
            <span class="title-count tabular-nums">
              （已选 {{ sourceStats.selectedCount }} / 可用 {{ sourceStats.eligibleCount }} / 共 {{ sourceStats.totalCount }} 个）
            </span>
          </strong>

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
              全选可用账号 ({{ sourceStats.eligibleIds.length }})
            </a-button>
            <a-button
              size="small"
              :disabled="selectedSourceIds.length === 0 || submitting"
              @click="clearSourceAccounts"
            >
              清空账号
            </a-button>
          </div>
        </div>

        <div v-if="loadingPreview && !preview" class="loading-box">
          <Loader2 :size="16" class="icon-spin loading-icon" />
          <span>正在扫描同区服来源账号背包未绑定物品…</span>
        </div>

        <div v-else-if="sourceAccounts.length > 0" class="source-grid">
          <div
            v-for="acc in sourceAccounts"
            :key="acc.accountId"
            class="source-card"
            :class="{
              'source-card--selected': selectedSourceIds.includes(acc.accountId),
              'source-card--disabled': !acc.eligible,
            }"
            @click="toggleSourceAccount(acc)"
          >
            <div class="source-card-top">
              <a-checkbox
                :checked="selectedSourceIds.includes(acc.accountId)"
                :disabled="!acc.eligible || submitting"
                @click.stop
                @change="toggleSourceAccount(acc)"
              />
              <strong class="source-label" :title="acc.label">{{ acc.label }}</strong>
              <span
                v-if="acc.roleTag === 'main'"
                class="source-main-pill"
              >
                大号
              </span>
              <span
                class="online-dot"
                :class="acc.onlineReady ? 'online-dot--on' : 'online-dot--off'"
                :title="acc.onlineReady ? '在线就绪' : '未在线'"
              />
            </div>

            <div class="source-card-bottom tabular-nums">
              <span class="source-role-meta" :title="acc.roleName || acc.username">
                {{ acc.roleName || acc.username || '未登录角色' }}
                <template v-if="acc.roleLevel > 0">· Lv.{{ acc.roleLevel }}</template>
              </span>

              <span
                v-if="acc.eligible"
                class="source-slot-chip"
                :class="{ 'source-slot-chip--active': selectedSourceIds.includes(acc.accountId) }"
              >
                <template v-if="selectedSourceIds.includes(acc.accountId)">
                  {{ selectedCountByAccount[acc.accountId] || 0 }}/{{ acc.tradableSlotCount }} 格
                </template>
                <template v-else>
                  {{ acc.tradableSlotCount }} 格
                </template>
              </span>
              <a-tag v-else class="reason-tag compact-tag">
                {{ acc.disabledReason || '不可选' }}
              </a-tag>
            </div>
          </div>
        </div>

        <div v-else class="empty-state-box">
          <Users :size="17" class="empty-icon" />
          <span>当前目标账号所在区服暂无其他可用来源账号。</span>
        </div>

        <div v-if="(preview?.otherServerCount || 0) > 0" class="cross-server-note">
          已自动过滤 {{ preview.otherServerCount }} 个非同区服账号（九州商会定向交易仅限相同区服角色）。
        </div>
      </section>

      <!-- 区块 03 · 背包未绑定物品（分类筛选 + 检索 + 按账号勾选） -->
      <section class="panel-section">
        <div class="section-head">
          <span class="step-index">03</span>
          <strong class="section-title">
            背包未绑定物品清单
            <span class="title-count tabular-nums">
              （当前筛选可见 {{ visibleFilterStats.visibleSlotCount }} 格 · 已选 {{ submission.selectedSlotCount }} 格）
            </span>
          </strong>

          <div class="head-actions">
            <a-button
              size="small"
              :disabled="visibleFilterStats.visibleTradableCount === 0 || submitting"
              @click="selectAllVisibleItems"
            >
              全选当前筛选
            </a-button>
            <a-tooltip title="仅勾选当前所选账号下推荐归集的非消耗类未绑定物品，避免误转小号挂机药水">
              <a-button
                size="small"
                type="primary"
                ghost
                :disabled="selectedSourceIds.length === 0 || submitting"
                @click="selectRecommendedItems"
              >
                <Sparkles :size="11" />
                <span>推荐勾选（排除消耗品）</span>
              </a-button>
            </a-tooltip>
            <a-button
              size="small"
              :disabled="selectedItemUids.length === 0 || submitting"
              @click="clearSelectedItems"
            >
              清空已选物品
            </a-button>
          </div>
        </div>

        <!-- 分类筛选与关键字检索工具栏 -->
        <div class="item-filter-toolbar">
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
            placeholder="搜索物品名称、分类、副标题或物品 ID"
            class="item-search-input"
          >
            <template #prefix>
              <Search :size="13" class="search-prefix-icon" />
            </template>
          </a-input>
        </div>

        <!-- 按所选账号分组渲染物品网格 -->
        <div v-if="loadingPreview && !preview" class="loading-box loading-box--tall">
          <Loader2 :size="18" class="icon-spin loading-icon" />
          <span>正在加载背包未绑定物品明细…</span>
        </div>

        <div v-else-if="visibleGroups.length === 0" class="empty-state-box">
          <Package :size="18" class="empty-icon" />
          <span>请在上方「选择来源账号」中勾选至少一个同区服可用账号，即可按背包检视并挑选物品。</span>
        </div>

        <div v-else class="bag-groups-scroll">
          <div
            v-for="group in visibleGroups"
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
                  已选 {{ group.totalCheckedCount }} / 可交易 {{ group.totalTradableCount }} 格
                </span>
                <a-tag v-if="group.boundFilteredCount > 0" class="bound-filter-tag compact-tag tabular-nums">
                  已过滤 {{ group.boundFilteredCount }} 格绑定物品
                </a-tag>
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
              <div v-if="group.visibleItems.length > 0" class="items-grid">
                <div
                  v-for="item in group.visibleItems"
                  :key="item.uid"
                  class="item-card"
                  :class="{
                    'item-card--checked': item.checked,
                    'item-card--disabled': !item.tradable,
                  }"
                  @click="toggleItem(item)"
                >
                  <div class="item-card-check" @click.stop>
                    <a-checkbox
                      :checked="item.checked"
                      :disabled="!item.tradable || submitting"
                      @change="toggleItem(item)"
                    />
                  </div>

                  <div class="item-card-content">
                    <div class="item-card-top">
                      <span class="item-name" :title="item.name">{{ item.name }}</span>
                      <div class="item-top-badges tabular-nums">
                        <span v-if="formatEquipBadge(item)" class="equip-badge">
                          {{ formatEquipBadge(item) }}
                        </span>
                        <span
                          v-if="item.count > 1 || !formatEquipBadge(item)"
                          class="qty-badge"
                        >
                          ×{{ item.count }}
                        </span>
                      </div>
                    </div>

                    <div class="item-card-bottom">
                      <span
                        class="cat-chip"
                        :class="`cat-chip--${item.normalizedCategory}`"
                      >
                        {{ item.categoryLabel }}
                      </span>
                      <span
                        v-if="shouldShowSubtitle(item)"
                        class="item-subtitle"
                        :title="item.subtitle"
                      >
                        {{ item.subtitle }}
                      </span>
                      <span v-if="!item.tradable" class="item-locked-badge" :title="item.disabledReason">
                        <Lock :size="10" />
                        <span>{{ item.disabledReason || '不可交易' }}</span>
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <div v-else class="group-filter-empty">
                当前分类或搜索条件下，该账号背包暂无匹配物品。
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 底部汇总卡片与流程说明 -->
      <section class="summary-card">
        <div class="summary-metrics tabular-nums">
          <div class="summary-metric">
            <span class="summary-key">参与来源账号</span>
            <strong class="summary-val">{{ submission.participatingAccountCount }} 个</strong>
          </div>
          <div class="summary-metric">
            <span class="summary-key">已选未绑物品</span>
            <strong class="summary-val">{{ submission.selectedSlotCount }} 格</strong>
          </div>
          <div class="summary-metric">
            <span class="summary-key">合计件数</span>
            <strong class="summary-val">{{ formatExactYuanbao(submission.selectedUnitCount) }} 件</strong>
          </div>
          <div class="summary-metric summary-metric--gold">
            <span class="summary-key">预计花费铜币</span>
            <strong class="summary-val summary-val--gold">
              {{ formatCoins(submission.estimatedCopperCost) }}
            </strong>
            <span class="summary-sub">1 铜/单 · 零元宝损耗</span>
          </div>
        </div>

        <div class="workflow-note">
          <Info :size="14" class="workflow-note-icon" />
          <span>
            小号将逐格以 1 铜币定向上架九州商会，接收账号即时买下并自动领入背包，全程自动暂停并在完成后恢复挂机。
          </span>
        </div>
      </section>

      <!-- 执行中状态与异常告警 -->
      <div v-if="submitting" class="inline-alert inline-alert--running">
        <Loader2 :size="15" class="icon-spin" />
        <span>正在安全停战并逐格以 1 铜币定向归集所选物品，请稍候…</span>
      </div>

      <div v-if="errorMessage" class="inline-alert inline-alert--err">
        <AlertTriangle :size="15" />
        <span>{{ errorMessage }}</span>
      </div>

      <!-- 底部确认操作栏 -->
      <div class="modal-footer-bar">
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
  </a-modal>
</template>

<style scoped>
.modal-title-row {
  display: flex;
  align-items: center;
  gap: 9px;
}

.title-crate-seal {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  color: var(--gold-bright);
  background: linear-gradient(145deg, rgba(242, 211, 138, 0.22), rgba(108, 203, 95, 0.1));
  border: 1px solid rgba(242, 211, 138, 0.42);
  box-shadow: inset 0 1px 0 rgba(255, 245, 220, 0.16);
}

.title-main {
  font-size: 15px;
  font-weight: 700;
  color: var(--text-primary);
}

.title-tag {
  margin-inline-end: 0;
  font-size: 11px;
  font-weight: 500;
}

.transfer-layout {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.panel-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 10px;
  background: rgba(12, 13, 17, 0.68);
  border: 1px solid var(--border-subtle);
}

.section-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.step-index {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 700;
  color: var(--gold-bright);
  background: var(--gold-soft);
  border: 1px solid var(--border-gold-soft);
  font-variant-numeric: tabular-nums;
}

.section-title {
  font-size: 13px;
  color: var(--text-primary);
}

.title-count {
  font-weight: 400;
  font-size: 11.5px;
  color: var(--text-secondary);
}

.head-actions {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

/* 区块 01：接收账号状态与三栏容量 */
.receiver-stage {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 10px 12px;
  border-radius: 8px;
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.1), rgba(18, 20, 27, 0.8));
  border: 1px solid rgba(226, 189, 107, 0.26);
  flex-wrap: wrap;
}

.receiver-identity {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.receiver-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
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

.receiver-role {
  font-size: 12.5px;
  color: var(--text-primary);
}

.compact-tag {
  margin-inline-end: 0;
  font-size: 10.5px;
  line-height: 18px;
  padding-inline: 6px;
}

.receiver-meta-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-muted);
  flex-wrap: wrap;
}

.receiver-server,
.receiver-coins {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.receiver-coins {
  color: var(--gold-bright);
  font-weight: 500;
}

.coin-inline {
  color: var(--gold);
  flex-shrink: 0;
}

.meta-dot {
  color: var(--text-muted);
}

.inventory-usage-cluster {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 276px;
}

.usage-header-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 10.5px;
}

.usage-caption {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-secondary);
}

.usage-tight-hint {
  color: var(--amber);
  font-weight: 500;
}

.usage-pills-row {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}

.usage-meter {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 5px 8px;
  border-radius: 6px;
  background: rgba(10, 11, 16, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.usage-meter--warn {
  background: rgba(255, 180, 84, 0.1);
  border-color: rgba(255, 180, 84, 0.42);
}

.usage-meter--full {
  background: rgba(255, 107, 122, 0.14);
  border-color: rgba(255, 107, 122, 0.48);
}

.usage-meter-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
}

.usage-meter-name {
  color: var(--text-secondary);
}

.usage-meter-val {
  color: var(--text-primary);
  font-weight: 600;
}

.usage-meter--warn .usage-meter-val {
  color: var(--amber);
}

.usage-meter--full .usage-meter-val {
  color: var(--cinnabar);
}

.usage-meter-track {
  height: 3px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  overflow: hidden;
}

.usage-meter-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #b49249, #e2bd6b);
  transition: width 0.25s var(--ease-out-expo);
}

.usage-meter--warn .usage-meter-fill {
  background: linear-gradient(90deg, #d88f32, #ffb454);
}

.usage-meter--full .usage-meter-fill {
  background: linear-gradient(90deg, #e04f5f, #ff8c98);
}

/* 区块 02：来源账号胶囊卡片网格 */
.source-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(198px, 1fr));
  gap: 8px;
  max-height: 152px;
  overflow-y: auto;
  padding-right: 2px;
}

.source-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(18, 20, 26, 0.85);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
  transition:
    background-color 0.16s var(--ease-out-expo),
    border-color 0.16s var(--ease-out-expo),
    box-shadow 0.16s var(--ease-out-expo);
}

.source-card:not(.source-card--disabled):hover {
  background: rgba(27, 30, 39, 0.92);
  border-color: rgba(226, 189, 107, 0.36);
}

.source-card--selected {
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.14), rgba(20, 22, 29, 0.92));
  border-color: rgba(242, 211, 138, 0.52);
  box-shadow: inset 3px 0 0 var(--gold);
}

.source-card--disabled {
  opacity: 0.54;
  cursor: not-allowed;
  background: rgba(14, 15, 20, 0.65);
}

.source-card-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.source-label {
  font-size: 12.5px;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
}

.source-main-pill {
  padding: 0 5px;
  border-radius: 3px;
  font-size: 10px;
  font-weight: 700;
  color: #1c1403;
  background: var(--gold);
  flex-shrink: 0;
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

.source-card-bottom {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.source-role-meta {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.source-slot-chip {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-secondary);
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.1);
  flex-shrink: 0;
}

.source-slot-chip--active {
  color: #fff3cf;
  background: rgba(226, 189, 107, 0.22);
  border-color: rgba(242, 211, 138, 0.45);
}

.reason-tag {
  color: var(--text-secondary);
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(255, 255, 255, 0.12);
}

.cross-server-note {
  font-size: 11px;
  color: var(--text-muted);
}

/* 区块 03：分类筛选与物品分组 */
.item-filter-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.category-segmented-scroll {
  overflow-x: auto;
  max-width: 100%;
  padding-bottom: 1px;
}

.item-search-input {
  width: 230px;
  flex-shrink: 0;
}

.search-prefix-icon {
  color: var(--text-muted);
}

.bag-groups-scroll {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 296px;
  overflow-y: auto;
  padding-right: 2px;
}

.bag-group-panel {
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  background: rgba(10, 11, 16, 0.72);
  overflow: hidden;
}

.bag-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 11px;
  background: rgba(255, 255, 255, 0.032);
  border-bottom: 1px solid var(--border-subtle);
}

.bag-group-head-left {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  min-width: 0;
}

.group-acc-label {
  font-size: 12.5px;
  color: var(--text-primary);
}

.group-role-name {
  font-size: 11.5px;
  color: var(--text-secondary);
}

.group-progress-pill {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  color: var(--gold-bright);
  background: rgba(226, 189, 107, 0.14);
  border: 1px solid rgba(226, 189, 107, 0.3);
}

.bound-filter-tag {
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.04);
  border-color: rgba(255, 255, 255, 0.08);
}

.group-collapse-btn {
  color: var(--text-secondary) !important;
  font-size: 11.5px;
  padding-inline: 6px !important;
  flex-shrink: 0;
}

.group-collapse-btn:hover {
  color: var(--gold-bright) !important;
}

.bag-group-body {
  padding: 9px 10px;
}

.items-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 7px;
}

.item-card {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 9px;
  border-radius: 7px;
  background: rgba(22, 24, 31, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.075);
  cursor: pointer;
  transition:
    background-color 0.14s var(--ease-out-expo),
    border-color 0.14s var(--ease-out-expo),
    transform 0.14s var(--ease-out-expo);
}

.item-card:not(.item-card--disabled):hover {
  background: rgba(30, 33, 43, 0.95);
  border-color: rgba(226, 189, 107, 0.38);
}

.item-card--checked {
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.13), rgba(24, 26, 34, 0.94));
  border-color: rgba(242, 211, 138, 0.54);
  box-shadow: inset 0 1px 0 rgba(255, 244, 214, 0.12);
}

.item-card--disabled {
  opacity: 0.52;
  cursor: not-allowed;
  border-style: dashed;
  background: rgba(15, 17, 22, 0.6);
}

.item-card-check {
  padding-top: 1px;
  flex-shrink: 0;
}

.item-card-content {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  flex: 1;
}

.item-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.item-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.item-top-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.qty-badge {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 700;
  color: #fff3cf;
  background: rgba(226, 189, 107, 0.18);
  border: 1px solid rgba(226, 189, 107, 0.34);
}

.equip-badge {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 700;
  color: #1a1203;
  background: linear-gradient(135deg, #f3d58c, #daa84a);
}

.item-card-bottom {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  min-width: 0;
}

.cat-chip {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  line-height: 17px;
  flex-shrink: 0;
}

.cat-chip--material {
  color: #f0bc88;
  background: rgba(214, 155, 99, 0.16);
  border: 1px solid rgba(214, 155, 99, 0.32);
}

.cat-chip--gem {
  color: #d8c2ff;
  background: rgba(176, 138, 255, 0.16);
  border: 1px solid rgba(176, 138, 255, 0.34);
}

.cat-chip--fragment {
  color: #8ce8dc;
  background: rgba(108, 212, 198, 0.15);
  border: 1px solid rgba(108, 212, 198, 0.32);
}

.cat-chip--pet {
  color: #9be592;
  background: rgba(108, 203, 95, 0.16);
  border: 1px solid rgba(108, 203, 95, 0.34);
}

.cat-chip--consumable {
  color: #c7c3b8;
  background: rgba(168, 164, 155, 0.14);
  border: 1px solid rgba(168, 164, 155, 0.28);
}

.cat-chip--equip {
  color: #f6dc9b;
  background: rgba(226, 189, 107, 0.18);
  border: 1px solid rgba(242, 211, 138, 0.4);
}

.cat-chip--other {
  color: #b4bccb;
  background: rgba(138, 143, 155, 0.14);
  border: 1px solid rgba(138, 143, 155, 0.28);
}

.item-subtitle {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.item-locked-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  color: #ffd8a4;
  background: rgba(255, 180, 84, 0.14);
  border: 1px solid rgba(255, 180, 84, 0.32);
  margin-left: auto;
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

.loading-box--tall {
  padding: 34px 14px;
}

.loading-icon,
.empty-icon {
  color: var(--gold);
  flex-shrink: 0;
}

/* 底部汇总卡片 */
.summary-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 10px;
  background:
    radial-gradient(380px 120px at 100% 0%, rgba(226, 189, 107, 0.14), transparent 72%),
    linear-gradient(180deg, rgba(25, 24, 21, 0.94) 0%, rgba(16, 17, 22, 0.96) 100%);
  border: 1px solid rgba(226, 189, 107, 0.34);
}

.summary-metrics {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}

.summary-metric {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 7px;
  background: rgba(11, 12, 16, 0.6);
  border: 1px solid rgba(255, 255, 255, 0.06);
}

.summary-metric--gold {
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.16), rgba(16, 17, 22, 0.72));
  border-color: rgba(242, 211, 138, 0.42);
}

.summary-key {
  font-size: 11px;
  color: var(--text-muted);
}

.summary-val {
  font-size: 15px;
  font-weight: 700;
  color: var(--text-primary);
}

.summary-val--gold {
  color: var(--gold-bright);
}

.summary-sub {
  font-size: 10.5px;
  color: var(--text-secondary);
}

.workflow-note {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  font-size: 11.5px;
  color: var(--text-secondary);
  line-height: 1.55;
}

.workflow-note-icon {
  color: var(--gold);
  flex-shrink: 0;
  margin-top: 2px;
}

/* 提示条 */
.inline-alert {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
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

/* 视图二：执行结果明细 */
.result-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 15px;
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
  gap: 10px;
  max-height: 290px;
  overflow-y: auto;
  padding-right: 2px;
}

.result-account-block {
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  background: rgba(10, 11, 16, 0.72);
  overflow: hidden;
}

.result-account-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 11px;
  background: rgba(255, 255, 255, 0.032);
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

.result-items-list {
  display: flex;
  flex-direction: column;
}

.result-item-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 11px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.045);
  font-size: 12px;
}

.result-item-row:last-child {
  border-bottom: none;
}

.result-item-row--ok {
  border-left: 3px solid var(--jade);
}

.result-item-row--pending,
.result-item-row--skipped {
  border-left: 3px solid var(--amber);
}

.result-item-row--failed {
  border-left: 3px solid var(--cinnabar-strong);
}

.result-item-main {
  display: flex;
  align-items: baseline;
  gap: 7px;
  min-width: 0;
}

.result-item-name {
  color: var(--text-primary);
  font-weight: 500;
}

.result-item-qty {
  font-size: 11.5px;
  color: var(--gold-bright);
  font-weight: 600;
}

.result-item-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.result-item-reason {
  font-size: 11px;
  color: var(--text-secondary);
  max-width: 300px;
  text-align: right;
}

.modal-footer-bar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--border-subtle);
}

@media (max-width: 820px) {
  .items-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .summary-metrics,
  .kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .item-search-input {
    width: 100%;
  }
}

@media (max-width: 560px) {
  .items-grid,
  .summary-metrics,
  .kpi-grid {
    grid-template-columns: 1fr;
  }

  .inventory-usage-cluster {
    min-width: 100%;
  }
}
</style>
