<script setup>
/**
 * 右侧原版 TLPanel 无缝内嵌主舞台
 * 负责动态加载 /vendor/tl-autopilot-browser.js、实例化并融合 Shadow DOM 面板、
 * 屏蔽伪装热键/关闭动作，并在顶部提供当前账号的直连控制条。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  AlertTriangle,
  AppWindow,
  ArrowRightLeft,
  BookOpen,
  Clock,
  Copy,
  Crown,
  Download,
  ExternalLink,
  Gem,
  KeyRound,
  Layers,
  Loader2,
  PackageSearch,
  Pause,
  Play,
  Plus,
  Power,
  Recycle,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Terminal,
  Upload,
  Users,
  WifiOff,
} from 'lucide-vue-next';
import { CONNECTION_STATE_META } from '../constants/matrix.js';
import { TL_PANEL_EMBED_CSS } from '../bridge/panel-embed.css.js';
import {
  bindPanelTradeCatalogTrigger,
  installTradePanelEnhancements,
} from '../bridge/trade-panel-patch.js';
import { loadTlVendorBundle } from '../services/vendor-loader.js';
import { formatDuration, formatSectName, formatServerHost } from '../utils/format.js';

const PANEL_STORAGE_KEY = 'tl-autopilot-v1:panel';

const props = defineProps({
  account: {
    type: Object,
    default: null,
  },
  controllerProxy: {
    type: Object,
    required: true,
  },
  busy: {
    type: Boolean,
    default: false,
  },
  nowTick: {
    type: Number,
    required: true,
  },
  accountCount: {
    type: Number,
    default: 0,
  },
});

const emit = defineEmits([
  'action',
  'takeover',
  'edit',
  'open-create',
  'open-clone',
  'open-gem-synth',
  'open-recycle',
  'open-trade-catalog',
  'export-account',
  'import-account-file',
]);

const singleFileInputRef = ref(null);
const mountHostRef = ref(null);

function triggerSingleImportPick() {
  singleFileInputRef.value?.click();
}

async function onSingleFilePicked(event) {
  const file = event.target?.files?.[0];
  if (event.target) event.target.value = '';
  if (!file || !props.account?.id) return;
  const text = await file.text();
  emit('import-account-file', props.account.id, text);
}
const vendorState = ref('loading'); // 'loading' | 'ready' | 'error'
const vendorError = ref('');
let panelInstance = null;

const stateMeta = computed(() => {
  if (!props.account) return CONNECTION_STATE_META.disconnected;
  return CONNECTION_STATE_META[props.account.connectionState] || CONNECTION_STATE_META.disconnected;
});

const isOnline = computed(() => props.account?.connectionState === 'online');
const isConnecting = computed(
  () =>
    props.account?.connectionState === 'connecting' ||
    props.account?.connectionState === 'reconnecting',
);
const isYielded = computed(() => props.account?.connectionState === 'yielded');
const isTakeoverActive = computed(() => isYielded.value && Boolean(props.account?.takeoverActive));
const isAuthFailed = computed(() => props.account?.connectionState === 'auth_failed');

const stateBadgeLabel = computed(() => {
  return isTakeoverActive.value ? '弹窗接管' : stateMeta.value.label;
});

const yieldCounterLabel = computed(() => {
  if (!isYielded.value || !props.account) return '';
  if (isTakeoverActive.value) {
    return '弹窗接管中 · 关闭游戏窗口自动恢复托管';
  }
  const elapsed = props.account.yieldedAt
    ? `已让位 ${formatDuration(Math.max(0, props.nowTick - props.account.yieldedAt))}`
    : '顶号让位中';
  if (props.account.yieldResumeAt && props.account.yieldAutoResumeMinutes > 0) {
    const remain = props.account.yieldResumeAt - props.nowTick;
    return `${elapsed} · ${remain > 0 ? `${formatDuration(remain)} 后自动接回` : '正在自动接回'}`;
  }
  return `${elapsed} · 仅手动恢复`;
});

/**
 * 确保原版 TLPanel 初始化时直接采用暗色主题，与黑曜石控制台无缝统一。
 */
