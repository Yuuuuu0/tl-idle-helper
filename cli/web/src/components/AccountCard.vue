<script setup>
/**
 * 单个账号矩阵卡片组件
 * 展示角色定位（大号/小号）、连接与托管状态、让位计时/倒计时恢复条、认证失效告警、
 * 实时资产与每小时收益，以及卡片级一键快捷控制。
 */
import { computed, ref } from 'vue';
import {
  AlertTriangle,
  AppWindow,
  ArrowRightLeft,
  Clock,
  Coins,
  Crown,
  Edit3,
  ExternalLink,
  Gem,
  KeyRound,
  Loader2,
  MapPin,
  Pause,
  Play,
  Power,
  RotateCcw,
  Server,
  ShieldAlert,
  Swords,
  Trash2,
  Users,
  WifiOff,
} from 'lucide-vue-next';
import { CONNECTION_STATE_META } from '../constants/matrix.js';
import {
  formatCoins,
  formatCompactNumber,
  formatDuration,
  formatExactYuanbao,
  formatFragmentRate,
  formatSectName,
  formatServerHost,
  formatStatsCoins,
} from '../utils/format.js';

const props = defineProps({
  account: {
    type: Object,
    required: true,
  },
  selected: {
    type: Boolean,
    default: false,
  },
  compact: {
    type: Boolean,
    default: false,
  },
  busy: {
    type: Boolean,
    default: false,
  },
  nowTick: {
    type: Number,
    required: true,
  },
});

const emit = defineEmits(['select', 'action', 'takeover', 'edit', 'delete']);

const keepDataOnDelete = ref(false);

const stateMeta = computed(() => {
  return CONNECTION_STATE_META[props.account.connectionState] || CONNECTION_STATE_META.disconnected;
});

const isOnline = computed(() => props.account.connectionState === 'online');
const isConnecting = computed(
  () => props.account.connectionState === 'connecting' || props.account.connectionState === 'reconnecting',
);
const isYielded = computed(() => props.account.connectionState === 'yielded');
const isTakeoverActive = computed(() => isYielded.value && Boolean(props.account.takeoverActive));
const isAuthFailed = computed(() => props.account.connectionState === 'auth_failed');

const stateBadgeLabel = computed(() => {
  return isTakeoverActive.value ? '弹窗接管' : stateMeta.value.label;
});

const exactYuanbaoText = computed(() => {
  return formatExactYuanbao(props.account.role?.yuanbao);
});

const hasYuanbao = computed(() => {
  return Math.floor(Number(props.account.role?.yuanbao) || 0) > 0;
});

const compactGoldText = computed(() => {
  return formatStatsCoins(props.account.role?.money);
});

const exactGoldText = computed(() => {
  return formatCoins(props.account.role?.money);
});

const hasGold = computed(() => {
  return Math.floor(Number(props.account.role?.money) || 0) > 0;
});

const roleHeadline = computed(() => {
  const role = props.account.role;
  if (!role) return '';
  return `${role.nickname} · ${formatSectName(role.sect)} · Lv.${role.level}`;
});

const netGoldPerHour = computed(() => {
  const inc = props.account.incomePerHour;
  if (!inc) return null;
  return (Number(inc.gold) || 0) - (Number(inc.potionCost) || 0);
});

const yieldStatusText = computed(() => {
  if (!isYielded.value) return '';
  const parts = [];
  if (props.account.yieldedAt) {
    parts.push(`已让位 ${formatDuration(Math.max(0, props.nowTick - props.account.yieldedAt))}`);
  } else {
    parts.push('顶号让位中');
  }
  if (props.account.yieldResumeAt && props.account.yieldAutoResumeMinutes > 0) {
    const remain = props.account.yieldResumeAt - props.nowTick;
    parts.push(remain > 0 ? `自动接回倒计时 ${formatDuration(remain)}` : '即将尝试自动接回');
  } else {
    parts.push('仅手动恢复');
  }
  return parts.join(' · ');
});

const battleStageLabel = computed(() => {
  const stage = props.account.battleStage;
  if (!isOnline.value) return '';
  if (stage === 'running' || stage === 'fighting' || stage === 'battle') return '战斗中';
  return '待命';
});

function handleConfirmDelete() {
  emit('delete', props.account.id, keepDataOnDelete.value);
  keepDataOnDelete.value = false;
}
</script>

