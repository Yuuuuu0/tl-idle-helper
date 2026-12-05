<script setup>
/**
 * 小号元宝一键归集给大号弹窗（确认预览 + 执行进度 + 结果明细一体化）。
 * 支持选择同区服接收大号、设置小号保留元宝数、勾选可执行在线小号、
 * 实时预览 1% 商会税（向上取整）与预计实收，并在完成后展示到账与首乌丹自动补给详情。
 */
import { computed, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Crown,
  Gem,
  Info,
  Loader2,
  Package,
  RefreshCw,
  Server,
  ShieldCheck,
  Users,
  XCircle,
} from 'lucide-vue-next';
import { formatExactYuanbao, formatSectName, formatServerHost } from '../utils/format.js';
import {
  buildYuanbaoTransferPlan,
  isAccountOnlineReady,
  pickDefaultMainAccountId,
} from '../utils/yuanbao-transfer.js';

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  accounts: {
    type: Array,
    default: () => [],
  },
  executor: {
    type: Function,
    required: true,
  },
});

const emit = defineEmits(['update:open']);

const mainAccountId = ref(null);
const reserveYuanbao = ref(0);
const selectedAltIds = ref([]);
const submitting = ref(false);
const errorMessage = ref('');
const transferResult = ref(null);

/** 接收大号下拉选项列表（大号与在线账号优先排序） */
const receiverOptions = computed(() => {
  return [...props.accounts].sort((a, b) => {
    if (a.roleTag !== b.roleTag) return a.roleTag === 'main' ? -1 : 1;
    const aReady = isAccountOnlineReady(a);
    const bReady = isAccountOnlineReady(b);
    if (aReady !== bReady) return aReady ? -1 : 1;
    return 0;
  });
});

/** 实时归集预览方案（自动响应账号余额更新与保留额变化） */
const plan = computed(() => {
  return buildYuanbaoTransferPlan({
    accounts: props.accounts,
    mainAccountId: mainAccountId.value,
    reserveYuanbao: reserveYuanbao.value,
    selectedAltIds: selectedAltIds.value,
  });
});

const allEligibleChecked = computed(() => {
  const eligible = plan.value.eligibleAltIds;
  return eligible.length > 0 && eligible.every((id) => selectedAltIds.value.includes(id));
});

const indeterminateChecked = computed(() => {
  const checkedCount = plan.value.checkedAltIds.length;
  return checkedCount > 0 && !allEligibleChecked.value;
});

const canExecute = computed(() => {
  return !submitting.value && plan.value.mainOnlineReady && plan.value.summary.selectedCount > 0;
});

/** 执行结果的汇总统计与首乌丹自动补给文案 */
const resultMeta = computed(() => {
  const res = transferResult.value;
  if (!res) return null;
  const rows = Array.isArray(res.results) ? res.results : [];
  let okCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  for (const item of rows) {
    if (item.status === 'ok') okCount += 1;
    else if (item.status === 'skipped') skippedCount += 1;
    else failedCount += 1;
  }

  const withdrawn = Number(res.autoSupply?.withdrawnFromWarehouse) || 0;
  const bought = Number(res.autoSupply?.boughtFromShop) || 0;
  const supplyParts = [];
  if (withdrawn > 0) supplyParts.push(`从大号仓库取出 ${withdrawn} 个首乌丹`);
  if (bought > 0) supplyParts.push(`从商店铜币补买 ${bought} 个首乌丹`);

  let tone = 'ok';
  let headline = '小号元宝归集已完成';
  if (failedCount > 0 && okCount > 0) {
    tone = 'warn';
    headline = '小号元宝归集部分完成';
  } else if (failedCount > 0 && okCount === 0) {
    tone = 'err';
    headline = '元宝归集未能完成';
  } else if (okCount === 0) {
    tone = 'warn';
    headline = '本次无可归集的元宝项';
  }

  return {
    rows,
    okCount,
    skippedCount,
    failedCount,
    supplyText: supplyParts.join('，'),
    tone,
    headline,
  };
});

/**
 * 格式化接收大号下拉框选项展示文本。
 * @param {object} acc 账号摘要
 * @returns {string} 选项标签
 */
