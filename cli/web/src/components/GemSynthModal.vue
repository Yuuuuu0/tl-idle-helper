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
  Check,
  CheckCircle2,
  Coins,
  Gem,
  Layers,
  Loader2,
  Lock,
  RefreshCw,
  Shield,
  ShoppingBag,
  Sparkles,
  Swords,
  Wand2,
  XCircle,
} from 'lucide-vue-next';
import { fetchGemSynthPreview, saveGemSynthConfig } from '../services/api.js';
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
const executing = ref(false);
const errorMessage = ref('');
const preview = ref(null);
const synthResult = ref(null);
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

/** 全选基础攻防宝石 */
function selectAllBasic() {
  const basics = enrichedFamilies.value
    .filter((f) => f.group === 'attack' || f.group === 'defense')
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
      <!-- 一、执行结果明细视图 -->
      <div v-if="synthResult && resultMeta" class="gem-layout">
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
              共合成 {{ synthResult.totalAttempts }} 次 · 实测成功率 {{ resultMeta.successRate }}%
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
  .family-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .kpi-grid {
    grid-template-columns: 1fr;
  }
  .summary-bar {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
