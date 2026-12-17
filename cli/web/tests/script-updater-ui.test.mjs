/**
 * 挂机脚本自动检查更新、顶栏新版本徽标、通知去重与结构化 GitHub Releases 变更说明单元测试（零外网依赖）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import { effectScope, nextTick, reactive, ref } from 'vue';
import { checkScriptUpdate, fetchScriptStatus } from '../src/services/api.js';
import {
  buildUpdateNoticePreview,
  computeDefaultExpandedReleaseKeys,
  countReleaseChanges,
  NOTIFIED_SHA_STORAGE_KEY,
  UPDATE_NOTIFICATION_KEY,
  UPSTREAM_RELEASES_URL,
  useScriptUpdater,
} from '../src/composables/useScriptUpdater.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = path.resolve(TEST_DIR, '../src');

/**
 * 构造内存版 Storage 模拟对象，模拟浏览器 sessionStorage。
 * @returns {Storage}
 */
function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, val) {
      map.set(key, String(val));
    },
    removeItem(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

/**
 * 构造符合后端契约的样例脚本检查响应。
 * @param {object} [overrides] 覆盖字段
 * @returns {object}
 */
function createMockCheckResponse(overrides = {}) {
  const status = {
    scriptPath: '/tmp/cli/data/tl-autopilot.user.js',
    currentVersion: '1.6.11.2',
    name: 'tl-autopilot.user.js',
    size: 980000,
    updatedAt: '2026-12-01T10:00:00.000Z',
    sha256: 'localsha0000000000000000',
    hasBackup: true,
    backupVersion: '1.6.10',
    backupUpdatedAt: '2026-11-28T09:00:00.000Z',
    defaultSourceUrl:
      'https://v4.gh-proxy.org/https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js',
    upstreamRepoUrl:
      'https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js',
    defaultRawUrl:
      'https://v4.gh-proxy.org/https://raw.githubusercontent.com/YatsukiRenka/tl-idle-helper/main/tl-autopilot.user.js',
    releasesUrl: UPSTREAM_RELEASES_URL,
    busy: false,
    lastCheck: null,
    ...(overrides.status || {}),
  };

  return {
    ok: true,
    cached: false,
    checkedAt: '2026-12-05T14:30:00.000Z',
    sourceUrl: status.defaultSourceUrl,
    resolvedUrl: status.defaultRawUrl,
    localVersion: status.currentVersion,
    remoteVersion: '2.3.0',
    remoteSize: 1034269,
    remoteSha256: '46c5c715aaaa1111bbbb2222',
    comparison: 1,
    contentChanged: true,
    hasUpdate: true,
    hasImportantUpdate: true,
    releasesUrl: UPSTREAM_RELEASES_URL,
    releases: [
      {
        tagName: 'v2.3.0',
        version: '2.3.0',
        name: 'v2.3.0',
        publishedAt: '2026-12-05T08:32:39Z',
        htmlUrl: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.3.0',
        important: false,
        body: '## 新增功能\n- 挂机地图可以选「秦皇地宫二层」',
        sections: [
          {
            title: '新增功能',
            items: [
              {
                text: '挂机地图可以选「秦皇地宫二层」',
                important: false,
                children: ['「秦皇地宫自动组队」开着时自动匹配同阶队伍'],
              },
            ],
          },
        ],
      },
      {
        tagName: 'v2.2.0',
        version: '2.2.0',
        name: 'v2.2.0',
        publishedAt: '2026-12-03T12:00:00Z',
        htmlUrl: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.2.0',
        important: true,
        body: '## 功能修改\n- 【重要】重构自动补药阈值逻辑',
        sections: [
          {
            title: '功能修改',
            items: [
              {
                text: '重构自动补药阈值逻辑，请检查当前补药配置',
                important: true,
                children: [],
              },
            ],
          },
        ],
      },
    ],
    releasesError: null,
    ...overrides,
    status,
  };
}

/**
 * 动态编译并加载 Vue SFC 的 `<script setup>` 与校验 `<template>` 编译无错误。
 * @param {string} relPath 相对 `cli/web/src` 的 SFC 路径
 * @param {object} [mocks] 依赖模块替身映射
 * @returns {Promise<{ mod: any, templateCode: string, source: string }>}
 */
async function compileAndLoadSfc(relPath, mocks = {}) {
  const sfcPath = path.resolve(WEB_SRC_DIR, relPath);
  const source = fs.readFileSync(sfcPath, 'utf8');
  const { descriptor, errors } = parse(source, { filename: sfcPath });
  assert.equal(errors.length, 0, `${relPath} 解析存在语法错误: ${errors.map((e) => e.message).join('; ')}`);

  const id = relPath.replace(/[^a-zA-Z0-9]/g, '-');
  const compiledTemplate = compileTemplate({
    source: descriptor.template.content,
    filename: sfcPath,
    id,
  });
  assert.equal(
    compiledTemplate.errors.length,
    0,
    `${relPath} 模板编译失败: ${compiledTemplate.errors.join('; ')}`,
  );

  const compiledScript = compileScript(descriptor, { id });
  let rewritten = compiledScript.content.replace(
    /from\s+['"]vue['"]/g,
    `from "${import.meta.resolve('vue')}"`,
  );

  for (const [specifier, code] of Object.entries(mocks)) {
    const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    rewritten = rewritten.replace(
      new RegExp(`from\\s+['"]${escaped}['"]`, 'g'),
      `from "data:text/javascript,${encodeURIComponent(code)}"`,
    );
  }

  rewritten = rewritten.replace(
    /from\s+['"](\.[^'"]+)['"]/g,
    (_m, rel) => `from "${pathToFileURL(path.resolve(path.dirname(sfcPath), rel)).href}"`,
  );

  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`
  );
  return { mod, templateCode: compiledTemplate.code, source };
}

test('checkScriptUpdate 与 fetchScriptStatus REST 请求路径及载荷严格对齐后端契约', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];

  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url, method: options.method || 'GET', body: options.body });
    if (url === '/api/script/status') {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            currentVersion: '1.6.11.2',
            releasesUrl: UPSTREAM_RELEASES_URL,
            hasBackup: false,
            lastCheck: null,
          }),
      };
    }
    if (url === '/api/script/check') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(createMockCheckResponse()),
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const statusRes = await fetchScriptStatus();
    assert.equal(statusRes.currentVersion, '1.6.11.2');
    assert.equal(statusRes.releasesUrl, UPSTREAM_RELEASES_URL);
    assert.equal(requests[0].url, '/api/script/status');
    assert.equal(requests[0].method, 'GET');

    const autoRes = await checkScriptUpdate({ auto: true });
    assert.equal(autoRes.hasUpdate, true);
    assert.equal(autoRes.hasImportantUpdate, true);
    assert.equal(requests[1].url, '/api/script/check');
    assert.equal(requests[1].method, 'POST');
    assert.deepEqual(JSON.parse(requests[1].body), { auto: true });

    await checkScriptUpdate({ sourceUrl: '  https://mirror.example/tl.user.js  ', auto: false });
    assert.deepEqual(JSON.parse(requests[2].body), {
      sourceUrl: 'https://mirror.example/tl.user.js',
      auto: false,
    });

    await checkScriptUpdate({ sourceUrl: '   ', auto: false });
    assert.deepEqual(JSON.parse(requests[3].body), { auto: false });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('useScriptUpdater 开页自动检测、sessionStorage 通知去重与静默容错', async () => {
  const storage = createMemoryStorage();
  const notified = [];
  const checkPayloads = [];

  const mockResponse = createMockCheckResponse();
  let currentRemoteResponse = mockResponse;
  const api = {
    async fetchScriptStatus() {
      return currentRemoteResponse.status;
    },
    async checkScriptUpdate(payload) {
      checkPayloads.push(payload);
      return currentRemoteResponse;
    },
    async applyScriptUpdate() {
      throw new Error('not called');
    },
    async rollbackScriptUpdate() {
      throw new Error('not called');
    },
  };

  // 1. 首次挂载自动检查 -> 触发一次通知，优先抽取【重要】条目作为摘要
  const updater1 = useScriptUpdater({
    api,
    storage,
    onUpdateAvailable(res, preview) {
      notified.push({ res, preview });
    },
  });
  await updater1.autoCheckOnMount();

  assert.deepEqual(checkPayloads, [{ auto: true }]);
  assert.equal(updater1.headerSummary.value.hasUpdate, true);
  assert.equal(updater1.headerSummary.value.remoteVersion, '2.3.0');
  assert.equal(updater1.headerSummary.value.hasImportantUpdate, true);
  assert.equal(updater1.headerSummary.value.releaseCount, 2);
  assert.equal(notified.length, 1);
  assert.equal(notified[0].preview.highlight.important, true);
  assert.match(notified[0].preview.highlight.text, /重构自动补药阈值逻辑/);
  assert.equal(storage.getItem(NOTIFIED_SHA_STORAGE_KEY), mockResponse.remoteSha256);

  // 2. 模拟同标签刷新页面（新 composable 实例共享 sessionStorage）：同一 sha 不重复弹通知，但顶栏徽标仍保留
  const updater2 = useScriptUpdater({
    api,
    storage,
    onUpdateAvailable(res, preview) {
      notified.push({ res, preview });
    },
  });
  await updater2.autoCheckOnMount();
  assert.equal(notified.length, 1);
  assert.equal(updater2.headerSummary.value.hasUpdate, true);
  assert.equal(updater2.headerSummary.value.remoteVersion, '2.3.0');

  // 3. 上游发布更新的新 sha256 -> 新版本允许再次弹出一次通知
  const newerRes = createMockCheckResponse({
    remoteVersion: '2.4.0',
    remoteSha256: '9999ffff8888eeee',
    hasImportantUpdate: false,
    releases: [
      {
        tagName: 'v2.4.0',
        version: '2.4.0',
        name: 'v2.4.0',
        publishedAt: '2026-12-06T08:00:00Z',
        htmlUrl: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.4.0',
        important: false,
        body: '## 新增功能\n- 支援新副本自动拾取',
        sections: [{ title: '新增功能', items: [{ text: '支援新副本自动拾取', important: false, children: [] }] }],
      },
    ],
  });
  currentRemoteResponse = newerRes;
  await updater2.autoCheckOnMount();
  assert.equal(notified.length, 2);
  assert.equal(notified[1].preview.remoteVersion, '2.4.0');
  assert.equal(notified[1].preview.highlight.text, '支援新副本自动拾取');

  // 4. 自动检测网络失败 -> 静默记录 autoCheckError，不污染 errorMessage，且兜底拉取本地 status
  let fallbackStatusCalls = 0;
  const offlineUpdater = useScriptUpdater({
    storage: createMemoryStorage(),
    api: {
      async fetchScriptStatus() {
        fallbackStatusCalls += 1;
        return mockResponse.status;
      },
      async checkScriptUpdate() {
        throw new Error('连接超时');
      },
      async applyScriptUpdate() {},
      async rollbackScriptUpdate() {},
    },
    onUpdateAvailable() {
      assert.fail('网络失败不应触发更新通知');
    },
  });
  const res = await offlineUpdater.autoCheckOnMount();
  assert.equal(res, null);
  assert.equal(offlineUpdater.autoCheckError.value, '连接超时');
  assert.equal(offlineUpdater.errorMessage.value, '');
  assert.equal(fallbackStatusCalls, 1);
  assert.equal(offlineUpdater.status.value.currentVersion, '1.6.11.2');
});

test('useScriptUpdater 更新、回滚与跨标签页 SCRIPT_UPDATED 闭环状态同步', async () => {
  const dismissedKeys = [];
  const checkCalls = [];
  const statusCalls = [];

  let remoteStatus = createMockCheckResponse().status;
  let remoteCheck = createMockCheckResponse();

  const updater = useScriptUpdater({
    storage: createMemoryStorage(),
    onDismissNotification(key) {
      dismissedKeys.push(key);
    },
    api: {
      async fetchScriptStatus() {
        statusCalls.push(Date.now());
        return remoteStatus;
      },
      async checkScriptUpdate(payload) {
        checkCalls.push(payload);
        return remoteCheck;
      },
      async applyScriptUpdate() {
        const nextLastCheck = {
          ...remoteCheck,
          localVersion: '2.3.0',
          comparison: 0,
          contentChanged: false,
          hasUpdate: false,
          hasImportantUpdate: false,
          releases: [],
        };
        remoteStatus = {
          ...remoteStatus,
          currentVersion: '2.3.0',
          hasBackup: true,
          backupVersion: '1.6.11.2',
          lastCheck: nextLastCheck,
        };
        return {
          ok: true,
          updated: true,
          alreadyLatest: false,
          previousVersion: '1.6.11.2',
          currentVersion: '2.3.0',
          reloadedCount: 3,
          status: remoteStatus,
        };
      },
      async rollbackScriptUpdate() {
        remoteStatus = {
          ...remoteStatus,
          currentVersion: '1.6.11.2',
          lastCheck: null,
        };
        return {
          ok: true,
          rolledBack: true,
          previousVersion: '2.3.0',
          currentVersion: '1.6.11.2',
          reloadedCount: 3,
          status: remoteStatus,
        };
      },
    },
  });

  // 开页检测发现新版本
  await updater.autoCheckOnMount();
  assert.equal(updater.headerSummary.value.hasUpdate, true);

  // 打开弹窗时已有缓存结果 -> 不重复请求
  const callsBeforeOpen = checkCalls.length;
  await updater.ensureModalReady();
  assert.equal(checkCalls.length, callsBeforeOpen);

  // 点击立即更新并热重载 -> 顶栏徽标立即消失且关闭通知
  const updateRes = await updater.applyUpdate();
  assert.equal(updateRes.currentVersion, '2.3.0');
  assert.equal(updater.headerSummary.value.hasUpdate, false);
  assert.equal(updater.headerSummary.value.currentVersion, '2.3.0');
  assert.equal(updater.lastActionBanner.value.type, 'updated');
  assert.ok(dismissedKeys.includes(UPDATE_NOTIFICATION_KEY));

  // 点击回滚 -> 本地回到旧版，同时后台静默重新检查以恢复可更新状态
  const rollbackRes = await updater.rollback();
  assert.equal(rollbackRes.currentVersion, '1.6.11.2');
  assert.equal(updater.lastActionBanner.value.type, 'rollback');
  // 等待后台非阻塞 checkUpdate 完成
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(updater.headerSummary.value.hasUpdate, true);
  assert.equal(updater.headerSummary.value.currentVersion, '1.6.11.2');

  // 模拟另一标签页完成更新并收到 WS SCRIPT_UPDATED 广播
  remoteStatus = {
    ...remoteStatus,
    currentVersion: '2.3.0',
    lastCheck: {
      ...remoteCheck,
      localVersion: '2.3.0',
      comparison: 0,
      contentChanged: false,
      hasUpdate: false,
      hasImportantUpdate: false,
      releases: [],
    },
  };
  const checkCountBeforeRemoteUpdate = checkCalls.length;
  await updater.handleRemoteScriptUpdated({
    type: 'SCRIPT_UPDATED',
    seq: 88,
    previousVersion: '1.6.11.2',
    currentVersion: '2.3.0',
    reloadedCount: 3,
  });
  assert.equal(updater.headerSummary.value.hasUpdate, false);
  assert.equal(updater.headerSummary.value.currentVersion, '2.3.0');
  assert.equal(checkCalls.length, checkCountBeforeRemoteUpdate);

  // 模拟另一标签页触发回滚（后端 lastCheck 清空为 null）-> 自动补拉 status 并静默重检
  remoteStatus = {
    ...remoteStatus,
    currentVersion: '1.6.11.2',
    lastCheck: null,
  };
  await updater.handleRemoteScriptUpdated({
    type: 'SCRIPT_UPDATED',
    seq: 89,
    previousVersion: '2.3.0',
    currentVersion: '1.6.11.2',
    reloadedCount: 3,
  });
  assert.equal(updater.headerSummary.value.currentVersion, '1.6.11.2');
  assert.equal(updater.headerSummary.value.hasUpdate, true);
  assert.equal(checkCalls.length, checkCountBeforeRemoteUpdate + 1);
  assert.equal(statusCalls.length >= 2, true);

  // 竞态验证：慢速 checkUpdate 飞行期间完成 applyUpdate，慢检查晚到不得将顶栏徽标覆写回 hasUpdate: true
  let resolveSlowCheck;
  const raceUpdater = useScriptUpdater({
    storage: createMemoryStorage(),
    api: {
      async fetchScriptStatus() {
        return remoteStatus;
      },
      checkScriptUpdate() {
        return new Promise((resolve) => {
          resolveSlowCheck = resolve;
        });
      },
      async applyScriptUpdate() {
        const cleanStatus = {
          ...remoteStatus,
          currentVersion: '2.3.0',
          lastCheck: {
            ...remoteCheck,
            localVersion: '2.3.0',
            comparison: 0,
            contentChanged: false,
            hasUpdate: false,
            hasImportantUpdate: false,
            releases: [],
          },
        };
        return {
          ok: true,
          updated: true,
          alreadyLatest: false,
          previousVersion: '1.6.11.2',
          currentVersion: '2.3.0',
          reloadedCount: 2,
          status: cleanStatus,
        };
      },
      async rollbackScriptUpdate() {},
    },
  });
  const slowCheckPromise = raceUpdater.checkUpdate({ auto: true });
  await raceUpdater.applyUpdate();
  assert.equal(raceUpdater.headerSummary.value.hasUpdate, false);
  resolveSlowCheck(remoteCheck);
  await slowCheckPromise;
  assert.equal(raceUpdater.headerSummary.value.hasUpdate, false);
  assert.equal(raceUpdater.headerSummary.value.currentVersion, '2.3.0');
});

test('MatrixHeader.vue 编译通过且新版本徽标与动态 Tooltip 状态准确', async () => {
  const iconStub = [
    'Activity',
    'ArrowRightLeft',
    'Coins',
    'Copy',
    'FolderArchive',
    'Gem',
    'Layers',
    'Loader2',
    'Plus',
    'Recycle',
    'RefreshCw',
    'Sparkles',
    'Wifi',
    'WifiOff',
    'Zap',
  ]
    .map((n) => `export const ${n}={};`)
    .join('');

  const { mod, templateCode } = await compileAndLoadSfc('components/MatrixHeader.vue', {
    'lucide-vue-next': iconStub,
  });

  // 模板包含呼吸信标与版本胶囊
  assert.match(templateCode, /update-beacon/);
  assert.match(templateCode, /version-pill/);

  const scriptUpdate = ref({
    checking: false,
    hasUpdate: false,
    currentVersion: '1.6.11.2',
    remoteVersion: '',
    hasImportantUpdate: false,
    releaseCount: 0,
    comparison: 0,
  });

  const props = reactive({
    metrics: {
      totalCount: 2,
      onlineCount: 2,
      autopilotCount: 2,
      yieldedCount: 0,
      alertCount: 0,
      totalExpPerHour: 10000,
      totalGrossGoldPerHour: 50000,
      totalPotionCostPerHour: 10000,
      totalNetGoldPerHour: 40000,
      totalCottonPerHour: 1,
      totalMithrilPerHour: 1,
    },
    wsStatus: 'connected',
    accountCount: 2,
    get scriptUpdate() {
      return scriptUpdate.value;
    },
  });

  const scope = effectScope();
  let bindings;
  scope.run(() => {
    bindings = mod.default.setup(props, { expose() {}, emit() {} });
  });

  try {
    // 1. 无更新状态
    assert.equal(bindings.scriptUpdateBadgeText.value, '');
    assert.match(bindings.scriptUpdateTooltip.value, /当前挂机脚本 v1\.6\.11\.2/);

    // 2. 后台检查中
    scriptUpdate.value = { ...scriptUpdate.value, checking: true };
    assert.match(bindings.scriptUpdateTooltip.value, /正在后台检查/);

    // 3. 普通新版本
    scriptUpdate.value = {
      checking: false,
      hasUpdate: true,
      currentVersion: '1.6.11.2',
      remoteVersion: '2.3.0',
      hasImportantUpdate: false,
      releaseCount: 1,
      comparison: 1,
    };
    assert.equal(bindings.scriptUpdateBadgeText.value, 'v2.3.0');
    assert.match(bindings.scriptUpdateTooltip.value, /发现新版本 v2\.3\.0（当前 v1\.6\.11\.2）/);

    // 4. 含重要变更的多版本更新
    scriptUpdate.value = {
      checking: false,
      hasUpdate: true,
      currentVersion: '1.6.11.2',
      remoteVersion: '2.3.0',
      hasImportantUpdate: true,
      releaseCount: 3,
      comparison: 1,
    };
    assert.equal(bindings.scriptUpdateBadgeText.value, 'v2.3.0');
    assert.match(bindings.scriptUpdateTooltip.value, /含重要变更的新版本 v2\.3\.0.*共 3 个版本变更/);
  } finally {
    scope.stop();
  }
});

test('ScriptUpdateModal.vue 编译通过，支持结构化 Releases 折叠策略、二级子项与空列表降级外链', async () => {
  const iconStub = [
    'AlertTriangle',
    'ArrowRight',
    'CheckCircle2',
    'ChevronDown',
    'ChevronRight',
    'ChevronUp',
    'Download',
    'ExternalLink',
    'FileCode2',
    'FileText',
    'History',
    'Info',
    'Loader2',
    'RefreshCw',
    'RotateCcw',
    'ShieldCheck',
    'Sparkles',
  ]
    .map((n) => `export const ${n}={};`)
    .join('');

  const toastLog = [];
  const { mod, templateCode, source } = await compileAndLoadSfc('components/ScriptUpdateModal.vue', {
    'lucide-vue-next': iconStub,
    'ant-design-vue':
      'export const message = { info(t){ globalThis.__scriptModalToasts?.push(["info", t]); }, success(t){ globalThis.__scriptModalToasts?.push(["success", t]); } };',
  });

  // 校验弹窗标题、结构化变更、重要标记、二级子项与空列表降级外链均已在模板中实现
  assert.match(source, /title="挂机核心脚本更新"/);
  assert.match(templateCode, /查看 Releases 变更记录/);
  assert.match(templateCode, /前往 GitHub Releases 查看变更说明/);
  assert.match(templateCode, /release-children-list/);
  assert.match(templateCode, /item-important-badge/);
  assert.match(templateCode, /release-body-fallback/);

  // 构造跨越 4 个版本的检查结果（最新 v2.4.0 + v2.3.0 普通 + v2.2.0 重要 + v2.1.0 原文回退）
  const multiReleaseRes = createMockCheckResponse({
    remoteVersion: '2.4.0',
    hasImportantUpdate: true,
    releases: [
      {
        tagName: 'v2.4.0',
        version: '2.4.0',
        name: 'v2.4.0',
        publishedAt: '2026-12-06T08:00:00Z',
        htmlUrl: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.4.0',
        important: false,
        body: '',
        sections: [{ title: '新增功能', items: [{ text: '新增地图二层', important: false, children: ['子说明A'] }] }],
      },
      {
        tagName: 'v2.3.0',
        version: '2.3.0',
        name: 'v2.3.0',
        publishedAt: '2026-12-05T08:00:00Z',
        htmlUrl: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.3.0',
        important: false,
        body: '',
        sections: [
          {
            title: 'bug修复',
            items: [
              { text: '修复切图卡住', important: false, children: [] },
              { text: '修复背包统计偏差', important: false, children: [] },
            ],
          },
        ],
      },
      {
        tagName: 'v2.2.0',
        version: '2.2.0',
        name: 'v2.2.0',
        publishedAt: '2026-12-04T08:00:00Z',
        htmlUrl: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.2.0',
        important: true,
        body: '',
        sections: [{ title: '功能修改', items: [{ text: '重大策略调整', important: true, children: [] }] }],
      },
      {
        tagName: 'v2.1.0',
        version: '2.1.0',
        name: 'v2.1.0',
        publishedAt: '2026-12-03T08:00:00Z',
        htmlUrl: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.1.0',
        important: false,
        body: '纯文本降级更新日志内容',
        sections: [],
      },
    ],
  });

  // 验证纯函数折叠计算逻辑
  assert.deepEqual(computeDefaultExpandedReleaseKeys(multiReleaseRes.releases), ['v2.4.0', 'v2.2.0']);
  assert.equal(countReleaseChanges(multiReleaseRes.releases[1]), 2);

  const manualCheckPayloads = [];
  const updater = useScriptUpdater({
    storage: createMemoryStorage(),
    api: {
      async fetchScriptStatus() {
        return multiReleaseRes.status;
      },
      async checkScriptUpdate(payload) {
        manualCheckPayloads.push(payload);
        return multiReleaseRes;
      },
      async applyScriptUpdate() {
        return { ok: true, alreadyLatest: true, currentVersion: '2.4.0', status: multiReleaseRes.status };
      },
      async rollbackScriptUpdate() {
        return { ok: true, currentVersion: '1.6.10', reloadedCount: 1, status: multiReleaseRes.status };
      },
    },
  });

  // 模拟开页已自动完成检查
  await updater.autoCheckOnMount();
  assert.equal(manualCheckPayloads.length, 1);

  globalThis.__scriptModalToasts = toastLog;
  const open = ref(false);
  const props = reactive({
    get open() {
      return open.value;
    },
    updater,
  });

  const scope = effectScope();
  let bindings;
  scope.run(() => {
    bindings = mod.default.setup(props, { expose() {}, emit() {} });
  });

  try {
    // 打开弹窗直接展示已有检查结论，不重复发请求
    open.value = true;
    await nextTick();
    assert.equal(manualCheckPayloads.length, 1);
    assert.equal(bindings.isReleaseListCollapsible.value, true);
    assert.deepEqual(bindings.expandedReleaseKeys.value, ['v2.4.0', 'v2.2.0']);
    assert.equal(bindings.isReleaseExpanded(multiReleaseRes.releases[0], 0), true);
    assert.equal(bindings.isReleaseExpanded(multiReleaseRes.releases[1], 1), false);
    assert.equal(bindings.isReleaseExpanded(multiReleaseRes.releases[2], 2), true);
    assert.equal(bindings.isReleaseExpanded(multiReleaseRes.releases[3], 3), false);

    // 展开单个旧版本
    bindings.toggleReleaseExpanded(multiReleaseRes.releases[1], 1);
    assert.equal(bindings.isReleaseExpanded(multiReleaseRes.releases[1], 1), true);

    // 一键展开全部与再次收起历史版本
    bindings.toggleExpandAllReleases();
    assert.equal(bindings.allReleasesExpanded.value, true);
    bindings.toggleExpandAllReleases();
    assert.deepEqual(bindings.expandedReleaseKeys.value, ['v2.4.0', 'v2.2.0']);

    // 手动修改地址并点击「检查最新版本」必须携带 auto: false
    updater.sourceUrl.value = 'https://mirror.example/custom.user.js';
    await bindings.handleCheck();
    assert.equal(manualCheckPayloads.length, 2);
    assert.deepEqual(manualCheckPayloads[1], {
      sourceUrl: 'https://mirror.example/custom.user.js',
      auto: false,
    });
    assert.ok(toastLog.some(([type, text]) => type === 'info' && text.includes('v2.4.0')));

    // 验证小节语义映射
    assert.equal(bindings.resolveSectionTone('新增功能'), 'feature');
    assert.equal(bindings.resolveSectionTone('bug修复'), 'fix');
    assert.equal(bindings.resolveSectionTone('功能修改'), 'change');

    // 验证 buildUpdateNoticePreview 在空 releases 时不报错
    const emptyPreview = buildUpdateNoticePreview({
      hasUpdate: true,
      comparison: 0,
      localVersion: '2.4.0',
      remoteVersion: '2.4.0',
      releases: [],
      hasImportantUpdate: false,
    });
    assert.equal(emptyPreview.highlight, null);
    assert.match(emptyPreview.versionRangeText, /同版本 v2\.4\.0/);

    // 当弹窗打开时若尚未执行过检查，自动触发一次 auto: true 检测并展示空 releases 降级信息
    const freshCheckPayloads = [];
    const fallbackUpdater = useScriptUpdater({
      storage: createMemoryStorage(),
      api: {
        async fetchScriptStatus() {
          return createMockCheckResponse().status;
        },
        async checkScriptUpdate(payload) {
          freshCheckPayloads.push(payload);
          return createMockCheckResponse({
            releases: [],
            hasImportantUpdate: false,
            releasesError: '拉取更新说明失败（HTTP 403）',
          });
        },
        async applyScriptUpdate() {},
        async rollbackScriptUpdate() {},
      },
    });
    const open2 = ref(false);
    const scope2 = effectScope();
    try {
      scope2.run(() => {
        mod.default.setup(
          reactive({
            get open() {
              return open2.value;
            },
            updater: fallbackUpdater,
          }),
          { expose() {}, emit() {} },
        );
      });
      open2.value = true;
      await nextTick();
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(freshCheckPayloads, [{ auto: true }]);
      assert.equal(fallbackUpdater.checkResult.value.releases.length, 0);
      assert.equal(fallbackUpdater.checkResult.value.releasesError, '拉取更新说明失败（HTTP 403）');
      assert.equal(fallbackUpdater.releasesUrl.value, UPSTREAM_RELEASES_URL);
    } finally {
      scope2.stop();
    }

    // 当开页自动检查失败且用户打开弹窗补检仍失败时，visibleErrorMessage 温和展示失败原因，且拦截伪协议外链
    assert.equal(bindings.isSafeExternalUrl('https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.3.0'), true);
    assert.equal(bindings.isSafeExternalUrl('javascript:alert(1)'), false);
    const errUpdater = useScriptUpdater({
      storage: createMemoryStorage(),
      api: {
        async fetchScriptStatus() {
          return createMockCheckResponse().status;
        },
        async checkScriptUpdate() {
          throw new Error('上游网关不可达');
        },
        async applyScriptUpdate() {},
        async rollbackScriptUpdate() {},
      },
    });
    const scope3 = effectScope();
    try {
      let errBindings;
      const open3 = ref(false);
      scope3.run(() => {
        errBindings = mod.default.setup(
          reactive({
            get open() {
              return open3.value;
            },
            updater: errUpdater,
          }),
          { expose() {}, emit() {} },
        );
      });
      open3.value = true;
      await nextTick();
      await new Promise((r) => setTimeout(r, 5));
      assert.match(errBindings.visibleErrorMessage.value, /上游网关不可达/);
    } finally {
      scope3.stop();
    }
  } finally {
    delete globalThis.__scriptModalToasts;
    scope.stop();
  }
});

test('App.vue 模板与脚本编译通过且串联脚本自动检查、顶栏摘要与更新弹窗', () => {
  const appPath = path.resolve(WEB_SRC_DIR, 'App.vue');
  const source = fs.readFileSync(appPath, 'utf8');
  const { descriptor, errors } = parse(source, { filename: appPath });
  assert.equal(errors.length, 0);

  const compiledTemplate = compileTemplate({
    source: descriptor.template.content,
    filename: appPath,
    id: 'app-vue-test',
  });
  assert.equal(compiledTemplate.errors.length, 0);

  const compiledScript = compileScript(descriptor, { id: 'app-vue-test' });
  assert.match(compiledScript.content, /autoCheckOnMount/);
  assert.match(compiledScript.content, /handleRemoteScriptUpdated/);
  assert.match(compiledScript.content, /NotificationContextHolder/);
  // 确保 closeIcon 直接传入 VNode 而非箭头函数（防止 ant-design-vue Notice 原样渲染函数源码字符串）
  assert.doesNotMatch(compiledScript.content, /closeIcon:\s*\(\)\s*=>/);
  assert.match(compiledScript.content, /closeIcon:\s*h\(X/);
  assert.match(compiledTemplate.code, /scriptUpdater\.headerSummary\.value/);
  assert.match(compiledTemplate.code, /NotificationContextHolder/);
});

test('所有本次新增/修改的前端源码均不含任何 Emoji', () => {
  const filesToCheck = [
    path.resolve(WEB_SRC_DIR, 'services/api.js'),
    path.resolve(WEB_SRC_DIR, 'composables/useScriptUpdater.js'),
    path.resolve(WEB_SRC_DIR, 'composables/useMatrixStore.js'),
    path.resolve(WEB_SRC_DIR, 'App.vue'),
    path.resolve(WEB_SRC_DIR, 'components/MatrixHeader.vue'),
    path.resolve(WEB_SRC_DIR, 'components/ScriptUpdateModal.vue'),
    path.resolve(TEST_DIR, 'script-updater-ui.test.mjs'),
  ];

  const emojiRegex = /\p{Extended_Pictographic}/u;
  for (const filePath of filesToCheck) {
    const content = fs.readFileSync(filePath, 'utf8');
    const match = content.match(emojiRegex);
    assert.equal(
      match,
      null,
      `文件 ${path.basename(filePath)} 中发现禁止使用的 Emoji 字符: ${match?.[0]}`,
    );
  }
});
