<script setup>
/**
 * 挂机核心脚本 tl-autopilot.user.js 更新检查、GitHub Releases 变更说明展示、
 * 无感热重载与历史备份回滚弹窗。
 */
import { computed, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  History,
  Info,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
} from 'lucide-vue-next';
import {
  computeDefaultExpandedReleaseKeys,
  countReleaseChanges,
  getReleaseKey,
  useScriptUpdater,
} from '../composables/useScriptUpdater.js';

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  updater: {
    type: Object,
    default: null,
  },
});

const emit = defineEmits(['update:open', 'updated']);

const store = props.updater || useScriptUpdater();
const {
  status,
  checkResult,
  sourceUrl,
  checking,
  updating,
  rollingBack,
  errorMessage,
  autoCheckError,
  lastActionBanner,
  anyBusy,
  releasesUrl,
  upstreamRepoUrl,
} = store;

/** 弹窗内错误提示文案：优先展示手动操作错误；若无检查结果且自动补检失败则温和展示自动检查错误 */
const visibleErrorMessage = computed(() => {
  if (errorMessage.value) return errorMessage.value;
  if (!checkResult.value && !checking.value && autoCheckError.value) {
    return `自动检查更新未成功（${autoCheckError.value}），可点击下方「检查最新版本」重试`;
  }
  return '';
});

/** 当前展开的 Release 键集合（超过 2 个版本时支持按需折叠历史版本） */
const expandedReleaseKeys = ref([]);

/** 当前检查结果中包含的 Release 列表 */
const releases = computed(() =>
  Array.isArray(checkResult.value?.releases) ? checkResult.value.releases : [],
);

/** 当跨越超过 2 个版本时允许折叠旧版本以保持版面聚焦 */
const isReleaseListCollapsible = computed(() => releases.value.length > 2);

/** 是否所有 Release 已全部展开 */
const allReleasesExpanded = computed(() => {
  if (releases.value.length === 0) return false;
  return releases.value.every((rel, idx) =>
    expandedReleaseKeys.value.includes(getReleaseKey(rel, idx)),
  );
});

/** 根据最新检查结果重置默认展开版本（最新 + 含【重要】版本默认展开） */
watch(
  releases,
  (list) => {
    expandedReleaseKeys.value = computeDefaultExpandedReleaseKeys(list);
  },
  { immediate: true },
);

