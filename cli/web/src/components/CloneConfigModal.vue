<script setup>
/**
 * 大小号策略批量克隆弹窗
 * 支持选择源账号、目标账号（含一键全选所有小号，自动排除源账号自身），
 * 以及「整份策略全量同步 (all)」或按 20 个模块精细勾选同步。
 */
import { computed, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import {
  CheckSquare,
  Copy,
  Crown,
  Layers,
  Sliders,
  Sparkles,
  Users,
} from 'lucide-vue-next';
import { CLONE_SECTION_GROUPS, CLONE_SECTIONS } from '../constants/matrix.js';
import { formatSectName } from '../utils/format.js';

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  accounts: {
    type: Array,
    default: () => [],
  },
  initialSourceId: {
    type: String,
    default: null,
  },
  submitting: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits(['update:open', 'submit']);

const sourceAccountId = ref(null);
const targetAccountIds = ref([]);
const scopeMode = ref('all'); // 'all' | 'custom'
const selectedSections = ref(
  CLONE_SECTIONS.filter((item) => item.altPreset).map((item) => item.key),
);

const sourceAccount = computed(() => {
  return props.accounts.find((item) => item.id === sourceAccountId.value) || null;
});

/** 可选目标账号列表（自动排除源账号自身） */
const availableTargets = computed(() => {
  return props.accounts.filter((item) => item.id !== sourceAccountId.value);
});

const altTargets = computed(() => {
  return availableTargets.value.filter((item) => item.roleTag === 'alt');
});

const groupedSections = computed(() => {
  return CLONE_SECTION_GROUPS.map((group) => ({
    ...group,
    items: CLONE_SECTIONS.filter((sec) => sec.group === group.key),
  }));
});

/**
 * 格式化账号选项展示文案（备注名 + 角色名与等级）。
 * @param {object} acc 账号摘要
 * @returns {string}
 */
function formatAccountOptionLabel(acc) {
  const tag = acc.roleTag === 'main' ? '[大号]' : '[小号]';
  const roleDesc = acc.role
    ? `${acc.role.nickname} · ${formatSectName(acc.role.sect)} Lv.${acc.role.level}`
    : acc.username || '未登录';
  return `${tag} ${acc.label}（${roleDesc}）`;
}

watch(
  () => props.open,
  (visible) => {
    if (!visible) return;
    const defaultSrc =
      props.initialSourceId && props.accounts.some((a) => a.id === props.initialSourceId)
        ? props.initialSourceId
        : props.accounts[0]?.id || null;
    sourceAccountId.value = defaultSrc;
    // 默认预选除源账号外的全部小号
    targetAccountIds.value = props.accounts
      .filter((item) => item.id !== defaultSrc && item.roleTag === 'alt')
      .map((item) => item.id);
    scopeMode.value = 'all';
  },
);

// 切换源账号时自动从目标列表中剔除源账号自身
watch(sourceAccountId, (nextSource) => {
  targetAccountIds.value = targetAccountIds.value.filter((id) => id !== nextSource);
});

function selectAllAlts() {
  targetAccountIds.value = altTargets.value.map((item) => item.id);
}

function selectAllTargets() {
  targetAccountIds.value = availableTargets.value.map((item) => item.id);
}

function clearTargets() {
  targetAccountIds.value = [];
}

function toggleTarget(accountId) {
  if (targetAccountIds.value.includes(accountId)) {
    targetAccountIds.value = targetAccountIds.value.filter((id) => id !== accountId);
  } else {
    targetAccountIds.value = [...targetAccountIds.value, accountId];
  }
}

function toggleSection(key) {
  if (selectedSections.value.includes(key)) {
    selectedSections.value = selectedSections.value.filter((item) => item !== key);
  } else {
    selectedSections.value = [...selectedSections.value, key];
  }
}

function applyAltPresetSections() {
  selectedSections.value = CLONE_SECTIONS.filter((item) => item.altPreset).map((item) => item.key);
}

function selectAllSections() {
  selectedSections.value = CLONE_SECTIONS.map((item) => item.key);
}

function clearSections() {
  selectedSections.value = [];
}

async function handleOk() {
  if (!sourceAccountId.value) {
    message.warning('请选择源账号');
    return;
  }
  const cleanTargets = targetAccountIds.value.filter((id) => id !== sourceAccountId.value);
  if (cleanTargets.length === 0) {
    message.warning('请至少选择一个目标账号');
    return;
  }
  const sections = scopeMode.value === 'all' ? ['all'] : [...selectedSections.value];
  if (sections.length === 0) {
    message.warning('请至少勾选一个要克隆的策略模块');
    return;
  }

  emit('submit', {
    sourceAccountId: sourceAccountId.value,
    targetAccountIds: cleanTargets,
    sections,
  });
}
</script>

<template>
  <a-modal
    :open="open"
    title="大小号策略批量克隆"
    :width="720"
    :confirm-loading="submitting"
    ok-text="立即同步策略"
    cancel-text="取消"
    destroy-on-close
    @ok="handleOk"
    @cancel="emit('update:open', false)"
  >
    <div class="clone-layout">
      <!-- 步骤 1：选择源账号 -->
      <section class="clone-step">
        <div class="step-head">
          <span class="step-index">01</span>
          <strong class="step-title">选择策略源账号</strong>
          <span class="step-desc">读取该账号当前已保存的策略配置作为模板</span>
        </div>

        <a-select
          v-model:value="sourceAccountId"
          placeholder="选择源账号"
          style="width: 100%"
          size="large"
        >
          <a-select-option
            v-for="acc in accounts"
            :key="acc.id"
            :value="acc.id"
          >
            {{ formatAccountOptionLabel(acc) }}
          </a-select-option>
        </a-select>
      </section>

      <!-- 步骤 2：选择目标账号 -->
      <section class="clone-step">
        <div class="step-head">
          <span class="step-index">02</span>
          <strong class="step-title">选择目标账号（已自动排除源账号）</strong>
          <div class="step-actions">
            <a-button
              size="small"
              type="primary"
              ghost
              :disabled="altTargets.length === 0"
              @click="selectAllAlts"
            >
              <Users :size="12" />
              <span>一键全选所有小号 ({{ altTargets.length }})</span>
            </a-button>
            <a-button size="small" :disabled="availableTargets.length === 0" @click="selectAllTargets">
              全选其他
            </a-button>
            <a-button size="small" :disabled="targetAccountIds.length === 0" @click="clearTargets">
              清空
            </a-button>
          </div>
        </div>

        <div v-if="availableTargets.length > 0" class="target-grid">
          <div
            v-for="acc in availableTargets"
            :key="acc.id"
            class="target-item"
            :class="{ 'target-item--checked': targetAccountIds.includes(acc.id) }"
            role="checkbox"
            :aria-checked="targetAccountIds.includes(acc.id)"
            tabindex="0"
            @click="toggleTarget(acc.id)"
            @keydown.space.prevent="toggleTarget(acc.id)"
          >
            <a-checkbox :checked="targetAccountIds.includes(acc.id)" @click.stop="toggleTarget(acc.id)" />
            <div class="target-copy">
              <div class="target-top">
                <span
                  class="mini-role-tag"
                  :class="acc.roleTag === 'main' ? 'mini-role-tag--main' : 'mini-role-tag--alt'"
                >
                  <Crown v-if="acc.roleTag === 'main'" :size="10" />
                  <Users v-else :size="10" />
                  <span>{{ acc.roleTag === 'main' ? 'MAIN' : 'ALT' }}</span>
                </span>
                <strong class="target-label">{{ acc.label }}</strong>
              </div>
              <span class="target-sub">
                {{ acc.role ? `${acc.role.nickname} · Lv.${acc.role.level}` : acc.username }}
              </span>
            </div>
          </div>
        </div>
        <div v-else class="clone-empty-tip">暂无其他可选目标账号</div>
      </section>

      <!-- 步骤 3：选择克隆范围 -->
      <section class="clone-step">
        <div class="step-head">
          <span class="step-index">03</span>
          <strong class="step-title">克隆范围</strong>
          <div v-if="scopeMode === 'custom'" class="step-actions">
            <a-button size="small" type="primary" ghost @click="applyAltPresetSections">
              <Sparkles :size="12" />
              <span>小号供养常用</span>
            </a-button>
            <a-button size="small" @click="selectAllSections">全选模块</a-button>
            <a-button size="small" @click="clearSections">清空</a-button>
          </div>
        </div>

        <a-radio-group v-model:value="scopeMode" button-style="solid" class="scope-radio-group">
          <a-radio-button value="all">
            <span class="radio-inline">
              <Layers :size="13" />
              <span>整份策略全量同步 (all)</span>
            </span>
          </a-radio-button>
          <a-radio-button value="custom">
            <span class="radio-inline">
              <Sliders :size="13" />
              <span>按模块精细勾选（已选 {{ selectedSections.length }} / {{ CLONE_SECTIONS.length }}）</span>
            </span>
          </a-radio-button>
        </a-radio-group>

        <div v-if="scopeMode === 'all'" class="all-scope-notice">
          <Copy :size="14" class="notice-gold" />
          <span>
            将源账号的完整策略配置深拷贝覆盖到所选目标账号，并自动保留各目标账号原有的配置保存模式（roleConfig）。
          </span>
        </div>

        <div v-else class="modules-scroll">
          <div v-for="group in groupedSections" :key="group.key" class="module-group">
            <div class="module-group-title">{{ group.title }}</div>
            <div class="module-grid">
              <div
                v-for="sec in group.items"
                :key="sec.key"
                class="module-pill"
                :class="{ 'module-pill--checked': selectedSections.includes(sec.key) }"
                role="checkbox"
                :aria-checked="selectedSections.includes(sec.key)"
                tabindex="0"
                @click="toggleSection(sec.key)"
                @keydown.space.prevent="toggleSection(sec.key)"
              >
                <a-checkbox
                  :checked="selectedSections.includes(sec.key)"
                  @click.stop="toggleSection(sec.key)"
                />
                <div class="module-copy">
                  <span class="module-name">{{ sec.label }}</span>
                  <span class="module-desc">{{ sec.desc }}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 底部执行摘要条 -->
      <div class="clone-summary-bar">
        <CheckSquare :size="14" class="notice-gold" />
        <span>
          即将把「<strong>{{ sourceAccount?.label || '未选择' }}</strong>」的
          <strong>{{ scopeMode === 'all' ? '整份全量策略' : `${selectedSections.length} 个策略模块` }}</strong>
          覆盖同步至 <strong>{{ targetAccountIds.length }}</strong> 个目标账号。
        </span>
      </div>
    </div>
  </a-modal>
</template>

<style scoped>
.clone-layout {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.clone-step {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.step-head {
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

.step-title {
  font-size: 13px;
  color: var(--text-primary);
}

.step-desc {
  font-size: 11.5px;
  color: var(--text-muted);
}

.step-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
}

.target-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  max-height: 176px;
  overflow-y: auto;
  padding: 2px;
}

.target-item {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 11px;
  border-radius: 8px;
  background: rgba(12, 13, 17, 0.56);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
  transition: border-color 0.16s ease, background-color 0.16s ease;
}

.target-item:hover {
  border-color: var(--border-default);
}

.target-item--checked {
  background: rgba(226, 189, 107, 0.09);
  border-color: var(--border-gold);
}

.target-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 2px;
}

.target-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.mini-role-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 9.5px;
  font-weight: 700;
  flex-shrink: 0;
}

