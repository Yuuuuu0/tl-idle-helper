<script setup>
/**
 * 物品回收模板弹窗。
 * 管理洛阳「顾惜物」回收模板：以卡片勾选生效账号，以分类菜单（常用材料 / 棉布秘银 / 宝石矩阵）点选回收物品，
 * 按物品设置保留数量/每日上限/绑定范围，万灵石可一键全等级回收，并支持预览收益、立即执行与查看执行记录。
 */
import { computed, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import {
  CalendarClock,
  CheckCircle2,
  Clock3,
  Eye,
  Gem,
  History,
  Loader2,
  Play,
  Plus,
  Recycle,
  Save,
  Search,
  Shield,
  Trash2,
  Users,
  XCircle,
} from 'lucide-vue-next';
import {
  clearRecycleHistory,
  deleteRecycleTemplate,
  fetchRecycleView,
  runRecycleTemplate,
  saveRecycleTemplate,
} from '../services/api.js';

const props = defineProps({
  open: { type: Boolean, default: false },
  accounts: { type: Array, default: () => [] },
  lastRecord: { type: Object, default: null },
  focusAccountId: { type: String, default: '' },
});

const emit = defineEmits(['update:open']);

const BIND_OPTIONS = [
  { label: '全部', value: 'all' },
  { label: '仅绑定', value: 'bound' },
  { label: '仅未绑定', value: 'unbound' },
];
const TIME_PRESETS = ['00:30', '06:00', '12:00', '18:00', '23:30'];
const STATUS_META = {
  done: { label: '已回收', color: 'success' },
  preview: { label: '预览', color: 'processing' },
  nothing: { label: '无可收', color: 'default' },
  skipped: { label: '跳过', color: 'warning' },
  pending: { label: '待确认', color: 'warning' },
  failed: { label: '失败', color: 'error' },
};

const loading = ref(false);
const saving = ref(false);
const running = ref('');
const activeTab = ref('templates');
const view = ref({ templates: [], pool: [], history: [], runningAccountIds: [] });
const selectedId = ref(null);
const draft = ref(null);
const dirty = ref(false);
const showFabric = ref(false);
const showGems = ref(false);
const menuSection = ref('material');
const materialKeyword = ref('');
const GEM_LEVELS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const runResults = ref([]);

/** 新建空白模板草稿 */
function createBlankDraft() {
  return {
    id: '',
    name: '新回收模板',
    enabled: true,
    accountIds: [],
    times: ['23:30'],
    items: [],
    allLingshi: true,
    equip: { enabled: false, minStars: 1, maxStars: 5, bind: 'all' },
  };
}

/** 拉取回收视图并保持当前选中模板 */
async function loadView() {
  loading.value = true;
  try {
    view.value = await fetchRecycleView();
    if (!draft.value || (!dirty.value && draft.value.id)) {
      const target =
        view.value.templates.find((t) => t.id === selectedId.value) ||
        view.value.templates.find((t) => t.accountIds.includes(props.focusAccountId)) ||
        view.value.templates[0];
      selectTemplate(target || null);
    }
  } catch (err) {
    message.error(`加载回收模板失败：${err.message}`);
  } finally {
    loading.value = false;
  }
}

/** 选中模板并复制为编辑草稿 */
function selectTemplate(template) {
  selectedId.value = template?.id || null;
  draft.value = template ? JSON.parse(JSON.stringify(template)) : null;
  dirty.value = false;
  runResults.value = [];
}

function startCreate() {
  selectedId.value = null;
  draft.value = createBlankDraft();
  dirty.value = true;
  runResults.value = [];
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      activeTab.value = 'templates';
      selectedId.value = null;
      draft.value = null;
      void loadView();
    }
  },
  { immediate: true },
);

watch(
  draft,
  (next, prev) => {
    // 仅原地编辑（同一对象引用）视为修改；切换模板替换对象时不算
    if (prev && next === prev) dirty.value = true;
  },
  { deep: true },
);

watch(
  () => props.lastRecord,
  (record) => {
    if (!record || !props.open) return;
    if (!record.dryRun) {
      view.value = { ...view.value, history: [record, ...view.value.history].slice(0, 100) };
    }
  },
);

const accountMap = computed(() => new Map(props.accounts.map((a) => [a.id, a])));
const poolMap = computed(() => new Map(view.value.pool.map((p) => [p.group, p])));

/** 账号 -> 其所属的其他模板名称（用于一账号一模板的互斥提示） */
const ownerByAccount = computed(() => {
  const map = new Map();
  for (const tpl of view.value.templates) {
    if (tpl.id === draft.value?.id) continue;
    for (const id of tpl.accountIds) map.set(id, tpl.name);
  }
  return map;
});