/** 打开弹窗时直接联动全局检查状态，无结果且未在检查中时自动触发一次检测 */
watch(
  () => props.open,
  (visible) => {
    if (!visible) return;
    void store.ensureModalReady();
  },
  { immediate: true },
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
 * @param {string | null | undefined} iso ISO 时间戳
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
 * 格式化 Release 发布时间为紧凑等宽的日期时间（YYYY-MM-DD HH:mm）。
 * @param {string | null | undefined} iso ISO 时间戳
 * @returns {string} 紧凑时间文本
 */
function formatReleaseDate(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 判断 Release 的标题名是否包含除版本号之外的附加说明。
 * @param {object} rel Release 对象
 * @returns {boolean} 是否应额外展示 rel.name
 */
function hasDistinctReleaseName(rel) {
  const name = String(rel?.name || '').trim();
  const tag = String(rel?.tagName || '').trim();
  const ver = String(rel?.version || '').trim();
  if (!name) return false;
  return name !== tag && name !== ver && name !== `v${ver}`;
}

/**
 * 校验外链仅使用安全的 http/https 协议。
 * @param {string | undefined} url 待校验链接
 * @returns {boolean} 是否为安全外链
 */
function isSafeExternalUrl(url) {
  return /^https?:\/\//i.test(String(url || '').trim());
}

/**
 * 判断指定 Release 当前是否处于展开状态。
 * @param {object} rel Release 对象
 * @param {number} idx 列表索引
 * @returns {boolean} 是否展开
 */
function isReleaseExpanded(rel, idx) {
  if (!isReleaseListCollapsible.value) return true;
  return expandedReleaseKeys.value.includes(getReleaseKey(rel, idx));
}

/**
 * 切换单条 Release 的展开/收起状态。
 * @param {object} rel Release 对象
 * @param {number} idx 列表索引
 */
function toggleReleaseExpanded(rel, idx) {
  if (!isReleaseListCollapsible.value) return;
  const key = getReleaseKey(rel, idx);
  if (expandedReleaseKeys.value.includes(key)) {
    expandedReleaseKeys.value = expandedReleaseKeys.value.filter((k) => k !== key);
  } else {
    expandedReleaseKeys.value = [...expandedReleaseKeys.value, key];
  }
}

/**
 * 一键展开全部 Release 或恢复默认聚焦视图（最新 + 重要版本）。
 */
function toggleExpandAllReleases() {
  if (allReleasesExpanded.value) {
    expandedReleaseKeys.value = computeDefaultExpandedReleaseKeys(releases.value);
  } else {
    expandedReleaseKeys.value = releases.value.map((rel, idx) => getReleaseKey(rel, idx));
  }
}

/**
 * 根据小节标题映射视觉强调语义（新增 -> 翠玉，修复 -> 朱砂/琥珀，其余 -> 鎏金）。
 * @param {string} title 小节标题
 * @returns {'feature' | 'fix' | 'change'} 语义类别
 */
function resolveSectionTone(title) {
  const lower = String(title || '').toLowerCase();
  if (lower.includes('新增') || lower.includes('新功能') || lower.includes('feat')) {
    return 'feature';
  }
  if (lower.includes('修复') || lower.includes('bug') || lower.includes('fix') || lower.includes('问题')) {
    return 'fix';
  }
  return 'change';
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
 * 手动发起实时上游脚本检查（显式传入 auto: false 跳过自动检查缓存）。
 */
async function handleCheck() {
  const res = await store.checkUpdate({
    sourceUrl: sourceUrl.value.trim() || undefined,
    auto: false,
  });
  if (!res) return;
  if (res.hasUpdate) {
    message.info(`发现可更新脚本：v${res.remoteVersion}`);
  } else {
    message.success(`当前本地脚本（v${res.localVersion}）已是最新版本`);
  }
}

/**
 * 执行脚本下载、完整性编译校验、备份旧版与全矩阵无感热重载。
 * @param {boolean} [force=false] 当内容未变时是否强制覆盖重载
 */
async function handleApplyUpdate(force = false) {
  const res = await store.applyUpdate({
    sourceUrl: sourceUrl.value.trim() || undefined,
    force,
  });
  if (!res) return;
  if (res.alreadyLatest) {
    message.info(`当前本地脚本 v${res.currentVersion} 与上游内容完全一致，无需重复更新`);
    return;
  }
  message.success(`脚本已更新至 v${res.currentVersion} 并完成热重载`);
  emit('updated', res);
}

/**
 * 回滚至最近一次更新前保存的备份脚本并热重载。
 */
async function handleRollback() {
  const res = await store.rollback();
  if (!res) return;
  message.success(`已回滚至 v${res.currentVersion}`);
  emit('updated', res);
}

/**
 * 恢复默认上游 GitHub 加速地址。
 */
function resetDefaultUrl() {
  store.resetDefaultUrl();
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
    title="挂机核心脚本更新"
    :width="700"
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
                独立保存在 cli/data/ 目录；更新前自动执行语法校验与旧版备份，更新后在线账号无感热重载不断线
              </p>
            </div>
          </div>
          <a-tag color="gold" class="ver-tag tabular-nums">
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

      <!-- 2. 上游源配置、版本比对与结构化 Releases 变更说明 -->
      <section class="updater-card">
        <div class="source-head">
          <span class="source-label">上游脚本地址（支持 GitHub 页面链接、Raw 直链或镜像链接）</span>
          <div class="source-links">
            <a
              :href="releasesUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="repo-link"
            >
              <History :size="12" />
              <span>查看 Releases 变更记录</span>
              <ExternalLink :size="11" />
            </a>
            <span class="link-sep" aria-hidden="true"></span>
            <a
              :href="upstreamRepoUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="repo-link"
            >
              <span>查看 GitHub 源码</span>
              <ExternalLink :size="11" />
            </a>
            <span class="link-sep" aria-hidden="true"></span>
            <button type="button" class="reset-link" @click="resetDefaultUrl">恢复默认加速源</button>
          </div>
        </div>

        <a-input
          v-model:value="sourceUrl"
          placeholder="https://v4.gh-proxy.org/https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js"
          :disabled="anyBusy"
          allow-clear
          @press-enter="handleCheck"
        />

        <div class="hint-line">
          <ShieldCheck :size="13" class="icon-jade" />
          <span>
            默认通过 v4.gh-proxy.org 加速拉取，自动支持 jsDelivr 镜像与 GitHub Raw 多级回退；修改地址后按回车或点击「检查最新版本」实时校验。
          </span>
        </div>

        <!-- 首次打开自动检查中占位条 -->
        <div v-if="checking && !checkResult" class="checking-bar">
          <Loader2 :size="15" class="icon-gold icon-spin" />
          <span>正在连接上游检测最新版本与 GitHub Releases 变更说明…</span>
        </div>

        <!-- 检查对比结果区 -->
        <div
          v-if="checkResult"
          class="check-result"
          :class="{
            'check-result--important': checkResult.hasUpdate && checkResult.hasImportantUpdate,
            'check-result--update': checkResult.hasUpdate && !checkResult.hasImportantUpdate,
            'check-result--latest': !checkResult.hasUpdate,
          }"
        >
          <div class="check-head">
            <div class="check-head-main">
              <AlertTriangle
                v-if="checkResult.hasUpdate && checkResult.hasImportantUpdate"
                :size="15"
                class="icon-amber"
              />
              <Sparkles v-else-if="checkResult.hasUpdate" :size="15" class="icon-gold" />
              <CheckCircle2 v-else :size="15" class="icon-jade" />

              <template v-if="checkResult.comparison > 0">
                <strong>发现新版本</strong>
                <span class="ver-delta tabular-nums">
                  <span class="ver-delta-from">v{{ checkResult.localVersion }}</span>
                  <ArrowRight :size="12" class="ver-delta-arrow" />
                  <span class="ver-delta-to">v{{ checkResult.remoteVersion }}</span>
                </span>
              </template>
              <strong v-else-if="checkResult.hasUpdate">
                上游同版本号（v{{ checkResult.remoteVersion }}）存在代码修订，可覆盖更新
              </strong>
              <strong v-else>
                本地脚本已是最新（v{{ checkResult.remoteVersion }}，内容完全一致）
              </strong>
            </div>

            <a-tag
              v-if="checkResult.hasUpdate && checkResult.hasImportantUpdate"
              color="volcano"
              class="important-summary-tag"
            >
              含重要变更
            </a-tag>
          </div>

          <div class="check-meta tabular-nums">
            <span>远程体积：{{ formatBytes(checkResult.remoteSize) }}</span>
            <span>指纹：{{ checkResult.remoteSha256?.slice(0, 12) || '-' }}</span>
            <span>拉取源：{{ formatResolvedSource(checkResult.resolvedUrl) }}</span>
            <span v-if="checkResult.checkedAt">检测时间：{{ formatReleaseDate(checkResult.checkedAt) }}</span>
          </div>
        </div>

        <!-- 版本变更说明面板（仅在存在可用更新时展示） -->
        <div v-if="checkResult?.hasUpdate" class="changelog-panel">
          <div class="changelog-head">
            <div class="changelog-title-group">
              <FileText :size="14" class="icon-gold" />
              <strong class="changelog-title">版本变更说明</strong>
              <span v-if="releases.length > 0" class="changelog-count tabular-nums">
                共 {{ releases.length }} 个版本
              </span>
              <a-tag
                v-if="checkResult.hasImportantUpdate"
                color="volcano"
                class="changelog-important-tag"
              >
                重要
              </a-tag>
            </div>

            <div class="changelog-head-actions">
              <a-button
                v-if="isReleaseListCollapsible"
                size="small"
                type="text"
                class="expand-toggle-btn"
                @click="toggleExpandAllReleases"
              >
                <ChevronUp v-if="allReleasesExpanded" :size="13" />
                <ChevronDown v-else :size="13" />
                <span>{{ allReleasesExpanded ? '收起历史版本' : `展开全部 (${releases.length})` }}</span>
              </a-button>
              <a
                :href="releasesUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="repo-link"
              >
                <span>GitHub Releases</span>
                <ExternalLink :size="11" />
              </a>
            </div>
          </div>

          <!-- 有结构化或原文 Releases 列表 -->
          <div v-if="releases.length > 0" class="releases-scroll">
            <article
              v-for="(rel, idx) in releases"
              :key="getReleaseKey(rel, idx)"
              class="release-entry"
              :class="{
                'release-entry--important': rel.important,
                'release-entry--latest': idx === 0,
                'release-entry--collapsed': !isReleaseExpanded(rel, idx),
              }"
            >
              <header class="release-entry-head">
                <button
                  v-if="isReleaseListCollapsible"
                  type="button"
                  class="release-toggle-trigger"
                  :aria-expanded="isReleaseExpanded(rel, idx)"
                  @click="toggleReleaseExpanded(rel, idx)"
                >
                  <ChevronDown v-if="isReleaseExpanded(rel, idx)" :size="14" class="release-chevron" />
                  <ChevronRight v-else :size="14" class="release-chevron" />
                  <span class="release-tag tabular-nums">
                    {{ rel.tagName || rel.name || `v${rel.version}` }}
                  </span>
                  <span v-if="hasDistinctReleaseName(rel)" class="release-name">
                    {{ rel.name }}
                  </span>
                  <a-tag v-if="idx === 0" color="gold" class="release-pill-tag">最新</a-tag>
                  <a-tag v-if="rel.important" color="volcano" class="release-pill-tag">重要</a-tag>
                  <span
                    v-if="!isReleaseExpanded(rel, idx) && countReleaseChanges(rel) > 0"
                    class="release-collapsed-hint tabular-nums"
                  >
                    {{ countReleaseChanges(rel) }} 项变更
                  </span>
                </button>

                <div v-else class="release-title-static">
                  <span class="release-tag tabular-nums">
                    {{ rel.tagName || rel.name || `v${rel.version}` }}
                  </span>
                  <span v-if="hasDistinctReleaseName(rel)" class="release-name">
                    {{ rel.name }}
                  </span>
                  <a-tag v-if="idx === 0" color="gold" class="release-pill-tag">最新</a-tag>
                  <a-tag v-if="rel.important" color="volcano" class="release-pill-tag">重要</a-tag>
                </div>

                <div class="release-entry-meta">
                  <span v-if="rel.publishedAt" class="release-date tabular-nums">
                    {{ formatReleaseDate(rel.publishedAt) }}
                  </span>
                  <a
                    v-if="isSafeExternalUrl(rel.htmlUrl)"
                    :href="rel.htmlUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="release-tag-link"
                    title="在 GitHub 查看此版本变更详情"
                  >
                    <ExternalLink :size="12" />
                  </a>
                </div>
              </header>

              <div v-if="isReleaseExpanded(rel, idx)" class="release-entry-body">
                <!-- 优先渲染后端解析出的结构化 sections -->
                <template v-if="Array.isArray(rel.sections) && rel.sections.length > 0">
                  <div
                    v-for="(sec, secIdx) in rel.sections"
                    :key="`${getReleaseKey(rel, idx)}-sec-${secIdx}`"
                    class="release-section"
                  >
                    <div
                      class="release-section-title"
                      :class="`release-section-title--${resolveSectionTone(sec.title)}`"
                    >
                      <span class="section-dot" aria-hidden="true"></span>
                      <span>{{ sec.title }}</span>
                    </div>

                    <ul class="release-item-list">
                      <li
                        v-for="(item, itemIdx) in sec.items"
                        :key="`${getReleaseKey(rel, idx)}-sec-${secIdx}-item-${itemIdx}`"
                        class="release-item"
                        :class="{ 'release-item--important': item.important }"
                      >
                        <div class="release-item-line">
                          <span v-if="item.important" class="item-important-badge">重要</span>
                          <span v-else class="item-bullet" aria-hidden="true"></span>
                          <span class="item-text">{{ item.text }}</span>
                        </div>

                        <ul
                          v-if="Array.isArray(item.children) && item.children.length > 0"
                          class="release-children-list"
                        >
                          <li
                            v-for="(child, childIdx) in item.children"
                            :key="`${getReleaseKey(rel, idx)}-sec-${secIdx}-item-${itemIdx}-c-${childIdx}`"
                            class="release-child-item"
                          >
                            {{ child }}
                          </li>
                        </ul>
                      </li>
                    </ul>
                  </div>
                </template>

                <!-- sections 为空但 body 非空时优雅回退展示原文 -->
                <div v-else-if="rel.body && rel.body.trim()" class="release-body-fallback">
                  {{ rel.body.trim() }}
                </div>

                <div v-else class="release-body-empty">
                  该版本未附带详细变更说明，可点击右上角外链查看 GitHub 记录。
                </div>
              </div>
            </article>
          </div>

          <!-- 无 Release 数据或拉取受限时的温和降级展示 -->
          <div v-else class="releases-fallback-empty">
            <Info :size="15" class="icon-muted" />
            <div class="releases-fallback-copy">
              <p v-if="checkResult.releasesError" class="fallback-text">
                暂未能加载变更说明：{{ checkResult.releasesError }}
              </p>
              <p v-else-if="checkResult.comparison === 0" class="fallback-text">
                当前为上游同版本号源码修订，暂未发布对应的 GitHub Release 变更说明。
              </p>
              <p v-else class="fallback-text">
                当前版本区间暂未匹配到 GitHub Releases 变更说明，可直接前往仓库查看完整发布记录。
              </p>
              <a
                :href="releasesUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="repo-link fallback-link"
              >
                <span>前往 GitHub Releases 查看变更说明</span>
                <ExternalLink :size="12" />
              </a>
            </div>
          </div>
        </div>

        <!-- 错误提示 -->
        <div v-if="visibleErrorMessage" class="alert-box alert-box--err">
          <AlertTriangle :size="15" />
          <span>{{ visibleErrorMessage }}</span>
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
  background: rgba(13, 14, 18, 0.66);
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
  grid-template-columns: repeat(4, minmax(0, 1fr));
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
  min-width: 0;
}

.meta-label {
  font-size: 11px;
  color: var(--text-muted);
}

.meta-item strong {
  font-size: 12px;
  color: var(--text-primary);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
  gap: 8px;
  flex-wrap: wrap;
}

.link-sep {
  width: 1px;
  height: 11px;
  background: var(--border-default);
}

.repo-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--gold-bright);
  text-decoration: none;
  transition: color 0.16s var(--ease-out-expo);
}

