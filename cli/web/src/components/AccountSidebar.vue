<script setup>
/**
 * 左侧多账号矩阵列表栏
 * 提供搜索过滤、大号/小号/让位与异常分组筛选，以及可滚动的账号状态卡片列表。
 */
import { computed, ref, watch } from 'vue';
import {
  Filter,
  Plus,
  RefreshCw,
  Search,
  Users,
} from 'lucide-vue-next';
import AccountCard from './AccountCard.vue';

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
  'edit',
  'delete',
  'refresh',
  'open-create',
  'update:externalFilter',
]);

const searchQuery = ref('');
const activeFilter = ref(props.externalFilter || 'all');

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

      <div class="roster-meta">
        <span class="roster-meta-label">
          <Users :size="12" />
          <span>矩阵编队</span>
        </span>
        <span class="roster-meta-count tabular-nums">
          显示 {{ filteredAccounts.length }} / {{ accounts.length }}
        </span>
      </div>
    </div>

    <!-- 账号卡片滚动列表 -->
    <div class="sidebar-list">
      <template v-if="filteredAccounts.length > 0">
        <AccountCard
          v-for="acc in filteredAccounts"
          :key="acc.id"
          :account="acc"
          :selected="acc.id === selectedAccountId"
          :busy="Boolean(busyMap[acc.id])"
          :now-tick="nowTick"
          @select="emit('select', $event)"
          @action="(id, act, payload) => emit('action', id, act, payload)"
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

.roster-meta-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 500;
  letter-spacing: 0.04em;
}

.sidebar-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 12px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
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
}
</style>
