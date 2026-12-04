<script setup>
/**
 * 挂机核心脚本 tl-autopilot.user.js 手动检查更新、无感热重载与备份回滚弹窗
 * 支持直接从上游 GitHub 仓库或自定义镜像拉取最新脚本，自动完成语法与结构校验、
 * 历史版本备份以及全矩阵在线账号热重载（不断开游戏 WebSocket 连接）。
 */
import { computed, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  FileCode2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
} from 'lucide-vue-next';
import {
  applyScriptUpdate,
  checkScriptUpdate,
  fetchScriptStatus,
  rollbackScriptUpdate,
} from '../services/api.js';

const DEFAULT_UPSTREAM_URL =
  'https://v4.gh-proxy.org/https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js';
const UPSTREAM_GITHUB_URL =
  'https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js';

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits(['update:open', 'updated']);

const loadingStatus = ref(false);
const checking = ref(false);
const updating = ref(false);
const rollingBack = ref(false);
const status = ref(null);
const sourceUrl = ref(DEFAULT_UPSTREAM_URL);
const checkResult = ref(null);
const lastActionBanner = ref(null);
const errorMessage = ref('');

const anyBusy = computed(
  () => loadingStatus.value || checking.value || updating.value || rollingBack.value,
);

/**
 * 格式化文件字节数为易读的 KB/MB 文本。
 * @param {number} bytes 字节数
 * @returns {string} 格式化后的体积文案
 */
function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 格式化 ISO 时间字符串为本地中文时间。
 * @param {string | null} iso ISO 时间戳
 * @returns {string} 本地时间文本
 */
function formatTime(iso) {
  if (!iso) return '未知';
  try {
    return new Date(iso).toLocaleString('zh-CN');
  } catch {
    return String(iso);
  }
}

/**
 * 拉取本地脚本当前版本与备份状态。
 */
async function loadStatus() {
  loadingStatus.value = true;
  errorMessage.value = '';
  try {
    const data = await fetchScriptStatus();
    status.value = data;
    if (!sourceUrl.value && data?.defaultSourceUrl) {
      sourceUrl.value = data.defaultSourceUrl;
    }
    if (data?.lastCheck && !checkResult.value) {
      checkResult.value = data.lastCheck;
    }
  } catch (err) {
    errorMessage.value = `读取本地脚本状态失败：${err.message}`;
  } finally {
    loadingStatus.value = false;
  }
}

watch(
  () => props.open,
  (visible) => {
    if (!visible) return;
    errorMessage.value = '';
    lastActionBanner.value = null;
    if (!sourceUrl.value.trim()) {
      sourceUrl.value = DEFAULT_UPSTREAM_URL;
    }
    loadStatus();
  },
);

/**
 * 向后端发起上游脚本检查请求（仅比对版本与内容，不落盘）。
 */
async function handleCheck() {
  checking.value = true;
  errorMessage.value = '';
  try {
    const res = await checkScriptUpdate({ sourceUrl: sourceUrl.value.trim() || undefined });
    checkResult.value = res;
    if (res.status) status.value = res.status;
    if (res.hasUpdate) {
      message.info(`发现可更新脚本：v${res.remoteVersion}`);
    } else {
      message.success(`当前本地脚本（v${res.localVersion}）已是最新版本`);
    }
  } catch (err) {
    errorMessage.value = err.message || '检查上游更新失败';
  } finally {
    checking.value = false;
  }
}

/**
 * 执行脚本下载、完整性编译校验、备份旧版与全矩阵无感热重载。
 * @param {boolean} [force=false] 当内容未变时是否强制覆盖重载
 */
async function handleApplyUpdate(force = false) {
  updating.value = true;
  errorMessage.value = '';
  lastActionBanner.value = null;
  try {
    const res = await applyScriptUpdate({
      sourceUrl: sourceUrl.value.trim() || undefined,
      force,
    });
    if (res.status) status.value = res.status;
    if (res.status?.lastCheck) checkResult.value = res.status.lastCheck;

    if (res.alreadyLatest) {
      message.info(`当前本地脚本 v${res.currentVersion} 与上游内容完全一致，无需重复更新`);
      return;
    }

    lastActionBanner.value = {
      type: 'updated',
      text: `已成功更新至 v${res.currentVersion}（原 v${res.previousVersion}），已无感热重载 ${res.reloadedCount} 个账号运行时（保持在线不断线）。`,
    };
    message.success(`脚本已更新至 v${res.currentVersion} 并完成热重载`);
    emit('updated', res);
  } catch (err) {
    errorMessage.value = err.message || '更新脚本失败';
  } finally {
    updating.value = false;
  }
}

/**
 * 回滚至最近一次更新前保存的备份脚本并热重载。
 */