.repo-link:hover {
  color: #fff2cc;
  text-decoration: underline;
}

.reset-link {
  border: none;
  background: transparent;
  padding: 0;
  font-size: 11.5px;
  color: var(--text-secondary);
  cursor: pointer;
  transition: color 0.16s var(--ease-out-expo);
}

.reset-link:hover {
  color: var(--text-primary);
}

.hint-line {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.45;
}

.hint-line svg {
  margin-top: 2px;
}

.icon-jade {
  color: var(--jade);
  flex-shrink: 0;
}

.icon-gold {
  color: var(--gold-bright);
  flex-shrink: 0;
}

.icon-amber {
  color: var(--amber);
  flex-shrink: 0;
}

.icon-muted {
  color: var(--text-secondary);
  flex-shrink: 0;
}

.checking-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(226, 189, 107, 0.07);
  border: 1px dashed rgba(226, 189, 107, 0.3);
  font-size: 12px;
  color: var(--text-secondary);
}

.check-result {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 11px 13px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
}

.check-result--update {
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.12) 0%, rgba(226, 189, 107, 0.04) 100%);
  border-color: rgba(226, 189, 107, 0.38);
}

.check-result--important {
  background: linear-gradient(135deg, rgba(255, 180, 84, 0.14) 0%, rgba(255, 107, 122, 0.06) 100%);
  border-color: rgba(255, 180, 84, 0.48);
}

