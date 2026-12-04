<script setup>
/**
 * 根组件：配置 Ant Design Vue 暗黑鎏金主题算法，编排顶部矩阵总览、
 * 左侧多账号列表栏、右侧原版 TLPanel 内嵌工作台以及账号/策略克隆弹窗。
 */
import { computed, ref } from 'vue';
import { message, theme } from 'ant-design-vue';
import zhCN from 'ant-design-vue/es/locale/zh_CN';
import { useMatrixStore } from './composables/useMatrixStore.js';
import MatrixHeader from './components/MatrixHeader.vue';
import AccountSidebar from './components/AccountSidebar.vue';
import TlPanelStage from './components/TlPanelStage.vue';
import AccountFormModal from './components/AccountFormModal.vue';
import CloneConfigModal from './components/CloneConfigModal.vue';
import MatrixBackupModal from './components/MatrixBackupModal.vue';
import ScriptUpdateModal from './components/ScriptUpdateModal.vue';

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
  controllerProxy,
  selectAccount,
  refreshAccounts,
  handleCreateAccount,
  handleUpdateAccount,
  handleDeleteAccount,
  handleAccountAction,
  handleBatchAction,
  handleCloneConfig,
  handleExportSingleAccount,
  handleImportSingleAccountFile,
  handleExportMatrix,
  handleImportMatrix,
} = useMatrixStore();

const sidebarFilter = ref('all');
const backupModalOpen = ref(false);
const scriptModalOpen = ref(false);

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
    <div class="matrix-shell">
      <MatrixHeader
        :metrics="matrixMetrics"
        :ws-status="wsStatus"
        :account-count="accounts.length"
        @open-create="openCreateModal"
        @open-clone="openCloneModal()"
        @open-backup="backupModalOpen = true"
        @open-script-update="scriptModalOpen = true"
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
          @batch-action="handleBatchAction"
          @edit="openEditModal"
          @delete="handleDeleteAccount"
          @refresh="refreshAccounts()"
          @open-create="openCreateModal"
        />

        <TlPanelStage
          :account="selectedAccount"
          :controller-proxy="controllerProxy"
          :busy="Boolean(selectedAccount && busyMap[selectedAccount.id])"
          :now-tick="nowTick"
          :account-count="accounts.length"
          @action="handleAccountAction"
          @edit="openEditModal"
          @open-create="openCreateModal"
          @open-clone="openCloneModal"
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
        @updated="refreshAccounts({ silent: true })"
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