/** 生效账号卡片：按大号/小号分组，已属于其他模板的账号不可选 */
const accountGroups = computed(() => {
  const groups = [
    { key: 'main', label: '大号', items: [] },
    { key: 'alt', label: '小号', items: [] },
  ];
  for (const acc of props.accounts) {
    const target = acc.roleTag === 'main' ? groups[0] : groups[1];
    target.items.push({ ...acc, owner: ownerByAccount.value.get(acc.id) || '' });
  }
  return groups.filter((g) => g.items.length > 0);
});

function toggleAccount(acc) {
  if (acc.owner) return;
  const ids = draft.value.accountIds;
  draft.value.accountIds = ids.includes(acc.id) ? ids.filter((id) => id !== acc.id) : [...ids, acc.id];
}

/** 勾选或清空某一分组内全部可选账号 */
function toggleAccountGroup(group) {
  const free = group.items.filter((a) => !a.owner).map((a) => a.id);
  const allOn = free.every((id) => draft.value.accountIds.includes(id));
  draft.value.accountIds = allOn
    ? draft.value.accountIds.filter((id) => !free.includes(id))
    : [...new Set([...draft.value.accountIds, ...free])];
}

const selectedGroups = computed(() => new Set((draft.value?.items || []).map((it) => it.group)));

const sectionOptions = computed(() => {
  const withCount = (label, key) => {
    const n = selectedCountBySection.value[key];
    return n ? `${label} · ${n}` : label;
  };
  return [
    { label: withCount('常用材料', 'material'), value: 'material' },
    ...(showFabric.value ? [{ label: withCount('棉布秘银', 'fabric'), value: 'fabric' }] : []),
    ...(showGems.value ? [{ label: withCount('宝石', 'gem'), value: 'gem' }] : []),
  ];
});

watch(showFabric, (on) => {
  menuSection.value = on ? 'fabric' : menuSection.value === 'fabric' ? 'material' : menuSection.value;
});
watch(showGems, (on) => {
  menuSection.value = on ? 'gem' : menuSection.value === 'gem' ? 'material' : menuSection.value;
});

const materialItems = computed(() => {
  const keyword = materialKeyword.value.trim();
  return view.value.pool.filter((p) => p.kind === 'material' && (!keyword || p.name.includes(keyword)));
});

const fabricRows = computed(() => [
  { label: '棉布', items: view.value.pool.filter((p) => p.kind === 'cotton') },
  { label: '秘银', items: view.value.pool.filter((p) => p.kind === 'mithril') },
]);

/** 宝石矩阵：行为宝石系列，列为 1-9 级 */
const gemMatrix = computed(() => {
  const rows = new Map();
  for (const item of view.value.pool) {
    if (item.kind !== 'gem') continue;
    if (!rows.has(item.family)) rows.set(item.family, { family: item.family, cells: {} });
    rows.get(item.family).cells[item.level] = item;
  }
  return [...rows.values()];
});

const selectedCountBySection = computed(() => {
  const count = { material: 0, fabric: 0, gem: 0 };
  for (const group of selectedGroups.value) {
    const kind = poolMap.value.get(group)?.kind;
    if (kind === 'gem') count.gem += 1;
    else if (kind === 'cotton' || kind === 'mithril') count.fabric += 1;
    else count.material += 1;
  }
  return count;
});

/** 构造一条物品规则 */
function buildRule(group) {
  const item = poolMap.value.get(group);
  return {
    group,
    name: item?.name || group,
    category: item?.category || '',
    keep: 0,
    limit: 1000,
    bind: 'all',
  };
}

/** 点选/取消单个物品 */
function toggleItem(group) {
  if (selectedGroups.value.has(group)) {
    removeRule(group);
  } else {
    draft.value.items.push(buildRule(group));
  }
}

/** 批量切换一组物品：全部已选则全部取消，否则补齐未选 */
function toggleMany(items) {
  const groups = items.filter(Boolean).map((it) => it.group);
  if (groups.length === 0) return;
  if (groups.every((g) => selectedGroups.value.has(g))) {
    draft.value.items = draft.value.items.filter((it) => !groups.includes(it.group));
  } else {
    draft.value.items.push(...groups.filter((g) => !selectedGroups.value.has(g)).map(buildRule));
  }
}

function isAllSelected(items) {
  const list = items.filter(Boolean);
  return list.length > 0 && list.every((it) => selectedGroups.value.has(it.group));
}

function gemColumn(level) {
  return gemMatrix.value.map((row) => row.cells[level]);
}

function clearItems() {
  draft.value.items = [];
}

function priceText(item) {
  return item?.confirmed && item.unit ? `${item.unit / 10}` : '';
}

function removeRule(group) {
  draft.value.items = draft.value.items.filter((it) => it.group !== group);
}

function unitText(group) {
  const item = poolMap.value.get(group);
  return item?.confirmed && item.unit ? `${item.unit / 10} ${item.reward || '赠送元宝'}` : '待首次回收确认';
}

