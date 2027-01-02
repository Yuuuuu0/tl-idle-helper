<script setup>
/**
 * 根组件：配置 Ant Design Vue 暗黑鎏金主题算法，编排顶部矩阵总览、
 * 左侧多账号列表栏、右侧原版 TLPanel 内嵌工作台以及账号/策略克隆/脚本更新弹窗。
 */
import { computed, h, onBeforeUnmount, onMounted, ref } from 'vue';
import { Button, Tag, message, notification, theme } from 'ant-design-vue';
import zhCN from 'ant-design-vue/es/locale/zh_CN';
import { AlertTriangle, ArrowUpRight, Sparkles, X } from 'lucide-vue-next';
import { useMatrixStore } from './composables/useMatrixStore.js';
import { fetchTransferItemsPreview } from './services/api.js';
import {
  UPDATE_NOTIFICATION_KEY,
  useScriptUpdater,
} from './composables/useScriptUpdater.js';
import MatrixHeader from './components/MatrixHeader.vue';
import AccountSidebar from './components/AccountSidebar.vue';
import TlPanelStage from './components/TlPanelStage.vue';
import AccountFormModal from './components/AccountFormModal.vue';
import CloneConfigModal from './components/CloneConfigModal.vue';
import MatrixBackupModal from './components/MatrixBackupModal.vue';
import ScriptUpdateModal from './components/ScriptUpdateModal.vue';
import GemSynthModal from './components/GemSynthModal.vue';
import TradeCatalogModal from './components/TradeCatalogModal.vue';
import YuanbaoTransferModal from './components/YuanbaoTransferModal.vue';
import ItemTransferModal from './components/ItemTransferModal.vue';
import RecycleTemplateModal from './components/RecycleTemplateModal.vue';

/** Ant Design Vue 暗黑鎏金主题配置（显式指定亮金实心底深色文字与深底选中亮金文字，确保高对比度） */
const antdTheme = {
  algorithm: theme.darkAlgorithm,
  token: {
    colorPrimary: '#e2bd6b',
    colorInfo: '#e2bd6b',
    colorSuccess: '#6ccb5f',
    colorWarning: '#ffb454',
    colorError: '#ff8c98',
    colorTextLightSolid: '#161104',
    colorBgBase: '#121318',
    colorBgContainer: '#1b1d24',
    colorBgElevated: '#242731',
    colorBorder: 'rgba(255, 255, 255, 0.14)',
    colorBorderSecondary: 'rgba(255, 255, 255, 0.08)',
    colorTextBase: '#f4f2ec',
    controlItemBgActive: 'rgba(226, 189, 107, 0.22)',
    controlItemBgHover: 'rgba(255, 255, 255, 0.07)',
    borderRadius: 6,
    fontSize: 13,
  },
  components: {
    Radio: {
      buttonSolidCheckedColor: '#161104',
      buttonSolidCheckedBg: '#e6c473',
      buttonSolidCheckedHoverBg: '#f0d287',
      buttonSolidCheckedActiveBg: '#d8b25c',
      buttonBg: '#161820',
      buttonColor: '#ccc8be',
    },
    Segmented: {
      itemColor: '#b5b1a7',
      itemHoverColor: '#f4f2ec',
      itemSelectedBg: 'rgba(226, 189, 107, 0.24)',
      itemSelectedColor: '#fff4d6',
      trackBg: '#0f1116',
    },
    Select: {
      optionSelectedBg: 'rgba(226, 189, 107, 0.22)',
      optionSelectedColor: '#fff4d6',
      optionActiveBg: 'rgba(255, 255, 255, 0.08)',
    },
  },
};

const {
  accounts,
  loadingAccounts,
  selectedAccountId,
  selectedAccount,
  wsStatus,
  nowTick,
  busyMap,
  batchBusy,
  matrixMetrics,
  catalogItems,
  catalogEquipments,
  catalogEquipSets,
  catalogSyncedAt,
  lastRecycleRecord,
  itemTransferProgress,
  syncingCatalog,
  controllerProxy,
  onScriptUpdated,
  selectAccount,
  refreshAccounts,
  handleSyncItemCatalog,
  handleCreateAccount,
  handleUpdateAccount,
  handleDeleteAccount,
  handleAccountAction,
  handleTakeoverAccount,
  handleTransferYuanbao,
  handleTransferItems,
  handleExecuteGemSynth,
  handleBatchAction,
  handleCloneConfig,
  handleExportSingleAccount,
  handleImportSingleAccountFile,
  handleExportMatrix,
  handleImportMatrix,
} = useMatrixStore();

const [notificationApi, NotificationContextHolder] = notification.useNotification();

