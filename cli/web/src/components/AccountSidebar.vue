<script setup>
/**
 * 左侧多账号矩阵列表栏
 * 提供搜索过滤、大号/小号/让位与异常分组筛选，以及可滚动的账号状态卡片列表。
 */
import { computed, ref, watch } from 'vue';
import {
  ArrowRight,
  Coins,
  Filter,
  Gem,
  LayoutList,
  Package,
  Pause,
  Play,
  Plus,
  Power,
  RefreshCw,
  Rows3,
  Search,
  Users,
  WifiOff,
} from 'lucide-vue-next';
import AccountCard from './AccountCard.vue';
import { formatCoins, formatExactYuanbao, formatStatsCoins } from '../utils/format.js';
import {
  summarizeCollectableAltGold,
  summarizeCollectableAltYuanbao,
} from '../utils/yuanbao-transfer.js';

const props = defineProps({
  accounts: {
    type: Array,
    default: () => [],
  },
  selectedAccountId: {
    type: String,
    default: null,
  },
  loading: {
    type: Boolean,
    default: false,
  },
  busyMap: {
    type: Object,
    default: () => ({}),
  },
  batchBusy: {
    type: Boolean,
    default: false,
  },
  nowTick: {
    type: Number,
    required: true,
  },
  externalFilter: {
    type: String,
    default: 'all',
  },
});

const emit = defineEmits([
  'select',
  'action',
  'takeover',
  'batch-action',
  'edit',
  'delete',
  'refresh',
  'open-create',
  'open-transfer-yuanbao',
  'open-transfer-items',
  'update:externalFilter',
]);

const COMPACT_STORAGE_KEY = 'tl-matrix:sidebar-compact';
const searchQuery = ref('');
const activeFilter = ref(props.externalFilter || 'all');
const compactMode = ref(false);

try {
  compactMode.value = localStorage.getItem(COMPACT_STORAGE_KEY) === '1';
} catch {
  // 忽略隐私模式读取异常
}

function toggleCompactMode() {
  compactMode.value = !compactMode.value;
  try {
    localStorage.setItem(COMPACT_STORAGE_KEY, compactMode.value ? '1' : '0');
  } catch {
    // 忽略存储写入异常
  }
}

watch(
  () => props.externalFilter,
  (val) => {
    if (val && val !== activeFilter.value) {
      activeFilter.value = val;
    }
  },
);

function handleFilterChange(val) {
  activeFilter.value = val;
  emit('update:externalFilter', val);
}

const attentionCount = computed(() => {
  return props.accounts.filter(
    (acc) => acc.connectionState === 'yielded' || acc.connectionState === 'auth_failed',
  ).length;
});

/** 统计全矩阵可执行的批量动作目标数量 */
const batchCounts = computed(() => {
  let connectable = 0;
  let startable = 0;
  let pausable = 0;
  let disconnectable = 0;
  for (const acc of props.accounts) {
    const st = acc.connectionState;
    if (st !== 'online' && st !== 'connecting' && st !== 'auth_failed') connectable += 1;
    if (st === 'online' && !acc.autopilotEnabled) startable += 1;
    if (acc.autopilotEnabled) pausable += 1;
    if (st !== 'disconnected') disconnectable += 1;
  }
  return { connectable, startable, pausable, disconnectable };
});

/** 统计当前可归集的在线小号元宝与金币总额 */
const collectableYuanbao = computed(() => summarizeCollectableAltYuanbao(props.accounts));
const collectableGold = computed(() => summarizeCollectableAltGold(props.accounts));
const hasCollectableCurrency = computed(
  () => collectableYuanbao.value.totalGross > 0 || collectableGold.value.totalGross > 0,
);
const onlyGoldCollectable = computed(
  () => collectableYuanbao.value.totalGross === 0 && collectableGold.value.totalGross > 0,
);

const canTransferYuanbao = computed(() => props.accounts.length >= 2);
const canTransferItems = computed(() => props.accounts.length >= 2);