const itemColumns = [
  { title: '物品', key: 'name' },
  { title: '基础单价', key: 'unit', width: 150 },
  { title: '背包保留', key: 'keep', width: 120 },
  { title: '每日上限', key: 'limit', width: 120 },
  { title: '绑定范围', key: 'bind', width: 120 },
  { title: '', key: 'action', width: 52 },
];

const historyColumns = [
  { title: '时间', key: 'at', width: 120 },
  { title: '模板', dataIndex: 'templateName', key: 'templateName', width: 130 },
  { title: '账号', dataIndex: 'label', key: 'label', width: 130 },
  { title: '来源', key: 'trigger', width: 70 },
  { title: '状态', key: 'status', width: 86 },
  { title: '结果', key: 'message' },
];

function formatTime(ts) {
  const d = new Date(Number(ts) || 0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function accountLabel(id) {
  return accountMap.value.get(id)?.label || id;
}

function isOnline(id) {
  return accountMap.value.get(id)?.connectionState === 'online';
}

/** 保存草稿；成功后返回最新模板 */
async function handleSave({ silent = false } = {}) {
  if (!draft.value) return null;
  saving.value = true;
  try {
    const res = await saveRecycleTemplate(draft.value);
    view.value = { ...view.value, templates: res.templates };
    selectTemplate(res.template);
    if (!silent) message.success('回收模板已保存');
    return res.template;
  } catch (err) {
    message.error(`保存失败：${err.message}`);
    return null;
  } finally {
    saving.value = false;
  }
}

async function handleDelete() {
  if (!draft.value?.id) {
    selectTemplate(view.value.templates[0] || null);
    return;
  }
  try {
    const res = await deleteRecycleTemplate(draft.value.id);
    view.value = { ...view.value, templates: res.templates };
    selectTemplate(res.templates[0] || null);
    message.success('模板已删除');
  } catch (err) {
    message.error(`删除失败：${err.message}`);
  }
}

/** 预览或立即执行当前模板（未保存的修改会先保存） */
async function handleRun(dryRun) {
  const template = dirty.value ? await handleSave({ silent: true }) : draft.value;
  if (!template?.id) return;
  if (template.accountIds.length === 0) {
    message.warning('请先选择生效账号');
    return;
  }
  running.value = dryRun ? 'preview' : 'run';
  runResults.value = [];
  try {
    const res = await runRecycleTemplate({ templateId: template.id, dryRun });
    runResults.value = res.results || [];
    view.value = res.view || view.value;
    message.success(dryRun ? '收益预览完成' : '回收执行完成');
  } catch (err) {
    message.error(`${dryRun ? '预览' : '执行'}失败：${err.message}`);
  } finally {
    running.value = '';
  }
}

async function handleClearHistory() {
  try {
    await clearRecycleHistory();
    view.value = { ...view.value, history: [] };
  } catch (err) {
    message.error(`清空失败：${err.message}`);
  }
}

function receiptText(receipt) {
  if (!receipt) return '';
  return [
    receipt.gift && `${receipt.gift} 赠送元宝`,
    receipt.cotton && `${receipt.cotton} 棉布碎片`,
    receipt.mithril && `${receipt.mithril} 秘银碎片`,
  ]
    .filter(Boolean)
    .join(' · ');
}

const runTotals = computed(() =>
  runResults.value.reduce(
    (acc, r) => ({
      gift: acc.gift + (r.receipt?.gift || 0),
      cotton: acc.cotton + (r.receipt?.cotton || 0),
      mithril: acc.mithril + (r.receipt?.mithril || 0),
    }),
    { gift: 0, cotton: 0, mithril: 0 },
  ),
);

function handleClose() {
  if (running.value) return;
  emit('update:open', false);
}
</script>

<template>
  <a-modal
    :open="open"
    :width="1120"
    :footer="null"
    :closable="!running"
    :mask-closable="!running"
    destroy-on-close
    @cancel="handleClose"
  >
    <template #title>
      <div class="rc-title">
        <span class="rc-seal"><Recycle :size="15" /></span>
        <span class="rc-title-text">顾惜物 · 物品回收模板</span>
        <span class="rc-title-sub">洛阳 NPC · 每日 0 点重置</span>
      </div>
    </template>

    <div class="rc-rules">
      <span><b>100</b> 个内全价</span>
      <i />
      <span>此后每 100 个 <b>-10%</b></span>
      <i />
      <span>同种每日上限 <b>1000</b></span>
      <i />
      <span>执行时自动停战前往洛阳，完成后返回原地图并恢复托管</span>
    </div>

    <a-tabs v-model:activeKey="activeTab" class="rc-tabs">
      <a-tab-pane key="templates">
        <template #tab><span class="rc-tab"><Recycle :size="13" />回收模板</span></template>

        <div class="rc-shell">
          <!-- 左侧模板列表 -->
          <aside class="rc-rail">
            <a-button block class="rc-new" @click="startCreate">
              <Plus :size="14" /><span>新建模板</span>
            </a-button>
            <div v-if="loading && view.templates.length === 0" class="rc-rail-empty">
              <Loader2 :size="16" class="spin" />
            </div>
            <div v-else-if="view.templates.length === 0 && !draft" class="rc-rail-empty">暂无模板</div>
            <button
              v-for="(tpl, idx) in view.templates"
              :key="tpl.id"
              type="button"
              class="rc-card"
              :class="{ active: tpl.id === selectedId, off: !tpl.enabled }"
              @click="selectTemplate(tpl)"
            >
              <span class="rc-card-index tabular-nums">{{ String(idx + 1).padStart(2, '0') }}</span>
              <span class="rc-card-name">{{ tpl.name }}</span>
              <span class="rc-card-meta">
                <span><Users :size="11" />{{ tpl.accountIds.length }}</span>
                <span><Clock3 :size="11" />{{ tpl.times.join(' / ') }}</span>
              </span>
              <span class="rc-card-meta">
                <span>{{ tpl.items.length }} 种物品</span>
                <span v-if="tpl.equip.enabled">装备 {{ tpl.equip.minStars }}-{{ tpl.equip.maxStars }} 星</span>
              </span>
            </button>
          </aside>

          <!-- 右侧编辑区 -->
          <section v-if="draft" class="rc-editor">
            <div class="rc-row rc-head">
              <a-input v-model:value="draft.name" :maxlength="40" class="rc-name" placeholder="模板名称" />
              <div class="rc-switch">
                <a-switch v-model:checked="draft.enabled" size="small" />
                <span>{{ draft.enabled ? '定时启用' : '定时停用' }}</span>
              </div>
              <a-tag v-if="dirty" color="gold" class="rc-dirty">未保存</a-tag>
            </div>

            <div class="rc-grid rc-grid--stack">
              <div class="rc-field">
                <label><Users :size="12" />生效账号</label>
                <div class="rc-accounts">
                  <div v-for="group in accountGroups" :key="group.key" class="rc-acc-group">
                    <button type="button" class="rc-acc-group-label" @click="toggleAccountGroup(group)">
                      {{ group.label }}
                    </button>
                    <div class="rc-acc-list">
                      <a-tooltip
                        v-for="acc in group.items"
                        :key="acc.id"
                        :title="acc.owner ? `已属于模板「${acc.owner}」` : acc.role?.nickname || acc.username"
                      >
                        <a-checkable-tag
                          :checked="draft.accountIds.includes(acc.id)"
                          class="rc-acc"
                          :class="{ owned: acc.owner, live: acc.connectionState === 'online' }"
                          @change="toggleAccount(acc)"
                        >
                          <i />{{ acc.label }}
                        </a-checkable-tag>
                      </a-tooltip>
                    </div>
                  </div>
                  <span v-if="accountGroups.length === 0" class="rc-block-hint">暂无账号</span>
                </div>
              </div>
              <div class="rc-field">
                <label><CalendarClock :size="12" />每日执行时间（北京时间）</label>
                <a-select
                  v-model:value="draft.times"
                  mode="tags"
                  :options="TIME_PRESETS.map((t) => ({ value: t, label: t }))"
                  placeholder="输入 HH:mm 回车添加"
                />
              </div>
            </div>

            <div class="rc-block">
              <div class="rc-block-head">
                <span class="rc-block-title">回收物品</span>
                <span class="rc-block-hint">绑定与未绑定合计计算额度；「背包保留」为保留在背包的总数</span>
              </div>
              <div class="rc-menu">
                <div class="rc-menu-bar">
                  <a-segmented v-model:value="menuSection" :options="sectionOptions" size="small" />
                  <span class="rc-spacer" />
                  <label class="rc-toggle"><a-switch v-model:checked="showFabric" size="small" />显示棉布秘银</label>
                  <label class="rc-toggle"><a-switch v-model:checked="showGems" size="small" />显示宝石</label>
                  <span class="rc-divider" />
                  <label class="rc-toggle rc-toggle--gold">
                    <a-switch v-model:checked="draft.allLingshi" size="small" />万灵石全部回收
                  </label>
                </div>

                <!-- 常用材料 -->
                <div v-if="menuSection === 'material'" class="rc-menu-body">
                  <a-input v-model:value="materialKeyword" size="small" allow-clear placeholder="筛选材料名称" class="rc-filter">
                    <template #prefix><Search :size="12" /></template>
                  </a-input>
                  <div class="rc-chip-grid">
                    <a-checkable-tag
                      v-for="item in materialItems"
                      :key="item.group"
                      :checked="selectedGroups.has(item.group)"
                      class="rc-pick"
                      :class="{ unconfirmed: !item.confirmed }"
                      @change="toggleItem(item.group)"
                    >
                      <span class="rc-pick-name">{{ item.name }}</span>
                      <span class="rc-pick-price tabular-nums">{{ priceText(item) || '未确认' }}</span>
                    </a-checkable-tag>
                  </div>
                </div>

                <!-- 棉布秘银 -->
                <div v-else-if="menuSection === 'fabric'" class="rc-menu-body">
                  <div v-for="row in fabricRows" :key="row.label" class="rc-fabric-row">
                    <button type="button" class="rc-row-label" @click="toggleMany(row.items)">
                      <span :class="{ on: isAllSelected(row.items) }">{{ row.label }}</span>
                    </button>
                    <div class="rc-chip-grid">
                      <a-checkable-tag
                        v-for="item in row.items"
                        :key="item.group"
                        :checked="selectedGroups.has(item.group)"
                        class="rc-pick rc-pick--compact"
                        :class="{ unconfirmed: !item.confirmed }"
                        @change="toggleItem(item.group)"
                      >
                        <span class="rc-pick-name">{{ item.name.replace(row.label, '') || row.label }}</span>
                        <span class="rc-pick-price tabular-nums">{{ priceText(item) }}</span>
                      </a-checkable-tag>
                    </div>
                  </div>
                </div>

                <!-- 宝石矩阵 -->
                <div v-else class="rc-menu-body">
                  <div class="rc-gem-scroll">
                    <table class="rc-gem-matrix">
                      <thead>
                        <tr>
                          <th class="rc-gem-corner"><Gem :size="12" /></th>
                          <th v-for="lv in GEM_LEVELS" :key="lv">
                            <button
                              type="button"
                              class="rc-col-btn tabular-nums"
                              :class="{ on: isAllSelected(gemColumn(lv)) }"
                              @click="toggleMany(gemColumn(lv))"
                            >
                              {{ lv }}级
                            </button>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="row in gemMatrix" :key="row.family">
                          <th>
                            <button
                              type="button"
                              class="rc-row-btn"
                              :class="{ on: isAllSelected(Object.values(row.cells)) }"
                              @click="toggleMany(Object.values(row.cells))"
                            >
                              {{ row.family }}
                            </button>
                          </th>
                          <td v-for="lv in GEM_LEVELS" :key="lv">
                            <button
                              v-if="row.cells[lv]"
                              type="button"
                              class="rc-cell tabular-nums"
                              :class="{ on: selectedGroups.has(row.cells[lv].group) }"
                              :title="`${row.cells[lv].name}${priceText(row.cells[lv]) ? ` · 单价 ${priceText(row.cells[lv])}` : ''}`"
                              @click="toggleItem(row.cells[lv].group)"
                            >
                              {{ priceText(row.cells[lv]) || '·' }}
                            </button>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <span class="rc-block-hint">点击级别列头或系列名可整列/整行选择；格内数字为基础单价</span>
                </div>
              </div>

              <div class="rc-selected-head">
                <span class="rc-block-title">已选物品 {{ draft.items.length }}</span>
                <span v-if="draft.allLingshi" class="rc-block-hint">+ 万灵石全部等级</span>
                <span class="rc-spacer" />
                <a-button size="small" type="text" :disabled="draft.items.length === 0" @click="clearItems">清空</a-button>
              </div>
              <a-table
                :columns="itemColumns"
                :data-source="draft.items"
                row-key="group"
                size="small"
                :pagination="draft.items.length > 8 ? { pageSize: 8, size: 'small' } : false"
                class="rc-table"
              >
                <template #emptyText>
                  <div class="rc-empty">尚未添加物品</div>
                </template>
                <template #bodyCell="{ column, record }">
                  <template v-if="column.key === 'name'">
                    <span class="rc-item-name">{{ poolMap.get(record.group)?.name || record.name }}</span>
                    <a-tag class="rc-cat" :bordered="false">{{ record.category || '物品' }}</a-tag>
                  </template>
                  <template v-else-if="column.key === 'unit'">
                    <span class="rc-unit tabular-nums">{{ unitText(record.group) }}</span>
                  </template>
                  <template v-else-if="column.key === 'keep'">
                    <a-input-number v-model:value="record.keep" :min="0" :precision="0" size="small" class="rc-num" />
                  </template>
                  <template v-else-if="column.key === 'limit'">
                    <a-input-number v-model:value="record.limit" :min="1" :max="1000" :precision="0" size="small" class="rc-num" />
                  </template>
                  <template v-else-if="column.key === 'bind'">
                    <a-select v-model:value="record.bind" :options="BIND_OPTIONS" size="small" class="rc-num" />
                  </template>
                  <template v-else-if="column.key === 'action'">
                    <a-button type="text" size="small" danger @click="removeRule(record.group)">
                      <Trash2 :size="13" />
                    </a-button>
                  </template>
                </template>
              </a-table>
            </div>

            <div class="rc-block rc-equip">
              <div class="rc-block-head">
                <span class="rc-block-title"><Shield :size="13" />星级装备</span>
                <a-switch v-model:checked="draft.equip.enabled" size="small" />
                <span class="rc-block-hint">仅收未穿戴的星级手工装备，返还绑定碎片；6 星及以上请谨慎</span>
              </div>
              <div v-if="draft.equip.enabled" class="rc-equip-row">
                <span>星级</span>
                <a-input-number v-model:value="draft.equip.minStars" :min="1" :max="20" size="small" class="rc-num" />
                <span>至</span>
                <a-input-number v-model:value="draft.equip.maxStars" :min="1" :max="20" size="small" class="rc-num" />
                <span>星</span>
                <a-select v-model:value="draft.equip.bind" :options="BIND_OPTIONS" size="small" class="rc-num" />
              </div>
            </div>

            <div class="rc-actions">
              <a-popconfirm title="确定删除该模板？" ok-text="删除" cancel-text="取消" @confirm="handleDelete">
                <a-button danger :disabled="!!running"><Trash2 :size="13" /><span>删除</span></a-button>
              </a-popconfirm>
              <span class="rc-spacer" />
              <a-button :loading="running === 'preview'" :disabled="!!running" @click="handleRun(true)">
                <Eye v-if="running !== 'preview'" :size="13" /><span>预览收益</span>
              </a-button>
              <a-popconfirm
                title="立即对生效账号执行回收？回收后物品无法找回。"
                ok-text="执行"
                cancel-text="取消"
                @confirm="handleRun(false)"
              >
                <a-button :loading="running === 'run'" :disabled="!!running">
                  <Play v-if="running !== 'run'" :size="13" /><span>立即执行</span>
                </a-button>
              </a-popconfirm>
              <a-button type="primary" :loading="saving" :disabled="!!running" @click="handleSave()">
                <Save v-if="!saving" :size="13" /><span>保存</span>
              </a-button>
            </div>

            <div v-if="draft.accountIds.length" class="rc-chips">
              <span
                v-for="id in draft.accountIds"
                :key="id"
                class="rc-chip"
                :class="{ live: isOnline(id), busy: view.runningAccountIds.includes(id) }"
              >
                <i />{{ accountLabel(id) }}
              </span>
            </div>

            <div v-if="runResults.length" class="rc-results">
              <div class="rc-results-head">
                <span>{{ runResults[0]?.dryRun ? '收益预览' : '执行结果' }}</span>
                <span class="rc-total tabular-nums">合计 {{ receiptText(runTotals) || '0' }}</span>
              </div>
              <div v-for="r in runResults" :key="r.accountId" class="rc-result">
                <CheckCircle2 v-if="['done', 'preview'].includes(r.status)" :size="14" class="ok" />
                <XCircle v-else :size="14" class="warn" />
                <span class="rc-result-name">{{ r.label }}</span>
                <a-tag :color="STATUS_META[r.status]?.color">{{ STATUS_META[r.status]?.label || r.status }}</a-tag>
                <span class="rc-result-msg">{{ r.message }}</span>
              </div>
            </div>
          </section>
          <section v-else class="rc-editor rc-placeholder">
            <Recycle :size="28" />
            <p>新建一个回收模板，选择生效账号与要回收的物品</p>
          </section>
        </div>
      </a-tab-pane>

      <a-tab-pane key="history">
        <template #tab><span class="rc-tab"><History :size="13" />执行记录</span></template>
        <div class="rc-history-bar">
          <span>最近 {{ view.history.length }} 条（不含预览）</span>
          <a-popconfirm title="清空全部执行记录？" ok-text="清空" cancel-text="取消" @confirm="handleClearHistory">
            <a-button size="small" :disabled="view.history.length === 0"><Trash2 :size="12" /><span>清空</span></a-button>
          </a-popconfirm>
        </div>
        <a-table
          :columns="historyColumns"
          :data-source="view.history"
          :row-key="(r) => `${r.at}-${r.accountId}`"
          size="small"
          :pagination="{ pageSize: 10, size: 'small' }"
          class="rc-table"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'at'">
              <span class="tabular-nums">{{ formatTime(record.at) }}</span>
            </template>
            <template v-else-if="column.key === 'trigger'">
              {{ record.trigger === 'schedule' ? '定时' : '手动' }}
            </template>
            <template v-else-if="column.key === 'status'">
              <a-tag :color="STATUS_META[record.status]?.color">{{ STATUS_META[record.status]?.label || record.status }}</a-tag>
            </template>
            <template v-else-if="column.key === 'message'">
              <span class="rc-result-msg">{{ record.message }}</span>
            </template>
          </template>
        </a-table>
      </a-tab-pane>
    </a-tabs>
  </a-modal>
</template>

<style scoped>
.rc-title {
  display: flex;
  align-items: center;
  gap: 10px;
}

.rc-seal {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--gold-bright);
  background: var(--gold-soft);
  border: 1px solid var(--border-gold);
}

.rc-title-text {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--text-primary);
}