function formatReceiverOption(acc) {
  const roleTag = acc.roleTag === 'main' ? '[大号]' : '[小号]';
  const roleName = acc.role?.nickname || acc.username || '未登录';
  const status = isAccountOnlineReady(acc) ? '在线' : '未在线';
  const yb = formatExactYuanbao(acc.role?.yuanbao);
  return `${roleTag} ${acc.label}（${roleName} · ${status} · ${yb} 元宝）`;
}

/**
 * 同步默认勾选全部可转元宝 >= 2 的同区服在线小号。
 * @param {string|null} targetMainId 目标大号 ID
 * @param {number} [reserve=0] 小号保留元宝数
 */
function resetSelectionForMain(targetMainId, reserve = reserveYuanbao.value) {
  const nextPlan = buildYuanbaoTransferPlan({
    accounts: props.accounts,
    mainAccountId: targetMainId,
    reserveYuanbao: reserve,
    selectedAltIds: [],
  });
  selectedAltIds.value = [...nextPlan.eligibleAltIds];
}

// 仅在弹窗打开瞬间初始化默认值，避免后台 WS 快照刷新重置用户勾选状态
watch(
  () => props.open,
  (visible) => {
    if (!visible) return;
    errorMessage.value = '';
    transferResult.value = null;
    reserveYuanbao.value = 0;
    const defaultMain = pickDefaultMainAccountId(props.accounts);
    mainAccountId.value = defaultMain;
    resetSelectionForMain(defaultMain, 0);
  },
  { immediate: true },
);

// 手动切换接收大号时，自动重新匹配并勾选该区服全部可归集在线小号
watch(mainAccountId, (nextId, prevId) => {
  if (!props.open || transferResult.value || nextId === prevId) return;
  errorMessage.value = '';
  resetSelectionForMain(nextId, reserveYuanbao.value);
});

// 调整保留元宝数时，自动剔除不再满足 >= 2 元宝条件的已选项
watch(reserveYuanbao, (val) => {
  if (val != null && Number(val) < 0) {
    reserveYuanbao.value = 0;
    return;
  }
  const eligibleSet = new Set(plan.value.eligibleAltIds);
  const filtered = selectedAltIds.value.filter((id) => eligibleSet.has(id));
  if (filtered.length !== selectedAltIds.value.length) {
    selectedAltIds.value = filtered;
  }
});

/**
 * 勾选或取消单个可执行小号。
 * @param {object} row 小号预览行
 */
function toggleAlt(row) {
  if (!row.eligible || submitting.value) return;
  if (selectedAltIds.value.includes(row.accountId)) {
    selectedAltIds.value = selectedAltIds.value.filter((id) => id !== row.accountId);
  } else {
    selectedAltIds.value = [...selectedAltIds.value, row.accountId];
  }
}

/**
 * 切换全选 / 清空全部可归集在线小号。
 */
function toggleSelectAllEligible() {
  if (submitting.value) return;
  if (allEligibleChecked.value) {
    selectedAltIds.value = [];
  } else {
    selectedAltIds.value = [...plan.value.eligibleAltIds];
  }
}

function selectAllEligible() {
  if (submitting.value) return;
  selectedAltIds.value = [...plan.value.eligibleAltIds];
}

function clearSelection() {
  if (submitting.value) return;
  selectedAltIds.value = [];
}

/**
 * 提交小号元宝归集请求并展示执行结果明细。
 */
async function handleExecuteTransfer() {
  if (!mainAccountId.value) {
    message.warning('请先选择接收元宝的目标大号');
    return;
  }
  if (!plan.value.mainOnlineReady) {
    message.warning('目标大号当前未在线，请先连接大号后再执行归集');
    return;
  }
  const altAccountIds = [...plan.value.checkedAltIds];
  if (altAccountIds.length === 0) {
    message.warning('请至少勾选一个可转元宝 ≥ 2 的在线小号');
    return;
  }

  submitting.value = true;
  errorMessage.value = '';
  try {
    const res = await props.executor({
      mainAccountId: mainAccountId.value,
      altAccountIds,
      reserveYuanbao: plan.value.reserveYuanbao,
    });
    transferResult.value = res;
    const claimed = Number(res?.claimedYuanbao ?? res?.totalNet ?? 0);
    const failed = (res?.results || []).filter((item) => item.status === 'failed').length;
    if (failed > 0) {
      message.warning(`元宝归集执行完毕，实际到账 ${formatExactYuanbao(claimed)} 元宝（${failed} 个小号未成功）`);
    } else {
      message.success(`元宝归集完成，大号实际到账 ${formatExactYuanbao(claimed)} 元宝`);
    }
  } catch (err) {
    const msg = err?.message || '元宝归集执行失败';
    errorMessage.value = msg;
    message.error(`元宝归集失败：${msg}`);
  } finally {
    submitting.value = false;
  }
}

