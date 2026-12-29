<script setup>
/**
 * 背包宝石一键最优合成弹窗。
 * 跳过 1~2 级宝石（交由挂机脚本无符自动压到 3 级），
 * 支持按门派预设或自由勾选需要合成的宝石系列、选择 3->4 级策略与目标最高等级、
 * 配置“合成符不足时是否自动购买”，并在执行前后展示实时库存预览与合成战报。
 */
import { computed, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Check,
  CheckCircle2,
  Coins,
  Gem,
  History,
  Layers,
  Loader2,
  Lock,
  RefreshCw,
  Scale,
  Shield,
  ShoppingBag,
  Sparkles,
  Swords,
  Trash2,
  TrendingDown,
  TrendingUp,
  Wand2,
  XCircle,
} from 'lucide-vue-next';
import {
  clearGemSynthHistory,
  fetchGemSynthPreview,
  saveGemSynthConfig,
} from '../services/api.js';
import { formatCoins, formatExactYuanbao, formatSectName } from '../utils/format.js';

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  account: {
    type: Object,
    default: null,
  },
  executor: {
    type: Function,
    required: true,
  },
});

const emit = defineEmits(['update:open']);

const loadingPreview = ref(false);
const savingConfig = ref(false);
const clearingHistory = ref(false);
const executing = ref(false);
const errorMessage = ref('');
const preview = ref(null);
const synthResult = ref(null);
const activeTab = ref('synth');
const historyFilter = ref('all');
const advancedExpanded = ref([]);
const stepsExpanded = ref([]);
const presetSelectVal = ref(null);

/** 当前编辑中的配置表单状态 */
const formConfig = ref({
  enabledFamilies: [],
  minLevel: 3,
  targetMaxLevel: 6,
  level3Strategy: 'optimal_2',
  autoBuyCharm: false,
  avoidMixBound: true,
});

const TARGET_LEVEL_OPTIONS = [
  { label: '最高合到 4 级', value: 4 },
  { label: '最高合到 5 级', value: 5 },
  { label: '最高合到 6 级（推荐）', value: 6 },
  { label: '最高合到 7 级', value: 7 },
  { label: '最高合到 8 级', value: 8 },
  { label: '最高合到 9 级', value: 9 },
];

/**
 * 计算单个宝石等级在当前策略下的单次合成所需颗数与合成符类型。
 * @param {number} level 当前宝石等级
 * @param {'optimal_2' | 'save_charm_5'} strategy 3->4 级策略
 * @returns {{ units: number, charmKind: 'low' | 'high' } | null}
 */
function getStepRule(level, strategy) {
  if (level < 3 || level >= 9) return null;
  if (level === 3) {
    return { units: strategy === 'save_charm_5' ? 5 : 2, charmKind: 'low' };
  }
  if (level === 4) {
    return { units: 2, charmKind: 'low' };
  }
  return { units: 2, charmKind: 'high' };
}

/** 格式化带正负号的数值偏差 */
function formatSigned(val, suffix = '') {
  const num = Number(val) || 0;
  const fixed = Math.abs(num).toFixed(2).replace(/\.00$/, '');
  if (num > 0) return `+${fixed}${suffix}`;
  if (num < 0) return `-${fixed}${suffix}`;
  return `0${suffix}`;
}