.rc-title-sub {
  font-size: 11px;
  color: var(--text-muted);
  letter-spacing: 0.08em;
}

.rc-rules {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 4px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  color: var(--text-secondary);
  background: linear-gradient(90deg, rgba(226, 189, 107, 0.09), rgba(226, 189, 107, 0.01) 70%);
  border-left: 2px solid var(--gold);
}

.rc-rules b {
  color: var(--gold-bright);
  font-weight: 700;
}

.rc-rules i {
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: var(--gold-dim);
}

.rc-tabs :deep(.ant-tabs-nav) {
  margin-bottom: 10px;
}

.rc-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.rc-shell {
  display: grid;
  grid-template-columns: 230px 1fr;
  gap: 14px;
  min-height: 520px;
}

.rc-rail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-right: 14px;
  border-right: 1px solid var(--border-subtle);
  max-height: 640px;
  overflow-y: auto;
}

.rc-new {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-style: dashed;
}

.rc-rail-empty {
  padding: 24px 0;
  text-align: center;
  color: var(--text-muted);
}

.rc-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px 10px 14px;
  text-align: left;
  cursor: pointer;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-card);
  transition:
    border-color 0.25s var(--ease-out-expo),
    background 0.25s var(--ease-out-expo),
    transform 0.25s var(--ease-out-expo);
}