<template>
  <article
    class="account-card"
    :class="{
      'account-card--selected': selected,
      'account-card--compact': compact,
      'account-card--yielded': isYielded,
      'account-card--auth-failed': isAuthFailed,
    }"
    role="button"
    tabindex="0"
    :aria-selected="selected"
    @click="emit('select', account.id)"
    @keydown.enter.self="emit('select', account.id)"
  >
    <!-- 顶部选中鎏金光条 -->
    <div v-if="selected" class="selected-accent" aria-hidden="true"></div>

    <!-- 行 1：大号/小号徽标 + 备注名 + 连接状态胶囊 -->
    <div class="card-head">
      <div class="card-identity">
        <span
          class="role-badge"
          :class="account.roleTag === 'main' ? 'role-badge--main' : 'role-badge--alt'"
        >
          <Crown v-if="account.roleTag === 'main'" :size="11" />
          <Users v-else :size="11" />
          <span>{{ account.roleTag === 'main' ? '大号 MAIN' : '小号 ALT' }}</span>
        </span>
        <div class="account-name-wrap">
          <span class="account-label" :title="account.label">{{ account.label }}</span>
          <span class="account-username" :title="account.username">{{ account.username || '未填账号' }}</span>
        </div>
      </div>

      <span
        class="state-pill"
        :class="isTakeoverActive ? 'state-pill--takeover' : `state-pill--${stateMeta.tone}`"
      >
        <Loader2 v-if="isConnecting" :size="11" class="icon-spin" />
        <ShieldAlert v-else-if="isAuthFailed" :size="11" />
        <AppWindow v-else-if="isTakeoverActive" :size="11" />
        <ArrowRightLeft v-else-if="isYielded" :size="11" />
        <WifiOff v-else-if="account.connectionState === 'disconnected'" :size="11" />
        <span v-else class="status-beacon" :class="`status-beacon--${stateMeta.tone}`"></span>
        <span>{{ stateBadgeLabel }}</span>
      </span>
    </div>

    <!-- 行 2：角色身份、资产徽标（紧凑模式展示金币与元宝，标准模式展示元宝）与当前地图 -->
    <div v-if="account.role" class="role-meta">
      <div class="role-meta-top">
        <span class="role-headline" :title="roleHeadline">{{ roleHeadline }}</span>
        <div class="role-currency-badges tabular-nums">
          <span
            v-if="compact"
            class="gold-badge"
            :class="{ 'gold-badge--zero': !hasGold }"
            :title="`当前角色精确金币：${exactGoldText}`"
          >
            <Coins :size="10" class="gold-badge-icon" />
            <span>{{ compactGoldText }}</span>
          </span>
          <span
            class="yuanbao-badge"
            :class="{ 'yuanbao-badge--zero': !hasYuanbao }"
            :title="`当前角色精确元宝：${exactYuanbaoText} 元宝`"
          >
            <Gem :size="compact ? 10 : 11" class="yuanbao-badge-icon" />
            <span>{{ exactYuanbaoText }} 元宝</span>
          </span>
        </div>
      </div>
      <div class="role-meta-sub">
        <span class="map-chip" :title="account.role.mapName || `地图 #${account.role.mapId}`">
          <MapPin :size="11" />
          <span>{{ account.role.mapName || `地图 #${account.role.mapId}` }}</span>
        </span>
        <span
          v-if="battleStageLabel"
          class="stage-tag"
          :class="battleStageLabel === '战斗中' ? 'stage-tag--active' : ''"
        >
          {{ battleStageLabel }}
        </span>
        <span v-if="account.role.combatPower" class="combat-power tabular-nums" title="当前战力">
          <Swords :size="10" />
          {{ formatCompactNumber(account.role.combatPower) }}
        </span>
        <span class="server-tag" :title="account.serverUrl">{{ formatServerHost(account.serverUrl) }}</span>
      </div>
    </div>

    <div v-else class="role-meta role-meta--offline">
      <div class="role-meta-sub">
        <span class="map-chip">
          <Server :size="11" />
          <span>{{ formatServerHost(account.serverUrl) }}</span>
        </span>
        <span class="stage-tag">
          {{ account.authType === 'session' ? 'OAuth Session' : '账密直连' }}
        </span>
      </div>
    </div>

    <!-- 弹窗接管醒目控制条 -->
    <div v-if="isTakeoverActive" class="tactical-banner tactical-banner--takeover" @click.stop>
      <div class="tactical-banner-info">
        <AppWindow :size="13" class="banner-icon" />
        <span>弹窗接管中 · 关闭游戏窗口自动恢复托管</span>
      </div>
      <div class="tactical-banner-actions">
        <a-tooltip title="聚焦已打开的游戏窗口，若窗口丢失将自动重新打开">
          <a-button
            size="small"
            class="takeover-reopen-btn"
            :loading="busy"
            @click="emit('takeover', account.id)"
          >
            <ExternalLink :size="12" />
            <span>聚焦 / 重开窗口</span>
          </a-button>
        </a-tooltip>
        <a-button
          size="small"
          type="primary"
          class="yield-resume-btn"
          :loading="busy"
          @click="emit('action', account.id, 'resume')"
        >
          <RotateCcw :size="12" />
          <span>立即收回托管</span>
        </a-button>
      </div>
    </div>

    <!-- 顶号让位醒目控制条 -->
    <div v-else-if="isYielded" class="tactical-banner tactical-banner--yield" @click.stop>
      <div class="tactical-banner-info">
        <Clock :size="13" class="banner-icon" />
        <span class="tabular-nums">{{ yieldStatusText }}</span>
      </div>
      <a-button
        size="small"
        type="primary"
        class="yield-resume-btn"
        :loading="busy"
        @click="emit('action', account.id, 'resume')"
      >
        <RotateCcw :size="12" />
        <span>立即恢复接管</span>
      </a-button>
    </div>

    <!-- 认证失效醒目修复条 -->
    <div v-else-if="isAuthFailed" class="tactical-banner tactical-banner--err" @click.stop>
      <div class="tactical-banner-info">
        <AlertTriangle :size="13" class="banner-icon" />
        <span :title="account.connectionError">
          {{ account.connectionError || '登录凭证或 SessionToken 已失效' }}
        </span>
      </div>
      <a-button
        size="small"
        danger
        type="primary"
        @click="emit('edit', account, { focusCredentials: true })"
      >
        <KeyRound :size="12" />
        <span>更新凭证</span>
      </a-button>
    </div>

    <!-- 实时托管状态与 reason -->
    <div class="autopilot-strip">
      <span
        class="auto-pill"
        :class="account.autopilotEnabled && isOnline ? 'auto-pill--on' : 'auto-pill--off'"
      >
        {{ account.autopilotEnabled ? '托管中' : '已暂停' }}
      </span>
      <a-tooltip :title="account.reason || account.connectionError || '等待运行状态'">
        <span class="auto-reason">
          {{ account.reason || account.connectionError || '等待连接与策略调度' }}
        </span>
      </a-tooltip>
    </div>

    <!-- 资产与单号每小时收益摘要（标准视图展示） -->
    <div v-if="!compact" class="metrics-grid tabular-nums">
      <div class="metric-box">
        <span class="metric-key">金币 / 精确元宝</span>
        <span class="metric-val" :title="account.role ? formatCoins(account.role.money) : '—'">
          {{ account.role ? formatStatsCoins(account.role.money) : '—' }}
        </span>
        <span
          class="metric-sub"
          :class="{ 'metric-sub--yuanbao': account.role && hasYuanbao }"
          :title="account.role ? `${exactYuanbaoText} 元宝` : '未登录'"
        >
          <Gem v-if="account.role" :size="10" class="inline-coin-icon" />
          <span>{{ account.role ? `${exactYuanbaoText} 元宝` : '未登录' }}</span>
        </span>
      </div>

      <div class="metric-box">
        <span class="metric-key">经验 / 净金(时)</span>
        <span class="metric-val metric-val--gold">
          {{ account.incomePerHour ? formatCompactNumber(account.incomePerHour.exp) : '—' }}
        </span>
        <span class="metric-sub">
          <Coins :size="10" class="inline-coin-icon" />
          {{ netGoldPerHour != null ? formatStatsCoins(netGoldPerHour) : '—' }}
        </span>
      </div>

      <div class="metric-box">
        <span class="metric-key">碎片(棉 / 秘)</span>
        <span class="metric-val">
          {{ account.incomePerHour ? formatFragmentRate(account.incomePerHour.cotton) : '—' }}
          <span class="metric-slash">/</span>
          {{ account.incomePerHour ? formatFragmentRate(account.incomePerHour.mithril) : '—' }}
        </span>
        <span class="metric-sub">每小时掉落</span>
      </div>
    </div>

    <!-- 底部卡片级快捷控制栏 -->
    <div class="card-footer" @click.stop>
      <div class="card-footer-left">
        <a-tooltip :title="!isOnline ? '账号在线后可启停托管' : account.autopilotEnabled ? '暂停自动托管' : '开始自动托管'">
          <a-button
            size="small"
            :type="account.autopilotEnabled && isOnline ? 'default' : 'primary'"
            :ghost="!(account.autopilotEnabled && isOnline) && isOnline"
            :disabled="!isOnline || busy"
            @click="emit('action', account.id, account.autopilotEnabled ? 'pauseAutopilot' : 'startAutopilot')"
          >
            <Pause v-if="account.autopilotEnabled" :size="12" />
            <Play v-else :size="12" />
            <span>{{ account.autopilotEnabled ? '暂停托管' : '开始托管' }}</span>
          </a-button>
        </a-tooltip>

        <a-tooltip
          v-if="isOnline || isConnecting"
          title="停战让位并免登弹窗打开游戏，关闭游戏窗口自动恢复托管"
        >
          <a-button
            size="small"
            class="takeover-trigger-btn"
            :loading="busy"
            @click="emit('takeover', account.id)"
          >
            <AppWindow :size="12" />
            <span>弹窗接管</span>
          </a-button>
        </a-tooltip>
        <a-button
          v-else-if="isYielded"
          size="small"
          :loading="busy"
          @click="emit('action', account.id, 'resume')"
        >
          <RotateCcw :size="12" />
          <span>{{ isTakeoverActive ? '收回托管' : '恢复接管' }}</span>
        </a-button>
        <a-button
          v-else-if="isAuthFailed"
          size="small"
          danger
          @click="emit('edit', account, { focusCredentials: true })"
        >
          <KeyRound :size="12" />
          <span>更新凭证</span>
        </a-button>
        <a-button
          v-else
          size="small"
          :loading="busy"
          @click="emit('action', account.id, 'connect')"
        >
          <Power :size="12" />
          <span>连接</span>
        </a-button>
      </div>

      <div class="card-footer-right">
        <a-tooltip title="编辑账号与连接设置">
          <a-button size="small" type="text" @click="emit('edit', account)">
            <Edit3 :size="13" />
          </a-button>
        </a-tooltip>

        <a-popconfirm
          placement="topRight"
          ok-text="确认删除"
          cancel-text="取消"
          :ok-button-props="{ danger: true }"
          @confirm="handleConfirmDelete"
        >
          <template #title>
            <div class="delete-confirm-title">确认删除账号「{{ account.label }}」？</div>
          </template>
          <template #description>
            <div class="delete-confirm-desc" @click.stop>
              <div>删除后将立即断开该账号连接。</div>
              <a-checkbox v-model:checked="keepDataOnDelete" style="margin-top: 6px">
                保留历史策略与日志数据
              </a-checkbox>
            </div>
          </template>
          <a-tooltip title="删除账号">
            <a-button size="small" type="text" danger>
              <Trash2 :size="13" />
            </a-button>
          </a-tooltip>
        </a-popconfirm>
      </div>
    </div>
  </article>