/** 格式化记录时间戳（MM-DD HH:mm:ss） */
function formatRecordTime(ts) {
  const num = Number(ts) || 0;
  if (!num) return '--';
  const d = new Date(num);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 格式化商店合成符价格文案 */
function formatShopOfferPrice(offer) {
  if (!offer) return '未在商店检测到';
  if (offer.currencyType === 2) {
    return `${formatExactYuanbao(offer.price)} 元宝/张`;
  }
  return `${formatCoins(offer.price)}/张`;
}

/** 将服务端预览中的配置同步到表单 */
function applyPreviewConfig(data) {
  if (!data?.config) return;
  formConfig.value = {
    enabledFamilies: Array.isArray(data.config.enabledFamilies)
      ? [...data.config.enabledFamilies]
      : [],
    minLevel: 3,
    targetMaxLevel: Number(data.config.targetMaxLevel) || 6,
    level3Strategy: data.config.level3Strategy === 'save_charm_5' ? 'save_charm_5' : 'optimal_2',
    autoBuyCharm: Boolean(data.config.autoBuyCharm),
    avoidMixBound: data.config.avoidMixBound !== false,
  };
}

/**
 * 拉取当前账号的实时背包宝石合成预览。
 * @param {{ silent?: boolean, syncConfig?: boolean }} [options]
 *   - `silent`: 是否静默刷新不显示加载遮罩
 *   - `syncConfig`: 是否将服务端已保存配置回填到表单（仅首次打开/切换账号时回填，避免手动刷新背包覆盖未保存开关）
 */
async function loadPreview({ silent = false, syncConfig = false } = {}) {
  const accountId = props.account?.id;
  if (!accountId) return;
  if (!silent) loadingPreview.value = true;
  errorMessage.value = '';
  try {
    const data = await fetchGemSynthPreview(accountId);
    preview.value = data;
    if (syncConfig) {
      applyPreviewConfig(data);
    }
  } catch (err) {
    errorMessage.value = err?.message || '读取背包宝石数据失败';
  } finally {
    loadingPreview.value = false;
  }
}

// 必须以“getter 数组”形式分别监听原始值，避免 WebSocket 推送 ACCOUNTS_SNAPSHOT
// 替换 props.account 对象引用时，单 getter 返回新数组实例导致每次推送都重触发并覆盖表单开关。
watch(
  [() => props.open, () => props.account?.id],
  ([visible, accountId], [prevVisible, prevAccountId] = []) => {
    if (!visible || !accountId) return;
    if (visible === prevVisible && accountId === prevAccountId) return;
    synthResult.value = null;
    activeTab.value = 'synth';
    historyFilter.value = 'all';
    errorMessage.value = '';
    presetSelectVal.value = null;
    advancedExpanded.value = [];
    stepsExpanded.value = [];
    void loadPreview({ syncConfig: true });
  },
  { immediate: true },
);

const enabledFamilySet = computed(() => new Set(formConfig.value.enabledFamilies));

/** 按分组整理的宝石系列（实时叠加当前策略下的可合成次数） */
const enrichedFamilies = computed(() => {
  const list = Array.isArray(preview.value?.families) ? preview.value.families : [];
  const targetMax = Number(formConfig.value.targetMaxLevel) || 6;
  const strategy = formConfig.value.level3Strategy;
  const avoidMix = formConfig.value.avoidMixBound;

  return list.map((item) => {
    const levels = Array.isArray(item.levels) ? item.levels : [];
    const inRange = levels.filter((lv) => lv.level >= 3 && lv.level < targetMax);
    let readyAttempts = 0;
    let lowAttempts = 0;
    let highAttempts = 0;
    for (const lv of inRange) {
      const rule = getStepRule(lv.level, strategy);
      if (!rule) continue;
      const tries = avoidMix
        ? Math.floor(lv.bound / rule.units) + Math.floor(lv.unbound / rule.units)
        : Math.floor(lv.total / rule.units);
      readyAttempts += tries;
      if (rule.charmKind === 'low') lowAttempts += tries;
      else highAttempts += tries;
    }
    return {
      ...item,
      checked: enabledFamilySet.value.has(item.family),
      inRangeLevels: inRange,
      totalInRange: inRange.reduce((sum, lv) => sum + lv.total, 0),
      readyAttempts,
      lowAttempts,
      highAttempts,
    };
  });
});

const attackFamilies = computed(() => enrichedFamilies.value.filter((f) => f.group === 'attack'));
const defenseFamilies = computed(() => enrichedFamilies.value.filter((f) => f.group === 'defense'));
const primaryFamilies = computed(() => enrichedFamilies.value.filter((f) => f.group === 'primary'));
const advancedFamilies = computed(() => enrichedFamilies.value.filter((f) => f.group === 'advanced'));

const advancedSelectedCount = computed(
  () => advancedFamilies.value.filter((f) => f.checked).length,
);
const advancedStockCount = computed(() =>
  advancedFamilies.value.reduce((sum, f) => sum + f.totalInRange, 0),
);

/** 实时汇总当前已勾选系列的可执行首轮合成与合成符缺口 */
const liveSummary = computed(() => {
  let selectedGemCount = 0;
  let readyLow = 0;
  let readyHigh = 0;
  for (const item of enrichedFamilies.value) {
    if (!item.checked) continue;
    selectedGemCount += item.totalInRange;
    readyLow += item.lowAttempts;
    readyHigh += item.highAttempts;
  }
  const lowBag = Number(preview.value?.charms?.low?.bagTotal) || 0;
  const highBag = Number(preview.value?.charms?.high?.bagTotal) || 0;
  const lowShortfall = Math.max(0, readyLow - lowBag);
  const highShortfall = Math.max(0, readyHigh - highBag);

  return {
    selectedFamiliesCount: formConfig.value.enabledFamilies.length,
    selectedGemCount,
    readyLow,
    readyHigh,
    totalReady: readyLow + readyHigh,
    lowBag,
    highBag,
    lowShortfall,
    highShortfall,
    ignoredLowLevelCount: Number(preview.value?.summary?.ignoredLowLevelCount) || 0,
  };
});

/** 当前角色对应门派预设 */
const currentSectPreset = computed(() => {
  const sectId = Number(preview.value?.role?.sect ?? props.account?.role?.sect ?? 0);
  const presets = preview.value?.presets || {};
  return presets[sectId] ? { id: sectId, ...presets[sectId] } : null;
});

const sectPresetOptions = computed(() => {
  const presets = preview.value?.presets || {};
  return Object.entries(presets).map(([id, item]) => ({
    value: Number(id),
    label: `${item.name}派推荐（${item.families.slice(0, 2).join(' / ')}等 ${item.families.length} 项）`,
  }));
});

const disabledReason = computed(() => {
  if (executing.value) return '正在执行宝石合成…';
  if (loadingPreview.value) return '正在读取背包数据…';
  if (!preview.value?.onlineReady) return '当前账号未在线或角色数据尚未同步';
  if (preview.value?.inRestrictedMap) return '当前位于副本/试炼/活动地图中，请返回主城或野外后再合成';
  if (formConfig.value.enabledFamilies.length === 0) return '请先至少勾选一种要合成的宝石';
  if (liveSummary.value.totalReady <= 0) {
    return formConfig.value.avoidMixBound
      ? '已勾选系列中暂无可配对的 3 级及以上宝石（可检查是否开启了“不混搭绑定与非绑定宝石”）'
      : '已勾选系列中暂无可配对的 3 级及以上宝石';
  }
  return '';
});

const canExecute = computed(() => !disabledReason.value);

/** 累计合成记录与数学期望对比视图 */
const historyView = computed(() => {
  const h = preview.value?.history;
  if (h && h.overall) return h;
  return {
    overall: {
      runs: 0,
      totalAttempts: 0,
      totalSuccesses: 0,
      totalFails: 0,
      totalGemsConsumed: 0,
      actualRate: 0,
      expectedRate: 0,
      deltaRate: 0,
      expectedSuccesses: 0,
      deltaSuccesses: 0,
      stdDev: 0,
      zScore: 0,
      verdict: 'empty',
      verdictLabel: '暂无合成记录',
      verdictTone: 'neutral',
      lowCharmsUsed: 0,
      highCharmsUsed: 0,
      lowCharmsBought: 0,
      highCharmsBought: 0,
      yuanbaoSpent: 0,
      copperSpent: 0,
    },
    byTier: [],
    records: [],
    maxRecords: 200,
  };
});

const tabOptions = computed(() => {
  const count = historyView.value.overall.totalAttempts || 0;
  return [
    { label: '一键最优合成', value: 'synth' },
    { label: count > 0 ? `合成记录与期望（${count} 次）` : '合成记录与期望', value: 'history' },
  ];
});

const historyFilterOptions = computed(() => {
  const list = historyView.value.records || [];
  const okCount = list.filter((r) => r.success).length;
  const failCount = list.length - okCount;
  return [
    { label: `全部 (${list.length})`, value: 'all' },
    { label: `成功 (${okCount})`, value: 'success' },
    { label: `失败 (${failCount})`, value: 'fail' },
  ];
});

const filteredHistoryRecords = computed(() => {
  const list = historyView.value.records || [];
  if (historyFilter.value === 'success') return list.filter((r) => r.success);
  if (historyFilter.value === 'fail') return list.filter((r) => !r.success);
  return list;
});

/** 执行结果的展示辅助数据 */
const resultMeta = computed(() => {
  const res = synthResult.value;
  if (!res) return null;
  const producedList = Object.entries(res.producedGemsByName || {}).map(([name, count]) => ({
    name,
    count,
  }));
  const consumedList = Object.entries(res.consumedGemsByName || {}).map(([name, count]) => ({
    name,
    count,
  }));
  const totalProduced = producedList.reduce((sum, item) => sum + item.count, 0);
  const successRate =
    res.totalAttempts > 0 ? ((res.successCount / res.totalAttempts) * 100).toFixed(1) : '0.0';
  const expectedSuccesses =
    res.expectedSuccesses != null
      ? Number(res.expectedSuccesses)
      : Number(
          (res.steps || []).reduce((sum, st) => sum + (Number(st.successRate) || 0) / 100, 0).toFixed(2),
        );
  const deltaSuccesses =
    res.deltaSuccesses != null
      ? Number(res.deltaSuccesses)
      : Number(((res.successCount || 0) - expectedSuccesses).toFixed(2));
  const tone =
    res.totalAttempts === 0
      ? 'warn'
      : res.warnings?.length > 0
        ? 'warn'
        : 'ok';
  return {
    producedList,
    consumedList,
    totalProduced,
    successRate,
    expectedSuccesses,
    deltaSuccesses,
    tone,
  };
});

/** 切换单个宝石系列的勾选状态 */
function toggleFamily(family) {
  if (executing.value) return;
  const current = formConfig.value.enabledFamilies;
  if (current.includes(family)) {
    formConfig.value = {
      ...formConfig.value,
      enabledFamilies: current.filter((item) => item !== family),
    };
  } else {
    formConfig.value = {
      ...formConfig.value,
      enabledFamilies: [...current, family],
    };
  }
}

/** 套用指定门派预设 */
function applySectPreset(sectId) {
  const presets = preview.value?.presets || {};
  const preset = presets[Number(sectId)];
  if (!preset) return;
  formConfig.value = {
    ...formConfig.value,
    enabledFamilies: [...preset.families],
  };
  presetSelectVal.value = Number(sectId);
  message.info(`已套用「${preset.name}派」推荐宝石方案（共 ${preset.families.length} 种）`);
}

/** 仅勾选当前背包里拥有 3 级及以上库存的宝石 */
function selectInBagOnly() {
  const owned = enrichedFamilies.value
    .filter((f) => f.totalInRange > 0)
    .map((f) => f.family);
  formConfig.value = {
    ...formConfig.value,
    enabledFamilies: owned,
  };
}

/** 全选基础攻防与五维宝石 */
function selectAllBasic() {
  const basics = enrichedFamilies.value
    .filter((f) => f.group === 'attack' || f.group === 'defense' || f.group === 'primary')
    .map((f) => f.family);
  formConfig.value = {
    ...formConfig.value,
    enabledFamilies: basics,
  };
}

/** 清空勾选 */
function clearAllFamilies() {
  formConfig.value = {
    ...formConfig.value,
    enabledFamilies: [],
  };
}

/** 仅保存当前配置 */
async function handleSaveConfig() {
  const accountId = props.account?.id;
  if (!accountId || savingConfig.value || executing.value) return;
  savingConfig.value = true;
  errorMessage.value = '';
  try {
    const res = await saveGemSynthConfig(accountId, formConfig.value);
    if (res?.preview) {
      preview.value = res.preview;
      applyPreviewConfig(res.preview);
    }
    message.success('宝石合成配置已保存至该账号');
  } catch (err) {
    errorMessage.value = err?.message || '保存配置失败';
    message.error(`保存配置失败：${errorMessage.value}`);
  } finally {
    savingConfig.value = false;
  }
}

/** 提交一键最优合成 */
async function handleExecute() {
  const accountId = props.account?.id;
  if (!accountId || executing.value) return;
  if (formConfig.value.enabledFamilies.length === 0) {
    message.warning('请至少勾选一种要合成的宝石');
    return;
  }
  executing.value = true;
  errorMessage.value = '';
  try {
    const res = await props.executor(accountId, { ...formConfig.value });
    synthResult.value = res;
    if (res?.preview) {
      preview.value = res.preview;
      applyPreviewConfig(res.preview);
    }
    if (res?.totalAttempts > 0) {
      message.success(
        `一键合宝石完成：共 ${res.totalAttempts} 次，成功产出 ${res.successCount} 颗高阶宝石`,
      );
    } else {
      message.info(res?.stopReason || '本次无可合成的宝石');
    }
  } catch (err) {
    const msg = err?.message || '一键合成宝石执行失败';
    errorMessage.value = msg;
    message.error(`合成失败：${msg}`);
  } finally {
    executing.value = false;
  }
}

/** 从结果页返回配置预览继续合成 */
function handleBackToConfig() {
  synthResult.value = null;
  errorMessage.value = '';
  void loadPreview({ silent: true });
}

/** 清空当前账号累计合成记录 */
async function handleClearHistory() {
  const accountId = props.account?.id;
  if (!accountId || clearingHistory.value || executing.value) return;
  clearingHistory.value = true;
  try {
    const res = await clearGemSynthHistory(accountId);
    if (preview.value) {
      preview.value = {
        ...preview.value,
        history: {
          overall: res.overall,
          byTier: res.byTier,
          records: res.records,
          maxRecords: res.maxRecords,
        },
      };
    }
    historyFilter.value = 'all';
    message.success('已清空该账号的宝石合成统计记录');
  } catch (err) {
    message.error(`清空记录失败：${err?.message || '未知错误'}`);
  } finally {
    clearingHistory.value = false;
  }
}

/** 关闭弹窗（执行中锁定） */
function handleClose() {
  if (executing.value) return;
  emit('update:open', false);
}
</script>

<template>
  <a-modal
    :open="open"
    :width="820"
    :footer="null"
    :closable="!executing"
    :mask-closable="!executing"
    :keyboard="!executing"
    destroy-on-close
    @cancel="handleClose"
  >
    <template #title>
      <div class="gem-modal-title">
        <span class="title-seal">
          <Gem :size="15" />
        </span>
        <span class="title-text">一键最优合成背包宝石</span>
        <a-tag color="gold" class="title-badge">3 级起步 · 数学最优</a-tag>
      </div>
    </template>

    <a-spin :spinning="loadingPreview" tip="正在读取角色背包与商店价格…">
      <div class="modal-nav-bar">
        <a-segmented
          v-model:value="activeTab"
          :options="tabOptions"
          :disabled="executing"
          size="small"
        />
        <span v-if="historyView.overall.totalAttempts > 0" class="nav-ev-chip tabular-nums" :class="`nav-ev-chip--${historyView.overall.verdictTone}`">
          <TrendingUp v-if="historyView.overall.verdictTone === 'lucky'" :size="12" />
          <TrendingDown v-else-if="historyView.overall.verdictTone === 'unlucky'" :size="12" />
          <Scale v-else :size="12" />
          <span>
            累计 {{ historyView.overall.verdictLabel }}（{{ formatSigned(historyView.overall.deltaSuccesses, ' 颗') }}）
          </span>
        </span>
      </div>

      <!-- 零、累计合成记录与数学期望对比视图 -->
      <div v-if="activeTab === 'history'" class="gem-layout">
        <section
          class="ev-banner"
          :class="`ev-banner--${historyView.overall.verdictTone}`"
        >
          <div class="ev-banner-left">
            <span class="ev-icon-box" :class="`ev-icon-box--${historyView.overall.verdictTone}`">
              <TrendingUp v-if="historyView.overall.verdictTone === 'lucky'" :size="18" />
              <TrendingDown v-else-if="historyView.overall.verdictTone === 'unlucky'" :size="18" />
              <Scale v-else :size="18" />
            </span>
            <div>
              <div class="ev-headline-row">
                <strong class="ev-headline">{{ historyView.overall.verdictLabel }}</strong>
                <a-tag
                  v-if="historyView.overall.totalAttempts > 0"
                  :color="
                    historyView.overall.verdictTone === 'lucky'
                      ? 'success'
                      : historyView.overall.verdictTone === 'unlucky'
                        ? 'error'
                        : 'gold'
                  "
                  class="tabular-nums"
                >
                  相对期望 {{ formatSigned(historyView.overall.deltaSuccesses, ' 颗') }}
                </a-tag>
                <a-tag v-if="historyView.overall.totalAttempts > 0" class="tabular-nums">
                  Z = {{ formatSigned(historyView.overall.zScore, 'σ') }}
                </a-tag>
              </div>
              <div class="ev-subline tabular-nums">
                <template v-if="historyView.overall.totalAttempts > 0">
                  共记录 {{ historyView.overall.runs }} 轮 · {{ historyView.overall.totalAttempts }} 次合成，实际产出
                  {{ historyView.overall.totalSuccesses }} 颗，理论期望
                  {{ historyView.overall.expectedSuccesses }} 颗（实测胜率
                  {{ historyView.overall.actualRate }}% vs 加权期望 {{ historyView.overall.expectedRate }}%，差值
                  {{ formatSigned(historyView.overall.deltaRate, '%') }}）
                </template>
                <template v-else>
                  执行一次「一键最优合成」后，系统会自动持久化每次合成结果并与各档位理论概率对比计算数学期望偏差。
                </template>
              </div>
            </div>
          </div>

          <a-popconfirm
            v-if="historyView.overall.totalAttempts > 0"
            title="确认清空该账号的全部历史合成记录与期望统计？"
            ok-text="确认清空"
            cancel-text="取消"
            :disabled="clearingHistory || executing"
            @confirm="handleClearHistory"
          >
            <a-button size="small" danger ghost :loading="clearingHistory" :disabled="executing">
              <Trash2 :size="12" />
              <span>清空记录</span>
            </a-button>
          </a-popconfirm>
        </section>

        <div class="kpi-grid kpi-grid--4 tabular-nums">
          <div class="kpi-card">
            <span class="kpi-label">累计产出 / 总次数</span>
            <strong class="kpi-value">
              {{ historyView.overall.totalSuccesses }} / {{ historyView.overall.totalAttempts }}
            </strong>
            <span class="kpi-sub">
              失败 {{ historyView.overall.totalFails }} 次 · 耗底料 {{ historyView.overall.totalGemsConsumed }} 颗
            </span>
          </div>
          <div
            class="kpi-card"
            :class="{
              'kpi-card--accent': historyView.overall.verdictTone === 'lucky',
              'kpi-card--danger': historyView.overall.verdictTone === 'unlucky',
            }"
          >
            <span class="kpi-label">实际 vs 数学期望产出</span>
            <strong
              class="kpi-value"
              :class="{
                'kpi-value--jade': historyView.overall.deltaSuccesses > 0,
                'kpi-value--crimson': historyView.overall.deltaSuccesses < 0,
              }"
            >
              {{ formatSigned(historyView.overall.deltaSuccesses, ' 颗') }}
            </strong>
            <span class="kpi-sub">
              理论期望 {{ historyView.overall.expectedSuccesses }} 颗（σ = {{ historyView.overall.stdDev }}）
            </span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">实测胜率 vs 加权期望</span>
            <strong
              class="kpi-value"
              :class="{
                'kpi-value--jade': historyView.overall.deltaRate > 0,
                'kpi-value--crimson': historyView.overall.deltaRate < 0,
              }"
            >
              {{ historyView.overall.actualRate }}%
            </strong>
            <span class="kpi-sub">
              加权理论 {{ historyView.overall.expectedRate }}%（{{ formatSigned(historyView.overall.deltaRate, '%') }}）
            </span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">累计耗符与补买花费</span>
            <strong class="kpi-value kpi-value--gold">
              低 {{ historyView.overall.lowCharmsUsed }} / 高 {{ historyView.overall.highCharmsUsed }}
            </strong>
            <span class="kpi-sub">
              <template v-if="historyView.overall.yuanbaoSpent > 0">
                补买低{{ historyView.overall.lowCharmsBought }}/高{{ historyView.overall.highCharmsBought }} ·
                {{ formatExactYuanbao(historyView.overall.yuanbaoSpent) }} 元宝
              </template>
              <template v-else-if="historyView.overall.copperSpent > 0">
                补买花费 {{ formatCoins(historyView.overall.copperSpent) }}
              </template>
              <template v-else>暂未产生额外买符花费</template>
            </span>
          </div>
        </div>

        <!-- 分档位期望对比表 -->
        <section v-if="historyView.byTier.length" class="detail-panel">
          <div class="panel-heading">
            <BarChart3 :size="14" class="icon-gold" />
            <span>分档位数学期望对比（金色竖线为理论成功率）</span>
          </div>
          <div class="tier-list tabular-nums">
            <div v-for="tier in historyView.byTier" :key="tier.key" class="tier-row">
              <div class="tier-head">
                <span class="tier-title">
                  {{ tier.fromLevel }}→{{ tier.toLevel }} 级
                  <span class="tier-rule">{{ tier.units }} 颗 + 符 · 理论 {{ tier.theoreticalRate }}%</span>
                </span>
                <span class="tier-nums">
                  <span>{{ tier.successes }}/{{ tier.attempts }} 次（实测 {{ tier.actualRate }}%）</span>
                  <span class="tier-sep">·</span>
                  <span>期望 {{ tier.expectedSuccesses }} 颗</span>
                  <span class="tier-sep">·</span>
                  <strong
                    :class="
                      tier.deltaSuccesses > 0
                        ? 'text-jade'
                        : tier.deltaSuccesses < 0
                          ? 'text-crimson'
                          : 'text-gold'
                    "
                  >
                    {{ formatSigned(tier.deltaSuccesses, ' 颗') }}（{{ formatSigned(tier.deltaRate, '%') }}）
                  </strong>
                </span>
              </div>
              <div class="tier-bar-track">
                <div
                  class="tier-bar-fill"
                  :class="
                    tier.actualRate >= tier.theoreticalRate
                      ? 'tier-bar-fill--lucky'
                      : 'tier-bar-fill--unlucky'
                  "
                  :style="{ width: `${Math.min(100, Math.max(0, tier.actualRate))}%` }"
                />
                <div
                  class="tier-bar-marker"
                  :style="{ left: `${Math.min(100, Math.max(0, tier.theoreticalRate))}%` }"
                  :title="`理论期望胜率 ${tier.theoreticalRate}%`"
                />
              </div>
            </div>
          </div>
        </section>

        <!-- 最近合成逐次明细 -->
        <section class="detail-panel">
          <div class="panel-heading panel-heading--between">
            <div class="panel-heading-left">
              <History :size="14" class="icon-gold" />
              <span>最近合成明细（最多保留 {{ historyView.maxRecords }} 条，统计为全量累计）</span>
            </div>
            <a-segmented
              v-if="historyView.records.length"
              v-model:value="historyFilter"
              :options="historyFilterOptions"
              size="small"
            />
          </div>

          <div v-if="filteredHistoryRecords.length" class="steps-scroll history-scroll tabular-nums">
            <div
              v-for="rec in filteredHistoryRecords"
              :key="rec.id"
              class="step-row"
              :class="rec.success ? 'step-row--ok' : 'step-row--fail'"
            >
              <span class="record-time">{{ formatRecordTime(rec.at) }}</span>
              <span class="step-name">
                {{ rec.sourceName }} ×{{ rec.units }}
                <ArrowRight :size="11" />
                {{ rec.targetName }}
              </span>
              <span class="step-meta">
                理论 {{ rec.successRate }}% · {{ rec.charmName }}{{ rec.boughtCharm ? '（自动购买）' : '' }}
              </span>
              <a-tag :color="rec.success ? 'success' : 'default'" class="step-tag">
                {{ rec.success ? '成功' : '失败' }}
              </a-tag>
            </div>
          </div>
          <a-empty v-else description="暂无合成记录" />
        </section>
      </div>

      <!-- 一、执行结果明细视图 -->
      <div v-else-if="synthResult && resultMeta" class="gem-layout">
        <section class="result-banner" :class="`result-banner--${resultMeta.tone}`">
          <div class="result-banner-left">
            <CheckCircle2 v-if="resultMeta.tone === 'ok'" :size="20" class="icon-jade" />
            <AlertTriangle v-else :size="20" class="icon-amber" />
            <div>
              <strong class="result-headline">
                {{ synthResult.totalAttempts > 0 ? '背包高阶宝石合成已完成' : '本次未执行合成' }}
              </strong>
              <div class="result-subline">{{ synthResult.stopReason }}</div>
            </div>
          </div>
          <div class="result-tags">
            <a-tag v-if="synthResult.switchedTown && synthResult.restoredMap" color="cyan">
              已自动回城并切回原图
            </a-tag>
            <a-tag color="success">成功 {{ synthResult.successCount }}</a-tag>
            <a-tag v-if="synthResult.failCount > 0" color="default">
              失败 {{ synthResult.failCount }}
            </a-tag>
          </div>
        </section>

        <div class="kpi-grid tabular-nums">
          <div class="kpi-card kpi-card--accent">
            <span class="kpi-label">成功产出高阶宝石</span>
            <strong class="kpi-value kpi-value--jade">{{ resultMeta.totalProduced }} 颗</strong>
            <span class="kpi-sub">
              共 {{ synthResult.totalAttempts }} 次 · 实测 {{ resultMeta.successRate }}% · 期望 {{ resultMeta.expectedSuccesses }} 颗（{{ formatSigned(resultMeta.deltaSuccesses, ' 颗') }}）
            </span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">合成符消耗</span>
            <strong class="kpi-value">
              低 {{ synthResult.charmsUsed?.low || 0 }} / 高 {{ synthResult.charmsUsed?.high || 0 }}
            </strong>
            <span class="kpi-sub">优先消耗背包绑定符</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">自动补买合成符</span>
            <strong class="kpi-value kpi-value--gold">
              低 {{ synthResult.charmsBought?.low || 0 }} / 高 {{ synthResult.charmsBought?.high || 0 }}
            </strong>
            <span class="kpi-sub">
              <template v-if="(synthResult.charmsBought?.yuanbaoSpent || 0) > 0">
                花费 {{ formatExactYuanbao(synthResult.charmsBought.yuanbaoSpent) }} 元宝
              </template>
              <template v-else-if="(synthResult.charmsBought?.copperSpent || 0) > 0">
                花费 {{ formatCoins(synthResult.charmsBought.copperSpent) }}
              </template>
              <template v-else>未产生额外购买花费</template>
            </span>
          </div>
        </div>

        <a-alert
          v-if="synthResult.warnings?.length"
          type="warning"
          show-icon
          class="warn-alert"
          :message="synthResult.warnings.join('；')"
        />

        <section v-if="resultMeta.producedList.length" class="detail-panel">
          <div class="panel-heading">
            <Sparkles :size="14" class="icon-jade" />
            <span>本次新产出宝石</span>
          </div>
          <div class="chip-wrap">
            <a-tag
              v-for="item in resultMeta.producedList"
              :key="item.name"
              color="success"
              class="result-chip tabular-nums"
            >
              {{ item.name }} × {{ item.count }}
            </a-tag>
          </div>
        </section>

        <section v-if="resultMeta.consumedList.length" class="detail-panel">
          <div class="panel-heading">
            <Layers :size="14" class="icon-gold" />
            <span>消耗底料宝石统计</span>
          </div>
          <div class="chip-wrap">
            <a-tag
              v-for="item in resultMeta.consumedList"
              :key="item.name"
              class="result-chip tabular-nums"
            >
              {{ item.name }} × {{ item.count }}
            </a-tag>
          </div>
        </section>

        <a-collapse v-if="synthResult.steps?.length" v-model:activeKey="stepsExpanded" ghost>
          <a-collapse-panel key="steps" :header="`展开逐次合成记录（共 ${synthResult.steps.length} 条）`">
            <div class="steps-scroll tabular-nums">
              <div
                v-for="st in synthResult.steps"
                :key="st.seq"
                class="step-row"
                :class="st.success ? 'step-row--ok' : 'step-row--fail'"
              >
                <span class="step-seq">#{{ st.seq }}</span>
                <span class="step-name">
                  {{ st.sourceName }} ×{{ st.units }}
                  <ArrowRight :size="11" />
                  {{ st.targetName }}
                </span>
                <span class="step-meta">
                  {{ st.successRate }}% · {{ st.charmName }}{{ st.boughtCharm ? '（自动购买）' : '' }}
                </span>
                <a-tag :color="st.success ? 'success' : 'default'" class="step-tag">
                  {{ st.success ? '成功' : '失败' }}
                </a-tag>
              </div>
            </div>
          </a-collapse-panel>
        </a-collapse>

        <footer class="modal-footer">
          <a-button @click="activeTab = 'history'">
            <BarChart3 :size="13" />
            <span>查看累计记录与期望</span>
          </a-button>
          <a-button @click="handleBackToConfig">返回配置与预览</a-button>
          <a-button type="primary" @click="handleClose">完成关闭</a-button>
        </footer>
      </div>

      <!-- 二、配置与背包实时预览视图 -->
      <div v-else class="gem-layout">
        <!-- 顶部角色与合成符资产条 -->
        <section class="account-strip">
          <div class="account-strip-left">
            <div class="role-line">
              <strong>{{ account?.label || '未选择账号' }}</strong>
              <span v-if="preview?.role" class="role-meta">
                {{ preview.role.nickname }} · {{ formatSectName(preview.role.sect) }} · Lv.{{ preview.role.level }}
              </span>
            </div>
            <div class="balance-pills tabular-nums">
              <span class="mini-pill mini-pill--gold">
                <Coins :size="12" />
                元宝 {{ formatExactYuanbao(preview?.role?.yuanbao) }}
              </span>
              <span class="mini-pill">
                低级符 <strong>{{ liveSummary.lowBag }}</strong> 张
                <span class="pill-dim">（{{ formatShopOfferPrice(preview?.charms?.low?.shopOffer) }}）</span>
              </span>
              <span class="mini-pill">
                高级符 <strong>{{ liveSummary.highBag }}</strong> 张
                <span class="pill-dim">（{{ formatShopOfferPrice(preview?.charms?.high?.shopOffer) }}）</span>
              </span>
            </div>
          </div>
          <a-button size="small" :loading="loadingPreview" :disabled="executing" @click="loadPreview()">
            <RefreshCw :size="13" />
            <span>刷新背包</span>
          </a-button>
        </section>

        <!-- 状态告警 -->
        <a-alert
          v-if="errorMessage"
          type="error"
          show-icon
          closable
          :message="errorMessage"
          @close="errorMessage = ''"
        />
        <a-alert
          v-else-if="preview && !preview.onlineReady"
          type="warning"
          show-icon
          message="当前账号未在线或角色数据尚未同步，请先连接账号上线后再执行合成。"
        />
        <a-alert
          v-else-if="preview?.inRestrictedMap"
          type="warning"
          show-icon
          message="角色正处于副本、试炼或活动地图中，为防打断当前挑战，请待返回主城或野外后再一键合成。"
        />

        <!-- 策略与补符设置卡片 -->
        <section class="config-grid">
          <div class="config-card">
            <div class="config-label">
              <Wand2 :size="13" class="icon-gold" />
              <span>3→4 级合成策略</span>
            </div>
            <a-radio-group
              v-model:value="formConfig.level3Strategy"
              size="small"
              button-style="solid"
              :disabled="executing"
            >
              <a-radio-button value="optimal_2">2 颗 + 符（40% 综合最优）</a-radio-button>
              <a-radio-button value="save_charm_5">5 颗 + 符（85% 省元宝）</a-radio-button>
            </a-radio-group>
            <div class="config-hint">
              1~2 级完全跳过（交由脚本自动合至 3 级）；4→5 级固定 2 颗+低符（37.5%），5→6 级起固定 2 颗+高符（35%）。
            </div>
          </div>

          <div class="config-card config-card--row">
            <div class="config-col">
              <div class="config-label">
                <Layers :size="13" class="icon-gold" />
                <span>目标最高等级</span>
              </div>
              <a-select
                v-model:value="formConfig.targetMaxLevel"
                size="small"
                :options="TARGET_LEVEL_OPTIONS"
                :disabled="executing"
                style="width: 100%"
              />
            </div>

            <div class="switch-list">
              <div class="switch-row">
                <div class="switch-copy">
                  <span class="switch-title">
                    <ShoppingBag :size="13" class="icon-jade" />
                    合成符不够时自动购买
                  </span>
                  <span class="switch-desc">按需单张从商城补买，元宝不足自动停止</span>
                </div>
                <a-switch v-model:checked="formConfig.autoBuyCharm" size="small" :disabled="executing" />
              </div>

              <div class="switch-row">
                <div class="switch-copy">
                  <span class="switch-title">
                    <Lock :size="13" class="icon-gold" />
                    不混搭绑定与非绑定宝石
                  </span>
                  <span class="switch-desc">优先同绑定配对，避免污染可交易宝石</span>
                </div>
                <a-switch v-model:checked="formConfig.avoidMixBound" size="small" :disabled="executing" />
              </div>
            </div>
          </div>
        </section>

        <!-- 宝石系列勾选区 -->
        <section class="selector-panel">
          <div class="selector-toolbar">
            <div class="toolbar-title">
              <span>选择要自动合成的宝石</span>
              <a-tag color="gold" class="tabular-nums">
                已选 {{ liveSummary.selectedFamiliesCount }} 种
              </a-tag>
            </div>
            <div class="toolbar-actions">
              <a-button
                v-if="currentSectPreset"
                size="small"
                type="primary"
                ghost
                :disabled="executing"
                @click="applySectPreset(currentSectPreset.id)"
              >
                <Sparkles :size="12" />
                <span>{{ currentSectPreset.name }}派推荐</span>
              </a-button>
              <a-select
                v-model:value="presetSelectVal"
                size="small"
                placeholder="切换其他门派预设"
                :options="sectPresetOptions"
                :disabled="executing"
                style="width: 168px"
                @change="applySectPreset"
              />
              <a-button size="small" :disabled="executing" @click="selectInBagOnly">仅勾背包现有</a-button>
              <a-button size="small" :disabled="executing" @click="selectAllBasic">全选基础</a-button>
              <a-button size="small" :disabled="executing" @click="clearAllFamilies">清空</a-button>
            </div>
          </div>

          <!-- 攻击类 -->
          <div class="family-group">
            <div class="group-heading">
              <Swords :size="13" class="icon-gold" />
              <span>攻击类宝石（属性攻 / 内外攻 / 会心 / 命中）</span>
            </div>
            <div class="family-grid">
              <button
                v-for="item in attackFamilies"
                :key="item.family"
                type="button"
                class="family-chip"
                :class="{
                  'family-chip--checked': item.checked,
                  'family-chip--stocked': item.totalInRange > 0,
                }"
                :disabled="executing"
                @click="toggleFamily(item.family)"
              >
                <div class="chip-top">
                  <span class="chip-check">
                    <Check v-if="item.checked" :size="11" />
                  </span>
                  <strong class="chip-name">{{ item.family }}</strong>
                  <span class="chip-attr">{{ item.attrLabel }}</span>
                </div>
                <div class="chip-stock tabular-nums">
                  <template v-if="item.inRangeLevels.length">
                    <span
                      v-for="lv in item.inRangeLevels"
                      :key="lv.level"
                      class="lv-pill"
                    >
                      {{ lv.level }}级×{{ lv.total }}
                    </span>
                  </template>
                  <span v-else class="lv-empty">背包无 ≥3 级</span>
                </div>
              </button>
            </div>
          </div>

          <!-- 防御类 -->
          <div class="family-group">
            <div class="group-heading">
              <Shield :size="13" class="icon-jade" />
              <span>防御类宝石（气血 / 闪避 / 内外防 / 四系抗性）</span>
            </div>
            <div class="family-grid">
              <button
                v-for="item in defenseFamilies"
                :key="item.family"
                type="button"
                class="family-chip"
                :class="{
                  'family-chip--checked': item.checked,
                  'family-chip--stocked': item.totalInRange > 0,
                }"
                :disabled="executing"
                @click="toggleFamily(item.family)"
              >
                <div class="chip-top">
                  <span class="chip-check">
                    <Check v-if="item.checked" :size="11" />
                  </span>
                  <strong class="chip-name">{{ item.family }}</strong>
                  <span class="chip-attr">{{ item.attrLabel }}</span>
                </div>
                <div class="chip-stock tabular-nums">
                  <template v-if="item.inRangeLevels.length">
                    <span
                      v-for="lv in item.inRangeLevels"
                      :key="lv.level"
                      class="lv-pill"
                    >
                      {{ lv.level }}级×{{ lv.total }}
                    </span>
                  </template>
                  <span v-else class="lv-empty">背包无 ≥3 级</span>
                </div>
              </button>
            </div>
          </div>

          <!-- 五维类 -->
          <div v-if="primaryFamilies.length" class="family-group">
            <div class="group-heading">
              <Sparkles :size="13" class="icon-cyan" />
              <span>五维类宝石（体力 / 力量 / 灵气 / 身法 / 定力）</span>
            </div>
            <div class="family-grid family-grid--5">
              <button
                v-for="item in primaryFamilies"
                :key="item.family"
                type="button"
                class="family-chip"
                :class="{
                  'family-chip--checked': item.checked,
                  'family-chip--stocked': item.totalInRange > 0,
                }"
                :disabled="executing"
                @click="toggleFamily(item.family)"
              >
                <div class="chip-top">
                  <span class="chip-check">
                    <Check v-if="item.checked" :size="11" />
                  </span>
                  <strong class="chip-name">{{ item.family }}</strong>
                  <span class="chip-attr">{{ item.attrLabel }}</span>
                </div>
                <div class="chip-stock tabular-nums">
                  <template v-if="item.inRangeLevels.length">
                    <span
                      v-for="lv in item.inRangeLevels"
                      :key="lv.level"
                      class="lv-pill"
                    >
                      {{ lv.level }}级×{{ lv.total }}
                    </span>
                  </template>
                  <span v-else class="lv-empty">背包无 ≥3 级</span>
                </div>
              </button>
            </div>
          </div>

          <!-- 进阶类（纯净宝石与单属性冥石，可折叠） -->
          <a-collapse v-model:activeKey="advancedExpanded" ghost class="advanced-collapse">
            <a-collapse-panel
              key="adv"
              :header="`进阶宝石：纯净晶石 / 纯净抗性 / 单属性冥石（已选 ${advancedSelectedCount} 项 · 背包 ${advancedStockCount} 颗）`"
            >
              <div class="family-grid">
                <button
                  v-for="item in advancedFamilies"
                  :key="item.family"
                  type="button"
                  class="family-chip"
                  :class="{
                    'family-chip--checked': item.checked,
                    'family-chip--stocked': item.totalInRange > 0,
                  }"
                  :disabled="executing"
                  @click="toggleFamily(item.family)"
                >
                  <div class="chip-top">
                    <span class="chip-check">
                      <Check v-if="item.checked" :size="11" />
                    </span>
                    <strong class="chip-name">{{ item.family }}</strong>
                    <span class="chip-attr">{{ item.attrLabel }}</span>
                  </div>
                  <div class="chip-stock tabular-nums">
                    <template v-if="item.inRangeLevels.length">
                      <span
                        v-for="lv in item.inRangeLevels"
                        :key="lv.level"
                        class="lv-pill"
                      >
                        {{ lv.level }}级×{{ lv.total }}
                      </span>
                    </template>
                    <span v-else class="lv-empty">背包无 ≥3 级</span>
                  </div>
                </button>
              </div>
            </a-collapse-panel>
          </a-collapse>
        </section>

        <!-- 底部执行摘要与动作栏 -->
        <section class="summary-bar tabular-nums">
          <div class="summary-copy">
            <div>
              已勾选 3~{{ formConfig.targetMaxLevel - 1 }} 级宝石共
              <strong class="text-gold">{{ liveSummary.selectedGemCount }}</strong> 颗，首轮预计可合成
              <strong class="text-jade">{{ liveSummary.totalReady }}</strong> 次（成功后自动链式向上合成至
              {{ formConfig.targetMaxLevel }} 级）
            </div>
            <div class="summary-sub">
              <span>已自动忽略 1~2 级宝石 {{ liveSummary.ignoredLowLevelCount }} 颗</span>
              <span v-if="liveSummary.lowShortfall > 0" class="text-amber">
                · 首轮低级符缺口 {{ liveSummary.lowShortfall }} 张{{ formConfig.autoBuyCharm ? '（将自动按需补买）' : '（未开自动买符，耗尽即停）' }}
              </span>
              <span v-if="liveSummary.highShortfall > 0" class="text-amber">
                · 首轮高级符缺口 {{ liveSummary.highShortfall }} 张{{ formConfig.autoBuyCharm ? '（将自动按需补买）' : '（未开自动买符，耗尽即停）' }}
              </span>
            </div>
          </div>

          <div class="summary-actions">
            <a-button :loading="savingConfig" :disabled="executing" @click="handleSaveConfig">
              保存勾选
            </a-button>
            <a-tooltip :title="disabledReason">
              <a-button
                type="primary"
                :loading="executing"
                :disabled="!canExecute"
                @click="handleExecute"
              >
                <Loader2 v-if="executing" :size="14" class="icon-spin" />
                <Wand2 v-else :size="14" />
                <span>{{ executing ? '正在链式合成…' : '一键最优合成' }}</span>
              </a-button>
            </a-tooltip>
          </div>
        </section>
      </div>
    </a-spin>
  </a-modal>