.rc-card:hover {
  background: var(--bg-card-hover);
  transform: translateX(2px);
}

.rc-card.active {
  border-color: var(--border-gold);
  background: var(--bg-card-active);
  box-shadow: inset 3px 0 0 var(--gold);
}

.rc-card.off {
  opacity: 0.55;
}

.rc-card-index {
  position: absolute;
  top: 8px;
  right: 10px;
  font-size: 18px;
  font-weight: 800;
  color: rgba(226, 189, 107, 0.16);
}

.rc-card-name {
  font-weight: 700;
  color: var(--text-primary);
  padding-right: 26px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rc-card-meta {
  display: flex;
  gap: 10px;
  font-size: 11px;
  color: var(--text-muted);
}

.rc-card-meta span {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.rc-editor {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.rc-placeholder {
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
}

.rc-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.rc-name {
  max-width: 320px;
  font-size: 15px;
  font-weight: 700;
}

.rc-switch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

.rc-dirty {
  margin-inline-end: 0;
}

.rc-grid {
  display: grid;
  grid-template-columns: 1.6fr 1fr;
  gap: 12px;
}

.rc-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.rc-field label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text-secondary);
}

.rc-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: rgba(255, 255, 255, 0.015);
}

.rc-block-head {
  display: flex;
  align-items: center;
  gap: 10px;
}

