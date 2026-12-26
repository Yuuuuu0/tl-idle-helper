import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  RECYCLE_NPC_MAP_ID,
  executeItemRecycle,
  normalizeRecycleTemplate,
  planRecycleItems,
} from '../src/item-recycle.mjs';
import { RecycleService, toBeijingClock } from '../src/recycle-service.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-cli-test-recycle-'));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

/** 构造回收面板行 */
function row(key, group, count, extra = {}) {
  return { key, group, category: '宝石', name: group, count, bound: true, stars: 0, used: 0, blocked: '', unit: 10, ...extra };
}

/**
 * 构造可脚本化应答的假账号会话。
 *
 * @param {(type: string, payload: object, reply: Function) => void} handler 协议应答函数
 * @param {{ mapId?: number, autopilot?: boolean }} [opts] 初始状态
 */
function createFakeSession(handler, { mapId = 10027, autopilot = true } = {}) {
  const client = new EventEmitter();
  const sent = [];
  const session = {
    config: { id: 'acc1', label: '小号1' },
    connectionState: 'online',
    takeoverActive: false,
    recycleBusy: false,
    busyHistory: [],
    setRecycleBusy(flag) {
      this.recycleBusy = flag;
      this.busyHistory.push(flag);
    },
    characterStore: {
      role: { id: 1, mapId },
      setCharacterData() {},
    },
    controller: {
      enabled: autopilot,
      busy: false,
      pause() {
        this.enabled = false;
      },
      async start() {
        this.enabled = true;
      },
      log() {},
    },
    gameClient: client,
    sent,
  };
  client.isConnected = true;
  client.getBattleState = () => ({ stage: 'idle' });
  client.send = (type, payload) => {
    sent.push({ type, payload });
    const reply = (packet) => setImmediate(() => client.emit('packet', packet));
    if (type === 'ENTER_MAP') {
      session.characterStore.role.mapId = payload.mapId;
      reply({ type: 'ENTER_MAP_RESPONSE', success: true });
      return true;
    }
    if (type === 'ROLE_SYNC') {
      reply({ type: 'ROLE_SYNC_RESPONSE', success: true, data: {} });
      return true;
    }
    handler(type, payload, (data, extra = {}) =>
      reply({ type: 'RECYCLE_RESPONSE', success: true, data, requestId: payload.requestId, ...extra }),
    );
    return true;
  };
  return session;
}

describe('planRecycleItems', () => {
  it('按保留数、每日剩余额度与绑定范围计算回收数量并优先回收绑定物品', () => {
    const rows = [
      row('bagA', 'item4000', 30, { bound: false, used: 950 }),
      row('bagB', 'item4000', 80, { bound: true, used: 950 }),
      row('bagC', 'item4001', 10),
      row('bagD', 'item5007', 500, { category: '材料' }),
    ];
    const tpl = {
      items: [
        { group: 'item4000', keep: 0 },
        { group: 'item4001', keep: 4 },
        { group: 'item5007', limit: 100, bind: 'unbound' },
      ],
    };
    const plan = planRecycleItems(rows, tpl);
    assert.deepEqual(plan.items, [
      { key: 'bagB', count: 50 },
      { key: 'bagC', count: 6 },
    ]);
  });

  it('装备按星级范围回收，未开启装备规则时不回收', () => {
    const rows = [
      row('equip1', 'equipX', 1, { category: '装备', stars: 3 }),
      row('equip2', 'equipY', 1, { category: '装备', stars: 6 }),
    ];
    assert.equal(planRecycleItems(rows, {}).items.length, 0);
    const plan = planRecycleItems(rows, { equip: { enabled: true, minStars: 1, maxStars: 5 } });
    assert.deepEqual(plan.items, [{ key: 'equip1', count: 1 }]);
  });

  it('跳过被服务端标记不可回收的行', () => {
    const rows = [row('bagA', 'item4000', 5, { blocked: '已锁定' })];
    assert.equal(planRecycleItems(rows, { items: [{ group: 'item4000' }] }).items.length, 0);
  });

  it('开启万灵石全部回收时回收所有等级万灵石，关闭时不回收', () => {
    const rows = [
      row('bagL1', 'item5273', 3, { category: '材料', name: '万灵石1级' }),
      row('bagL5', 'item5277', 2, { category: '材料', name: '万灵石5级' }),
    ];
    assert.deepEqual(planRecycleItems(rows, {}).items, [
      { key: 'bagL1', count: 3 },
      { key: 'bagL5', count: 2 },
    ]);
    assert.equal(planRecycleItems(rows, { allLingshi: false }).items.length, 0);
  });

  it('模板规范化默认每日上限收满 1000 并过滤非法时间', () => {
    const tpl = normalizeRecycleTemplate({ items: [{ group: 'item4000' }], times: ['25:00', '08:05'] });
    assert.equal(tpl.items[0].limit, 1000);
    assert.deepEqual(tpl.times, ['08:05']);
  });
});