async function handleRollback() {
  rollingBack.value = true;
  errorMessage.value = '';
  lastActionBanner.value = null;
  try {
    const res = await rollbackScriptUpdate();
    if (res.status) status.value = res.status;
    checkResult.value = null;
    lastActionBanner.value = {
      type: 'rollback',
      text: `已回滚至备份版本 v${res.currentVersion}，并无感热重载 ${res.reloadedCount} 个账号运行时。`,
    };
    message.success(`已回滚至 v${res.currentVersion}`);
    emit('updated', res);
  } catch (err) {
    errorMessage.value = err.message || '回滚脚本失败';
  } finally {
    rollingBack.value = false;
  }
}

/**
 * 将实际命中的拉取地址格式化为易读渠道名称。
 * @param {string | undefined} url 实际下载链接
 * @returns {string} 渠道标签
 */
function formatResolvedSource(url) {
  const text = String(url || '');
  if (text.includes('gh-proxy')) return 'GitHub 加速代理 (gh-proxy)';
  if (text.includes('jsdelivr')) return 'jsDelivr CDN 镜像';
  if (text.includes('raw.githubusercontent.com')) return 'GitHub Raw 直连';
  return '自定义源';
}

/**
 * 恢复默认上游 GitHub 加速地址。
 */
function resetDefaultUrl() {
  sourceUrl.value = status.value?.defaultSourceUrl || DEFAULT_UPSTREAM_URL;
}

/**
 * 刷新浏览器页面以载入新版 /vendor/tl-autopilot-browser.js 配置面板界面。
 */
function reloadBrowserPage() {
  window.location.reload();
}
</script>

<template>
  <a-modal
    :open="open"
    title="挂机核心脚本手动更新"
    :width="640"
    :footer="null"
    destroy-on-close
    @cancel="emit('update:open', false)"
  >
    <div class="updater-layout">
      <!-- 1. 本地脚本状态卡 -->
      <section class="updater-card">
        <div class="card-head">
          <div class="title-wrap">
            <span class="icon-badge icon-badge--gold">
              <FileCode2 :size="16" />
            </span>
            <div>
              <strong class="card-title">当前本地挂机脚本（tl-autopilot.user.js）</strong>
              <p class="card-sub">
                脚本独立保存在 cli/data/ 目录不污染代码仓库；更新前自动执行语法校验与旧版备份，更新后在线账号无感热重载
              </p>
            </div>
          </div>
          <a-tag color="gold" class="ver-tag">
            v{{ status?.currentVersion || '...' }}
          </a-tag>
        </div>

        <div class="meta-grid tabular-nums">
          <div class="meta-item">
            <span class="meta-label">文件体积</span>
            <strong>{{ status ? formatBytes(status.size) : '-' }}</strong>
          </div>
          <div class="meta-item">
            <span class="meta-label">最近更新时间</span>
            <strong>{{ formatTime(status?.updatedAt) }}</strong>
          </div>
          <div class="meta-item">
            <span class="meta-label">内容指纹 (SHA-256)</span>
            <strong class="mono-text">{{ status?.sha256 ? status.sha256.slice(0, 12) : '-' }}</strong>
          </div>
          <div class="meta-item">
            <span class="meta-label">可回滚备份</span>
            <strong>
              {{ status?.hasBackup ? `v${status.backupVersion || '未知'}` : '暂无备份' }}
            </strong>
          </div>
        </div>
      </section>

      <!-- 2. 上游源配置与检查/更新操作 -->
      <section class="updater-card">
        <div class="source-head">
          <span class="source-label">上游脚本地址（支持 GitHub 页面链接、Raw 直链或镜像链接）</span>
          <div class="source-links">
            <a
              :href="status?.upstreamRepoUrl || UPSTREAM_GITHUB_URL"
              target="_blank"
              rel="noopener noreferrer"
              class="repo-link"
            >
              <span>查看 GitHub 源码</span>
              <ExternalLink :size="12" />
            </a>
            <button type="button" class="reset-link" @click="resetDefaultUrl">恢复默认加速源</button>
          </div>
        </div>

        <a-input
          v-model:value="sourceUrl"
          placeholder="https://v4.gh-proxy.org/https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js"
          :disabled="anyBusy"
          allow-clear
        />

        <div class="hint-line">
          <ShieldCheck :size="13" class="icon-jade" />
          <span>
            默认通过 v4.gh-proxy.org 加速拉取，自动支持 jsDelivr 镜像与 GitHub Raw 多级回退，也可填写其他加速或镜像地址。
          </span>
        </div>

        <!-- 检查对比结果区 -->
        <div
          v-if="checkResult"
          class="check-result"
          :class="checkResult.hasUpdate ? 'check-result--update' : 'check-result--latest'"
        >
          <div class="check-head">
            <Sparkles v-if="checkResult.hasUpdate" :size="15" class="icon-gold" />
            <CheckCircle2 v-else :size="15" class="icon-jade" />
            <strong v-if="checkResult.comparison > 0">
              发现新版本：v{{ checkResult.remoteVersion }}（当前 v{{ checkResult.localVersion }}）
            </strong>
            <strong v-else-if="checkResult.hasUpdate">
              上游同版本号（v{{ checkResult.remoteVersion }}）存在代码修订，可覆盖更新
            </strong>
            <strong v-else>
              本地脚本已是最新（v{{ checkResult.remoteVersion }}，内容完全一致）
            </strong>
          </div>
          <div class="check-meta tabular-nums">
            <span>远程体积：{{ formatBytes(checkResult.remoteSize) }}</span>
            <span>指纹：{{ checkResult.remoteSha256?.slice(0, 12) }}</span>
            <span>拉取源：{{ formatResolvedSource(checkResult.resolvedUrl) }}</span>
          </div>
        </div>

        <!-- 错误提示 -->
        <div v-if="errorMessage" class="alert-box alert-box--err">
          <AlertTriangle :size="15" />
          <span>{{ errorMessage }}</span>
        </div>

        <!-- 更新/回滚成功提示 + 一键刷新浏览器面板 -->
        <div v-if="lastActionBanner" class="alert-box alert-box--ok">
          <div class="ok-copy">
            <CheckCircle2 :size="15" class="icon-jade" />
            <span>{{ lastActionBanner.text }}</span>
          </div>
          <a-button size="small" type="primary" ghost @click="reloadBrowserPage">
            <RefreshCw :size="12" />
            <span>刷新页面载入新版配置面板</span>
          </a-button>
        </div>

        <!-- 底部按钮区 -->
        <div class="action-bar">
          <div class="action-left">
            <a-popconfirm
              v-if="status?.hasBackup"
              :title="`确定回滚到备份版本 v${status.backupVersion || '旧版'} 并热重载全部账号吗？`"
              ok-text="确认回滚"
              cancel-text="取消"
              @confirm="handleRollback"
            >
              <a-button :loading="rollingBack" :disabled="anyBusy && !rollingBack">
                <RotateCcw :size="14" />
                <span>回滚至 v{{ status.backupVersion || '旧版' }}</span>
              </a-button>
            </a-popconfirm>
          </div>

          <div class="action-right">
            <a-button :loading="checking" :disabled="anyBusy && !checking" @click="handleCheck">
              <RefreshCw :size="14" />
              <span>检查最新版本</span>
            </a-button>
            <a-button
              type="primary"
              :loading="updating"
              :disabled="anyBusy && !updating"
              @click="handleApplyUpdate(false)"
            >
              <Download :size="14" />
              <span>{{ checkResult?.hasUpdate ? '立即更新并热重载' : '拉取更新并热重载' }}</span>
            </a-button>
          </div>
        </div>
      </section>
    </div>
  </a-modal>