function ensureDarkPanelThemePreference() {
  try {
    const raw = localStorage.getItem(PANEL_STORAGE_KEY);
    const saved = raw ? JSON.parse(raw) : {};
    if (saved?.theme !== 'dark') {
      localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify({ ...saved, theme: 'dark' }));
    }
  } catch {
    // 忽略浏览器隐私模式下的存储异常
  }
}

/**
 * 将原版 TLPanel.Panel 实例挂载进右侧舞台容器，并注入 Shadow DOM 融合样式与防误触钩子。
 * @param {object} core 加载完成的 TL 核心模块对象
 */
function mountEmbeddedTlPanel(core) {
  if (!mountHostRef.value || panelInstance) return;

  ensureDarkPanelThemePreference();
  installTradePanelEnhancements(core);

  const panel = new core.TLPanel.Panel(props.controllerProxy);
  panelInstance = panel;
  bindPanelTradeCatalogTrigger(panel, (tab) => emit('open-trade-catalog', tab));

  // 1. 强制暗色属性并将宿主节点移入主舞台容器
  panel.host.setAttribute('data-theme', 'dark');
  Object.assign(panel.host.style, {
    position: 'relative',
    inset: 'auto',
    right: 'auto',
    top: 'auto',
    left: 'auto',
    bottom: 'auto',
    width: '100%',
    height: '100%',
    zIndex: '1',
    pointerEvents: 'auto',
    display: 'block',
  });

  mountHostRef.value.innerHTML = '';
  mountHostRef.value.appendChild(panel.host);

  // 2. 注入 Shadow DOM 定制样式表，全尺寸铺满并融合暗黑鎏金色系
  const styleEl = document.createElement('style');
  styleEl.id = 'tl-matrix-embed-style';
  styleEl.textContent = TL_PANEL_EMBED_CSS;
  panel.root.appendChild(styleEl);

  // 3. 屏蔽伪装热键、禁用悬浮拖拽并锁定主面板常驻展开
  panel.toggleDisguise = () => {};
  panel.disguiseKeydown = () => {};
  panel.place = () => {};

  const originalSetWindow = panel.setWindow.bind(panel);
  panel.setWindow = (open) => {
    if (!open) return;
    originalSetWindow(true);
  };
  originalSetWindow(true);

  panel.dirty = false;
  panel.pending = core.TLPolicy.clone(props.controllerProxy.prefs);
  panel.bodyDirty = true;
  panel.paint();
}

/**
 * 加载 /vendor/tl-autopilot-browser.js 并在 DOM 就绪后挂载内嵌工作台。
 * @param {boolean} [forceReload=false] 是否强制重试拉取
 */
async function initVendorPanel(forceReload = false) {
  vendorState.value = 'loading';
  vendorError.value = '';
  try {
    const core = await loadTlVendorBundle({ forceReload });
    vendorState.value = 'ready';
    await nextTick();
    mountEmbeddedTlPanel(core);
  } catch (err) {
    vendorState.value = 'error';
    vendorError.value = err?.message || '脚本加载失败';
  }
}

// 当切换不同账号时强制同步一次面板重绘（确保界面瞬间响应）
watch(
  () => props.account?.id,
  () => {
    if (panelInstance && window.TLPolicy) {
      panelInstance.dirty = false;
      panelInstance.pending = window.TLPolicy.clone(props.controllerProxy.prefs);
      panelInstance.bodyDirty = true;
      panelInstance.paint();
    }
  },
);

onMounted(() => {
  initVendorPanel(false);
});

onBeforeUnmount(() => {
  if (panelInstance) {
    try {
      panelInstance.hideUpdateDialog?.();
      panelInstance.host?.remove();
    } catch {
      // 忽略清理阶段异常
    }
    panelInstance = null;
  }
  props.controllerProxy.panel = null;
});
</script>