const sidebarFilter = ref('all');
const backupModalOpen = ref(false);
const scriptModalOpen = ref(false);
const transferModalOpen = ref(false);
const transferModalCurrency = ref('yuanbao');
const itemTransferModalOpen = ref(false);
const gemSynthModalOpen = ref(false);
const recycleModalOpen = ref(false);
const tradeCatalogModalOpen = ref(false);
const tradeCatalogInitialTab = ref('catalog');

/**
 * 开页自动检测到新版本时，展示一次暗黑鎏金风格的非模态轻提示。
 * @param {object} _checkRes 完整检查响应
 * @param {object} preview 精简预览数据（版本号、重要标记与首条变更摘要）
 */
function openScriptUpdateNotification(_checkRes, preview) {
  const isImportant = Boolean(preview?.hasImportantUpdate);
  const versionLabel = preview?.remoteVersion ? `v${preview.remoteVersion}` : '新版本';
  const openModalFromNotice = () => {
    notificationApi.destroy(UPDATE_NOTIFICATION_KEY);
    scriptModalOpen.value = true;
  };

  notificationApi.open({
    key: UPDATE_NOTIFICATION_KEY,
    placement: 'topRight',
    duration: 8,
    class: isImportant
      ? 'script-update-notice script-update-notice--important'
      : 'script-update-notice',
    style: {
      marginTop: '52px',
      width: '392px',
    },
    closeIcon: h(X, { size: 15 }),
    icon: () =>
      h(
        'span',
        {
          class: isImportant
            ? 'notice-icon-medallion notice-icon-medallion--important'
            : 'notice-icon-medallion',
        },
        [h(isImportant ? AlertTriangle : Sparkles, { size: 16 })],
      ),
    message: () =>
      h('div', { class: 'notice-title-row' }, [
        h('span', { class: 'notice-title-text' }, '发现挂机脚本新版本'),
        h('span', { class: 'notice-ver-pill tabular-nums' }, versionLabel),
        isImportant
          ? h(Tag, { color: 'volcano', class: 'notice-important-tag' }, () => '重要')
          : null,
      ]),
    description: () => {
      const children = [];
      if (preview?.versionRangeText) {
        children.push(
          h('div', { class: 'notice-range tabular-nums' }, preview.versionRangeText),
        );
      }
      if (preview?.highlight?.text) {
        children.push(
          h(
            'div',
            {
              class: preview.highlight.important
                ? 'notice-highlight notice-highlight--important'
                : 'notice-highlight',
            },
            [
              preview.highlight.important
                ? h('span', { class: 'notice-highlight-badge' }, '重要')
                : null,
              h('span', { class: 'notice-highlight-text' }, preview.highlight.text),
            ],
          ),
        );
      } else {
        children.push(
          h(
            'div',
            { class: 'notice-fallback-copy' },
            '上游脚本已发布新内容，可查看完整变更说明并一键无感热重载。',
          ),
        );
      }
      return h('div', { class: 'notice-body' }, children);
    },
    btn: () =>
      h(
        Button,
        {
          type: 'primary',
          size: 'small',
          onClick: openModalFromNotice,
        },
        () => [h('span', '查看更新说明'), h(ArrowUpRight, { size: 13 })],
      ),
  });
}

const scriptUpdater = useScriptUpdater({
  isModalOpen: () => scriptModalOpen.value,
  onUpdateAvailable: openScriptUpdateNotification,
  onDismissNotification: (key) => notificationApi.destroy(key),
});

const unsubscribeScriptUpdated = onScriptUpdated((msg) => {
  void scriptUpdater.handleRemoteScriptUpdated(msg);
});

onMounted(() => {
  // 开页异步静默检查挂机脚本更新，绝不阻塞账号矩阵与 WebSocket 初始化
  void scriptUpdater.autoCheckOnMount();
});

onBeforeUnmount(() => {
  unsubscribeScriptUpdated();
  notificationApi.destroy(UPDATE_NOTIFICATION_KEY);
});

/**
 * 打开挂机脚本更新弹窗并关闭可能仍在显示的更新轻提示。
 */
function openScriptUpdateModal() {
  scriptUpdater.dismissNotification();
  scriptModalOpen.value = true;
}

// 新增 / 编辑账号弹窗状态（按 ID 实时关联最新账号摘要，防止回填陈旧快照）
const accountModalOpen = ref(false);
const accountModalSubmitting = ref(false);
const editingAccountId = ref(null);
const editingAccount = computed(() => {
  if (!editingAccountId.value) return null;
  return accounts.value.find((item) => item.id === editingAccountId.value) || null;
});
const focusCredentials = ref(false);

// 策略批量克隆弹窗状态
const cloneModalOpen = ref(false);
const cloneModalSubmitting = ref(false);
const cloneInitialSourceId = ref(null);

function openCreateModal() {
  editingAccountId.value = null;
  focusCredentials.value = false;
  accountModalOpen.value = true;
}