/**
 * 从结果视图返回确认预览视图，并基于最新余额重新勾选可归集小号。
 */
function handleBackToPreview() {
  transferResult.value = null;
  errorMessage.value = '';
  resetSelectionForMain(mainAccountId.value, reserveYuanbao.value);
}

/**
 * 关闭弹窗（执行中锁定防误关闭）。
 */
function handleClose() {
  if (submitting.value) return;
  emit('update:open', false);
}
</script>

<template>
  <a-modal
    :open="open"
    :width="760"
    :footer="null"
    :closable="!submitting"
    :mask-closable="!submitting"
    :keyboard="!submitting"
    destroy-on-close
    @cancel="handleClose"
  >
    <template #title>
      <div class="modal-title-row">
        <span class="title-gem-seal">
          <Gem :size="15" />
        </span>
        <span class="title-main">小号元宝一键归集</span>
        <a-tag color="gold" class="title-tag">首乌丹定向交易 · 1% 商会税</a-tag>
      </div>
    </template>

    <!-- 一、执行结果明细视图 -->
    <div v-if="transferResult && resultMeta" class="transfer-layout">
      <section class="result-hero" :class="`result-hero--${resultMeta.tone}`">
        <div class="result-hero-left">
          <CheckCircle2 v-if="resultMeta.tone === 'ok'" :size="20" class="hero-icon-jade" />
          <AlertTriangle v-else-if="resultMeta.tone === 'warn'" :size="20" class="hero-icon-amber" />
          <XCircle v-else :size="20" class="hero-icon-err" />
          <div>
            <strong class="result-headline">{{ resultMeta.headline }}</strong>
            <div class="result-subline">
              目标大号：{{ plan.mainAccount?.label || transferResult.mainAccountId }}
              <template v-if="plan.mainAccount?.role">
                （{{ plan.mainAccount.role.nickname }} · 当前余额
                <span class="tabular-nums">{{ formatExactYuanbao(plan.mainAccount.role.yuanbao) }}</span> 元宝）
              </template>
            </div>
          </div>
        </div>
        <div class="result-tags">
          <a-tag color="success">成功 {{ resultMeta.okCount }}</a-tag>
          <a-tag v-if="resultMeta.skippedCount > 0" color="warning">跳过 {{ resultMeta.skippedCount }}</a-tag>
          <a-tag v-if="resultMeta.failedCount > 0" color="error">失败 {{ resultMeta.failedCount }}</a-tag>
        </div>
      </section>

      <!-- 结果核心数据总览 -->
      <div class="kpi-grid tabular-nums">
        <div class="kpi-card kpi-card--highlight">
          <span class="kpi-label">大号实际到账元宝</span>
          <strong class="kpi-value kpi-value--jade">
            +{{ formatExactYuanbao(transferResult.claimedYuanbao) }}
          </strong>
          <span class="kpi-unit">已自动从商会领取入账</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">小号总转出</span>
          <strong class="kpi-value">{{ formatExactYuanbao(transferResult.totalGross) }}</strong>
          <span class="kpi-unit">元宝</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">1% 商会手续费</span>
          <strong class="kpi-value kpi-value--muted">-{{ formatExactYuanbao(transferResult.totalFee) }}</strong>
          <span class="kpi-unit">元宝</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">理论净收元宝</span>
          <strong class="kpi-value kpi-value--gold">{{ formatExactYuanbao(transferResult.totalNet) }}</strong>
          <span class="kpi-unit">元宝</span>
        </div>
      </div>

      <!-- 首乌丹自动补给提示（若触发从仓库取出或商店铜币补买） -->
      <div v-if="resultMeta.supplyText" class="supply-banner">
        <Package :size="15" class="supply-icon" />
        <span>已自动完成首乌丹备货：{{ resultMeta.supplyText }}。</span>
      </div>

      <!-- 逐号执行明细列表 -->
      <section class="panel-section">
        <div class="section-head">
          <span class="step-index">明细</span>
          <strong class="section-title">逐号执行记录（共 {{ resultMeta.rows.length }} 个账号）</strong>
        </div>

        <div class="result-list">
          <div
            v-for="item in resultMeta.rows"
            :key="item.accountId"
            class="result-row"
            :class="`result-row--${item.status}`"
          >
            <div class="result-row-identity">
              <strong class="row-label">{{ item.label || item.accountId }}</strong>
              <span v-if="item.roleName" class="row-role">{{ item.roleName }}</span>
            </div>

            <div class="result-row-status">
              <a-tag v-if="item.status === 'ok'" color="success">成功</a-tag>
              <a-tag v-else-if="item.status === 'skipped'" color="warning">跳过</a-tag>
              <a-tag v-else color="error">失败</a-tag>
            </div>

            <div class="result-row-detail tabular-nums">
              <template v-if="item.status === 'ok'">
                <span>转出 <strong>{{ formatExactYuanbao(item.grossYuanbao) }}</strong></span>
                <span class="detail-sep">·</span>
                <span class="detail-fee">税 {{ formatExactYuanbao(item.feeYuanbao) }}</span>
                <span class="detail-sep">·</span>
                <span class="detail-net">实收 +{{ formatExactYuanbao(item.netYuanbao) }} 元宝</span>
              </template>
              <span v-else class="detail-reason">{{ item.reason || '未执行' }}</span>
            </div>
          </div>
        </div>
      </section>

      <div class="modal-footer-bar">
        <a-button @click="handleBackToPreview">
          <RefreshCw :size="13" />
          <span>返回查看余额</span>
        </a-button>
        <a-button type="primary" @click="handleClose">
          <ShieldCheck :size="14" />
          <span>完成关闭</span>
        </a-button>
      </div>
    </div>

    <!-- 二、确认预览与配置视图 -->
    <div v-else class="transfer-layout">
      <!-- 步骤 1 & 2：接收大号与小号保留额 -->
      <div class="config-deck">
        <section class="panel-section config-main">
          <div class="section-head">
            <span class="step-index">01</span>
            <strong class="section-title">选择目标接收大号</strong>
          </div>

          <a-select
            v-model:value="mainAccountId"
            placeholder="请选择接收元宝的大号"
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

          <div v-if="plan.mainAccount" class="receiver-card">
            <div class="receiver-left">
              <div class="receiver-name-row">
                <span
                  class="mini-role-badge"
                  :class="plan.mainAccount.roleTag === 'main' ? 'mini-role-badge--main' : 'mini-role-badge--alt'"
                >
                  <Crown v-if="plan.mainAccount.roleTag === 'main'" :size="10" />
                  <Users v-else :size="10" />
                  <span>{{ plan.mainAccount.roleTag === 'main' ? '大号' : '小号' }}</span>
                </span>
                <strong class="receiver-role">
                  {{
                    plan.mainAccount.role
                      ? `${plan.mainAccount.role.nickname} · ${formatSectName(plan.mainAccount.role.sect)} Lv.${plan.mainAccount.role.level}`
                      : plan.mainAccount.username || '尚未加载角色'
                  }}
                </strong>
                <a-tag :color="plan.mainOnlineReady ? 'success' : 'error'" class="compact-tag">
                  {{ plan.mainOnlineReady ? '在线就绪' : '未在线' }}
                </a-tag>
              </div>
              <div class="receiver-server">
                <Server :size="11" />
                <span>{{ formatServerHost(plan.mainAccount.serverUrl) }}</span>
              </div>
            </div>
            <div class="receiver-balance tabular-nums">
              <span class="balance-caption">当前余额</span>
              <strong class="balance-value">
                <Gem :size="12" class="gem-inline" />
                <span>{{ formatExactYuanbao(plan.mainCurrentYuanbao) }} 元宝</span>
              </strong>
            </div>
          </div>

          <div v-if="plan.mainAccount && !plan.mainOnlineReady" class="inline-alert inline-alert--warn">
            <AlertTriangle :size="14" />
            <span>目标大号当前未在线或未完成角色加载，请先在左侧列表连接大号后再执行归集。</span>
          </div>
        </section>

        <section class="panel-section config-reserve">
          <div class="section-head">
            <span class="step-index">02</span>
            <strong class="section-title">小号保留元宝数</strong>
          </div>

          <a-input-number
            v-model:value="reserveYuanbao"
            :min="0"
            :step="10"
            :precision="0"
            :disabled="submitting"
            addon-after="元宝"
            style="width: 100%"
          />

          <p class="reserve-hint">
            每个小号将至少保留上述元宝数额；剩余可转元宝需 ≥ 2（扣除 1% 向上取整商会税后大号净收 ≥ 1）才纳入归集。
          </p>
        </section>
      </div>

      <!-- 步骤 3：同区服小号明细清单 -->
      <section class="panel-section">
        <div class="section-head">
          <span class="step-index">03</span>
          <strong class="section-title">
            同区服小号列表
            <span class="title-count tabular-nums">
              （已勾选 {{ plan.summary.selectedCount }} / 可归集 {{ plan.summary.eligibleCount }} / 共 {{ plan.summary.totalAltCount }} 个）
            </span>
          </strong>

          <div class="head-actions">
            <a-button
              size="small"
              type="primary"
              ghost
              :disabled="plan.eligibleAltIds.length === 0 || submitting"
              @click="selectAllEligible"
            >
              全选可归集 ({{ plan.eligibleAltIds.length }})
            </a-button>
            <a-button
              size="small"
              :disabled="plan.checkedAltIds.length === 0 || submitting"
              @click="clearSelection"
            >
              清空
            </a-button>
          </div>
        </div>

        <div v-if="plan.altRows.length > 0" class="alt-ledger">
          <div class="alt-ledger-header">
            <div class="col-check">
              <a-checkbox
                :checked="allEligibleChecked"
                :indeterminate="indeterminateChecked"
                :disabled="plan.eligibleAltIds.length === 0 || submitting"
                @change="toggleSelectAllEligible"
              />
            </div>
            <div class="col-alt">小号备注 / 角色与状态</div>
            <div class="col-num">当前元宝</div>
            <div class="col-num">本次转出</div>
            <div class="col-num">1% 商会税</div>
            <div class="col-num">大号预计实收</div>
          </div>

          <div class="alt-ledger-body">
            <div
              v-for="row in plan.altRows"
              :key="row.accountId"
              class="alt-ledger-row tabular-nums"
              :class="{
                'alt-ledger-row--checked': row.checked,
                'alt-ledger-row--disabled': !row.eligible,
              }"
              @click="toggleAlt(row)"
            >
              <div class="col-check" @click.stop>
                <a-checkbox
                  :checked="row.checked"
                  :disabled="!row.eligible || submitting"
                  @change="toggleAlt(row)"
                />
              </div>

              <div class="col-alt">
                <div class="alt-title-line">
                  <strong class="alt-label" :title="row.label">{{ row.label }}</strong>
                  <span
                    class="alt-dot"
                    :class="row.onlineReady ? 'alt-dot--online' : 'alt-dot--offline'"
                  ></span>
                  <span class="alt-online-text">{{ row.onlineReady ? '在线' : '离线' }}</span>
                </div>
                <span class="alt-role-name">
                  {{ row.roleName || row.account.username || '未登录角色' }}
                </span>
              </div>

              <div class="col-num col-current">
                {{ row.onlineReady ? formatExactYuanbao(row.currentYuanbao) : '—' }}
              </div>

              <template v-if="row.eligible">
                <div class="col-num col-gross">{{ formatExactYuanbao(row.transferAmount) }}</div>
                <div class="col-num col-fee">-{{ formatExactYuanbao(row.feeYuanbao) }}</div>
                <div class="col-num col-net">+{{ formatExactYuanbao(row.netYuanbao) }}</div>
              </template>

              <div v-else class="col-disabled-reason">
                <a-tag class="reason-tag">{{ row.disabledReason }}</a-tag>
              </div>
            </div>
          </div>
        </div>

        <div v-else class="empty-alt-box">
          <Users :size="18" class="empty-alt-icon" />
          <span>当前目标大号所在区服暂无小号（roleTag 为小号的账号将自动列在此处）。</span>
        </div>

        <div v-if="plan.otherServerAltCount > 0" class="cross-server-note">
          已自动过滤 {{ plan.otherServerAltCount }} 个非同区服小号（商会定向交易仅限相同区服角色）。
        </div>
      </section>

      <!-- 底部汇总卡片与流程说明 -->
      <section class="summary-card">
        <div class="summary-metrics tabular-nums">
          <div class="summary-metric">
            <span class="summary-key">本次归集小号</span>
            <strong class="summary-val">{{ plan.summary.selectedCount }} 个</strong>
          </div>
          <div class="summary-metric">
            <span class="summary-key">总转出元宝</span>
            <strong class="summary-val">{{ formatExactYuanbao(plan.summary.totalGross) }}</strong>
          </div>
          <div class="summary-metric">
            <span class="summary-key">总手续费 (1%)</span>
            <strong class="summary-val summary-val--fee">-{{ formatExactYuanbao(plan.summary.totalFee) }}</strong>
          </div>
          <div class="summary-metric summary-metric--gold">
            <span class="summary-key">大号预计净收元宝</span>
            <strong class="summary-val summary-val--gold">
              +{{ formatExactYuanbao(plan.summary.totalNet) }}
            </strong>
            <span v-if="plan.mainAccount" class="summary-sub">
              预计余额 {{ formatExactYuanbao(plan.summary.projectedMainYuanbao) }}
            </span>
          </div>
        </div>

        <div class="workflow-note">
          <Info :size="14" class="workflow-note-icon" />
          <span>
            大号将自动备齐首乌丹（背包→仓库→商店铜币补买），逐一定向上架 1 个首乌丹由小号购买并领回，最后大号统一从商会领取元宝，全程自动暂停并在结束后恢复挂机。
          </span>
        </div>
      </section>

      <!-- 执行中提示或报错信息 -->
      <div v-if="submitting" class="inline-alert inline-alert--running">
        <Loader2 :size="15" class="icon-spin" />
        <span>正在安全停战、自动备齐首乌丹并逐号完成商会定向交易，请稍候…</span>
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
          <Gem :size="14" />
          <span>开始归集元宝</span>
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

