<script setup>
/**
 * 顶部多账号矩阵指挥总览条
 * 展示品牌印记、实时 WebSocket 链路状态、全局聚合每小时产能指标以及批量克隆/新增账号入口。
 */
import { computed } from 'vue';
import {
  Activity,
  ArrowRightLeft,
  Coins,
  Copy,
  FolderArchive,
  Gem,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-vue-next';
import {
  formatCompactNumber,
  formatFragmentRate,
  formatStatsCoins,
} from '../utils/format.js';

const props = defineProps({
  metrics: {
    type: Object,
    required: true,
  },
  wsStatus: {
    type: String,
    default: 'connecting',
  },
  accountCount: {
    type: Number,
    default: 0,
  },
});

const emit = defineEmits(['open-create', 'open-clone', 'open-backup', 'open-script-update', 'quick-filter']);

const wsMeta = computed(() => {
  if (props.wsStatus === 'connected') {
    return { label: '实时同步', tone: 'ok' };
  }
  if (props.wsStatus === 'reconnecting' || props.wsStatus === 'connecting') {
    return { label: '连接指挥链路', tone: 'warn' };
  }
  return { label: '链路中断', tone: 'err' };
});

const netGoldTooltip = computed(() => {
  const gross = formatStatsCoins(props.metrics.totalGrossGoldPerHour);
  const potion = formatStatsCoins(props.metrics.totalPotionCostPerHour);
  return `全矩阵毛金币 ${gross}/时 − 药费 ${potion}/时`;
});
</script>

<template>
  <header class="matrix-header">
    <!-- 左侧品牌标识与实时链路状态 -->
    <div class="brand-cluster">
      <div class="brand-seal" aria-hidden="true">
        <Layers :size="18" :stroke-width="2" />
      </div>
      <div class="brand-copy">
        <div class="brand-title-row">
          <h1 class="brand-title">天龙挂机助手</h1>
          <span class="brand-divider" aria-hidden="true"></span>
          <span class="brand-tag">MATRIX CONSOLE</span>
        </div>
        <div class="ws-pill" :class="`ws-pill--${wsMeta.tone}`">
          <Wifi v-if="wsMeta.tone === 'ok'" :size="12" />
          <Loader2 v-else-if="wsMeta.tone === 'warn'" :size="12" class="icon-spin" />
          <WifiOff v-else :size="12" />
          <span>{{ wsMeta.label }}</span>
        </div>
      </div>
    </div>

    <!-- 中央全局矩阵产能总览条 -->
    <div class="telemetry-ribbon" role="region" aria-label="全局矩阵产能总览">
      <button
        type="button"
        class="telemetry-cell telemetry-cell--interactive"
        title="点击查看全部账号"
        @click="emit('quick-filter', 'all')"
      >
        <span class="telemetry-label">
          <Activity :size="12" class="telemetry-icon telemetry-icon--jade" />
          在线 / 托管
        </span>
        <div class="telemetry-value tabular-nums">
          <strong class="text-jade">{{ metrics.onlineCount }}</strong>
          <span class="value-sep">/</span>
          <span>{{ metrics.totalCount }}</span>
          <span class="sub-chip">托管 {{ metrics.autopilotCount }}</span>
        </div>
      </button>

      <button
        type="button"
        class="telemetry-cell telemetry-cell--interactive"
        :class="{ 'telemetry-cell--highlight-yield': metrics.yieldedCount > 0 || metrics.alertCount > 0 }"
        title="点击筛选让位与异常账号"
        @click="emit('quick-filter', 'attention')"
      >
        <span class="telemetry-label">
          <ArrowRightLeft :size="12" class="telemetry-icon telemetry-icon--amber" />
          让位 / 告警
        </span>
        <div class="telemetry-value tabular-nums">
          <strong :class="metrics.yieldedCount > 0 ? 'text-amber' : 'text-muted'">
            {{ metrics.yieldedCount }}
          </strong>
          <span class="value-sep">/</span>
          <strong :class="metrics.alertCount > 0 ? 'text-err' : 'text-muted'">
            {{ metrics.alertCount }}
          </strong>
        </div>
      </button>

      <div class="telemetry-divider" aria-hidden="true"></div>

      <div class="telemetry-cell">
        <span class="telemetry-label">
          <Zap :size="12" class="telemetry-icon telemetry-icon--gold" />
          总经验 / 时
        </span>
        <div class="telemetry-value tabular-nums">
          <strong class="text-gold">{{ formatCompactNumber(metrics.totalExpPerHour) }}</strong>
        </div>
      </div>

      <a-tooltip :title="netGoldTooltip">
        <div class="telemetry-cell">
          <span class="telemetry-label">
            <Coins :size="12" class="telemetry-icon telemetry-icon--gold" />
            总净金 / 时
          </span>
          <div class="telemetry-value tabular-nums">
            <strong :class="metrics.totalNetGoldPerHour < 0 ? 'text-err' : 'text-gold'">
              {{ formatStatsCoins(metrics.totalNetGoldPerHour) }}
            </strong>
          </div>
        </div>
      </a-tooltip>

      <div class="telemetry-cell">
        <span class="telemetry-label">
          <Sparkles :size="12" class="telemetry-icon telemetry-icon--jade" />
          棉布碎片 / 时
        </span>
        <div class="telemetry-value tabular-nums">
          <strong>{{ formatFragmentRate(metrics.totalCottonPerHour) }}</strong>
        </div>
      </div>

      <div class="telemetry-cell">
        <span class="telemetry-label">
          <Gem :size="12" class="telemetry-icon telemetry-icon--jade" />
          秘银碎片 / 时
        </span>
        <div class="telemetry-value tabular-nums">
          <strong>{{ formatFragmentRate(metrics.totalMithrilPerHour) }}</strong>
        </div>
      </div>
    </div>

    <!-- 右侧矩阵级主操作按钮 -->
    <div class="header-actions">
      <a-tooltip title="从上游 GitHub 手动检查并更新 tl-autopilot.user.js 挂机脚本（无感热重载不断线）">
        <a-button @click="emit('open-script-update')">
          <RefreshCw :size="14" />
          <span>更新脚本</span>
        </a-button>
      </a-tooltip>
      <a-tooltip title="导出全矩阵编队与策略备份，或从备份文件批量恢复">
        <a-button @click="emit('open-backup')">
          <FolderArchive :size="14" />
          <span>矩阵导入/导出</span>
        </a-button>
      </a-tooltip>
      <a-tooltip :title="accountCount < 2 ? '至少需要 2 个账号才能批量克隆策略' : '将源账号策略批量同步至其他账号'">
        <a-button
          :disabled="accountCount < 2"
          @click="emit('open-clone')"
        >
          <Copy :size="14" />
          <span>策略克隆</span>
        </a-button>
      </a-tooltip>
      <a-button type="primary" @click="emit('open-create')">
        <Plus :size="15" />
        <span>新增账号</span>
      </a-button>
    </div>
  </header>
</template>

<style scoped>
.matrix-header {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  height: 66px;
  padding: 0 20px;
  background:
    radial-gradient(620px 140px at 12% 0%, rgba(226, 189, 107, 0.08), transparent 70%),
    linear-gradient(180deg, #16171d 0%, #121318 100%);
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
  z-index: 10;
}

.matrix-header::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 1px;
  background: linear-gradient(
    90deg,
    transparent 0%,
    rgba(226, 189, 107, 0.32) 22%,
    rgba(226, 189, 107, 0.12) 60%,
    transparent 100%
  );
  pointer-events: none;
}

.brand-cluster {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}

.brand-seal {
  width: 38px;
  height: 38px;
  border-radius: 10px;
  display: grid;
  place-items: center;
  color: var(--gold-bright);
  background: linear-gradient(145deg, rgba(226, 189, 107, 0.2), rgba(226, 189, 107, 0.04));
  border: 1px solid rgba(226, 189, 107, 0.35);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 4px 16px rgba(0, 0, 0, 0.35);
}

.brand-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.brand-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.brand-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: var(--text-primary);
  line-height: 1.2;
}