</template>

<style scoped>
.updater-layout {
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin-top: 4px;
}

.updater-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 10px;
  background: rgba(13, 14, 18, 0.64);
  border: 1px solid var(--border-subtle);
}

.card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.title-wrap {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.icon-badge {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  flex-shrink: 0;
}

.icon-badge--gold {
  color: var(--gold-bright);
  background: var(--gold-soft);
  border: 1px solid var(--border-gold-soft);
}

.card-title {
  display: block;
  font-size: 13.5px;
  color: var(--text-primary);
  line-height: 1.3;
}

.card-sub {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.45;
}

.ver-tag {
  margin-inline-end: 0;
  font-weight: 600;
  flex-shrink: 0;
}

.meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.meta-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.025);
  border: 1px solid var(--border-subtle);
}

.meta-label {
  font-size: 11px;
  color: var(--text-muted);
}

.meta-item strong {
  font-size: 12.5px;
  color: var(--text-primary);
  font-weight: 600;
}

.mono-text {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.source-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.source-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.source-links {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.repo-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--gold-bright);
  text-decoration: none;
}

.repo-link:hover {
  text-decoration: underline;
}

.reset-link {
  border: none;
  background: transparent;
  padding: 0;
  font-size: 11.5px;
  color: var(--text-secondary);
  cursor: pointer;
}

.reset-link:hover {
  color: var(--text-primary);
}

.hint-line {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.45;
}

.icon-jade {
  color: var(--jade);
  flex-shrink: 0;
}

.icon-gold {
  color: var(--gold-bright);
  flex-shrink: 0;
}

.check-result {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
}

.check-result--update {
  background: rgba(226, 189, 107, 0.1);
  border-color: rgba(226, 189, 107, 0.36);
}

.check-result--latest {
  background: rgba(108, 203, 95, 0.08);
  border-color: rgba(108, 203, 95, 0.3);
}

.check-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--text-primary);
}

.check-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 11.5px;
  color: var(--text-secondary);
}

.alert-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.45;
  flex-wrap: wrap;
}

.alert-box--err {
  justify-content: flex-start;
  background: var(--cinnabar-soft);
  border: 1px solid rgba(255, 140, 152, 0.35);
  color: #ffc2c9;
}

.alert-box--ok {
  background: rgba(108, 203, 95, 0.1);
  border: 1px solid rgba(108, 203, 95, 0.35);
  color: #d6f5d0;
}

.ok-copy {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 1;
  min-width: 220px;
}

.action-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-top: 4px;
}

.action-left,
.action-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
</style>