.title-gem-seal {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  color: var(--gold-bright);
  background: linear-gradient(145deg, rgba(242, 211, 138, 0.22), rgba(226, 189, 107, 0.06));
  border: 1px solid rgba(242, 211, 138, 0.4);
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
  gap: 14px;
}

.config-deck {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(0, 0.95fr);
  gap: 12px;
}

.panel-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 13px 14px;
  border-radius: 10px;
  background: rgba(12, 13, 17, 0.64);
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
}

.receiver-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 11px;
  border-radius: 8px;
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.09), rgba(20, 22, 29, 0.72));
  border: 1px solid rgba(226, 189, 107, 0.24);
}

.receiver-left {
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
  background: rgba(108, 203, 95, 0.14);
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

.receiver-server {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-muted);
}

.receiver-balance {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  flex-shrink: 0;
}

.balance-caption {
  font-size: 10.5px;
  color: var(--text-muted);
}

.balance-value {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 13.5px;
  color: var(--gold-bright);
}

.gem-inline {
  color: var(--gold-bright);
  flex-shrink: 0;
}

.reserve-hint {
  margin: 0;
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.55;
}

/* 同区服小号账本清单 */
.alt-ledger {
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  background: rgba(10, 11, 15, 0.68);
  overflow: hidden;
}