</template>

<style scoped>
.gem-modal-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.title-seal {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #f4d68c;
  background: rgba(226, 189, 107, 0.18);
  border: 1px solid rgba(226, 189, 107, 0.42);
}

.title-text {
  font-size: 15px;
  font-weight: 700;
  color: #f4f2ec;
}

.title-badge {
  margin-inline-end: 0;
  font-size: 11px;
}

.gem-layout {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 6px;
}

.account-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.09);
}

.account-strip-left {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.role-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
  color: #f4f2ec;
}

.role-meta {
  font-size: 12px;
  color: #a9a499;
}

.balance-pills {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.mini-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  color: #dad6cc;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.09);
}

.mini-pill--gold {
  color: #f2d38a;
  background: rgba(226, 189, 107, 0.14);
  border-color: rgba(226, 189, 107, 0.34);
}

.pill-dim {
  color: #9b968c;
}

.config-grid {
  display: grid;
  grid-template-columns: 1.05fr 1fr;
  gap: 10px;
}

.config-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  background: #171920;
  border: 1px solid rgba(255, 255, 255, 0.09);
}

.config-card--row {
  gap: 10px;
}

.config-col {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.config-label {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 600;
  color: #e4e0d5;
}

.config-hint {
  font-size: 11.5px;
  line-height: 1.5;
  color: #9e998e;
}

.switch-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.switch-copy {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.switch-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 600;
  color: #eae6dc;
}

.switch-desc {
  font-size: 11px;
  color: #979287;
}

.selector-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: 8px;
  background: #15171d;
  border: 1px solid rgba(255, 255, 255, 0.09);
}