describe('executeItemRecycle', () => {
  const template = { items: [{ group: 'item4000' }, { group: 'item4001' }] };

  it('前往洛阳回收、剔除到账为 0 的行后提交，并回到原地图恢复托管', async () => {
    let previewCount = 0;
    const session = createFakeSession((type, payload, ok) => {
      if (payload.action === 'list') {
        ok({ panel: { rows: [row('bagA', 'item4000', 4), row('bagB', 'item4001', 1)] } });
      } else if (payload.action === 'preview') {
        previewCount += 1;
        const lines = payload.items.map((it) => ({ key: it.key, name: it.key, count: it.count, received: it.key === 'bagB' ? 0 : 4 }));
        ok({ quote: { lines, receipt: { token: `tk${previewCount}`, gift: 4 } } });
      } else if (payload.action === 'commit') {
        assert.equal(payload.token, 'tk2');
        assert.deepEqual(payload.items, [{ key: 'bagA', count: 4 }]);
        ok({ receipt: { gift: 4, cotton: 0, mithril: 0 } });
      }
    });
    const result = await executeItemRecycle({ session, template });
    assert.equal(result.status, 'done');
    assert.equal(result.receipt.gift, 4);
    const maps = session.sent.filter((s) => s.type === 'ENTER_MAP').map((s) => s.payload.mapId);
    assert.deepEqual(maps, [RECYCLE_NPC_MAP_ID, 10027]);
    assert.equal(session.controller.enabled, true);
    assert.deepEqual(session.busyHistory, [true, false]);
  });

  it('提交结果待确认时按原单（同一 requestId）重试', async () => {
    const commitIds = [];
    const session = createFakeSession(
      (type, payload, ok) => {
        if (payload.action === 'list') ok({ panel: { rows: [row('bagA', 'item4000', 2)] } });
        else if (payload.action === 'preview') {
          ok({ quote: { lines: [{ key: 'bagA', count: 2, received: 2 }], receipt: { token: 'tk', gift: 2 } } });
        } else if (payload.action === 'commit') {
          commitIds.push(payload.requestId);
          if (commitIds.length === 1) {
            ok(null, { success: false, errorCode: 'RECYCLE_PENDING', message: '处理中' });
          } else {
            ok({ receipt: { gift: 2 } });
          }
        }
      },
      { mapId: RECYCLE_NPC_MAP_ID, autopilot: false },
    );
    const result = await executeItemRecycle({ session, template, retryDelayMs: 1 });
    assert.equal(result.status, 'done');
    assert.equal(commitIds.length, 2);
    assert.equal(commitIds[0], commitIds[1]);
    assert.equal(session.sent.filter((s) => s.type === 'ENTER_MAP').length, 0);
  });

  it('预览模式不提交，没有符合物品时返回 nothing', async () => {
    const session = createFakeSession((type, payload, ok) => {
      if (payload.action === 'list') ok({ panel: { rows: [row('bagZ', 'item9999', 3)] } });
      else assert.fail('不应发送 preview/commit');
    });
    const result = await executeItemRecycle({ session, template, dryRun: true });
    assert.equal(result.status, 'nothing');
  });

  it('账号离线时直接跳过', async () => {
    const session = createFakeSession(() => assert.fail('不应发送指令'));
    session.connectionState = 'disconnected';
    const result = await executeItemRecycle({ session, template });
    assert.equal(result.status, 'skipped');
  });

  it('兼容 tlbb-v2：省略 success、无 success 的 ERROR 判失败、顶层 role 直连同步与空 roleInfo 回退 ROLE_SYNC', async () => {
    let syncedSnapshots = [];
    // 1) 省略 success 且 commit 返回顶层 role -> 成功且不发 ROLE_SYNC
    const sess1 = createFakeSession(
      (_type, payload, _ok) => {
        const emit = (pkt) => setImmediate(() => sess1.gameClient.emit('packet', pkt));
        if (payload.action === 'list') {
          emit({ type: 'RECYCLE_RESPONSE', requestId: payload.requestId, data: { panel: { rows: [row('bagA', 'item4000', 2)] } } });
        } else if (payload.action === 'preview') {
          emit({
            type: 'RECYCLE_RESPONSE',
            requestId: payload.requestId,
            data: { quote: { lines: [{ key: 'bagA', count: 2, received: 20 }], receipt: { token: 'tk_v2', gift: 20 } } },
          });
        } else if (payload.action === 'commit') {
          emit({
            type: 'RECYCLE_RESPONSE',
            requestId: payload.requestId,
            data: { receipt: { gift: 20 }, role: { id: 1, mapId: RECYCLE_NPC_MAP_ID } },
          });
        }
      },
      { mapId: RECYCLE_NPC_MAP_ID, autopilot: false },
    );
    sess1.characterStore.setCharacterData = (snap) => syncedSnapshots.push(snap);
    const res1 = await executeItemRecycle({ session: sess1, template });
    assert.equal(res1.status, 'done');
    assert.equal(syncedSnapshots.length, 1);
    assert.equal(sess1.sent.some((s) => s.type === 'ROLE_SYNC'), false);

    // 2) commitData 返回空 roleInfo:{} 时必须回退触发 ROLE_SYNC
    const sess2 = createFakeSession(
      (_type, payload, ok) => {
        if (payload.action === 'list') ok({ panel: { rows: [row('bagA', 'item4000', 2)] } });
        else if (payload.action === 'preview') {
          ok({ quote: { lines: [{ key: 'bagA', count: 2, received: 20 }], receipt: { token: 'tk2', gift: 20 } } });
        } else if (payload.action === 'commit') {
          ok({ receipt: { gift: 20 }, roleInfo: {} });
        }
      },
      { mapId: RECYCLE_NPC_MAP_ID, autopilot: false },
    );
    const res2 = await executeItemRecycle({ session: sess2, template });
    assert.equal(res2.status, 'done');
    assert.equal(sess2.sent.some((s) => s.type === 'ROLE_SYNC'), true);

    // 3) ERROR 回包未显式设置 success:false 时仍必须判为失败
    const sess3 = createFakeSession(
      (_type, payload) => {
        setImmediate(() =>
          sess3.gameClient.emit('packet', {
            type: 'ERROR',
            requestId: payload.requestId,
            message: '不在洛阳回收NPC处',
          }),
        );
      },
      { mapId: RECYCLE_NPC_MAP_ID, autopilot: false },
    );
    const res3 = await executeItemRecycle({ session: sess3, template });
    assert.equal(res3.status, 'failed');
    assert.equal(res3.message, '不在洛阳回收NPC处');
  });
});