<template>
  <main class="panel-stage" aria-label="单账号原版策略工作台">
    <!-- 选中账号顶部上下文指挥条 -->
    <div v-if="account" class="stage-topbar">
      <div class="stage-account-meta">
        <span
          class="stage-role-badge"
          :class="account.roleTag === 'main' ? 'stage-role-badge--main' : 'stage-role-badge--alt'"
        >
          <Crown v-if="account.roleTag === 'main'" :size="12" />
          <Users v-else :size="12" />
          <span>{{ account.roleTag === 'main' ? '大号 MAIN' : '小号 ALT' }}</span>
        </span>

        <div class="stage-title-group">
          <strong class="stage-label">{{ account.label }}</strong>
          <span v-if="account.role" class="stage-role-text">
            {{ account.role.nickname }} · {{ formatSectName(account.role.sect) }} · Lv.{{ account.role.level }}
          </span>
          <span v-else class="stage-role-text">{{ account.username }}</span>
        </div>

        <span class="stage-server-pill" :title="account.serverUrl">
          <Server :size="11" />
          <span>{{ formatServerHost(account.serverUrl) }}</span>
        </span>

        <span
          class="stage-state-pill"
          :class="isTakeoverActive ? 'stage-state-pill--takeover' : `stage-state-pill--${stateMeta.tone}`"
        >
          <Loader2 v-if="isConnecting" :size="11" class="icon-spin" />
          <ShieldAlert v-else-if="isAuthFailed" :size="11" />
          <AppWindow v-else-if="isTakeoverActive" :size="11" />
          <ArrowRightLeft v-else-if="isYielded" :size="11" />
          <WifiOff v-else-if="account.connectionState === 'disconnected'" :size="11" />
          <span v-else class="status-beacon" :class="`status-beacon--${stateMeta.tone}`"></span>
          <span>{{ stateBadgeLabel }}</span>
        </span>

        <span
          v-if="isYielded"
          class="stage-yield-timer tabular-nums"
          :class="{ 'stage-yield-timer--takeover': isTakeoverActive }"
        >
          <AppWindow v-if="isTakeoverActive" :size="12" />
          <Clock v-else :size="12" />
          <span>{{ yieldCounterLabel }}</span>
        </span>
      </div>

      <div class="stage-actions">
        <template v-if="isTakeoverActive">
          <a-tooltip title="聚焦已打开的游戏窗口，若窗口丢失将重新打开">
            <a-button
              size="small"
              class="stage-takeover-btn"
              :loading="busy"
              @click="emit('takeover', account.id)"
            >
              <ExternalLink :size="13" />
              <span>聚焦 / 重开窗口</span>
            </a-button>
          </a-tooltip>
          <a-button
            type="primary"
            size="small"
            :loading="busy"
            @click="emit('action', account.id, 'resume')"
          >
            <RotateCcw :size="13" />
            <span>立即收回托管</span>
          </a-button>
        </template>

        <a-button
          v-else-if="isYielded"
          type="primary"
          size="small"
          :loading="busy"
          @click="emit('action', account.id, 'resume')"
        >
          <RotateCcw :size="13" />
          <span>立即恢复接管</span>
        </a-button>

        <a-button
          v-else-if="isAuthFailed"
          type="primary"
          danger
          size="small"
          @click="emit('edit', account, { focusCredentials: true })"
        >
          <KeyRound :size="13" />
          <span>更新凭证 / Token</span>
        </a-button>

        <template v-else-if="isOnline || isConnecting">
          <a-button
            size="small"
            :type="account.autopilotEnabled ? 'default' : 'primary'"
            :disabled="!isOnline || busy"
            @click="emit('action', account.id, account.autopilotEnabled ? 'pauseAutopilot' : 'startAutopilot')"
          >
            <Pause v-if="account.autopilotEnabled" :size="13" />
            <Play v-else :size="13" />
            <span>{{ account.autopilotEnabled ? '暂停托管' : '开始托管' }}</span>
          </a-button>

          <a-tooltip title="停战让位并免登弹窗打开游戏，关闭窗口后自动恢复挂机托管">
            <a-button
              size="small"
              class="stage-takeover-btn"
              :loading="busy"
              @click="emit('takeover', account.id)"
            >
              <AppWindow :size="13" />
              <span>弹窗接管</span>
            </a-button>
          </a-tooltip>

          <a-tooltip title="断开此账号的游戏连接">
            <a-button
              size="small"
              :loading="busy"
              @click="emit('action', account.id, 'disconnect')"
            >
              <WifiOff :size="13" />
            </a-button>
          </a-tooltip>
        </template>

        <a-button
          v-else
          type="primary"
          size="small"
          :loading="busy"
          @click="emit('action', account.id, 'connect')"
        >
          <Power :size="13" />
          <span>立即连接</span>
        </a-button>

        <a-tooltip title="跳过 1~2 级宝石，按数学最优策略一键合成背包 3 级及以上指定宝石，支持自动补买合成符">
          <a-button
            size="small"
            class="stage-gem-synth-btn"
            :disabled="!isOnline || busy"
            @click="emit('open-gem-synth')"
          >
            <Gem :size="13" />
            <span>一键合宝石</span>
          </a-button>
        </a-tooltip>

        <a-tooltip title="按回收模板让各账号每日定时前往洛阳顾惜物自动回收道具">
          <a-button size="small" @click="emit('open-recycle')">
            <Recycle :size="13" />
            <span>物品回收</span>
          </a-button>
        </a-tooltip>

        <a-tooltip title="查阅全服道具与装备图鉴（含不可交易/掉落绑定装备与套装详情），并批量配置商会上架规则（最多 200 条）">
          <a-button
            size="small"
            @click="emit('open-trade-catalog', 'catalog')"
          >
            <BookOpen :size="13" />
            <span>道具图鉴与上架</span>
          </a-button>
        </a-tooltip>

        <a-tooltip :title="accountCount < 2 ? '至少需要 2 个账号才能克隆策略' : '以当前账号为模板批量克隆策略'">
          <a-button
            size="small"
            :disabled="accountCount < 2"
            @click="emit('open-clone', account.id)"
          >
            <Copy :size="13" />
            <span>克隆此号策略</span>
          </a-button>
        </a-tooltip>

        <input
          ref="singleFileInputRef"
          type="file"
          accept=".json,application/json"
          style="display: none"
          @change="onSingleFilePicked"
        />

        <a-tooltip title="从本地 JSON 文件导入策略配置（仅覆盖策略，保留历史统计与日志）">
          <a-button size="small" :disabled="busy" @click="triggerSingleImportPick">
            <Upload :size="13" />
            <span>导入配置</span>
          </a-button>
        </a-tooltip>

        <a-tooltip title="导出当前账号的策略配置（.json，不含历史统计与日志）">
          <a-button size="small" :disabled="busy" @click="emit('export-account', account.id)">
            <Download :size="13" />
            <span>导出配置</span>
          </a-button>
        </a-tooltip>

        <a-tooltip title="编辑账号资料与连接设置">
          <a-button size="small" @click="emit('edit', account)">
            <SlidersHorizontal :size="13" />
          </a-button>
        </a-tooltip>
      </div>
    </div>

    <!-- 主舞台内容区：始终保留 TLPanel 挂载宿主以防重复注册全局事件 -->
    <div class="stage-canvas">
      <!-- 未选中 / 空编队欢迎画布 -->
      <section v-if="!account" class="empty-stage">
        <div class="empty-stage-card">
          <div class="empty-emblem">
            <Layers :size="28" />
          </div>
          <p class="empty-eyebrow">TL AUTOPILOT · MULTI-ACCOUNT MATRIX</p>
          <h2 class="empty-heading">多账号无头挂机矩阵控制台</h2>
          <p class="empty-subcopy">
            在同一界面统一编排大号与供养小号，支持原版完整策略面板无缝内嵌、顶号自动让位与定时接回、以及跨账号一键策略克隆。
          </p>

          <div class="guide-grid">
            <div class="guide-tile">
              <div class="guide-tile-head">
                <Crown :size="15" class="guide-icon-gold" />
                <strong>主号 OAuth 接管</strong>
              </div>
              <p>在游戏页控制台复制 Session JSON 粘贴导入，支持被浏览器顶号时自动让位保护。</p>
            </div>
            <div class="guide-tile">
              <div class="guide-tile-head">
                <Users :size="15" class="guide-icon-jade" />
                <strong>小号账密矩阵</strong>
              </div>
              <p>配置子账号直连与一键克隆交易、出售、存仓策略，全天候自动向主号供养资源。</p>
            </div>
          </div>

          <a-button type="primary" size="large" @click="emit('open-create')">
            <Plus :size="16" />
            <span>添加第一个游戏账号</span>
          </a-button>
        </div>
      </section>

      <!-- 脚本加载中遮罩 -->
      <div v-else-if="vendorState === 'loading'" class="stage-placeholder">
        <Loader2 :size="26" class="icon-spin placeholder-gold" />
        <div class="placeholder-title">正在装载原版 TLPanel 策略引擎</div>
        <div class="placeholder-desc">正在从 /vendor/tl-autopilot-browser.js 加载核心策略与界面模块…</div>
      </div>

      <!-- 脚本加载失败 / 后端未启动友好提示 -->
      <div v-else-if="vendorState === 'error'" class="stage-placeholder">
        <div class="error-badge-ring">
          <AlertTriangle :size="24" />
        </div>
        <div class="placeholder-title">原版策略工作台加载受阻</div>
        <div class="placeholder-desc">{{ vendorError }}</div>
        <div class="placeholder-hint">
          <Terminal :size="13" />
          <span>请确认 CLI 后端服务已在 127.0.0.1:3210 运行，并正常提供 /vendor/tl-autopilot-browser.js</span>
        </div>
        <a-button type="primary" @click="initVendorPanel(true)">
          <RefreshCw :size="14" />
          <span>重试加载工作台</span>
        </a-button>
      </div>

      <!-- 原版 TLPanel Shadow DOM 专属挂载节点 -->
      <div
        v-show="Boolean(account) && vendorState === 'ready'"
        ref="mountHostRef"
        class="tl-panel-mount-root"
      ></div>
    </div>
  </main>
