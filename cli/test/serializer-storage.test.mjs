import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import vm from 'node:vm';
import { parseTagged, stringifyTagged } from '../src/serializer.mjs';
import { FileLocalStorage, FileLogStore, MemoryStorage } from '../src/storage.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-cli-test-storage-'));

after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('serializer.mjs Tagged Map/Set 序列化', () => {
  it('支持任意层级嵌套 Map 与 Set 的无损编解码', () => {
    const innerSet = new Set(['listing:1', 'listing:2', 42]);
    const innerMap = new Map([
      ['k1', innerSet],
      ['k2', { nestedMap: new Map([[101, { name: '倚天剑' }]]) }],
    ]);
    const source = {
      levelTmpls: new Map([
        [1, { hp: 100, mp: 50 }],
        [60, { hp: 3200, mp: 1800 }],
      ]),
      trade: {
        lists: innerMap,
        used: new Set(['s1', 's2']),
        emptySet: new Set(),
        emptyMap: new Map(),
      },
      plain: [1, '文本', true, null],
    };

    const json = stringifyTagged(source);
    assert.ok(json.includes('"__tlType":"Map"'));
    assert.ok(json.includes('"__tlType":"Set"'));

    const decoded = parseTagged(json);
    assert.ok(decoded.levelTmpls instanceof Map);
    assert.deepEqual(decoded.levelTmpls.get(60), { hp: 3200, mp: 1800 });

    assert.ok(decoded.trade.lists instanceof Map);
    const decodedSet = decoded.trade.lists.get('k1');
    assert.ok(decodedSet instanceof Set);
    assert.deepEqual([...decodedSet], ['listing:1', 'listing:2', 42]);

    const deepestMap = decoded.trade.lists.get('k2').nestedMap;
    assert.ok(deepestMap instanceof Map);
    assert.deepEqual(deepestMap.get(101), { name: '倚天剑' });

    assert.ok(decoded.trade.used instanceof Set);
    assert.ok(decoded.trade.used.has('s2'));
    assert.ok(decoded.trade.emptySet instanceof Set);
    assert.equal(decoded.trade.emptySet.size, 0);
    assert.ok(decoded.trade.emptyMap instanceof Map);
    assert.equal(decoded.trade.emptyMap.size, 0);
    assert.deepEqual(decoded.plain, [1, '文本', true, null]);
  });

  it('兼容跨 node:vm Realm 创建的 Map 与 Set 实例', () => {
    const vmData = vm.runInNewContext(`({
      m: new Map([['monster:1', { hp: 500 }]]),
      s: new Set(['a', 'b'])
    })`);
    const decoded = parseTagged(stringifyTagged(vmData));
    assert.ok(decoded.m instanceof Map);
    assert.deepEqual(decoded.m.get('monster:1'), { hp: 500 });
    assert.ok(decoded.s instanceof Set);
    assert.deepEqual([...decoded.s], ['a', 'b']);
  });
});