.selector-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.toolbar-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 700;
  color: #f4f2ec;
}

.toolbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.family-group {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.group-heading {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: #bfb9ac;
}

.family-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 7px;
}

.family-grid--5 {
  grid-template-columns: repeat(5, minmax(0, 1fr));
}

.family-chip {
  appearance: none;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 9px;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.025);
  border: 1px solid rgba(255, 255, 255, 0.09);
  color: #d7d3c8;
  cursor: pointer;
  transition: border-color 0.16s ease, background 0.16s ease, transform 0.12s ease;
}

.family-chip:hover:not(:disabled) {
  border-color: rgba(226, 189, 107, 0.45);
  background: rgba(226, 189, 107, 0.07);
}

.family-chip--checked {
  border-color: rgba(226, 189, 107, 0.72);
  background: linear-gradient(155deg, rgba(226, 189, 107, 0.16) 0%, rgba(226, 189, 107, 0.06) 100%);
  box-shadow: inset 0 1px 0 rgba(255, 240, 200, 0.12);
}

.family-chip--stocked:not(.family-chip--checked) {
  border-color: rgba(108, 203, 95, 0.28);
}

.chip-top {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.chip-check {
  width: 15px;
  height: 15px;
  border-radius: 4px;
  border: 1px solid rgba(255, 255, 255, 0.24);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: #161104;
}

.family-chip--checked .chip-check {
  background: #e2bd6b;
  border-color: #e2bd6b;
}

.chip-name {
  font-size: 12.5px;
  font-weight: 600;
  color: #f4f2ec;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.chip-attr {
  margin-left: auto;
  font-size: 10.5px;
  color: #a9a499;
  flex-shrink: 0;
}

.chip-stock {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  min-height: 18px;
}

.lv-pill {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10.5px;
  line-height: 17px;
  color: #a7e39c;
  background: rgba(108, 203, 95, 0.15);
  border: 1px solid rgba(108, 203, 95, 0.32);
}

.lv-empty {
  font-size: 10.5px;
  color: #6f6c64;
}

.advanced-collapse :deep(.ant-collapse-header) {
  padding: 6px 2px !important;
  font-size: 12px;
  color: #b7b2a6 !important;
}

.advanced-collapse :deep(.ant-collapse-content-box) {
  padding: 6px 0 2px !important;
}

.summary-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 14px;
  border-radius: 8px;
  background: linear-gradient(180deg, rgba(226, 189, 107, 0.1) 0%, rgba(226, 189, 107, 0.04) 100%);
  border: 1px solid rgba(226, 189, 107, 0.3);
}