.rc-block-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 700;
  color: var(--gold-bright);
  letter-spacing: 0.06em;
}

.rc-block-hint {
  font-size: 11px;
  color: var(--text-muted);
}

.rc-actions :deep(.ant-btn),
.rc-history-bar :deep(.ant-btn) {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.rc-grid--stack {
  grid-template-columns: 1fr;
}

.rc-accounts {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: rgba(255, 255, 255, 0.015);
}

.rc-acc-group {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.rc-acc-group-label {
  flex-shrink: 0;
  width: 40px;
  padding: 2px 0;
  border: none;
  background: none;
  cursor: pointer;
  font-size: 11px;
  letter-spacing: 0.12em;
  color: var(--text-muted);
  text-align: left;
  transition: color 0.2s;
}

.rc-acc-group-label:hover {
  color: var(--gold-bright);
}

.rc-acc-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.rc-acc {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  padding: 2px 10px;
  border-radius: 999px;
  border: 1px solid var(--border-default);
  font-size: 12px;
}

.rc-acc i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--slate-muted);
}

.rc-acc.live i {
  background: var(--jade);
}

.rc-acc.ant-tag-checkable-checked {
  border-color: var(--gold);
}

.rc-acc.owned {
  opacity: 0.35;
  cursor: not-allowed;
  text-decoration: line-through;
}