</template>

<style scoped>
.panel-stage {
  flex: 1;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg-canvas);
  overflow: hidden;
}

/* 顶部上下文指挥条 */
.stage-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 52px;
  padding: 8px 18px;
  background:
    linear-gradient(90deg, rgba(226, 189, 107, 0.055) 0%, rgba(20, 21, 25, 0.92) 38%),
    #14151a;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
  flex-wrap: wrap;
}

.stage-account-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}

.stage-role-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 5px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  flex-shrink: 0;
}

.stage-role-badge--main {
  color: #1e1603;
  background: linear-gradient(135deg, #f3d58c 0%, #d4ab53 100%);
}

.stage-role-badge--alt {
  color: #b5d8c8;
  background: rgba(108, 203, 95, 0.13);
  border: 1px solid rgba(108, 203, 95, 0.28);
}

.stage-title-group {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.stage-label {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
}

.stage-role-text {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.stage-server-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.045);
  border: 1px solid var(--border-subtle);
  font-size: 11px;
  color: var(--text-muted);
}

.stage-state-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
}

.stage-state-pill--ok {
  color: var(--jade);
  background: var(--jade-soft);
}

.stage-state-pill--warn,
.stage-state-pill--yield {
  color: var(--amber);
  background: var(--amber-soft);
}