.summary-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12.5px;
  color: #edeae2;
}

.summary-sub {
  font-size: 11.5px;
  color: #a6a196;
}

.summary-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.result-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.12);
}

.result-banner--ok {
  background: rgba(108, 203, 95, 0.1);
  border-color: rgba(108, 203, 95, 0.36);
}

.result-banner--warn {
  background: rgba(255, 180, 84, 0.1);
  border-color: rgba(255, 180, 84, 0.36);
}

.result-banner-left {
  display: flex;
  align-items: center;
  gap: 10px;
}

.result-headline {
  font-size: 14px;
  color: #f4f2ec;
}

.result-subline {
  font-size: 12px;
  color: #b7b2a6;
  margin-top: 2px;
}

.result-tags {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.kpi-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: 8px;
  background: #171920;
  border: 1px solid rgba(255, 255, 255, 0.09);
}

.kpi-card--accent {
  border-color: rgba(108, 203, 95, 0.35);
  background: rgba(108, 203, 95, 0.06);
}

.kpi-label {
  font-size: 11.5px;
  color: #a6a196;
}

.kpi-value {
  font-size: 18px;
  font-weight: 700;
  color: #f4f2ec;
}

.kpi-value--jade {
  color: #7ee071;
}

.kpi-value--gold {
  color: #f2d38a;
}