.rc-menu {
  border-radius: var(--radius-md);
  border: 1px solid var(--border-default);
  background: var(--bg-elevated);
  overflow: hidden;
}

.rc-menu-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-subtle);
  background: rgba(255, 255, 255, 0.02);
}

.rc-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  white-space: nowrap;
}

.rc-toggle--gold {
  color: var(--gold-bright);
}

.rc-divider {
  width: 1px;
  height: 16px;
  background: var(--border-default);
}

.rc-menu-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  min-height: 132px;
  animation: rc-fade 0.35s var(--ease-out-expo);
}

@keyframes rc-fade {
  from {
    opacity: 0;
    transform: translateY(4px);
  }
}

.rc-filter {
  max-width: 220px;
}

.rc-chip-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 6px;
}

.rc-pick {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin: 0;
  padding: 5px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-card);
  font-size: 12px;
  transition:
    border-color 0.2s,
    background 0.2s,
    transform 0.2s var(--ease-out-expo);
}

.rc-pick:hover {
  transform: translateY(-1px);
}

.rc-pick.ant-tag-checkable-checked {
  border-color: var(--gold);
  background: var(--gold-soft);
  color: var(--gold-bright);
}

.rc-pick.unconfirmed .rc-pick-price {
  color: var(--text-muted);
  font-style: italic;
}