const transferYuanbaoTooltip = computed(() => {
  if (!canTransferYuanbao.value) {
    return '至少需要 2 个账号才能执行小号元宝/金币一键归集';
  }
  const yb = collectableYuanbao.value;
  const gd = collectableGold.value;
  const parts = [];
  if (yb.eligibleAltCount > 0) {
    parts.push(
      `元宝：${yb.eligibleAltCount} 个在线小号可归集 ${formatExactYuanbao(yb.totalGross)} 元宝（扣 1% 税预计净收 ${formatExactYuanbao(yb.totalNet)} 元宝）`,
    );
  }
  if (gd.eligibleAltCount > 0) {
    parts.push(
      `金币：${gd.eligibleAltCount} 个在线小号可归集 ${formatStatsCoins(gd.totalGross)}（精确 ${formatCoins(gd.totalGross)}，扣 5% 税预计净收 ${formatStatsCoins(gd.totalNet)}）`,
    );
  }
  if (parts.length > 0) {
    return parts.join('；');
  }
  return '打开元宝/金币归集弹窗，检查同区服在线小号余额并一键归集给大号';
});

/**
 * 打开货币归集弹窗：当仅金币可归集时自动以金币模式打开，否则默认元宝模式。
 */
function handleOpenTransferCurrency() {
  emit('open-transfer-yuanbao', onlyGoldCollectable.value ? 'gold' : 'yuanbao');
}

const transferItemsTooltip = computed(() => {
  if (!canTransferItems.value) {
    return '至少需要 2 个账号才能执行小号物品一键归集';
  }
  return '打开物品归集工作台，按账号筛选小号背包未绑定物品并 1 铜币定向归集给大号';
});

const filterOptions = computed(() => [
  { label: `全部 (${props.accounts.length})`, value: 'all' },
  { label: '大号', value: 'main' },
  { label: '小号', value: 'alt' },
  {
    label: attentionCount.value > 0 ? `让位/异常 (${attentionCount.value})` : '让位/异常',
    value: 'attention',
  },
]);

/** 按角色类型、异常状态和搜索关键字排序筛选账号（大号置顶，让位与认证失效靠前） */
const filteredAccounts = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return props.accounts
    .filter((acc) => {
      if (activeFilter.value === 'main' && acc.roleTag !== 'main') return false;
      if (activeFilter.value === 'alt' && acc.roleTag !== 'alt') return false;
      if (
        activeFilter.value === 'attention' &&
        acc.connectionState !== 'yielded' &&
        acc.connectionState !== 'auth_failed'
      ) {
        return false;
      }
      if (!q) return true;
      const fields = [
        acc.label,
        acc.username,
        acc.role?.nickname,
        acc.role?.mapName,
        acc.serverUrl,
      ];
      return fields.some((item) => String(item || '').toLowerCase().includes(q));
    })
    .sort((a, b) => {
      // 大号优先排前，同级保持原有顺序
      if (a.roleTag !== b.roleTag) return a.roleTag === 'main' ? -1 : 1;
      return 0;
    });
});
</script>

