<script setup>
/**
 * 全矩阵配置备份导出与恢复导入弹窗
 * 支持将当前所有大小号编队信息及各自的挂机策略一键打包导出（可选是否含敏感密码/Token），
 * 并支持从备份 JSON 文件预览并智能合并恢复全套账号矩阵。
 */
import { computed, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import {
  CheckCircle2,
  Download,
  FileJson,
  FolderArchive,
  ShieldAlert,
  ShieldCheck,
  Upload,
} from 'lucide-vue-next';

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  accountCount: {
    type: Number,
    default: 0,
  },
});

const emit = defineEmits(['update:open', 'export-matrix', 'import-matrix']);

const includeCredentials = ref(false);
const exporting = ref(false);
const importing = ref(false);
const importMode = ref('merge');
const fileInputRef = ref(null);
const loadedFileName = ref('');
const parsedBundle = ref(null);
const parseError = ref('');

watch(
  () => props.open,
  (visible) => {
    if (!visible) return;
    includeCredentials.value = false;
    importMode.value = 'merge';
    loadedFileName.value = '';
    parsedBundle.value = null;
    parseError.value = '';
  },
);

const bundleStats = computed(() => {
  const b = parsedBundle.value;
  if (!b || !Array.isArray(b.accounts)) return null;
  const total = b.accounts.length;
  const mainCount = b.accounts.filter((a) => a.roleTag === 'main').length;
  const altCount = total - mainCount;
  return {
    total,
    mainCount,
    altCount,
    includeCredentials: Boolean(b.includeCredentials),
    exportedAt: b.exportedAt ? new Date(b.exportedAt).toLocaleString('zh-CN') : '未知时间',
  };
});

async function onExportClick() {
  exporting.value = true;
  try {
    await emit('export-matrix', includeCredentials.value);
  } finally {
    exporting.value = false;
  }
}

function triggerFilePick() {
  fileInputRef.value?.click();
}

/**
 * 读取并校验用户选择的本地备份 JSON 文件。
 * @param {Event} event 文件选择事件
 */
async function onFileSelected(event) {
  const file = event.target?.files?.[0];
  if (event.target) event.target.value = '';
  if (!file) return;

  loadedFileName.value = file.name;
  parsedBundle.value = null;
  parseError.value = '';

  try {
    const text = await file.text();
    const json = JSON.parse(text);
    if (!json || typeof json !== 'object' || json.format !== 'tl-cli-matrix' || !Array.isArray(json.accounts)) {
      parseError.value =
        json?.format === 'tl-autopilot-full' || json?.version
          ? '这是单账号策略配置文件，请使用右侧单账号顶栏的「导入配置」按钮导入'
          : '文件不是有效的矩阵备份格式（需为 tl-cli-matrix）';
      return;
    }
    parsedBundle.value = json;
  } catch (err) {
    parseError.value = `解析 JSON 文件失败：${err.message}`;
  }
}

async function onImportConfirm() {
  if (!parsedBundle.value) {
    message.warning('请先选择有效的矩阵备份 JSON 文件');
    return;
  }
  importing.value = true;
  try {
    await emit('import-matrix', {
      bundle: parsedBundle.value,
      mode: importMode.value,
    });
    emit('update:open', false);
  } finally {
    importing.value = false;
  }
}
</script>