.kpi-sub {
  font-size: 11px;
  color: #938e83;
}

.detail-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  background: #16181f;
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.panel-heading {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: #e6e2d8;
}

.chip-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.result-chip {
  margin-inline-end: 0;
  font-size: 12px;
  padding: 2px 8px;
}

.steps-scroll {
  max-height: 220px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.step-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  font-size: 12px;
  background: rgba(255, 255, 255, 0.025);
}

.step-row--ok {
  border-left: 2px solid #6ccb5f;
}

.step-row--fail {
  border-left: 2px solid rgba(255, 255, 255, 0.16);
}

.step-seq {
  width: 28px;
  color: #8f8a80;
}

.step-name {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-weight: 600;
  color: #f2efe8;
}

.step-meta {
  margin-left: auto;
  font-size: 11.5px;
  color: #9e998e;
}

.step-tag {
  margin-inline-end: 0;
}

.modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 4px;
}

.icon-gold,
.text-gold {
  color: #e6c473;
}

.icon-jade,
.text-jade {
  color: #7ee071;
}

.icon-amber,
.text-amber {
  color: #ffb454;
}

.icon-cyan {
  color: #79d2f2;
}

.text-crimson,
.kpi-value--crimson {
  color: #ff8c98;
}

.modal-nav-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.nav-ev-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.04);
  color: #e6e2d8;
}