.check-result--latest {
  background: rgba(108, 203, 95, 0.08);
  border-color: rgba(108, 203, 95, 0.3);
}

.check-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.check-head-main {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  font-size: 13px;
  color: var(--text-primary);
}

.ver-delta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 8px;
  border-radius: 999px;
  background: rgba(11, 12, 16, 0.55);
  border: 1px solid var(--border-gold-soft);
  font-size: 12px;
}

.ver-delta-from {
  color: var(--text-secondary);
}

.ver-delta-arrow {
  color: var(--gold);
}

.ver-delta-to {
  color: var(--gold-bright);
  font-weight: 700;
}

.important-summary-tag {
  margin-inline-end: 0;
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
}

.check-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 11.5px;
  color: var(--text-secondary);
}

/* 版本变更说明面板 */
.changelog-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: 9px;
  background: rgba(9, 10, 14, 0.72);
  border: 1px solid var(--border-default);
}

.changelog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border-subtle);
}

.changelog-title-group {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}

.changelog-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: 0.01em;
}

.changelog-count {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  color: var(--gold-bright);
  background: var(--gold-soft);
  border: 1px solid var(--border-gold-soft);
}

.changelog-important-tag {
  margin-inline-end: 0;
  font-size: 10.5px;
  line-height: 16px;
  padding: 0 5px;
}