.brand-divider {
  width: 1px;
  height: 11px;
  background: var(--border-strong);
}

.brand-tag {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.14em;
  color: var(--gold);
  opacity: 0.9;
}

.ws-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  line-height: 1.2;
}

.ws-pill--ok {
  color: var(--jade);
}

.ws-pill--warn {
  color: var(--amber);
}

.ws-pill--err {
  color: var(--cinnabar);
}

/* 中央产能总览条 */
.telemetry-ribbon {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 8px;
  background: rgba(11, 12, 16, 0.68);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  overflow-x: auto;
  scrollbar-width: none;
  min-width: 0;
}

.telemetry-ribbon::-webkit-scrollbar {
  display: none;
}

.telemetry-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px 12px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  text-align: left;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color 0.18s var(--ease-out-expo), border-color 0.18s var(--ease-out-expo);
}

.telemetry-cell--interactive {
  cursor: pointer;
}

.telemetry-cell--interactive:hover {
  background: rgba(255, 255, 255, 0.045);
  border-color: var(--border-subtle);
}

.telemetry-cell--highlight-yield {
  background: rgba(255, 180, 84, 0.08);
  border-color: rgba(255, 180, 84, 0.25);
}

.telemetry-divider {
  width: 1px;
  height: 28px;
  background: var(--border-subtle);
  margin: 0 2px;
  flex-shrink: 0;
}

.telemetry-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.2;
}

.telemetry-icon--gold {
  color: var(--gold);
}

.telemetry-icon--jade {
  color: var(--jade);
}

.telemetry-icon--amber {
  color: var(--amber);
}

.telemetry-value {
  display: flex;
  align-items: baseline;
  gap: 4px;
  font-size: 14px;
  line-height: 1.25;
  color: var(--text-primary);
}

.telemetry-value strong {
  font-weight: 600;
}

.value-sep {
  color: var(--text-muted);
  font-size: 12px;
}

.sub-chip {
  margin-left: 4px;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 500;
  color: var(--gold-bright);
  background: var(--gold-soft);
}

.text-gold {
  color: var(--gold-bright);
}

.text-jade {
  color: var(--jade);
}

.text-amber {
  color: var(--amber);
}

.text-err {
  color: var(--cinnabar-strong);
}

.text-muted {
  color: var(--text-secondary);
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

@media (max-width: 1220px) {
  .brand-divider,
  .brand-tag {
    display: none;
  }
  .telemetry-cell {
    padding: 4px 8px;
  }
}
</style>