<template>
  <aside class="account-sidebar" aria-label="账号矩阵列表">
    <!-- 顶部检索与分组过滤区 -->
    <div class="sidebar-controls">
      <div class="search-row">
        <a-input
          v-model:value="searchQuery"
          placeholder="搜索备注、账号、角色名或地图"
          allow-clear
          size="middle"
        >
          <template #prefix>
            <Search :size="14" class="search-icon" />
          </template>
        </a-input>
        <a-tooltip title="刷新账号矩阵状态">
          <a-button :loading="loading" @click="emit('refresh')">
            <RefreshCw :size="14" />
          </a-button>
        </a-tooltip>
      </div>

      <a-segmented
        :value="activeFilter"
        :options="filterOptions"
        block
        size="small"
        @change="handleFilterChange"
      />

      <!-- 全矩阵一键批量控制栏 -->
      <div v-if="accounts.length > 0" class="batch-bar">
        <a-tooltip :title="batchCounts.startable > 0 ? `启动 ${batchCounts.startable} 个已在线账号的自动托管` : '暂无待启动托管的在线账号'">
          <a-button
            size="small"
            type="primary"
            ghost
            class="batch-btn"
            :disabled="batchCounts.startable === 0 || batchBusy"
            :loading="batchBusy"
            @click="emit('batch-action', 'startAutopilot')"
          >
            <Play :size="12" />
            <span>全部启动</span>
          </a-button>
        </a-tooltip>

        <a-tooltip :title="batchCounts.pausable > 0 ? `暂停 ${batchCounts.pausable} 个正在托管的账号` : '当前无正在托管的账号'">
          <a-button
            size="small"
            class="batch-btn"
            :disabled="batchCounts.pausable === 0 || batchBusy"
            @click="emit('batch-action', 'pauseAutopilot')"
          >
            <Pause :size="12" />
            <span>全部暂停</span>
          </a-button>
        </a-tooltip>

        <a-tooltip :title="batchCounts.connectable > 0 ? `错峰连接 ${batchCounts.connectable} 个未连接/让位账号` : '全部有效账号均已连接'">
          <a-button
            size="small"
            class="batch-btn"
            :disabled="batchCounts.connectable === 0 || batchBusy"
            @click="emit('batch-action', 'connect')"
          >
            <Power :size="12" />
            <span>全部连接</span>
          </a-button>
        </a-tooltip>

        <a-popconfirm
          placement="bottomRight"
          title="确认断开当前全部在线账号连接？"
          ok-text="全部断开"
          cancel-text="取消"
          :ok-button-props="{ danger: true }"
          :disabled="batchCounts.disconnectable === 0 || batchBusy"
          @confirm="emit('batch-action', 'disconnect')"
        >
          <a-tooltip title="断开全部在线账号连接">
            <a-button
              size="small"
              class="batch-icon-btn"
              :disabled="batchCounts.disconnectable === 0 || batchBusy"
            >
              <WifiOff :size="12" />
            </a-button>
          </a-tooltip>
        </a-popconfirm>
      </div>

      <!-- 小号资产双归集操作区（归集元宝/金币 + 归集物品） -->
      <div v-if="accounts.length > 0" class="gather-bar">
        <a-tooltip :title="transferYuanbaoTooltip">
          <a-button
            size="small"
            class="yuanbao-gather-btn"
            :class="{
              'yuanbao-gather-btn--ready': canTransferYuanbao && hasCollectableCurrency,
              'yuanbao-gather-btn--gold-only': canTransferYuanbao && onlyGoldCollectable,
            }"
            :disabled="!canTransferYuanbao"
            @click="handleOpenTransferCurrency"
          >
            <span class="gather-btn-left">
              <Coins v-if="onlyGoldCollectable" :size="13" class="gather-coin-icon" />
              <Gem v-else :size="13" class="gather-gem-icon" />
              <span class="gather-btn-title">归集元宝/金币</span>
            </span>
            <span class="gather-btn-right tabular-nums">
              <template v-if="!canTransferYuanbao">
                <span class="gather-muted">需2+号</span>
              </template>
              <template v-else-if="collectableYuanbao.totalGross > 0">
                <span class="gather-amount-pill">
                  {{ formatExactYuanbao(collectableYuanbao.totalGross) }}
                </span>
                <span
                  v-if="collectableGold.totalGross > 0"
                  class="gather-amount-pill gather-amount-pill--gold gather-amount-pill--secondary"
                >
                  {{ formatStatsCoins(collectableGold.totalGross) }}
                </span>
              </template>
              <template v-else-if="collectableGold.totalGross > 0">
                <span class="gather-amount-pill gather-amount-pill--gold">
                  {{ formatStatsCoins(collectableGold.totalGross) }}
                </span>
              </template>
              <template v-else>
                <ArrowRight :size="12" class="gather-arrow" />
              </template>
            </span>
          </a-button>
        </a-tooltip>

        <a-tooltip :title="transferItemsTooltip">
          <a-button
            size="small"
            class="item-gather-btn"
            :disabled="!canTransferItems"
            @click="emit('open-transfer-items')"
          >
            <span class="gather-btn-left">
              <Package :size="13" class="gather-item-icon" />
              <span class="gather-btn-title">归集物品</span>
            </span>
            <span class="gather-btn-right tabular-nums">
              <template v-if="!canTransferItems">
                <span class="gather-muted">需2+号</span>
              </template>
              <template v-else>
                <span class="gather-cost-tag">1铜</span>
                <ArrowRight :size="12" class="gather-arrow gather-arrow--item" />
              </template>
            </span>
          </a-button>
        </a-tooltip>
      </div>

      <div class="roster-meta">
        <span class="roster-meta-label">
          <Users :size="12" />
          <span>矩阵编队</span>
          <span class="roster-meta-count tabular-nums">
            ({{ filteredAccounts.length }}/{{ accounts.length }})
          </span>
        </span>
        <button
          type="button"
          class="density-toggle"
          :class="{ 'density-toggle--active': compactMode }"
          :title="compactMode ? '切换为标准卡片视图（展示资产与单号时薪）' : '切换为紧凑列表视图（一屏展示更多账号）'"
          @click="toggleCompactMode"
        >
          <Rows3 v-if="compactMode" :size="12" />
          <LayoutList v-else :size="12" />
          <span>{{ compactMode ? '紧凑视图' : '标准视图' }}</span>
        </button>
      </div>
    </div>

    <!-- 账号卡片滚动列表 -->
    <div class="sidebar-list" :class="{ 'sidebar-list--compact': compactMode }">
      <template v-if="filteredAccounts.length > 0">
        <AccountCard
          v-for="acc in filteredAccounts"
          :key="acc.id"
          :account="acc"
          :selected="acc.id === selectedAccountId"
          :compact="compactMode"
          :busy="Boolean(busyMap[acc.id])"
          :now-tick="nowTick"
          @select="emit('select', $event)"
          @action="(id, act, payload) => emit('action', id, act, payload)"
          @takeover="(id) => emit('takeover', id)"
          @edit="(target, opts) => emit('edit', target, opts)"
          @delete="(id, keepData) => emit('delete', id, keepData)"
        />
      </template>

      <div v-else-if="accounts.length === 0" class="sidebar-empty">
        <div class="empty-icon-ring">
          <Users :size="20" />
        </div>
        <div class="empty-title">尚未配置游戏账号</div>
        <div class="empty-desc">添加主号（OAuth Session）或供养小号（账密直连）以编排挂机矩阵。</div>
        <a-button type="primary" size="small" @click="emit('open-create')">
          <Plus :size="14" />
          <span>立即新增账号</span>
        </a-button>
      </div>

      <div v-else class="sidebar-empty">
        <div class="empty-icon-ring">
          <Filter :size="18" />
        </div>
        <div class="empty-title">当前筛选无匹配账号</div>
        <a-button
          size="small"
          @click="
            searchQuery = '';
            handleFilterChange('all');
          "
        >
          重置筛选条件
        </a-button>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.account-sidebar {
  width: 392px;
  min-width: 340px;
  max-width: 440px;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: linear-gradient(180deg, #131419 0%, #101116 100%);
  border-right: 1px solid var(--border-subtle);
  flex-shrink: 0;
  overflow: hidden;
}

.sidebar-controls {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px 10px;
  border-bottom: 1px solid var(--border-subtle);
  background: rgba(16, 17, 22, 0.72);
  flex-shrink: 0;
}

.search-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.search-icon {
  color: var(--text-muted);
}

.roster-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-muted);
  padding: 0 2px;
}