.changelog-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.expand-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--border-default);
  background: rgba(255, 255, 255, 0.03);
  color: var(--text-secondary);
  font-size: 11.5px;
  cursor: pointer;
  transition: all 0.16s var(--ease-out-expo);
}

.expand-toggle-btn:hover {
  border-color: var(--border-gold);
  color: var(--gold-bright);
  background: rgba(226, 189, 107, 0.08);
}

.releases-scroll {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 300px;
  overflow-y: auto;
  padding-right: 4px;
}

.release-entry {
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.022);
  border: 1px solid var(--border-subtle);
  overflow: hidden;
  transition: border-color 0.18s var(--ease-out-expo), background-color 0.18s var(--ease-out-expo);
}

.release-entry--latest {
  border-color: rgba(226, 189, 107, 0.24);
}

.release-entry--important {
  border-color: rgba(255, 180, 84, 0.34);
  box-shadow: inset 2px 0 0 var(--amber);
}

.release-entry-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  background: rgba(255, 255, 255, 0.018);
}

.release-entry:not(.release-entry--collapsed) .release-entry-head {
  border-bottom: 1px solid var(--border-subtle);
}

.release-toggle-trigger {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  border: none;
  background: transparent;
  padding: 0;
  text-align: left;
  cursor: pointer;
}