</template>

<style scoped>
.account-card {
  position: relative;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  gap: 9px;
  padding: 12px 13px;
  border-radius: var(--radius-md);
  background: linear-gradient(180deg, #1d1f26 0%, #181a20 100%);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
  overflow: hidden;
  transition:
    border-color 0.2s var(--ease-out-expo),
    background 0.2s var(--ease-out-expo),
    box-shadow 0.2s var(--ease-out-expo),
    transform 0.2s var(--ease-out-expo);
}

.account-card--compact {
  gap: 6px;
  padding: 9px 11px;
}

.account-card--compact .role-meta {
  padding: 5px 8px;
  gap: 3px;
}

.account-card--compact .role-meta-top {
  flex-wrap: wrap;
  row-gap: 4px;
}

.account-card--compact .role-headline {
  flex: 1 1 76px;
}

.account-card--compact .yuanbao-badge {
  padding: 1px 6px;
  font-size: 10.5px;
  gap: 3px;
}

.account-card--compact .card-footer {
  padding-top: 6px;
}

.account-card:hover {
  border-color: var(--border-default);
  background: linear-gradient(180deg, #22252e 0%, #1b1d24 100%);
}

.account-card--selected {
  border-color: var(--border-gold);
  background:
    radial-gradient(280px 110px at 0% 0%, rgba(226, 189, 107, 0.11), transparent 72%),
    linear-gradient(180deg, #23211c 0%, #191a20 100%);
  box-shadow: 0 8px 26px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(226, 189, 107, 0.18);
}

.account-card--yielded {
  border-color: rgba(255, 180, 84, 0.38);
}

.account-card--auth-failed {
  border-color: rgba(255, 107, 122, 0.42);
}

.selected-accent {
  position: absolute;
  left: 0;
  top: 10px;
  bottom: 10px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: linear-gradient(180deg, var(--gold-bright), var(--gold-dim));
  box-shadow: 0 0 10px rgba(226, 189, 107, 0.55);
}

.card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.card-identity {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.role-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 5px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  flex-shrink: 0;
}

.role-badge--main {
  color: #1f1703;
  background: linear-gradient(135deg, #f3d58c 0%, #d4ab53 100%);
  box-shadow: 0 2px 8px rgba(226, 189, 107, 0.25);
}

.role-badge--alt {
  color: #b5d8c8;
  background: rgba(108, 203, 95, 0.12);
  border: 1px solid rgba(108, 203, 95, 0.28);
}

.account-name-wrap {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.account-label {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 1.25;
}

.account-username {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 1.2;
}

.state-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}

.state-pill--ok {
  color: var(--jade);
  background: var(--jade-soft);
  border: 1px solid rgba(108, 203, 95, 0.26);
}

.state-pill--warn {
  color: var(--amber);
  background: var(--amber-soft);
  border: 1px solid rgba(255, 180, 84, 0.28);
}

.state-pill--yield {
  color: var(--amber);
  background: rgba(255, 180, 84, 0.18);
  border: 1px solid rgba(255, 180, 84, 0.42);
}

.state-pill--takeover {
  color: #ffe3a3;
  background: linear-gradient(135deg, rgba(255, 180, 84, 0.24), rgba(226, 189, 107, 0.14));
  border: 1px solid rgba(242, 211, 138, 0.5);
  box-shadow: 0 0 12px rgba(255, 180, 84, 0.14);
}

.state-pill--err {
  color: var(--cinnabar);
  background: var(--cinnabar-soft);
  border: 1px solid rgba(255, 140, 152, 0.35);
}

.state-pill--muted {
  color: var(--slate-muted);
  background: var(--slate-soft);
  border: 1px solid rgba(138, 143, 155, 0.22);
}

/* 角色与地图行 */
.role-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(11, 12, 16, 0.56);
  border: 1px solid rgba(255, 255, 255, 0.045);
}

.role-meta-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.role-headline {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-primary);
  min-width: 0;
  flex: 1 1 auto;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.role-currency-badges {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  flex-shrink: 0;
  margin-left: auto;
  max-width: 100%;
}

.combat-power {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  color: var(--gold);
  flex-shrink: 0;
}

.gold-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.01em;
  color: #ffe2b8;
  background: linear-gradient(135deg, rgba(255, 180, 84, 0.21) 0%, rgba(196, 122, 42, 0.1) 100%);
  border: 1px solid rgba(255, 180, 84, 0.42);
  box-shadow: inset 0 1px 0 rgba(255, 236, 204, 0.16);
  flex-shrink: 0;
  white-space: nowrap;
}

.gold-badge-icon {
  color: var(--amber);
  flex-shrink: 0;
}

.gold-badge--zero {
  color: var(--text-muted);
  font-weight: 500;
  background: rgba(255, 255, 255, 0.04);
  border-color: rgba(255, 255, 255, 0.08);
  box-shadow: none;
}

.gold-badge--zero .gold-badge-icon {
  color: var(--text-muted);
}

.yuanbao-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.01em;
  color: #fff1c7;
  background: linear-gradient(135deg, rgba(242, 211, 138, 0.22) 0%, rgba(212, 171, 83, 0.1) 100%);
  border: 1px solid rgba(242, 211, 138, 0.44);
  box-shadow: inset 0 1px 0 rgba(255, 246, 219, 0.18);
  flex-shrink: 0;
  white-space: nowrap;
}

.yuanbao-badge-icon {
  color: var(--gold-bright);
  flex-shrink: 0;
}

.yuanbao-badge--zero {
  color: var(--text-muted);
  font-weight: 500;
  background: rgba(255, 255, 255, 0.04);
  border-color: rgba(255, 255, 255, 0.08);
  box-shadow: none;
}

.yuanbao-badge--zero .yuanbao-badge-icon {
  color: var(--text-muted);
}

.role-meta-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-secondary);
  min-width: 0;
}