describe('RecycleService', () => {
  it('一个账号只能属于一个模板', () => {
    const svc = new RecycleService({ dataDir: fs.mkdtempSync(path.join(tempRoot, 's1-')), getSession: () => null });
    svc.saveTemplate({ name: '小号', accountIds: ['a1'] });
    assert.throws(() => svc.saveTemplate({ name: '大号', accountIds: ['a1'] }), /只能属于一个模板/);
  });

  it('到点触发定时回收且当天同一时间点只执行一次，记录写入执行历史并持久化', async () => {
    const dataDir = fs.mkdtempSync(path.join(tempRoot, 's2-'));
    let nowTs = Date.parse('2026-12-17T23:29:00+08:00');
    const calls = [];
    const svc = new RecycleService({
      dataDir,
      getSession: (id) => ({ config: { id, label: id } }),
      now: () => nowTs,
      executor: async ({ session, dryRun }) => {
        calls.push({ id: session.config.id, dryRun });
        return { accountId: session.config.id, status: 'done', message: 'ok', lines: [], receipt: { gift: 1 }, rows: [row('k', 'item4000', 1)] };
      },
    });
    svc.saveTemplate({ name: '小号', accountIds: ['a1', 'a2'], times: ['23:30'] });
    svc.tick();
    assert.equal(calls.length, 0);
    nowTs += 2 * 60 * 1000;
    svc.tick();
    svc.tick();
    await svc._queue;
    assert.deepEqual(calls.map((c) => c.id), ['a1', 'a2']);
    assert.equal(svc.state.history.length, 2);
    assert.equal(svc.state.history[0].trigger, 'schedule');
    assert.ok(svc.getPool().some((p) => p.group === 'item4000' && p.confirmed));

    const reloaded = new RecycleService({ dataDir, getSession: () => null });
    assert.equal(reloaded.state.templates.length, 1);
    assert.equal(reloaded.state.history.length, 2);
  });

  it('物品池按菜单分类：宝石带系列与等级，排除双属性冥晶石与无关道具', () => {
    const svc = new RecycleService({
      dataDir: fs.mkdtempSync(path.join(tempRoot, 's3-')),
      getSession: () => null,
      getCatalogItems: () => [
        { id: 4072, name: '猫眼石(4级)', category: 'gem' },
        { id: 50921301, name: '红冥晶石(9级·1级)', category: 'gem' },
        { id: 20307101, name: '流云发型图', category: 'material' },
        { id: 5273, name: '万灵石1级', category: 'material' },
      ],
    });
    const pool = new Map(svc.getPool().map((p) => [p.group, p]));
    assert.equal(pool.get('item4072').kind, 'gem');
    assert.equal(pool.get('item4072').family, '猫眼石');
    assert.equal(pool.get('item4072').level, 4);
    assert.equal(pool.has('item50921301'), false);
    assert.equal(pool.has('item20307101'), false);
    assert.equal(pool.get('item5273').kind, 'lingshi');
    assert.equal(pool.get('item5008').kind, 'cotton');
    assert.equal(pool.get('item5050').kind, 'material');
    assert.equal(pool.get('item5050').confirmed, true);
  });

  it('北京时间换算', () => {
    assert.deepEqual(toBeijingClock(Date.parse('2026-12-17T16:30:00Z')), { day: '2026-12-18', hm: '00:30' });
  });
});