describe('storage.mjs 单账号隔离存储与日志库', () => {
  it('FileLocalStorage 完整实现 Web Storage 接口并原子落盘与重启恢复', () => {
    const filePath = path.join(tempRoot, 'acc1', 'local-storage.json');
    const storage = new FileLocalStorage(filePath, { debounceMs: 50 });

    assert.equal(storage.length, 0);
    assert.equal(storage.getItem('missing'), null);
    assert.equal(storage.key(0), null);

    storage.setItem('k1', 'v1');
    storage.setItem('k2', 12345);
    assert.equal(storage.length, 2);
    assert.equal(storage.getItem('k1'), 'v1');
    assert.equal(storage.getItem('k2'), '12345');
    assert.equal(storage.key(0), 'k1');
    assert.equal(storage.key(1), 'k2');

    storage.flushSync();
    assert.ok(fs.existsSync(filePath));

    const reloaded = new FileLocalStorage(filePath);
    assert.equal(reloaded.length, 2);
    assert.equal(reloaded.getItem('k1'), 'v1');
    assert.equal(reloaded.getItem('k2'), '12345');

    reloaded.removeItem('k1');
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded.getItem('k1'), null);
    reloaded.clear();
    assert.equal(reloaded.length, 0);
    reloaded.flushSync();

    const reloadedEmpty = new FileLocalStorage(filePath);
    assert.equal(reloadedEmpty.length, 0);

    // 验证 :lease: 心跳键仅存内存、不递增 version 且不写入磁盘文件
    const verBeforeLease = reloadedEmpty.version;
    reloadedEmpty.setItem('tl-autopilot-v1:lease:5001', JSON.stringify({ id: 'tab1', until: 999999 }));
    assert.equal(reloadedEmpty.getItem('tl-autopilot-v1:lease:5001'), JSON.stringify({ id: 'tab1', until: 999999 }));
    assert.equal(reloadedEmpty.version, verBeforeLease);
    reloadedEmpty.setItem('tl-autopilot-v1:config', '{"version":2}');
    assert.equal(reloadedEmpty.version, verBeforeLease + 1);
    reloadedEmpty.flushSync();
    const diskJson = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal('tl-autopilot-v1:lease:5001' in diskJson, false);
    assert.equal(diskJson['tl-autopilot-v1:config'], '{"version":2}');

    storage.dispose();
    reloaded.dispose();
    reloadedEmpty.dispose();
  });

  it('MemoryStorage 符合 Web Storage 基本语义', () => {
    const mem = new MemoryStorage();
    mem.setItem('role', 9527);
    assert.equal(mem.length, 1);
    assert.equal(mem.getItem('role'), '9527');
    assert.equal(mem.key(0), 'role');
    mem.removeItem('role');
    assert.equal(mem.length, 0);
  });

  it('FileLogStore 支持角色隔离读取、时间倒序、summary、prune、clear 与持久化', async () => {
    const logFile = path.join(tempRoot, 'acc1', 'logs.json');
    const store = new FileLogStore(logFile, { debounceMs: 50 });
    assert.equal(store.supported, true);
    await store.open();
    assert.deepEqual(await store.summary(), { count: 0, bytes: 2 });

    await store.append([
      { at: 1000, role: 101, time: '00:00:01', level: 'info', text: '旧日志' },
      { at: 2000, role: 0, time: '00:00:02', level: 'info', text: '全局日志' },
      { at: 3000, role: 202, time: '00:00:03', level: 'warning', text: '其他角色日志' },
      { at: 4000, role: 101, time: '00:00:04', level: 'success', text: '最新日志' },
    ]);

    const role101Logs = await store.read(10, 101);
    assert.deepEqual(
      role101Logs.map((e) => e.text),
      ['最新日志', '全局日志', '旧日志'],
    );
    const limited = await store.read(2, 101);
    assert.equal(limited.length, 2);
    assert.equal(limited[0].text, '最新日志');

    const usage = await store.summary();
    assert.equal(usage.count, 4);
    assert.ok(usage.bytes > 100);

    await store.prune(2000);
    const afterPrune = await store.read(Infinity, 0);
    assert.equal(afterPrune.length, 3);
    assert.ok(afterPrune.every((e) => e.at >= 2000));

    store.flushSync();
    const reopened = new FileLogStore(logFile);
    await reopened.open();
    assert.equal((await reopened.summary()).count, 3);

    await reopened.clear(101);
    // role=101 清除时仅清除 role 101 与全局(role=0)，保留 role 202
    const remaining = await reopened.read(Infinity, 0);
    assert.deepEqual(
      remaining.map((e) => e.role),
      [202],
    );

    await reopened.clear(0);
    assert.deepEqual(await reopened.summary(), { count: 0, bytes: 2 });

    store.dispose();
    reopened.dispose();
  });
});