.stage-state-pill--takeover {
  color: #ffe3a3;
  background: linear-gradient(135deg, rgba(255, 180, 84, 0.24), rgba(226, 189, 107, 0.14));
  border: 1px solid rgba(242, 211, 138, 0.45);
}

.stage-state-pill--err {
  color: var(--cinnabar);
  background: var(--cinnabar-soft);
}

.stage-state-pill--muted {
  color: var(--slate-muted);
  background: var(--slate-soft);
}

.stage-yield-timer {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 6px;
  background: rgba(255, 180, 84, 0.14);
  border: 1px solid rgba(255, 180, 84, 0.34);
  color: #ffd399;
  font-size: 11.5px;
}

.stage-yield-timer--takeover {
  background: linear-gradient(135deg, rgba(255, 180, 84, 0.18), rgba(226, 189, 107, 0.08));
  border-color: rgba(242, 211, 138, 0.44);
  color: #ffe6b0;
}

.stage-takeover-btn:not(:disabled) {
  border-color: rgba(226, 189, 107, 0.38) !important;
  color: #f6e4b6 !important;
}

.stage-takeover-btn:not(:disabled):hover {
  border-color: rgba(242, 211, 138, 0.72) !important;
  background: rgba(226, 189, 107, 0.18) !important;
  color: #fff6dc !important;
}

