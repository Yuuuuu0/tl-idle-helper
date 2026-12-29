import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import {
  clearGemSynthHistory,
  executeGemSynth,
  fetchGemSynthHistory,
  fetchGemSynthPreview,
  saveGemSynthConfig,
} from '../src/services/api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = path.resolve(__dirname, '../src');
const EMOJI_RE = /\p{Extended_Pictographic}/u;

test('fetchGemSynthPreview / saveGemSynthConfig / executeGemSynth REST 请求路径与方法严格对齐后端', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ ok: true });
      },
    };
  };

  try {
    await fetchGemSynthPreview('acc_demo');
    await saveGemSynthConfig('acc_demo', {
      enabledFamilies: ['红晶石', '猫眼石'],
      targetMaxLevel: 6,
      level3Strategy: 'optimal_2',
      autoBuyCharm: true,
      avoidMixBound: true,
    });
    await executeGemSynth('acc_demo', {
      enabledFamilies: ['红晶石'],
      autoBuyCharm: false,
    });
    await fetchGemSynthHistory('acc_demo');
    await clearGemSynthHistory('acc_demo');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(calls.length, 5);
  assert.equal(calls[0].url, '/api/accounts/acc_demo/gem-synth/preview');
  assert.equal(calls[0].method, 'GET');

  assert.equal(calls[1].url, '/api/accounts/acc_demo/gem-synth/config');
  assert.equal(calls[1].method, 'PUT');
  assert.deepEqual(calls[1].body.enabledFamilies, ['红晶石', '猫眼石']);
  assert.equal(calls[1].body.autoBuyCharm, true);

  assert.equal(calls[2].url, '/api/accounts/acc_demo/gem-synth/execute');
  assert.equal(calls[2].method, 'POST');
  assert.equal(calls[2].body.autoBuyCharm, false);

  assert.equal(calls[3].url, '/api/accounts/acc_demo/gem-synth/history');
  assert.equal(calls[3].method, 'GET');

  assert.equal(calls[4].url, '/api/accounts/acc_demo/gem-synth/history');
  assert.equal(calls[4].method, 'DELETE');
});

test('GemSynthModal.vue 与 TlPanelStage.vue SFC 编译无误且零 Emoji', () => {
  const files = ['components/GemSynthModal.vue', 'components/TlPanelStage.vue', 'App.vue'];
  for (const rel of files) {
    const abs = path.join(WEB_SRC_DIR, rel);
    const source = fs.readFileSync(abs, 'utf8');
    assert.equal(EMOJI_RE.test(source), false, `${rel} 不应包含任何 Emoji`);

    const { descriptor, errors } = parse(source, { filename: rel });
    assert.equal(errors.length, 0, `${rel} 解析不应报错`);

    const script = compileScript(descriptor, { id: rel });
    assert.ok(script.content.length > 0);

    const tpl = compileTemplate({
      source: descriptor.template.content,
      filename: rel,
      id: rel,
      compilerOptions: { bindingMetadata: script.bindings },
    });
    assert.equal(tpl.errors.length, 0, `${rel} 模板编译不应报错`);
  }
});

test('GemSynthModal 监听开关与账号 ID 时不因账户快照对象引用变化而重置表单开关', () => {
  const modalPath = path.join(WEB_SRC_DIR, 'components/GemSynthModal.vue');
  const source = fs.readFileSync(modalPath, 'utf8');
  assert.equal(
    source.includes('() => [props.open, props.account?.id]'),
    false,
    '不应使用单 getter 返回新数组，否则每次 ACCOUNTS_SNAPSHOT 都会误触发重置表单',
  );
  assert.equal(
    source.includes('[() => props.open, () => props.account?.id]'),
    true,
    '应分别监听 props.open 与 props.account?.id 原始值',
  );
  assert.equal(
    source.includes('syncConfig = false'),
    true,
    '手动刷新背包默认不应覆盖用户尚未保存的表单开关',
  );
  assert.equal(
    source.includes('五维类宝石（体力 / 力量 / 灵气 / 身法 / 定力）') &&
      source.includes("f.group === 'primary'"),
    true,
    '应独立渲染五维类宝石分组并在全选基础中覆盖 primary 分组',
  );
});