.nav-ev-chip--lucky {
  color: #8ee582;
  background: rgba(108, 203, 95, 0.14);
  border-color: rgba(108, 203, 95, 0.36);
}

.nav-ev-chip--unlucky {
  color: #ff9ba6;
  background: rgba(255, 140, 152, 0.14);
  border-color: rgba(255, 140, 152, 0.36);
}

.nav-ev-chip--neutral {
  color: #f2d38a;
  background: rgba(226, 189, 107, 0.12);
  border-color: rgba(226, 189, 107, 0.32);
}

.ev-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: #171920;
}

.ev-banner--lucky {
  background: linear-gradient(135deg, rgba(108, 203, 95, 0.14) 0%, rgba(23, 25, 32, 0.95) 68%);
  border-color: rgba(108, 203, 95, 0.38);
}

.ev-banner--unlucky {
  background: linear-gradient(135deg, rgba(255, 140, 152, 0.14) 0%, rgba(23, 25, 32, 0.95) 68%);
  border-color: rgba(255, 140, 152, 0.38);
}

.ev-banner--neutral {
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.12) 0%, rgba(23, 25, 32, 0.95) 68%);
  border-color: rgba(226, 189, 107, 0.32);
}

.ev-banner-left {
  display: flex;
  align-items: center;
  gap: 10px;
}

