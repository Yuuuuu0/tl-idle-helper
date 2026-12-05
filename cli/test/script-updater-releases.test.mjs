import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { AccountManager } from '../src/account-manager.mjs';
import {
  DEFAULT_UPSTREAM_PAGE_URL,
  DEFAULT_UPSTREAM_PROXY_RAW_URL,
  parseGitHubRepoInfo,
  parseReleaseNotes,
  ScriptUpdater,
  UPSTREAM_GITHUB_PAGE_URL,
  UPSTREAM_RELEASES_URL,
} from '../src/script-updater.mjs';
import { ControlServer } from '../src/server.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-cli-test-updater-releases-'));

after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/**
 * 构造可通过 validateUserscriptSource 校验的轻量测试脚本源码。
 *
 * @param {string} version 脚本版本号
 * @param {string} [extraMarker=''] 区分同版本热修内容的附加标记
 * @returns {string} 合法脚本源码
 */
function buildFakeUserscript(version, extraMarker = '') {
  const padding = `// ${'x'.repeat(55000)}`;
  return [
    '// ==UserScript==',
    '// @name         TL挂机助手测试脚本',
    `// @version      ${version}`,
    '// ==/UserScript==',
    '(() => {',
    `  const __MARKER__ = ${JSON.stringify(extraMarker)};`,
    '  const TLPolicy = { plans: () => [] };',
    '  const TLRuntime = { Controller: function Controller() {} };',
    '  const TLUpdates = { Checker: function Checker() {} };',
    padding,
    '  const TLPanel = (() => { return { Panel: function Panel() {} }; })();',
    "  if (location.protocol === 'https:' && typeof window !== 'undefined') {",
    '    void TLPanel;',
    '    void __MARKER__;',
    '  }',
    '})();',
    '',
  ].join('\n');
}

/**
 * 构造简化的 Mock Fetch 响应对象。
 *
 * @param {number} status HTTP 状态码
 * @param {string} body 文本响应体
 * @param {string} [statusText=''] 状态文案
 * @returns {{ ok: boolean, status: number, statusText: string, text: () => Promise<string> }}
 */
function mockResponse(status, body, statusText = '') {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    async text() {
      return body;
    },
  };
}