.release-toggle-trigger:hover .release-tag {
  color: var(--gold-bright);
}

.release-title-static {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.release-chevron {
  color: var(--text-muted);
  flex-shrink: 0;
}

.release-tag {
  font-size: 13px;
  font-weight: 700;
  color: var(--text-primary);
  letter-spacing: 0.01em;
  transition: color 0.16s var(--ease-out-expo);
}

.release-name {
  font-size: 12px;
  color: var(--text-secondary);
}

.release-pill-tag {
  margin-inline-end: 0;
  font-size: 10.5px;
  line-height: 16px;
  padding: 0 5px;
  font-weight: 600;
}

.release-collapsed-hint {
  font-size: 11px;
  color: var(--text-muted);
  margin-left: 2px;
}

.release-entry-meta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.release-date {
  font-size: 11px;
  color: var(--text-muted);
}

.release-tag-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 5px;
  color: var(--text-secondary);
  transition: all 0.16s var(--ease-out-expo);
}

.release-tag-link:hover {
  color: var(--gold-bright);
  background: var(--gold-soft);
}

.release-entry-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px 12px;
}

.release-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.release-section-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.section-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.release-section-title--feature {
  color: #8ee083;
}

.release-section-title--feature .section-dot {
  background: var(--jade);
}

.release-section-title--fix {
  color: #ffb8b8;
}

.release-section-title--fix .section-dot {
  background: var(--cinnabar);
}

.release-section-title--change {
  color: var(--gold-bright);
}

.release-section-title--change .section-dot {
  background: var(--gold);
}

.release-item-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.release-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 3px 6px;
  border-radius: 6px;
}

.release-item--important {
  background: rgba(255, 180, 84, 0.1);
  border: 1px solid rgba(255, 180, 84, 0.28);
  padding: 5px 8px;
}

.release-item-line {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  font-size: 12.5px;
  line-height: 1.55;
  color: #e9e6df;
}

.item-bullet {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--text-muted);
  margin-top: 8px;
  flex-shrink: 0;
}

.item-important-badge {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 5px;
  margin-top: 1px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 700;
  color: #ffe7c2;
  background: rgba(255, 107, 122, 0.28);
  border: 1px solid rgba(255, 180, 84, 0.55);
  flex-shrink: 0;
}

.item-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}

.release-children-list {
  list-style: none;
  margin: 2px 0 0 11px;
  padding: 0 0 0 11px;
  border-left: 1px solid rgba(255, 255, 255, 0.12);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.release-child-item {
  position: relative;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
  word-break: break-word;
}

.release-body-fallback {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.025);
  border: 1px solid var(--border-subtle);
  font-size: 12px;
  line-height: 1.6;
  color: #dedbd3;
  white-space: pre-wrap;
  word-break: break-word;
}

.release-body-empty {
  font-size: 12px;
  color: var(--text-muted);
}

.releases-fallback-empty {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.022);
  border: 1px dashed var(--border-default);
}

.releases-fallback-empty svg {
  margin-top: 2px;
}

.releases-fallback-copy {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.fallback-text {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.fallback-link {
  align-self: flex-start;
  font-weight: 500;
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

@media (max-width: 640px) {
  .meta-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