.map-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.stage-tag {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  background: rgba(255, 255, 255, 0.06);
  color: var(--text-secondary);
  flex-shrink: 0;
}

.stage-tag--active {
  color: var(--jade);
  background: rgba(108, 203, 95, 0.14);
}

.server-tag {
  margin-left: auto;
  font-size: 10.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 让位 / 认证失效高优先级条 */
.tactical-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  font-size: 11.5px;
}

.tactical-banner--yield {
  background: linear-gradient(90deg, rgba(255, 180, 84, 0.16), rgba(255, 180, 84, 0.06));
  border: 1px solid rgba(255, 180, 84, 0.36);
  color: #ffd399;
}

.tactical-banner--takeover {
  flex-direction: column;
  align-items: stretch;
  gap: 7px;
  padding: 8px 10px;
  background: linear-gradient(135deg, rgba(255, 180, 84, 0.18) 0%, rgba(226, 189, 107, 0.07) 100%);
  border: 1px solid rgba(242, 211, 138, 0.44);
  color: #ffe2a8;
  box-shadow: inset 0 1px 0 rgba(255, 240, 198, 0.12);
}

.tactical-banner--takeover .tactical-banner-info span {
  white-space: normal;
  line-height: 1.35;
}

.tactical-banner-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}

.takeover-reopen-btn {
  border-color: rgba(242, 211, 138, 0.38) !important;
  background: rgba(22, 20, 16, 0.65) !important;
  color: #fff1c7 !important;
}