describe('ScriptUpdater 主动更新缓存、并发去重与 GitHub Releases 拉取解析测试', () => {
  it('UPSTREAM_RELEASES_URL 导出、getStatus().releasesUrl 与 parseGitHubRepoInfo 解析准确', () => {
    assert.equal(UPSTREAM_RELEASES_URL, 'https://github.com/YatsukiRenka/tl-idle-helper/releases');

    const scriptPath = path.join(tempRoot, 'status-only.user.js');
    fs.writeFileSync(scriptPath, buildFakeUserscript('1.6.11.2'), 'utf8');
    const updater = new ScriptUpdater({ scriptPath });
    const status = updater.getStatus();
    assert.equal(status.releasesUrl, UPSTREAM_RELEASES_URL);
    assert.equal(status.currentVersion, '1.6.11.2');

    // 默认源与各类 GitHub 镜像 URL 解析
    assert.deepEqual(parseGitHubRepoInfo(''), {
      owner: 'YatsukiRenka',
      repo: 'tl-idle-helper',
      proxyOrigin: 'https://v4.gh-proxy.org',
    });
    assert.deepEqual(parseGitHubRepoInfo(DEFAULT_UPSTREAM_PAGE_URL), {
      owner: 'YatsukiRenka',
      repo: 'tl-idle-helper',
      proxyOrigin: 'https://v4.gh-proxy.org',
    });
    assert.deepEqual(parseGitHubRepoInfo(UPSTREAM_GITHUB_PAGE_URL), {
      owner: 'YatsukiRenka',
      repo: 'tl-idle-helper',
      proxyOrigin: null,
    });
    assert.deepEqual(
      parseGitHubRepoInfo('https://raw.githubusercontent.com/foo/bar/main/tl-autopilot.user.js'),
      { owner: 'foo', repo: 'bar', proxyOrigin: null },
    );
    assert.deepEqual(
      parseGitHubRepoInfo('https://cdn.jsdelivr.net/gh/foo/bar@main/tl-autopilot.user.js'),
      { owner: 'foo', repo: 'bar', proxyOrigin: null },
    );
    assert.deepEqual(
      parseGitHubRepoInfo('https://mirror.example.com/https://github.com/foo/bar/blob/dev/tl-autopilot.user.js'),
      { owner: 'foo', repo: 'bar', proxyOrigin: 'https://mirror.example.com' },
    );

    // 非 GitHub 自定义地址返回 null
    assert.equal(parseGitHubRepoInfo('http://127.0.0.1:18080/valid.user.js'), null);
    assert.equal(parseGitHubRepoInfo('https://example.com/custom.user.js'), null);
  });

  it('parseReleaseNotes 正确解析默认小节、##/### 标题、【重要】标记、二级子列表与行内链接', () => {
    const md = [
      '- 标题前的顶部修复条目',
      '',
      '## 核心更新',
      '- 【重要】重构自动交易引擎，详见 [配置说明](https://github.com/YatsukiRenka/tl-idle-helper)',
      '  - 新增 `trade.scanSeconds` 扫描周期配置',
      '    * 支持按门派独立过滤词条',
      '- 优化多账号内存回收',
      '',
      '### 问题修复',
      '* 【重要】 修复切号后偶发静态表缺失',
      '* **【重要】修复断线重连卡死**',
      '\t- 补充超时兜底重连',
      '',
      '**Full Changelog**: https://github.com/YatsukiRenka/tl-idle-helper/compare/v2.2.1...v2.3.0',
    ].join('\n');

    const parsed = parseReleaseNotes(md);
    assert.equal(parsed.important, true);
    assert.equal(parsed.sections.length, 3);

    assert.deepEqual(parsed.sections[0], {
      title: '更新说明',
      items: [{ text: '标题前的顶部修复条目', important: false, children: [] }],
    });

    assert.deepEqual(parsed.sections[1], {
      title: '核心更新',
      items: [
        {
          text: '重构自动交易引擎，详见 配置说明',
          important: true,
          children: ['新增 `trade.scanSeconds` 扫描周期配置', '支持按门派独立过滤词条'],
        },
        {
          text: '优化多账号内存回收',
          important: false,
          children: [],
        },
      ],
    });

    assert.deepEqual(parsed.sections[2], {
      title: '问题修复',
      items: [
        { text: '修复切号后偶发静态表缺失', important: true, children: [] },
        {
          text: '修复断线重连卡死',
          important: true,
          children: ['补充超时兜底重连'],
        },
      ],
    });

    // 无重要条目时 important 为 false
    const plain = parseReleaseNotes('## 常规优化\n- 降低日志刷盘频率\n');
    assert.equal(plain.important, false);
    assert.equal(plain.sections.length, 1);

    // 有序列表、段首非列表【重要】说明与局部加粗 **【重要】...** 均准确识别
    const edgeMd = [
      '【重要】升级前请先确认仓库空格充足',
      '## 调整项',
      '1. **【重要】核心调整**，请留意参数变化',
      '2. 常规体验优化',
    ].join('\n');
    const edgeParsed = parseReleaseNotes(edgeMd);
    assert.equal(edgeParsed.important, true);
    assert.equal(edgeParsed.sections[0].items[0].text, '升级前请先确认仓库空格充足');
    assert.equal(edgeParsed.sections[0].items[0].important, true);
    assert.equal(edgeParsed.sections[1].items[0].text, '核心调整，请留意参数变化');
    assert.equal(edgeParsed.sections[1].items[0].important, true);
    assert.equal(edgeParsed.sections[1].items[1].text, '常规体验优化');
  });

  it('安全与竞态防护：拦截 javascript: 伪协议外链、兼容 Atom 相对路径、代理网络断连跳过重复重试与更新期间慢检查不覆写状态', async () => {
    const scriptPath = path.join(tempRoot, 'security-race.user.js');
    fs.writeFileSync(scriptPath, buildFakeUserscript('1.0.0'), 'utf8');
    const remoteScript = buildFakeUserscript('2.0.0', 'sec');

    // 1. JSON html_url 注入 javascript: 伪协议 -> 必须清洗回退到安全 GitHub Tag 链接
    const xssUpdater = new ScriptUpdater({
      scriptPath,
      fetchImpl: async (url) => {
        if (url === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
          return mockResponse(200, remoteScript);
        }
        return mockResponse(
          200,
          JSON.stringify([
            {
              tag_name: 'v2.0.0',
              name: 'v2.0.0',
              draft: false,
              prerelease: false,
              html_url: 'javascript:alert(1)',
              body: '- 安全测试',
            },
          ]),
        );
      },
    });
    const xssRes = await xssUpdater.checkForUpdate();
    assert.equal(
      xssRes.releases[0].htmlUrl,
      'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.0.0',
    );

    // 2. 加速代理发生网络层断连时自动跳过同一代理的 Atom 重试，且 Atom 相对路径正确补全为 https://github.com/...
    const attemptedReleaseUrls = [];
    const relativeAtom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v2.0.0</id>
    <link rel="alternate" type="text/html" href="/YatsukiRenka/tl-idle-helper/releases/tag/v2.0.0"/>
    <title>v2.0.0</title>
    <content type="html">&lt;ol&gt;&lt;li&gt;有序条目一&lt;/li&gt;&lt;/ol&gt;</content>
  </entry>
</feed>`;
    const proxySkipUpdater = new ScriptUpdater({
      scriptPath,
      fetchImpl: async (url) => {
        if (url === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
          return mockResponse(200, remoteScript);
        }
        attemptedReleaseUrls.push(url);
        if (url.startsWith('https://v4.gh-proxy.org/')) {
          throw new Error('connect ECONNREFUSED');
        }
        if (url.startsWith('https://api.github.com/')) {
          return mockResponse(403, '{"message":"rate limit"}');
        }
        return mockResponse(200, relativeAtom);
      },
    });
    const relAtomRes = await proxySkipUpdater.checkForUpdate();
    // 代理 JSON 网络失败后跳过代理 Atom，仅请求 3 次即命中直连 Atom
    assert.deepEqual(attemptedReleaseUrls, [
      'https://v4.gh-proxy.org/https://api.github.com/repos/YatsukiRenka/tl-idle-helper/releases?per_page=20',
      'https://api.github.com/repos/YatsukiRenka/tl-idle-helper/releases?per_page=20',
      'https://github.com/YatsukiRenka/tl-idle-helper/releases.atom',
    ]);
    assert.equal(
      relAtomRes.releases[0].htmlUrl,
      'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.0.0',
    );

    // 3. 慢速 checkForUpdate 飞行期间执行 applyUpdate -> 慢检查返回不得把 lastCheck 回写为 hasUpdate: true
    let releaseSlowReleases;
    const slowReleasesGate = new Promise((resolve) => {
      releaseSlowReleases = resolve;
    });
    const raceUpdater = new ScriptUpdater({
      scriptPath,
      fetchImpl: async (url) => {
        if (url === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
          return mockResponse(200, remoteScript);
        }
        await slowReleasesGate;
        return mockResponse(
          200,
          JSON.stringify([
            {
              tag_name: 'v2.0.0',
              name: 'v2.0.0',
              draft: false,
              prerelease: false,
              html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.0.0',
              body: '- 竞态测试',
            },
          ]),
        );
      },
    });

    const inFlightCheck = raceUpdater.checkForUpdate({ auto: true });
    // 等待脚本拉取完毕进入慢速 Releases 阶段后，立即执行 applyUpdate 完成升级
    await new Promise((resolve) => setTimeout(resolve, 15));
    const applied = await raceUpdater.applyUpdate();
    assert.equal(applied.updated, true);
    assert.equal(raceUpdater.getStatus().lastCheck.hasUpdate, false);

    // 放行慢速 Releases 返回，验证 lastCheck 仍保持已更新后的无更新状态
    releaseSlowReleases();
    const lateCheckRes = await inFlightCheck;
    assert.equal(lateCheckRes.hasUpdate, false);
    assert.equal(raceUpdater.getStatus().lastCheck.hasUpdate, false);
    assert.equal(raceUpdater.getStatus().currentVersion, '2.0.0');
  });

  it('JSON Releases 解析：过滤 cli-v* / draft / prerelease，并正确聚合跨多版本区间（1.6.11.2 -> 2.3.0）', async () => {
    const scriptPath = path.join(tempRoot, 'json-range.user.js');
    fs.writeFileSync(scriptPath, buildFakeUserscript('1.6.11.2'), 'utf8');
    const remoteScript = buildFakeUserscript('2.3.0', 'v2.3.0');

    const releasesPayload = [
      {
        tag_name: 'cli-v0.5.0',
        name: 'CLI 命令行版 v0.5.0',
        draft: false,
        prerelease: false,
        published_at: '2026-04-10T10:00:00Z',
        html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/cli-v0.5.0',
        body: '## CLI\n- 【重要】不应出现在油猴脚本更新日志中',
      },
      {
        tag_name: 'v2.4.0',
        name: 'v2.4.0 超前版本',
        draft: false,
        prerelease: false,
        published_at: '2026-04-09T10:00:00Z',
        html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.4.0',
        body: '## 未来版本\n- 超出远端脚本版本应被排除',
      },
      {
        tag_name: 'v2.3.1',
        name: 'v2.3.1 草稿',
        draft: true,
        prerelease: false,
        published_at: '2026-04-08T10:00:00Z',
        html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.3.1',
        body: '- 草稿版本必须过滤',
      },
      {
        tag_name: 'v2.3.0',
        name: 'v2.3.0 交易系统升级',
        draft: false,
        prerelease: false,
        published_at: '2026-04-07T10:00:00Z',
        html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.3.0',
        body: '## 新增功能\n- 【重要】新增自动交易与元宝调度\n  - 支持多小号错峰执行\n- 优化装备评分面板',
      },
      {
        tag_name: 'v2.2.2',
        name: 'v2.2.2 预发布',
        draft: false,
        prerelease: true,
        published_at: '2026-04-06T10:00:00Z',
        html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.2.2',
        body: '- 预发布版本必须过滤',
      },
      {
        tag_name: 'v1.6.12',
        name: 'v1.6.12 稳定修复',
        draft: false,
        prerelease: false,
        published_at: '2026-04-01T10:00:00Z',
        html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v1.6.12',
        body: '### 修复\n- 修复副本结算卡顿',
      },
      {
        tag_name: 'v2.2.1',
        name: 'v2.2.1 性能优化',
        draft: false,
        prerelease: false,
        published_at: '2026-04-05T10:00:00Z',
        html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.2.1',
        body: '## 优化\n- 降低 WS 同步频率',
      },
      {
        tag_name: 'cli-v0.4.1',
        name: 'CLI v0.4.1',
        draft: false,
        prerelease: false,
        published_at: '2026-04-04T10:00:00Z',
        html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/cli-v0.4.1',
        body: '- CLI 版本过滤',
      },
      {
        tag_name: 'v1.6.11.2',
        name: 'v1.6.11.2 当前已安装版本',
        draft: false,
        prerelease: false,
        published_at: '2026-03-20T10:00:00Z',
        html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v1.6.11.2',
        body: '- 本地已安装版本应排除',
      },
    ];

    const calledUrls = [];
    const updater = new ScriptUpdater({
      scriptPath,
      fetchImpl: async (url) => {
        calledUrls.push(url);
        if (url === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
          return mockResponse(200, remoteScript);
        }
        if (url === 'https://v4.gh-proxy.org/https://api.github.com/repos/YatsukiRenka/tl-idle-helper/releases?per_page=20') {
          return mockResponse(200, JSON.stringify(releasesPayload));
        }
        return mockResponse(404, 'Not Found');
      },
    });

    const result = await updater.checkForUpdate();
    assert.equal(result.ok, true);
    assert.equal(result.cached, false);
    assert.equal(result.hasUpdate, true);
    assert.equal(result.hasImportantUpdate, true);
    assert.equal(result.releasesUrl, UPSTREAM_RELEASES_URL);
    assert.equal(result.releasesError, null);
    assert.deepEqual(
      result.releases.map((r) => r.version),
      ['2.3.0', '2.2.1', '1.6.12'],
    );
    assert.deepEqual(result.releases[0], {
      tagName: 'v2.3.0',
      version: '2.3.0',
      name: 'v2.3.0 交易系统升级',
      publishedAt: '2026-04-07T10:00:00Z',
      htmlUrl: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.3.0',
      important: true,
      body: '## 新增功能\n- 【重要】新增自动交易与元宝调度\n  - 支持多小号错峰执行\n- 优化装备评分面板',
      sections: [
        {
          title: '新增功能',
          items: [
            {
              text: '新增自动交易与元宝调度',
              important: true,
              children: ['支持多小号错峰执行'],
            },
            {
              text: '优化装备评分面板',
              important: false,
              children: [],
            },
          ],
        },
      ],
    });
    assert.equal(result.releases[1].important, false);
    assert.equal(result.releases[2].important, false);
    assert.equal(calledUrls.length, 2);
  });

  it('版本区间边界：超过 10 条截断、本地缺失取最多 3 条、同版本热修取最多 1 条、无更新与非 GitHub 源不请求 Releases', async () => {
    const manyReleases = Array.from({ length: 12 }, (_, idx) => {
      const ver = `2.${idx + 1}.0`;
      return {
        tag_name: `v${ver}`,
        name: `v${ver}`,
        draft: false,
        prerelease: false,
        published_at: `2026-04-${String(idx + 1).padStart(2, '0')}T00:00:00Z`,
        html_url: `https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v${ver}`,
        body: `- 更新内容 ${ver}`,
      };
    });

    // 1. 超过 10 个中间版本时按降序保留最新 10 条
    const manyScriptPath = path.join(tempRoot, 'many-versions.user.js');
    fs.writeFileSync(manyScriptPath, buildFakeUserscript('1.0.0'), 'utf8');
    const updaterMany = new ScriptUpdater({
      scriptPath: manyScriptPath,
      fetchImpl: async (url) => {
        if (url === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
          return mockResponse(200, buildFakeUserscript('2.12.0'));
        }
        return mockResponse(200, JSON.stringify(manyReleases));
      },
    });
    const manyRes = await updaterMany.checkForUpdate();
    assert.equal(manyRes.releases.length, 10);
    assert.equal(manyRes.releases[0].version, '2.12.0');
    assert.equal(manyRes.releases[9].version, '2.3.0');

    // 2. 本地无脚本（localVersion === '0.0.0'）时仅取 <= remoteVersion 的最近 3 条
    const missingScriptPath = path.join(tempRoot, 'non-existent.user.js');
    const updaterMissing = new ScriptUpdater({
      scriptPath: missingScriptPath,
      fetchImpl: async (url) => {
        if (url === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
          return mockResponse(200, buildFakeUserscript('2.12.0'));
        }
        return mockResponse(200, JSON.stringify(manyReleases));
      },
    });
    const missingRes = await updaterMissing.checkForUpdate();
    assert.equal(missingRes.localVersion, '0.0.0');
    assert.deepEqual(
      missingRes.releases.map((r) => r.version),
      ['2.12.0', '2.11.0', '2.10.0'],
    );

    // 3. 同版本号热修（comparison === 0 && contentChanged === true）取同版本最多 1 条
    const hotfixPath = path.join(tempRoot, 'hotfix.user.js');
    fs.writeFileSync(hotfixPath, buildFakeUserscript('2.12.0', 'old-hash'), 'utf8');
    const updaterHotfix = new ScriptUpdater({
      scriptPath: hotfixPath,
      fetchImpl: async (url) => {
        if (url === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
          return mockResponse(200, buildFakeUserscript('2.12.0', 'new-hash'));
        }
        return mockResponse(200, JSON.stringify(manyReleases));
      },
    });
    const hotfixRes = await updaterHotfix.checkForUpdate();
    assert.equal(hotfixRes.comparison, 0);
    assert.equal(hotfixRes.hasUpdate, true);
    assert.deepEqual(
      hotfixRes.releases.map((r) => r.version),
      ['2.12.0'],
    );

    // 4. hasUpdate === false 时不请求任何 Releases 渠道
    const sameSource = buildFakeUserscript('2.12.0', 'exact-same');
    const samePath = path.join(tempRoot, 'same-version.user.js');
    fs.writeFileSync(samePath, sameSource, 'utf8');
    let releaseCallsWhenLatest = 0;
    const updaterLatest = new ScriptUpdater({
      scriptPath: samePath,
      fetchImpl: async (url) => {
        if (url.includes('releases')) {
          releaseCallsWhenLatest += 1;
        }
        return mockResponse(200, sameSource);
      },
    });
    const latestRes = await updaterLatest.checkForUpdate();
    assert.equal(latestRes.hasUpdate, false);
    assert.equal(latestRes.hasImportantUpdate, false);
    assert.deepEqual(latestRes.releases, []);
    assert.equal(latestRes.releasesError, null);
    assert.equal(latestRes.releasesUrl, UPSTREAM_RELEASES_URL);
    assert.equal(releaseCallsWhenLatest, 0);

    // 5. 非 GitHub 自定义源绝不请求外部 Releases
    const customUrls = [];
    const updaterCustom = new ScriptUpdater({
      scriptPath: manyScriptPath,
      fetchImpl: async (url) => {
        customUrls.push(url);
        return mockResponse(200, buildFakeUserscript('9.9.9'));
      },
    });
    const customRes = await updaterCustom.checkForUpdate({
      sourceUrl: 'http://127.0.0.1:41234/valid.user.js',
    });
    assert.equal(customRes.hasUpdate, true);
    assert.deepEqual(customRes.releases, []);
    assert.equal(customRes.releasesUrl, UPSTREAM_RELEASES_URL);
    assert.equal(customRes.releasesError, null);
    assert.deepEqual(customUrls, ['http://127.0.0.1:41234/valid.user.js']);
  });

  it('JSON API 限流失败自动按序回退 releases.atom XML，并准确还原 HTML 嵌套列表与实体', async () => {
    const scriptPath = path.join(tempRoot, 'atom-fallback.user.js');
    fs.writeFileSync(scriptPath, buildFakeUserscript('2.0.0'), 'utf8');
    const remoteScript = buildFakeUserscript('2.2.0');

    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Release notes from bar</title>
  <entry>
    <id>tag:github.com,2008:Repository/999/cli-v0.6.0</id>
    <updated>2026-04-12T08:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/foo/bar/releases/tag/cli-v0.6.0"/>
    <title>cli-v0.6.0</title>
    <content type="html">&lt;ul&gt;&lt;li&gt;【重要】CLI 更新应忽略&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/999/v2.2.0</id>
    <updated>2026-04-11T08:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/foo/bar/releases/tag/v2.2.0"/>
    <title>v2.2.0 Atom 重大更新</title>
    <content type="html">&lt;h2&gt;核心变化&lt;/h2&gt;
&lt;ul&gt;
  &lt;li&gt;&lt;p&gt;【重要】支持 &lt;code&gt;a &amp;lt; b &amp;amp;&amp;amp; c &amp;gt; 0&lt;/code&gt; 条件表达式&lt;/p&gt;
    &lt;ul&gt;
      &lt;li&gt;新增 &lt;a href=&quot;https://github.com/foo/bar&quot;&gt;策略文档&lt;/a&gt; 引导&lt;/li&gt;
      &lt;li&gt;修复 &amp;quot;双引号&amp;quot; 展示异常&lt;/li&gt;
    &lt;/ul&gt;
  &lt;/li&gt;
  &lt;li&gt;常规界面提速&lt;/li&gt;
&lt;/ul&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/999/v2.1.0</id>
    <updated>2026-04-10T08:00:00Z</updated>
    <title>v2.1.0</title>
    <content type="html">&lt;h3&gt;Bug 修复&lt;/h3&gt;&lt;ul&gt;&lt;li&gt;修复自动吃药延迟&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
</feed>`;

    const customSource = 'https://mirror.example.com/https://github.com/foo/bar/blob/main/tl-autopilot.user.js';
    const releaseAttemptUrls = [];
    const updater = new ScriptUpdater({
      scriptPath,
      fetchImpl: async (url) => {
        if (url === 'https://mirror.example.com/https://raw.githubusercontent.com/foo/bar/main/tl-autopilot.user.js') {
          return mockResponse(200, remoteScript);
        }
        releaseAttemptUrls.push(url);
        if (url.includes('api.github.com')) {
          return mockResponse(403, JSON.stringify({ message: 'API rate limit exceeded' }), 'Forbidden');
        }
        if (url === 'https://mirror.example.com/https://github.com/foo/bar/releases.atom') {
          return mockResponse(502, '<html>Bad Gateway</html>', 'Bad Gateway');
        }
        if (url === 'https://github.com/foo/bar/releases.atom') {
          return mockResponse(200, atomXml);
        }
        return mockResponse(404, 'Not Found');
      },
    });

    const result = await updater.checkForUpdate({ sourceUrl: customSource });
    assert.deepEqual(releaseAttemptUrls, [
      'https://mirror.example.com/https://api.github.com/repos/foo/bar/releases?per_page=20',
      'https://api.github.com/repos/foo/bar/releases?per_page=20',
      'https://mirror.example.com/https://github.com/foo/bar/releases.atom',
      'https://github.com/foo/bar/releases.atom',
    ]);
    assert.equal(result.ok, true);
    assert.equal(result.releasesError, null);
    assert.equal(result.releasesUrl, 'https://github.com/foo/bar/releases');
    assert.equal(result.hasImportantUpdate, true);
    assert.deepEqual(
      result.releases.map((r) => r.version),
      ['2.2.0', '2.1.0'],
    );
    assert.equal(result.releases[0].name, 'v2.2.0 Atom 重大更新');
    assert.equal(result.releases[0].publishedAt, '2026-04-11T08:00:00Z');
    assert.equal(result.releases[0].htmlUrl, 'https://github.com/foo/bar/releases/tag/v2.2.0');
    assert.equal(result.releases[0].important, true);
    assert.deepEqual(result.releases[0].sections, [
      {
        title: '核心变化',
        items: [
          {
            text: '支持 `a < b && c > 0` 条件表达式',
            important: true,
            children: ['新增 策略文档 引导', '修复 "双引号" 展示异常'],
          },
          {
            text: '常规界面提速',
            important: false,
            children: [],
          },
        ],
      },
    ]);
    // 缺 <link> 时能通过 <id> 提取 tag 并补齐 htmlUrl
    assert.equal(result.releases[1].htmlUrl, 'https://github.com/foo/bar/releases/tag/v2.1.0');
    assert.deepEqual(result.releases[1].sections, [
      {
        title: 'Bug 修复',
        items: [{ text: '修复自动吃药延迟', important: false, children: [] }],
      },
    ]);
  });

  it('所有 Releases 渠道均失败时不阻断 checkForUpdate，返回 releases: [] 与简短中文 releasesError', async () => {
    const scriptPath = path.join(tempRoot, 'all-releases-fail.user.js');
    fs.writeFileSync(scriptPath, buildFakeUserscript('1.0.0'), 'utf8');
    const remoteScript = buildFakeUserscript('2.0.0');

    let attempts = 0;
    const updater = new ScriptUpdater({
      scriptPath,
      fetchImpl: async (url) => {
        if (url === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
          return mockResponse(200, remoteScript);
        }
        attempts += 1;
        return mockResponse(503, 'Service Unavailable', 'Service Unavailable');
      },
    });

    const result = await updater.checkForUpdate();
    assert.equal(attempts, 4);
    assert.equal(result.ok, true);
    assert.equal(result.hasUpdate, true);
    assert.equal(result.hasImportantUpdate, false);
    assert.deepEqual(result.releases, []);
    assert.equal(result.releasesUrl, UPSTREAM_RELEASES_URL);
    assert.ok(typeof result.releasesError === 'string' && result.releasesError.includes('拉取更新说明失败'));
  });

  it('auto: true 缓存命中、并发 Promise 去重、TTL/文件变动失效、手动检查绕过缓存与 applyUpdate 清零 releases', async () => {
    const scriptPath = path.join(tempRoot, 'cache-dedupe.user.js');
    fs.writeFileSync(scriptPath, buildFakeUserscript('1.0.0', 'v1'), 'utf8');
    const remoteScript = buildFakeUserscript('2.0.0', 'v2');

    let scriptFetchCount = 0;
    let releaseFetchCount = 0;
    let releaseGate;
    const gatePromise = new Promise((resolve) => {
      releaseGate = resolve;
    });

    const updater = new ScriptUpdater({
      scriptPath,
      autoCheckTtlMs: 80,
      fetchImpl: async (url) => {
        if (url === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
          scriptFetchCount += 1;
          await gatePromise;
          return mockResponse(200, remoteScript);
        }
        if (url.includes('/releases')) {
          releaseFetchCount += 1;
          return mockResponse(
            200,
            JSON.stringify([
              {
                tag_name: 'v2.0.0',
                name: 'v2.0.0',
                draft: false,
                prerelease: false,
                published_at: '2026-04-10T00:00:00Z',
                html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.0.0',
                body: '## 重大升级\n- 【重要】核心升级说明',
              },
            ]),
          );
        }
        return mockResponse(404, 'Not Found');
      },
    });

    // 1. 并发发起 3 次 auto: true 默认源检查 -> 合并为 1 次上游请求
    const p1 = updater.checkForUpdate({ auto: true });
    const p2 = updater.checkForUpdate({ auto: true, sourceUrl: DEFAULT_UPSTREAM_PAGE_URL });
    const p3 = updater.checkForUpdate({ auto: true });
    assert.ok(updater._autoCheckPromise !== null);
    releaseGate();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(scriptFetchCount, 1);
    assert.equal(releaseFetchCount, 1);
    assert.equal(updater._autoCheckPromise, null);
    assert.equal(r1.cached, false);
    assert.equal(r2.remoteVersion, '2.0.0');
    assert.equal(r3.hasImportantUpdate, true);
    assert.equal(r3.releases.length, 1);

    // 2. TTL 内再次 auto: true -> 直接命中缓存（cached: true，不增加网络请求）
    const cachedRes = await updater.checkForUpdate({ auto: true });
    assert.equal(cachedRes.ok, true);
    assert.equal(cachedRes.cached, true);
    assert.equal(cachedRes.hasImportantUpdate, true);
    assert.equal(cachedRes.releases.length, 1);
    assert.equal(scriptFetchCount, 1);
    assert.equal(releaseFetchCount, 1);

    // 3. 手动检查（auto: false 或省略）始终发起实时检查并返回 cached: false
    const manualRes = await updater.checkForUpdate();
    assert.equal(manualRes.cached, false);
    assert.equal(scriptFetchCount, 2);
    assert.equal(releaseFetchCount, 2);

    // 4. 本地文件哈希变化 -> 缓存立即失效
    fs.writeFileSync(scriptPath, buildFakeUserscript('1.0.0', 'v1-mutated'), 'utf8');
    const afterFileChange = await updater.checkForUpdate({ auto: true });
    assert.equal(afterFileChange.cached, false);
    assert.equal(scriptFetchCount, 3);

    // 5. 等待超过 TTL（80ms）-> 缓存过期重新拉取
    await new Promise((resolve) => setTimeout(resolve, 100));
    const afterTtl = await updater.checkForUpdate({ auto: true });
    assert.equal(afterTtl.cached, false);
    assert.equal(scriptFetchCount, 4);

    // 6. applyUpdate() 更新成功后同步清零 lastCheck 中的待更新与 releases
    const applyRes = await updater.applyUpdate();
    assert.equal(applyRes.updated, true);
    assert.equal(applyRes.status.currentVersion, '2.0.0');
    assert.equal(applyRes.status.lastCheck.hasUpdate, false);
    assert.equal(applyRes.status.lastCheck.hasImportantUpdate, false);
    assert.deepEqual(applyRes.status.lastCheck.releases, []);
    assert.equal(applyRes.status.lastCheck.releasesError, null);
    assert.equal(applyRes.status.lastCheck.releasesUrl, UPSTREAM_RELEASES_URL);

    // 更新完成后立刻触发 auto: true 命中刚刷新后的无更新缓存
    const postApplyAuto = await updater.checkForUpdate({ auto: true });
    assert.equal(postApplyAuto.cached, true);
    assert.equal(postApplyAuto.hasUpdate, false);
    assert.deepEqual(postApplyAuto.releases, []);
  });

  it('HTTP 接口层：GET /api/script/status 返回 releasesUrl，POST /api/script/check 正确透传 auto', async () => {
    const scriptPath = path.join(tempRoot, 'http-api.user.js');
    fs.writeFileSync(scriptPath, buildFakeUserscript('1.5.0'), 'utf8');
    const remoteScript = buildFakeUserscript('2.0.0');
    let fetchHits = 0;

    const updater = new ScriptUpdater({
      scriptPath,
      autoCheckTtlMs: 60000,
      fetchImpl: async (url) => {
        if (url === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
          fetchHits += 1;
          return mockResponse(200, remoteScript);
        }
        return mockResponse(
          200,
          JSON.stringify([
            {
              tag_name: 'v2.0.0',
              name: 'v2.0.0',
              draft: false,
              prerelease: false,
              published_at: '2026-04-10T00:00:00Z',
              html_url: 'https://github.com/YatsukiRenka/tl-idle-helper/releases/tag/v2.0.0',
              body: '## 新特性\n- 【重要】支持主动更新提示',
            },
          ]),
        );
      },
    });

    const dataDir = path.join(tempRoot, 'http-api-data');
    const manager = new AccountManager({ dataDir, scriptPath });
    const server = new ControlServer({
      accountManager: manager,
      scriptPath,
      scriptUpdater: updater,
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      const statusRes = await fetch(`${url}/api/script/status`);
      assert.equal(statusRes.status, 200);
      const statusJson = await statusRes.json();
      assert.equal(statusJson.releasesUrl, UPSTREAM_RELEASES_URL);

      // 首次 auto: true 检查
      const auto1Res = await fetch(`${url}/api/script/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auto: true }),
      });
      assert.equal(auto1Res.status, 200);
      const auto1 = await auto1Res.json();
      assert.equal(auto1.cached, false);
      assert.equal(auto1.hasUpdate, true);
      assert.equal(auto1.hasImportantUpdate, true);
      assert.equal(auto1.releases.length, 1);
      assert.equal(fetchHits, 1);

      // 二次 auto: true 命中缓存
      const auto2Res = await fetch(`${url}/api/script/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auto: true }),
      });
      assert.equal(auto2Res.status, 200);
      const auto2 = await auto2Res.json();
      assert.equal(auto2.cached, true);
      assert.equal(auto2.releases.length, 1);
      assert.equal(fetchHits, 1);

      // 手动检查（不传 auto）不命中缓存，实时请求
      const manualRes = await fetch(`${url}/api/script/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(manualRes.status, 200);
      const manual = await manualRes.json();
      assert.equal(manual.cached, false);
      assert.equal(fetchHits, 2);
    } finally {
      await server.close();
      manager.shutdown();
    }
  });
});