.alt-ledger-header,
.alt-ledger-row {
  display: grid;
  grid-template-columns: 34px minmax(0, 1.8fr) 86px 86px 84px 96px;
  align-items: center;
  gap: 8px;
  padding: 8px 11px;
}

.alt-ledger-header {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.03);
  border-bottom: 1px solid var(--border-subtle);
}

.alt-ledger-body {
  max-height: 232px;
  overflow-y: auto;
}

.alt-ledger-row {
  font-size: 12px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.045);
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}

.alt-ledger-row:last-child {
  border-bottom: none;
}

.alt-ledger-row:not(.alt-ledger-row--disabled):hover {
  background: rgba(255, 255, 255, 0.04);
}

.alt-ledger-row--checked {
  background: rgba(226, 189, 107, 0.09);
  box-shadow: inset 3px 0 0 var(--gold);
}

.alt-ledger-row--disabled {
  opacity: 0.54;
  cursor: not-allowed;
  background: rgba(255, 255, 255, 0.012);
}

.col-check {
  display: flex;
  justify-content: center;
}

.col-alt {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.alt-title-line {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.alt-label {
  font-size: 12.5px;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.alt-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.alt-dot--online {
  background: var(--jade);
  box-shadow: 0 0 6px rgba(108, 203, 95, 0.65);
}

.alt-dot--offline {
  background: var(--slate-muted);
}

.alt-online-text {
  font-size: 10.5px;
  color: var(--text-muted);
  flex-shrink: 0;
}

.alt-role-name {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.col-num {
  text-align: right;
  white-space: nowrap;
}

.col-current {
  color: var(--text-secondary);
}

.col-gross {
  color: var(--text-primary);
  font-weight: 600;
}

.col-fee {
  color: var(--amber);
}

.col-net {
  color: var(--gold-bright);
  font-weight: 700;
}

.col-disabled-reason {
  grid-column: span 3;
  display: flex;
  justify-content: flex-end;
}

.reason-tag {
  margin-inline-end: 0;
  color: var(--text-secondary);
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(255, 255, 255, 0.12);
  font-size: 11px;
}

.empty-alt-box {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 22px 14px;
  border-radius: 8px;
  border: 1px dashed var(--border-default);
  color: var(--text-muted);
  font-size: 12px;
}

.empty-alt-icon {
  color: var(--gold);
}

.cross-server-note {
  font-size: 11px;
  color: var(--text-muted);
}

/* 底部汇总卡片 */
.summary-card {
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding: 13px 14px;
  border-radius: 10px;
  background:
    radial-gradient(360px 120px at 100% 0%, rgba(226, 189, 107, 0.14), transparent 72%),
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
  background: rgba(11, 12, 16, 0.58);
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

.summary-val--fee {
  color: var(--amber);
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

/* 执行结果视图 */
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

.kpi-card--highlight {
  background: linear-gradient(135deg, rgba(108, 203, 95, 0.14), rgba(15, 17, 22, 0.85));
  border-color: rgba(108, 203, 95, 0.38);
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

.kpi-value--gold {
  color: var(--gold-bright);
}

.kpi-value--muted {
  color: var(--amber);
}

.kpi-unit {
  font-size: 10.5px;
  color: var(--text-muted);
}

.supply-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 8px;
  background: rgba(226, 189, 107, 0.1);
  border: 1px solid rgba(226, 189, 107, 0.32);
  color: #fff0c6;
  font-size: 12px;
}

.supply-icon {
  color: var(--gold-bright);
  flex-shrink: 0;
}

.result-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 240px;
  overflow-y: auto;
}

.result-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 11px;
  border-radius: 7px;
  background: rgba(15, 16, 22, 0.75);
  border: 1px solid var(--border-subtle);
  font-size: 12px;
}

.result-row--ok {
  border-left: 3px solid var(--jade);
}

.result-row--skipped {
  border-left: 3px solid var(--amber);
}

.result-row--failed {
  border-left: 3px solid var(--cinnabar-strong);
}

.result-row-identity {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.row-label {
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row-role {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

.result-row-status {
  flex-shrink: 0;
}

.result-row-detail {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.detail-sep {
  color: var(--text-muted);
}

.detail-fee {
  color: var(--amber);
}

.detail-net {
  color: var(--gold-bright);
  font-weight: 600;
}

.detail-reason {
  color: var(--text-secondary);
  white-space: normal;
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

@media (max-width: 720px) {
  .config-deck,
  .summary-metrics,
  .kpi-grid {
    grid-template-columns: 1fr;
  }
}
</style>