function openEditModal(account, opts = {}) {
  editingAccountId.value = account?.id || null;
  focusCredentials.value = Boolean(opts.focusCredentials);
  accountModalOpen.value = true;
}

function openCloneModal(sourceId = null) {
  cloneInitialSourceId.value = sourceId || selectedAccountId.value || accounts.value[0]?.id || null;
  cloneModalOpen.value = true;
}

function openTransferYuanbaoModal(initialCurrency = 'yuanbao') {
  transferModalCurrency.value = initialCurrency === 'gold' ? 'gold' : 'yuanbao';
  transferModalOpen.value = true;
}

function openTransferItemsModal() {
  itemTransferModalOpen.value = true;
}

function openGemSynthModal() {
  gemSynthModalOpen.value = true;
}

function openTradeCatalogModal(initialTab = 'catalog') {
  tradeCatalogInitialTab.value = typeof initialTab === 'string' ? initialTab : 'catalog';
  tradeCatalogModalOpen.value = true;
}

async function handleAccountFormSubmit(event) {
  accountModalSubmitting.value = true;
  try {
    if (event.mode === 'create') {
      await handleCreateAccount(event.payload);
    } else {
      await handleUpdateAccount(event.id, event.payload);
    }
    accountModalOpen.value = false;
  } catch (err) {
    message.error(`保存账号失败：${err.message}`);
  } finally {
    accountModalSubmitting.value = false;
  }
}

async function handleCloneSubmit(payload) {
  cloneModalSubmitting.value = true;
  try {
    await handleCloneConfig(payload);
    cloneModalOpen.value = false;
  } catch (err) {
    message.error(`策略克隆失败：${err.message}`);
  } finally {
    cloneModalSubmitting.value = false;
  }
}
</script>

<template>
  <a-config-provider :theme="antdTheme" :locale="zhCN">
    <NotificationContextHolder />
    <div class="matrix-shell">
      <MatrixHeader
        :metrics="matrixMetrics"
        :ws-status="wsStatus"
        :account-count="accounts.length"
        :script-update="scriptUpdater.headerSummary.value"
        @open-create="openCreateModal"
        @open-clone="openCloneModal()"
        @open-backup="backupModalOpen = true"
        @open-script-update="openScriptUpdateModal"
        @quick-filter="sidebarFilter = $event"
      />

      <div class="matrix-workspace">
        <AccountSidebar
          v-model:external-filter="sidebarFilter"
          :accounts="accounts"
          :selected-account-id="selectedAccountId"
          :loading="loadingAccounts"
          :busy-map="busyMap"
          :batch-busy="batchBusy"
          :now-tick="nowTick"
          @select="selectAccount"
          @action="handleAccountAction"
          @takeover="handleTakeoverAccount"
          @batch-action="handleBatchAction"
          @edit="openEditModal"
          @delete="handleDeleteAccount"
          @refresh="refreshAccounts()"
          @open-create="openCreateModal"
          @open-transfer-yuanbao="openTransferYuanbaoModal"
          @open-transfer-items="openTransferItemsModal"
        />

        <TlPanelStage
          :account="selectedAccount"
          :controller-proxy="controllerProxy"
          :busy="Boolean(selectedAccount && busyMap[selectedAccount.id])"
          :now-tick="nowTick"
          :account-count="accounts.length"
          @action="handleAccountAction"
          @takeover="handleTakeoverAccount"
          @edit="openEditModal"
          @open-create="openCreateModal"
          @open-clone="openCloneModal"
          @open-gem-synth="openGemSynthModal"
          @open-recycle="recycleModalOpen = true"
          @open-trade-catalog="openTradeCatalogModal"
          @export-account="handleExportSingleAccount"
          @import-account-file="handleImportSingleAccountFile"
        />
      </div>

      <AccountFormModal
        v-model:open="accountModalOpen"
        :editing-account="editingAccount"
        :focus-credentials="focusCredentials"
        :submitting="accountModalSubmitting"
        @submit="handleAccountFormSubmit"
      />

      <CloneConfigModal
        v-model:open="cloneModalOpen"
        :accounts="accounts"
        :initial-source-id="cloneInitialSourceId"
        :submitting="cloneModalSubmitting"
        @submit="handleCloneSubmit"
      />

      <MatrixBackupModal
        v-model:open="backupModalOpen"
        :account-count="accounts.length"
        @export-matrix="handleExportMatrix"
        @import-matrix="({ bundle, mode }) => handleImportMatrix(bundle, mode)"
      />

      <ScriptUpdateModal
        v-model:open="scriptModalOpen"
        :updater="scriptUpdater"
        @updated="refreshAccounts({ silent: true })"
      />

      <YuanbaoTransferModal
        v-model:open="transferModalOpen"
        :accounts="accounts"
        :initial-currency="transferModalCurrency"
        :executor="handleTransferYuanbao"
      />

      <ItemTransferModal
        v-model:open="itemTransferModalOpen"
        :accounts="accounts"
        :progress="itemTransferProgress"
        :preview-fetcher="fetchTransferItemsPreview"
        :executor="handleTransferItems"
      />

      <RecycleTemplateModal
        v-model:open="recycleModalOpen"
        :accounts="accounts"
        :last-record="lastRecycleRecord"
        :focus-account-id="selectedAccount?.id || ''"
      />

      <GemSynthModal
        v-model:open="gemSynthModalOpen"
        :account="selectedAccount"
        :executor="handleExecuteGemSynth"
      />

      <TradeCatalogModal
        v-model:open="tradeCatalogModalOpen"
        :initial-tab="tradeCatalogInitialTab"
        :account="selectedAccount"
        :controller-proxy="controllerProxy"
        :catalog-items="catalogItems"
        :catalog-equipments="catalogEquipments"
        :catalog-equip-sets="catalogEquipSets"
        :catalog-synced-at="catalogSyncedAt"
        :syncing-catalog="syncingCatalog"
        :on-sync-catalog="handleSyncItemCatalog"
      />
    </div>
  </a-config-provider>
