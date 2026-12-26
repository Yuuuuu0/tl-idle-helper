<script setup>
/**
 * 新增 / 编辑账号及更新凭证弹窗
 * 支持区服预设与自定义输入、子账号账密直连、主账号 OAuth Session 一键复制 F12 提取命令
 * 与粘贴 JSON 自动解析回填，以及顶号自动接回时长等高级连接配置。
 */
import { computed, reactive, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import {
  Check,
  CheckCircle2,
  Copy,
  Crown,
  KeyRound,
  Lock,
  Terminal,
  Users,
} from 'lucide-vue-next';
import { OAUTH_EXTRACT_COMMAND, SERVER_PRESETS } from '../constants/matrix.js';
import { copyToClipboard } from '../utils/format.js';
import { parseGameSessionJson, resolveSessionJsonForSubmit } from '../utils/session-parser.js';

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  editingAccount: {
    type: Object,
    default: null,
  },
  focusCredentials: {
    type: Boolean,
    default: false,
  },
  submitting: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits(['update:open', 'submit']);

const copiedCmd = ref(false);
const parsedSessionInfo = ref(null);
const sessionParseError = ref('');

const DEFAULT_YIELD_RESUME_MINUTES = 15;

const form = reactive({
  label: '',
  roleTag: 'alt',
  serverUrl: SERVER_PRESETS[0].value,
  authType: 'password',
  username: '',
  password: '',
  sessionToken: '',
  sessionJson: '',
  autoConnect: true,
  autopilotEnabled: false,
  yieldAutoResumeMinutes: DEFAULT_YIELD_RESUME_MINUTES,
  reconnectNow: true,
});

const isEditMode = computed(() => Boolean(props.editingAccount?.id));

const modalTitle = computed(() => {
  if (!isEditMode.value) return '新增游戏账号';
  return props.focusCredentials
    ? `更新凭证 · ${props.editingAccount.label}`
    : `编辑账号 · ${props.editingAccount.label}`;
});

const serverAutoCompleteOptions = SERVER_PRESETS.map((item) => ({
  value: item.value,
  label: `${item.label} (${item.value})`,
}));

const yieldPresets = [
  { label: '仅手动', value: 0 },
  { label: '15 分钟', value: 15 },
  { label: '30 分钟', value: 30 },
  { label: '60 分钟', value: 60 },
];

/**
 * 重置表单为新增模式或从正在编辑的账号回填初始值。
 */
function hydrateForm() {
  parsedSessionInfo.value = null;
  sessionParseError.value = '';
  copiedCmd.value = false;

  if (props.editingAccount) {
    const acc = props.editingAccount;
    form.label = acc.label || '';
    form.roleTag = acc.roleTag === 'main' ? 'main' : 'alt';
    form.serverUrl = acc.serverUrl || SERVER_PRESETS[0].value;
    form.authType = acc.authType === 'session' ? 'session' : 'password';
    form.username = acc.username || '';
    form.password = '';
    form.sessionToken = '';
    form.sessionJson = '';
    form.autoConnect = acc.autoConnect !== false;
    form.autopilotEnabled =
      acc.autoResumeAutopilot !== undefined
        ? Boolean(acc.autoResumeAutopilot)
        : Boolean(acc.autopilotEnabled);
    const parsedMinutes = Number(acc.yieldAutoResumeMinutes);
    form.yieldAutoResumeMinutes = Number.isFinite(parsedMinutes)
      ? Math.max(0, parsedMinutes)
      : DEFAULT_YIELD_RESUME_MINUTES;
    form.reconnectNow =
      props.focusCredentials ||
      acc.connectionState === 'auth_failed' ||
      acc.connectionState === 'yielded';
  } else {
    form.label = '';
    form.roleTag = 'alt';
    form.serverUrl = SERVER_PRESETS[0].value;
    form.authType = 'password';
    form.username = '';
    form.password = '';
    form.sessionToken = '';
    form.sessionJson = '';
    form.autoConnect = true;
    form.autopilotEnabled = false;
    form.yieldAutoResumeMinutes = DEFAULT_YIELD_RESUME_MINUTES;
    form.reconnectNow = true;
  }
}

watch(
  [() => props.open, () => props.editingAccount?.id],
  ([visible]) => {
    if (visible) hydrateForm();
  },
  { immediate: true },
);

/**
 * 尝试解析用户粘贴的 game_session JSON（兼容外层带引号的二次序列化文本），
 * 识别后自动回填 username 与 sessionToken。
 * @param {string} rawText 文本框原始输入
 */
function handleSessionJsonInput(rawText) {
  parsedSessionInfo.value = null;
  sessionParseError.value = '';
  const result = parseGameSessionJson(rawText);
  if (result.empty) return;
  if (!result.ok) {
    sessionParseError.value = result.error;
    return;
  }
  if (result.username) form.username = result.username;
  if (result.sessionToken) form.sessionToken = result.sessionToken;
  if (!form.label && result.username) {
    form.label = form.roleTag === 'main' ? `大号-${result.username}` : result.username;
  }
  parsedSessionInfo.value = {
    username: result.username || form.username,
    tokenLength: result.sessionToken.length,
  };
}

/**
 * 一键复制浏览器 F12 提取命令至剪贴板。
 */
async function handleCopyCommand() {
  const ok = await copyToClipboard(OAUTH_EXTRACT_COMMAND);
  if (ok) {
    copiedCmd.value = true;
    message.success('已复制提取命令，请到游戏页面 F12 控制台粘贴回车后将剪贴板内容粘贴至下方');
    setTimeout(() => {
      copiedCmd.value = false;
    }, 2400);
  } else {
    message.warning('剪贴板写入受限，请手动选中命令复制');
  }
}

/**
 * 校验并提交新增或更新请求。
 */
async function handleOk() {
  const label = form.label.trim();
  const serverUrl = form.serverUrl.trim();
  const username = form.username.trim();
  const password = form.password;
  const sessionToken = form.sessionToken.trim();
  const sessionJson = form.sessionJson.trim();

  if (!label) {
    message.warning('请填写账号备注名称');
    return;
  }
  if (!serverUrl || !/^https?:\/\//i.test(serverUrl)) {
    message.warning('请填写以 http:// 或 https:// 开头的有效区服地址');
    return;
  }

  if (form.authType === 'password') {
    if (!username) {
      message.warning('请填写游戏登录账号名');
      return;
    }
    if (!isEditMode.value && !password) {
      message.warning('请填写子账号登录密码');
      return;
    }
  } else {
    if (!username && !sessionJson) {
      message.warning('请粘贴 game_session JSON 或手动填写账号名与 SessionToken');
      return;
    }
    if (!isEditMode.value && !sessionToken && !sessionJson) {
      message.warning('请粘贴 game_session JSON 或填写 SessionToken');
      return;
    }
  }

  const effectiveSessionJson = resolveSessionJsonForSubmit({
    authType: form.authType,
    sessionJson,
    parsedOk: Boolean(parsedSessionInfo.value),
    username,
    sessionToken,
  });

  if (!isEditMode.value) {
    const payload = {
      label,
      roleTag: form.roleTag,
      serverUrl,
      authType: form.authType,
      username,
      password: form.authType === 'password' ? password : '',
      sessionToken: form.authType === 'session' ? sessionToken : '',
      sessionJson: effectiveSessionJson,
      autoConnect: Boolean(form.autoConnect),
      autopilotEnabled: Boolean(form.autopilotEnabled),
      yieldAutoResumeMinutes: Math.max(0, Number(form.yieldAutoResumeMinutes) || 0),
    };
    emit('submit', { mode: 'create', payload });
  } else {
    const payload = {
      label,
      roleTag: form.roleTag,
      serverUrl,
      authType: form.authType,
      username,
      autoConnect: Boolean(form.autoConnect),
      autopilotEnabled: Boolean(form.autopilotEnabled),
      yieldAutoResumeMinutes: Math.max(0, Number(form.yieldAutoResumeMinutes) || 0),
    };
    if (form.authType === 'password' && password) {
      payload.password = password;
    }
    if (form.authType === 'session') {
      if (effectiveSessionJson) payload.sessionJson = effectiveSessionJson;
      if (sessionToken) payload.sessionToken = sessionToken;
    }
    if (form.reconnectNow) {
      payload.reconnectNow = true;
    }
    emit('submit', { mode: 'edit', id: props.editingAccount.id, payload });
  }
}
</script>

<template>
  <a-modal
    :open="open"
    :title="modalTitle"
    :width="600"
    :confirm-loading="submitting"
    ok-text="保存账号"
    cancel-text="取消"
    destroy-on-close
    @ok="handleOk"
    @cancel="emit('update:open', false)"
  >
    <a-form layout="vertical" class="account-form">
      <!-- 备注名与大号/小号定位 -->
      <div class="form-row-2">
        <a-form-item label="账号备注名" required>
          <a-input
            v-model:value="form.label"
            placeholder="例如：大号-逍遥 / 材料小号1"
            maxlength="32"
          />
        </a-form-item>

        <a-form-item label="矩阵角色定位">
          <a-radio-group v-model:value="form.roleTag" button-style="solid" class="full-radio-group">
            <a-radio-button value="main">
              <span class="radio-inline">
                <Crown :size="13" />
                <span>主号大号</span>
              </span>
            </a-radio-button>
            <a-radio-button value="alt">
              <span class="radio-inline">
                <Users :size="13" />
                <span>供养小号</span>
              </span>
            </a-radio-button>
          </a-radio-group>
        </a-form-item>
      </div>

      <!-- 区服地址选择 -->
      <a-form-item label="游戏区服地址" required>
        <a-auto-complete
          v-model:value="form.serverUrl"
          :options="serverAutoCompleteOptions"
          placeholder="输入或选择区服地址，如 https://tl2.jayczee.top:11212"
        />
        <div class="preset-row">
          <a-button
            v-for="preset in SERVER_PRESETS"
            :key="preset.value"
            size="small"
            :type="form.serverUrl === preset.value ? 'primary' : 'default'"
            :ghost="form.serverUrl === preset.value"
            @click="form.serverUrl = preset.value"
          >
            {{ preset.label }}
          </a-button>
        </div>
      </a-form-item>

      <!-- 登录认证方式 -->
      <a-form-item label="登录认证方式">
        <a-radio-group v-model:value="form.authType" button-style="solid" class="full-radio-group">
          <a-radio-button value="password">
            <span class="radio-inline">
              <Lock :size="13" />
              <span>子账号（账密直连）</span>
            </span>
          </a-radio-button>
          <a-radio-button value="session">
            <span class="radio-inline">
              <KeyRound :size="13" />
              <span>主账号（OAuth Session）</span>
            </span>
          </a-radio-button>
        </a-radio-group>
      </a-form-item>

      <!-- 子账号账密表单 -->
      <template v-if="form.authType === 'password'">
        <div class="form-row-2">
          <a-form-item label="登录账号名 (username)" required>
            <a-input
              v-model:value="form.username"
              placeholder="输入游戏登录账号"
              autocomplete="off"
            />
          </a-form-item>

          <a-form-item :label="isEditMode ? '登录密码（留空不修改）' : '登录密码'" :required="!isEditMode">
            <a-input-password
              v-model:value="form.password"
              :placeholder="isEditMode && editingAccount?.hasPassword ? '已保存密码，留空保持不变' : '输入账号密码'"
              autocomplete="new-password"
            />
          </a-form-item>
        </div>
      </template>

      <!-- 主账号 OAuth Session 引导与智能识别 -->
      <template v-else>
        <div class="oauth-guide-box">
          <div class="oauth-guide-head">
            <span class="oauth-guide-title">
              <Terminal :size="14" />
              <span>一键提取浏览器 OAuth Session</span>
            </span>
            <a-button size="small" type="primary" ghost @click="handleCopyCommand">
              <Check v-if="copiedCmd" :size="13" />
              <Copy v-else :size="13" />
              <span>{{ copiedCmd ? '已复制命令' : '复制提取命令' }}</span>
            </a-button>
          </div>
          <code class="oauth-command-code">{{ OAUTH_EXTRACT_COMMAND }}</code>
          <div class="oauth-guide-steps">
            在已登录进入角色的浏览器游戏页面按 F12 打开控制台（Console），粘贴并回车执行上方命令（约 1 秒自动提取写入剪贴板），然后将剪贴板中的 JSON 直接粘贴到下方输入框。
          </div>
        </div>

        <a-form-item label="快捷粘贴 game_session JSON（自动识别回填）">
          <a-textarea
            v-model:value="form.sessionJson"
            :rows="3"
            placeholder='粘贴 {"username":"...","sessionToken":"..."} 自动识别并回填账号与 Token'
            @update:value="handleSessionJsonInput"
          />
          <div v-if="parsedSessionInfo" class="session-parse-ok">
            <CheckCircle2 :size="13" />
            <span>
              已自动识别账号「{{ parsedSessionInfo.username || '未指定' }}」，SessionToken（{{ parsedSessionInfo.tokenLength }} 字符）已回填
            </span>
          </div>
          <div v-else-if="sessionParseError" class="session-parse-err">
            {{ sessionParseError }}
          </div>
        </a-form-item>

        <div class="form-row-2">
          <a-form-item label="账号名 (username)" required>
            <a-input
              v-model:value="form.username"
              placeholder="粘贴 JSON 自动填充或手动填写"
              autocomplete="off"
            />
          </a-form-item>

          <a-form-item :label="isEditMode ? 'SessionToken（留空不修改）' : 'SessionToken'" :required="!isEditMode && !form.sessionJson">
            <a-input-password
              v-model:value="form.sessionToken"
              :placeholder="isEditMode && editingAccount?.hasSessionToken ? '已保存 Token，粘贴或留空保持不变' : '粘贴 JSON 自动填充或手动输入'"
              autocomplete="off"
            />
          </a-form-item>
        </div>
      </template>

      <a-divider style="margin: 12px 0 14px" />

      <!-- 高级连接与让位恢复设置 -->
      <div class="advanced-section">
        <div class="advanced-grid">
          <div class="switch-row">
            <div class="switch-copy">
              <strong>启动自动连接</strong>
              <span>CLI 服务启动时自动登录该账号进入游戏</span>
            </div>
            <a-switch v-model:checked="form.autoConnect" />
          </div>

          <div class="switch-row">
            <div class="switch-copy">
              <strong>{{ isEditMode ? '断线/重启自动托管' : '连接后自动托管' }}</strong>
              <span>{{
                isEditMode
                  ? '断线重连或服务重启后自动重新开始挂机托管'
                  : '进入角色后自动开启托管并支持断线自恢复'
              }}</span>
            </div>
            <a-switch v-model:checked="form.autopilotEnabled" />
          </div>

          <div v-if="isEditMode" class="switch-row switch-row--full">
            <div class="switch-copy">
              <strong>保存后立即重连</strong>
              <span>更新凭证或退出让位态后立即重新连接游戏</span>
            </div>
            <a-switch v-model:checked="form.reconnectNow" />
          </div>
        </div>

        <a-form-item
          label="被顶号让位后自动接回时间"
          style="margin-top: 12px; margin-bottom: 0"
          extra="当浏览器登录触发 4001 顶号进入让位态后，等待指定分钟数再自动尝试接回；填 0 表示仅手动恢复。"
        >
          <div class="yield-input-row">
            <a-input-number
              v-model:value="form.yieldAutoResumeMinutes"
              :min="0"
              :max="1440"
              :step="5"
              addon-after="分钟"
              style="width: 156px"
            />
            <div class="yield-preset-btns">
              <a-button
                v-for="item in yieldPresets"
                :key="item.value"
                size="small"
                :type="Number(form.yieldAutoResumeMinutes) === item.value ? 'primary' : 'default'"
                :ghost="Number(form.yieldAutoResumeMinutes) === item.value"
                @click="form.yieldAutoResumeMinutes = item.value"
              >
                {{ item.label }}
              </a-button>
            </div>
          </div>
        </a-form-item>
      </div>
    </a-form>
  </a-modal>
</template>

<style scoped>
.account-form {
  margin-top: 4px;
}

.form-row-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.full-radio-group {
  display: flex;
  width: 100%;
}

.full-radio-group :deep(.ant-radio-button-wrapper) {
  flex: 1;
  min-width: 0;
  padding-inline: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  overflow: hidden;
}

.full-radio-group :deep(.ant-radio-button-wrapper > span:last-child) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
}