.rc-pick-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rc-pick-price {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--gold-dim);
}

.rc-pick--compact {
  justify-content: center;
  flex-direction: column;
  gap: 0;
  padding: 4px 6px;
}

.rc-fabric-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.rc-fabric-row .rc-chip-grid {
  flex: 1;
  grid-template-columns: repeat(9, minmax(0, 1fr));
}

.rc-row-label,
.rc-row-btn,
.rc-col-btn {
  border: none;
  background: none;
  cursor: pointer;
  color: var(--text-secondary);
  font-size: 12px;
  transition: color 0.2s;
}

.rc-row-label {
  width: 40px;
  flex-shrink: 0;
  text-align: left;
  letter-spacing: 0.1em;
}

.rc-row-label:hover,
.rc-row-btn:hover,
.rc-col-btn:hover,
.rc-row-label .on,
.rc-row-btn.on,
.rc-col-btn.on {
  color: var(--gold-bright);
}

.rc-gem-scroll {
  max-height: 300px;
  overflow: auto;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
}

.rc-gem-matrix {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
}

.rc-gem-matrix thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 6px 2px;
  background: var(--bg-panel);
  border-bottom: 1px solid var(--border-subtle);
}

.rc-gem-matrix tbody th {
  position: sticky;
  left: 0;
  padding: 0 8px;
  text-align: left;
  white-space: nowrap;
  background: var(--bg-elevated);
}

.rc-gem-matrix td {
  padding: 2px;
  text-align: center;
}

.rc-gem-matrix tbody tr:hover th,
.rc-gem-matrix tbody tr:hover td {
  background: rgba(255, 255, 255, 0.025);
}

.rc-gem-corner {
  color: var(--gold-dim);
}

.rc-cell {
  width: 100%;
  min-width: 44px;
  height: 24px;
  border-radius: 4px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-card);
  color: var(--text-muted);
  font-size: 11px;
  cursor: pointer;
  transition:
    background 0.15s,
    border-color 0.15s,
    color 0.15s;
}

.rc-cell:hover {
  border-color: var(--border-gold-soft);
  color: var(--text-primary);
}

.rc-cell.on {
  border-color: var(--gold);
  background: linear-gradient(180deg, rgba(242, 211, 138, 0.32), rgba(226, 189, 107, 0.16));
  color: var(--gold-bright);
  font-weight: 700;
}

.rc-selected-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.rc-table :deep(.ant-table) {
  background: transparent;
}

.rc-empty {
  padding: 12px 0;
  color: var(--text-muted);
}

.rc-item-name {
  font-weight: 600;
  margin-right: 6px;
}

.rc-cat {
  font-size: 10px;
  color: var(--text-secondary);
  background: var(--slate-soft);
}

.rc-unit {
  font-size: 12px;
  color: var(--text-secondary);
}

.rc-num {
  width: 100px;
}

.rc-equip-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-secondary);
}

.rc-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.rc-spacer {
  flex: 1;
}

.rc-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.rc-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 11px;
  color: var(--text-secondary);
  border: 1px solid var(--border-subtle);
}

.rc-chip i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--slate-muted);
}

.rc-chip.live i {
  background: var(--jade);
  box-shadow: 0 0 6px var(--jade);
}

.rc-chip.busy {
  border-color: var(--border-gold);
  color: var(--gold-bright);
}

.rc-chip.busy i {
  background: var(--gold);
  animation: rc-pulse 1s ease-in-out infinite;
}

@keyframes rc-pulse {
  50% {
    opacity: 0.25;
  }
}

.rc-results {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--gold-soft);
  border: 1px solid var(--border-gold-soft);
}

.rc-results-head {
  display: flex;
  justify-content: space-between;
  font-weight: 700;
  color: var(--gold-bright);
}

.rc-total {
  font-weight: 600;
}

.rc-result {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.rc-result .ok {
  color: var(--jade);
}

.rc-result .warn {
  color: var(--amber);
}

.rc-result-name {
  min-width: 90px;
  font-weight: 600;
}

.rc-result-msg {
  color: var(--text-secondary);
  font-size: 12px;
}

.rc-history-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
  font-size: 12px;
  color: var(--text-muted);
}

.spin {
  animation: rc-spin 1s linear infinite;
}

@keyframes rc-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