</template>

<style scoped>
.matrix-shell {
  width: 100vw;
  height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--bg-canvas);
  overflow: hidden;
}

.matrix-workspace {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}
</style>

<style>
/* 开页脚本新版本轻提示暗黑鎏金定制外观 */
.ant-notification-notice.script-update-notice {
  position: relative;
  overflow: hidden;
  padding: 15px 16px 14px;
  border-radius: 11px;
  background: linear-gradient(155deg, #20222b 0%, #15171e 100%) !important;
  border: 1px solid rgba(226, 189, 107, 0.42);
  box-shadow:
    0 20px 52px rgba(0, 0, 0, 0.64),
    0 0 24px rgba(226, 189, 107, 0.1),
    inset 0 1px 0 rgba(255, 255, 255, 0.06);
}

.ant-notification-notice.script-update-notice::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  background: linear-gradient(90deg, transparent 0%, #e2bd6b 30%, #f2d38a 60%, transparent 100%);
}

.ant-notification-notice.script-update-notice--important {
  border-color: rgba(255, 180, 84, 0.56);
  box-shadow:
    0 20px 52px rgba(0, 0, 0, 0.66),
    0 0 26px rgba(255, 140, 152, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 0.06);
}

.ant-notification-notice.script-update-notice--important::before {
  background: linear-gradient(90deg, transparent 0%, #ffb454 30%, #ff8c98 65%, transparent 100%);
}

.script-update-notice .ant-notification-notice-icon {
  margin-inline-start: 0;
  line-height: 0;
}

.script-update-notice .ant-notification-notice-with-icon .ant-notification-notice-message,
.script-update-notice .ant-notification-notice-with-icon .ant-notification-notice-description {
  margin-inline-start: 42px;
}

.script-update-notice .ant-notification-notice-btn {
  margin-top: 10px;
}

.notice-icon-medallion {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--gold-bright);
  background: rgba(226, 189, 107, 0.16);
  border: 1px solid rgba(226, 189, 107, 0.4);
}

.notice-icon-medallion--important {
  color: var(--amber);
  background: rgba(255, 180, 84, 0.18);
  border-color: rgba(255, 180, 84, 0.52);
}

.notice-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding-right: 18px;
}

.notice-title-text {
  font-size: 13.5px;
  font-weight: 700;
  color: var(--text-primary);
}

.notice-ver-pill {
  display: inline-flex;
  align-items: center;
  height: 19px;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  color: var(--gold-bright);
  background: rgba(226, 189, 107, 0.18);
  border: 1px solid rgba(226, 189, 107, 0.36);
}

.notice-important-tag {
  margin-inline-end: 0;
  font-size: 10.5px;
  line-height: 16px;
  padding: 0 5px;
  font-weight: 600;
}

.notice-body {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-top: 4px;
}

.notice-range {
  font-size: 11.5px;
  color: var(--text-secondary);
}

.notice-highlight {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.035);
  border-left: 2px solid var(--gold);
  font-size: 12px;
  line-height: 1.5;
  color: #e9e6df;
}

.notice-highlight--important {
  background: rgba(255, 180, 84, 0.1);
  border-left-color: var(--amber);
}

.notice-highlight-badge {
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 4px;
  margin-top: 1px;
  border-radius: 3px;
  font-size: 10px;
  font-weight: 700;
  color: #ffe7c2;
  background: rgba(255, 107, 122, 0.3);
  border: 1px solid rgba(255, 180, 84, 0.55);
  flex-shrink: 0;
}

.notice-highlight-text {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.notice-fallback-copy {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}
</style>