.radio-inline {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  white-space: nowrap;
  line-height: 1;
}

.preset-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.oauth-guide-box {
  margin-bottom: 14px;
  padding: 12px 14px;
  border-radius: 8px;
  background: linear-gradient(135deg, rgba(226, 189, 107, 0.09), rgba(16, 17, 22, 0.7));
  border: 1px solid var(--border-gold-soft);
}

.oauth-guide-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}

.oauth-guide-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--gold-bright);
}

.oauth-command-code {
  display: block;
  max-height: 76px;
  overflow-y: auto;
  padding: 8px 10px;
  border-radius: 6px;
  background: #0d0e12;
  border: 1px solid var(--border-subtle);
  color: #f3d58c;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  user-select: all;
  word-break: break-all;
}

.oauth-guide-steps {
  margin-top: 8px;
  font-size: 11.5px;
  color: var(--text-secondary);
  line-height: 1.5;
}

.session-parse-ok {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-top: 6px;
  font-size: 12px;
  color: var(--jade);
}

.session-parse-err {
  margin-top: 6px;
  font-size: 12px;
  color: var(--cinnabar);
}

.advanced-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(12, 13, 17, 0.56);
  border: 1px solid var(--border-subtle);
}

.switch-row--full {
  grid-column: 1 / -1;
}

.switch-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.switch-copy strong {
  font-size: 12.5px;
  color: var(--text-primary);
}

.switch-copy span {
  font-size: 11px;
  color: var(--text-muted);
}

.yield-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.yield-preset-btns {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
</style>
