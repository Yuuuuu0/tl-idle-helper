<script setup>
/**
 * 根组件：配置 Ant Design Vue 暗黑鎏金主题算法，编排顶部矩阵总览、
 * 左侧多账号列表栏、右侧原版 TLPanel 内嵌工作台以及账号/策略克隆弹窗。
 */
import { ref } from 'vue';
import { message, theme } from 'ant-design-vue';
import zhCN from 'ant-design-vue/es/locale/zh_CN';
import { useMatrixStore } from './composables/useMatrixStore.js';
import MatrixHeader from './components/MatrixHeader.vue';
import AccountSidebar from './components/AccountSidebar.vue';
import TlPanelStage from './components/TlPanelStage.vue';
import AccountFormModal from './components/AccountFormModal.vue';
import CloneConfigModal from './components/CloneConfigModal.vue';

/** Ant Design Vue 暗黑鎏金主题配置（严格遵循设计规范 token） */
const antdTheme = {
  algorithm: theme.darkAlgorithm,
  token: {
    colorPrimary: '#e2bd6b',
    colorInfo: '#e2bd6b',
    colorSuccess: '#6ccb5f',
    colorWarning: '#ffb454',
    colorError: '#ff8c98',
    colorBgBase: '#121318',
    colorBgContainer: '#1f1f1f',
    colorBgElevated: '#262626',
    colorBorder: 'rgba(255, 255, 255, 0.12)',
    colorBorderSecondary: 'rgba(255, 255, 255, 0.07)',
    colorTextBase: '#f2f0ea',
    borderRadius: 6,
    fontSize: 13,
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
  matrixMetrics,
  controllerProxy,
  selectAccount,
  refreshAccounts,
  handleCreateAccount,
  handleUpdateAccount,
  handleDeleteAccount,
  handleAccountAction,
  handleCloneConfig,
} = useMatrixStore();

const sidebarFilter = ref('all');

// 新增 / 编辑账号弹窗状态
const accountModalOpen = ref(false);
const accountModalSubmitting = ref(false);
const editingAccount = ref(null);
const focusCredentials = ref(false);

// 策略批量克隆弹窗状态
const cloneModalOpen = ref(false);
const cloneModalSubmitting = ref(false);
const cloneInitialSourceId = ref(null);

function openCreateModal() {
  editingAccount.value = null;
  focusCredentials.value = false;
  accountModalOpen.value = true;
}

function openEditModal(account, opts = {}) {
  editingAccount.value = account;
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
        @quick-filter="sidebarFilter = $event"
      />

      <div class="matrix-workspace">
        <AccountSidebar
          v-model:external-filter="sidebarFilter"
          :accounts="accounts"
          :selected-account-id="selectedAccountId"
          :loading="loadingAccounts"
          :busy-map="busyMap"
          :now-tick="nowTick"
          @select="selectAccount"
          @action="handleAccountAction"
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