.batch-bar {
  display: flex;
  align-items: center;
  gap: 6px;
}

.batch-btn {
  flex: 1;
  min-width: 0;
  padding-inline: 6px !important;
  font-size: 12px;
  white-space: nowrap;
}

.batch-icon-btn {
  flex-shrink: 0;
  padding-inline: 8px !important;
}

.gather-bar {
  display: grid;
  grid-template-columns: minmax(0, 1.48fr) minmax(0, 1fr);
  gap: 6px;
}

.yuanbao-gather-btn,
.item-gather-btn {
  display: flex !important;
  align-items: center;
  justify-content: space-between !important;
  gap: 6px;
  width: 100%;
  min-width: 0;
  height: 30px !important;
  padding: 0 8px !important;
  border-radius: 7px !important;
  background: linear-gradient(135deg, rgba(28, 25, 19, 0.92) 0%, rgba(20, 21, 27, 0.96) 100%) !important;
  border: 1px solid rgba(226, 189, 107, 0.24) !important;
  color: var(--text-primary) !important;
}

.item-gather-btn {
  background: linear-gradient(135deg, rgba(22, 28, 25, 0.92) 0%, rgba(19, 21, 27, 0.96) 100%) !important;
  border-color: rgba(108, 203, 95, 0.24) !important;
}

.yuanbao-gather-btn--ready:not(:disabled) {
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.18) 0%, rgba(30, 27, 20, 0.94) 55%, rgba(21, 22, 28, 0.96) 100%) !important;
  border-color: rgba(242, 211, 138, 0.5) !important;
  box-shadow: inset 0 1px 0 rgba(255, 244, 214, 0.16), 0 4px 14px rgba(0, 0, 0, 0.28);
}