.takeover-reopen-btn:hover {
  border-color: rgba(242, 211, 138, 0.72) !important;
  background: rgba(226, 189, 107, 0.18) !important;
}

.tactical-banner--err {
  background: linear-gradient(90deg, rgba(255, 107, 122, 0.17), rgba(255, 107, 122, 0.06));
  border: 1px solid rgba(255, 107, 122, 0.38);
  color: #ffb8c0;
}

.tactical-banner-info {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.tactical-banner-info span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.banner-icon {
  flex-shrink: 0;
}

.yield-resume-btn {
  flex-shrink: 0;
}

/* 托管实时说明 */
.autopilot-strip {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.auto-pill {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 600;
  flex-shrink: 0;
}

.auto-pill--on {
  color: var(--jade);
  background: rgba(108, 203, 95, 0.14);
}

.auto-pill--off {
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.06);
}

.auto-reason {
  font-size: 11.5px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 资产与收益三栏 */
.metrics-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}

.metric-box {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 6px 7px;
  border-radius: 6px;
  background: rgba(12, 13, 17, 0.48);
  border: 1px solid rgba(255, 255, 255, 0.04);
  min-width: 0;
}

.metric-key {
  font-size: 10px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.metric-val {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.metric-val--gold {
  color: var(--gold-bright);
}

.metric-slash {
  color: var(--text-muted);
  margin: 0 2px;
}

.metric-sub {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.metric-sub--yuanbao {
  color: var(--gold-bright);
  font-weight: 500;
}

.inline-coin-icon {
  color: var(--gold);
  flex-shrink: 0;
}

.takeover-trigger-btn:not(:disabled) {
  border-color: rgba(226, 189, 107, 0.36) !important;
  color: #f6e4b6 !important;
}

.takeover-trigger-btn:not(:disabled):hover {
  border-color: rgba(242, 211, 138, 0.72) !important;
  background: rgba(226, 189, 107, 0.16) !important;
  color: #fff6dc !important;
}

/* 底部快捷控制 */
.card-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.card-footer-left {
  display: flex;
  align-items: center;
  gap: 6px;
}

.card-footer-right {
  display: flex;
  align-items: center;
  gap: 2px;
}

.delete-confirm-title {
  font-weight: 600;
}

.delete-confirm-desc {
  font-size: 12px;
  color: var(--text-secondary);
}
</style>