<template>
  <a-modal
    :open="open"
    title="全矩阵编队与策略备份 / 恢复"
    :width="620"
    :footer="null"
    destroy-on-close
    @cancel="emit('update:open', false)"
  >
    <div class="backup-layout">
      <!-- 模块 1：导出全矩阵备份 -->
      <section class="backup-card">
        <div class="card-header">
          <div class="header-title-wrap">
            <span class="icon-badge icon-badge--gold">
              <Download :size="15" />
            </span>
            <div>
              <strong class="card-title">导出全矩阵配置备份</strong>
              <p class="card-sub">
                仅打包全部 {{ accountCount }} 个账号的备注定位、连接参数与挂机/交易策略，不含历史统计与日志
              </p>
            </div>
          </div>
        </div>

        <div class="cred-switch-box" :class="{ 'cred-switch-box--warn': includeCredentials }">
          <div class="cred-copy">
            <span class="cred-headline">
              <ShieldAlert v-if="includeCredentials" :size="14" class="icon-warn" />
              <ShieldCheck v-else :size="14" class="icon-jade" />
              <strong>{{ includeCredentials ? '包含登录凭证（密码与 SessionToken）' : '安全脱敏导出（默认推荐）' }}</strong>
            </span>
            <span class="cred-desc">
              {{
                includeCredentials
                  ? '导出文件将包含明文密码与 Token，可用于新服务器一键完整重建全部账号，请勿发给他人。'
                  : '仅导出账号结构与全部挂机策略配置，不包含密码与 SessionToken，适合跨环境同步配置或分享备份。'
              }}
            </span>
          </div>
          <a-switch v-model:checked="includeCredentials" />
        </div>

        <div class="card-action-row">
          <a-button
            type="primary"
            :disabled="accountCount === 0"
            :loading="exporting"
            @click="onExportClick"
          >
            <Download :size="14" />
            <span>下载矩阵备份文件 (.json)</span>
          </a-button>
        </div>
      </section>

      <!-- 模块 2：导入恢复矩阵备份 -->
      <section class="backup-card">
        <div class="card-header">
          <div class="header-title-wrap">
            <span class="icon-badge icon-badge--jade">
              <FolderArchive :size="15" />
            </span>
            <div>
              <strong class="card-title">从备份文件导入 / 恢复矩阵</strong>
              <p class="card-sub">
                按「区服 + 登录账号名」自动识别已有账号，合并更新策略或批量补建新账号
              </p>
            </div>
          </div>
        </div>

        <input
          ref="fileInputRef"
          type="file"
          accept=".json,application/json"
          style="display: none"
          @change="onFileSelected"
        />

        <div class="upload-dropzone" @click="triggerFilePick">
          <FileJson :size="20" class="dropzone-icon" />
          <div class="dropzone-text">
            <strong>{{ loadedFileName || '点击选择 tl-matrix-backup-*.json 备份文件' }}</strong>
            <span>支持脱敏策略包合并更新，或含凭证备份包一键全量建号恢复</span>
          </div>
          <a-button size="small" @click.stop="triggerFilePick">
            <Upload :size="13" />
            <span>选择文件</span>
          </a-button>
        </div>

        <div v-if="parseError" class="parse-alert parse-alert--err">
          {{ parseError }}
        </div>

        <div v-if="bundleStats" class="bundle-preview">
          <div class="preview-meta">
            <CheckCircle2 :size="14" class="icon-jade" />
            <span>
              已识别 <strong>{{ bundleStats.total }}</strong> 个账号（大号 {{ bundleStats.mainCount }} / 小号 {{ bundleStats.altCount }}）
              · {{ bundleStats.includeCredentials ? '含登录凭证' : '脱敏配置包' }}
              · 导出于 {{ bundleStats.exportedAt }}
            </span>
          </div>

          <a-radio-group v-model:value="importMode" button-style="solid" class="mode-radio-group">
            <a-radio-button value="merge">
              <span>合并更新同名账号 + 新建缺失账号</span>
            </a-radio-button>
            <a-radio-button value="create_only">
              <span>仅新建缺失账号（跳过已有账号）</span>
            </a-radio-button>
          </a-radio-group>

          <div class="card-action-row">
            <a-button type="primary" :loading="importing" @click="onImportConfirm">
              <Upload :size="14" />
              <span>立即执行导入恢复</span>
            </a-button>
          </div>
        </div>
      </section>
    </div>
  </a-modal>
</template>

<style scoped>
.backup-layout {
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin-top: 4px;
}

.backup-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 10px;
  background: rgba(13, 14, 18, 0.62);
  border: 1px solid var(--border-subtle);
}

.header-title-wrap {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.icon-badge {
  width: 32px;
  height: 32px;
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

.icon-badge--jade {
  color: var(--jade);
  background: var(--jade-soft);
  border: 1px solid rgba(108, 203, 95, 0.28);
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
}

.cred-switch-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid var(--border-subtle);
  transition: border-color 0.16s ease, background-color 0.16s ease;
}

.cred-switch-box--warn {
  background: rgba(255, 180, 84, 0.09);
  border-color: rgba(255, 180, 84, 0.36);
}

.cred-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.cred-headline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--text-primary);
}

.cred-desc {
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.45;
}

.icon-jade {
  color: var(--jade);
  flex-shrink: 0;
}

.icon-warn {
  color: var(--amber);
  flex-shrink: 0;
}

.upload-dropzone {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px dashed var(--border-default);
  background: rgba(255, 255, 255, 0.025);
  cursor: pointer;
  transition: border-color 0.16s ease, background-color 0.16s ease;
}

.upload-dropzone:hover {
  border-color: var(--border-gold);
  background: rgba(226, 189, 107, 0.05);
}

.dropzone-icon {
  color: var(--gold);
  flex-shrink: 0;
}

.dropzone-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}

.dropzone-text strong {
  font-size: 12.5px;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dropzone-text span {
  font-size: 11px;
  color: var(--text-muted);
}

.parse-alert--err {
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--cinnabar-soft);
  border: 1px solid rgba(255, 140, 152, 0.35);
  color: #ffc2c9;
  font-size: 12px;
}

.bundle-preview {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 4px;
}

.preview-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

.preview-meta strong {
  color: var(--gold-bright);
}

.mode-radio-group {
  display: flex;
  width: 100%;
}

.mode-radio-group :deep(.ant-radio-button-wrapper) {
  flex: 1;
  min-width: 0;
  padding-inline: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
}

.card-action-row {
  display: flex;
  justify-content: flex-end;
}
</style>