.stage-gem-synth-btn:not(:disabled) {
  border-color: rgba(108, 203, 95, 0.36) !important;
  color: #c5f3bc !important;
}

.stage-gem-synth-btn:not(:disabled):hover {
  border-color: rgba(126, 224, 113, 0.72) !important;
  background: rgba(108, 203, 95, 0.16) !important;
  color: #e9ffe4 !important;
}

.stage-actions {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-shrink: 0;
}

/* 主舞台画布 */
.stage-canvas {
  position: relative;
  flex: 1;
  min-height: 0;
  width: 100%;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.tl-panel-mount-root {
  flex: 1;
  min-height: 0;
  width: 100%;
  height: 100%;
  position: relative;
}

/* 空状态与异常占位画布 */
.empty-stage,
.stage-placeholder {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 32px;
  text-align: center;
  gap: 12px;
  background:
    radial-gradient(560px 260px at 50% 25%, rgba(226, 189, 107, 0.06), transparent 72%),
    radial-gradient(circle at 1px 1px, rgba(255, 255, 255, 0.04) 1px, transparent 0);
  background-size: auto, 26px 26px;
}

.empty-stage-card {
  max-width: 560px;
  padding: 36px 32px;
  border-radius: var(--radius-lg);
  background: linear-gradient(180deg, rgba(26, 28, 35, 0.92) 0%, rgba(18, 19, 24, 0.96) 100%);
  border: 1px solid var(--border-default);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.48);
  display: flex;
  flex-direction: column;
  align-items: center;
}

.empty-emblem {
  width: 60px;
  height: 60px;
  border-radius: 16px;
  display: grid;
  place-items: center;
  color: var(--gold-bright);
  background: linear-gradient(145deg, rgba(226, 189, 107, 0.2), rgba(226, 189, 107, 0.04));
  border: 1px solid rgba(226, 189, 107, 0.36);
  margin-bottom: 14px;
}

.empty-eyebrow {
  margin: 0 0 6px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.16em;
  color: var(--gold);
}

.empty-heading {
  margin: 0 0 10px;
  font-size: 21px;
  font-weight: 700;
  color: var(--text-primary);
}

.empty-subcopy {
  margin: 0 0 22px;
  font-size: 13px;
  color: var(--text-secondary);
  line-height: 1.65;
}

.guide-grid {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 24px;
  text-align: left;
}

.guide-tile {
  padding: 13px 14px;
  border-radius: 9px;
  background: rgba(12, 13, 17, 0.65);
  border: 1px solid var(--border-subtle);
}

.guide-tile-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 5px;
  font-size: 13px;
  color: var(--text-primary);
}

.guide-tile p {
  margin: 0;
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.5;
}

.guide-icon-gold {
  color: var(--gold);
}

.guide-icon-jade {
  color: var(--jade);
}

.placeholder-gold {
  color: var(--gold);
}

.error-badge-ring {
  width: 52px;
  height: 52px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  color: var(--cinnabar-strong);
  background: var(--cinnabar-soft);
  border: 1px solid rgba(255, 107, 122, 0.35);
}

.placeholder-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.placeholder-desc {
  max-width: 440px;
  font-size: 12.5px;
  color: var(--text-secondary);
}

.placeholder-hint {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid var(--border-subtle);
  font-size: 11.5px;
  color: var(--text-muted);
  margin-bottom: 6px;
}
</style>