.ev-icon-box {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.ev-icon-box--lucky {
  color: #7ee071;
  background: rgba(108, 203, 95, 0.16);
  border: 1px solid rgba(108, 203, 95, 0.4);
}

.ev-icon-box--unlucky {
  color: #ff8c98;
  background: rgba(255, 140, 152, 0.16);
  border: 1px solid rgba(255, 140, 152, 0.4);
}

.ev-icon-box--neutral {
  color: #f2d38a;
  background: rgba(226, 189, 107, 0.16);
  border: 1px solid rgba(226, 189, 107, 0.4);
}

.ev-headline-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.ev-headline {
  font-size: 14px;
  color: #f4f2ec;
}

.ev-subline {
  font-size: 12px;
  color: #b7b2a6;
  margin-top: 3px;
  line-height: 1.5;
}

.kpi-grid--4 {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.kpi-card--danger {
  border-color: rgba(255, 140, 152, 0.36);
  background: rgba(255, 140, 152, 0.06);
}

.tier-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.tier-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.tier-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}

.tier-title {
  font-weight: 600;
  color: #f2efe8;
}

.tier-rule {
  margin-left: 6px;
  font-weight: 400;
  font-size: 11px;
  color: #9e998e;
}

.tier-nums {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: #c7c2b6;
}

.tier-sep {
  color: #6f6c64;
}

.tier-bar-track {
  position: relative;
  height: 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.07);
  overflow: visible;
}

.tier-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.25s ease;
}

.tier-bar-fill--lucky {
  background: linear-gradient(90deg, rgba(108, 203, 95, 0.55) 0%, #7ee071 100%);
}

.tier-bar-fill--unlucky {
  background: linear-gradient(90deg, rgba(255, 140, 152, 0.55) 0%, #ff8c98 100%);
}

.tier-bar-marker {
  position: absolute;
  top: -3px;
  bottom: -3px;
  width: 2px;
  background: #f4d68c;
  box-shadow: 0 0 6px rgba(244, 214, 140, 0.8);
  transform: translateX(-1px);
  pointer-events: none;
}

.panel-heading--between {
  justify-content: space-between;
  flex-wrap: wrap;
}

.panel-heading-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.history-scroll {
  max-height: 260px;
}

.record-time {
  font-size: 11px;
  color: #8f8a80;
  flex-shrink: 0;
  min-width: 96px;
}

.icon-spin {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 760px) {
  .config-grid {
    grid-template-columns: 1fr;
  }
  .family-grid,
  .family-grid--5 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .kpi-grid,
  .kpi-grid--4 {
    grid-template-columns: 1fr;
  }
  .summary-bar {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