.yuanbao-gather-btn--gold-only:not(:disabled) {
  background: linear-gradient(135deg, rgba(255, 180, 84, 0.19) 0%, rgba(31, 25, 18, 0.94) 55%, rgba(21, 22, 28, 0.96) 100%) !important;
  border-color: rgba(255, 180, 84, 0.54) !important;
  box-shadow: inset 0 1px 0 rgba(255, 232, 194, 0.16), 0 4px 14px rgba(0, 0, 0, 0.28);
}

.yuanbao-gather-btn:not(:disabled):hover {
  border-color: rgba(242, 211, 138, 0.78) !important;
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.26) 0%, rgba(35, 31, 22, 0.95) 60%, rgba(24, 26, 33, 0.98) 100%) !important;
}

.yuanbao-gather-btn--gold-only:not(:disabled):hover {
  border-color: rgba(255, 198, 120, 0.8) !important;
  background: linear-gradient(135deg, rgba(255, 180, 84, 0.28) 0%, rgba(36, 29, 20, 0.95) 60%, rgba(24, 26, 33, 0.98) 100%) !important;
}

.item-gather-btn:not(:disabled):hover {
  border-color: rgba(139, 218, 127, 0.62) !important;
  background: linear-gradient(135deg, rgba(108, 203, 95, 0.2) 0%, rgba(25, 32, 27, 0.95) 60%, rgba(22, 25, 32, 0.98) 100%) !important;
}

.gather-btn-left {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.gather-btn-right {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 3px;
  min-width: 0;
  overflow: hidden;
}

.gather-gem-icon {
  color: var(--gold-bright);
  flex-shrink: 0;
}

.gather-coin-icon {
  color: var(--amber);
  flex-shrink: 0;
}

.gather-item-icon {
  color: #8ee083;
  flex-shrink: 0;
}

.gather-btn-title {
  font-size: 11.5px;
  font-weight: 600;
  color: #fff2ce;
  letter-spacing: 0.01em;
  white-space: nowrap;
}

.gather-amount-pill {
  min-width: 0;
  flex: 0 1 auto;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  color: #161104;
  background: linear-gradient(135deg, #f3d58c 0%, #dfb456 100%);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.gather-amount-pill--gold {
  color: #1a0f02;
  background: linear-gradient(135deg, #ffc978 0%, #e19738 100%);
}

.gather-amount-pill--secondary {
  padding: 1px 5px;
  font-size: 10px;
}

.gather-cost-tag {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  color: #b7ecb0;
  background: rgba(108, 203, 95, 0.16);
  border: 1px solid rgba(108, 203, 95, 0.34);
  white-space: nowrap;
}

.gather-muted {
  font-size: 10.5px;
  color: var(--text-muted);
  white-space: nowrap;
}

.gather-arrow {
  color: var(--gold);
  flex-shrink: 0;
}

.gather-arrow--item {
  color: #8ee083;
}

.roster-meta-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 500;
  letter-spacing: 0.04em;
}

.density-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 5px;
  border: 1px solid var(--border-subtle);
  background: rgba(255, 255, 255, 0.04);
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
  transition: all 0.16s ease;
}

.density-toggle:hover {
  border-color: rgba(226, 189, 107, 0.45);
  color: #fff4d6;
}

.density-toggle--active {
  background: rgba(226, 189, 107, 0.18);
  border-color: rgba(226, 189, 107, 0.5);
  color: #fff4d6;
  font-weight: 600;
}

.sidebar-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 12px 12px 24px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sidebar-list--compact {
  gap: 7px;
  padding: 10px 12px 20px;
}

.sidebar-empty {
  margin: auto 8px;
  padding: 28px 18px;
  border-radius: var(--radius-md);
  border: 1px dashed var(--border-default);
  background: rgba(25, 27, 33, 0.45);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
}

.empty-icon-ring {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  color: var(--gold);
  background: var(--gold-soft);
  border: 1px solid var(--border-gold-soft);
}

.empty-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.empty-desc {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.55;
}

@media (max-width: 1024px) {
  .account-sidebar {
    width: 330px;
    min-width: 300px;
  }

  .gather-cost-tag,
  .gather-amount-pill--secondary {
    display: none;
  }
}
</style>