.mini-role-tag--main {
  color: #1f1703;
  background: var(--gold);
}

.mini-role-tag--alt {
  color: #b5d8c8;
  background: rgba(108, 203, 95, 0.14);
}

.target-label {
  font-size: 12.5px;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.target-sub {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.clone-empty-tip {
  padding: 14px;
  text-align: center;
  border-radius: 8px;
  border: 1px dashed var(--border-subtle);
  color: var(--text-muted);
  font-size: 12px;
}

.scope-radio-group {
  display: flex;
  width: 100%;
}

.scope-radio-group :deep(.ant-radio-button-wrapper) {
  flex: 1;
  min-width: 0;
  padding-inline: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  overflow: hidden;
}

.scope-radio-group :deep(.ant-radio-button-wrapper > span:last-child) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
}

.radio-inline {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  white-space: nowrap;
  line-height: 1;
}

.all-scope-notice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 11px 13px;
  border-radius: 8px;
  background: rgba(226, 189, 107, 0.08);
  border: 1px solid var(--border-gold-soft);
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.55;
}

.notice-gold {
  color: var(--gold);
  flex-shrink: 0;
  margin-top: 2px;
}

.modules-scroll {
  max-height: 256px;
  overflow-y: auto;
  padding-right: 4px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.module-group {
  flex-shrink: 0;
}

.module-group-title {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--text-muted);
  margin-bottom: 6px;
}

.module-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px;
}

.module-pill {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 7px;
  background: rgba(12, 13, 17, 0.56);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
  transition: border-color 0.16s ease, background-color 0.16s ease;
}

.module-pill:hover {
  border-color: var(--border-default);
}

.module-pill--checked {
  background: rgba(226, 189, 107, 0.09);
  border-color: var(--border-gold);
}

.module-copy {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.module-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.module-desc {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.clone-summary-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(12, 13, 17, 0.72);
  border: 1px solid var(--border-subtle);
  font-size: 12px;
  color: var(--text-secondary);
}

.clone-summary-bar strong {
  color: var(--gold-bright);
}
</style>
