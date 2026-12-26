/**
 * 洛阳「顾惜物 · 物品回收」NPC 自动回收编排模块。
 * 协议：RECYCLE_COMMAND（list / preview / commit）→ RECYCLE_RESPONSE，仅允许在洛阳（地图 4）发起。
 * 规则：同种物品（绑定与未绑定合计）每日最多回收 1000 个，前 100 个全价、之后每 100 个降 10 个百分点，北京时间 0 点重置。
 */
import crypto from 'node:crypto';
import {
  PARTY_ONLY_MAP_ID,
  RESTRICTED_MAP_IDS,
  isSessionOnlineWithRole,
  sendGameCommand,
  stopBattleAndWaitIdle,
  waitControllerNotBusy,
} from './gem-synth.mjs';

/** 回收 NPC 所在地图（洛阳） */
export const RECYCLE_NPC_MAP_ID = 4;

/** 同种物品每日回收数量上限 */
export const RECYCLE_DAILY_GROUP_CAP = 1000;

/** 模板默认每日执行时间点（北京时间） */
export const DEFAULT_RECYCLE_TIMES = ['23:30'];

/**
 * 已在回收面板实测确认的可回收物品种子：[物品ID, 名称, 分类, 宝石等级, 基础单价×10]。
 * 运行期每次回收会以面板最新数据覆盖。
 */
export const SEED_RECYCLE_ITEMS = [[4000,"猫眼石(1级)","宝石",1,10],[4001,"虎眼石(1级)","宝石",1,10],[4002,"黄晶石(1级)","宝石",1,10],[4003,"蓝晶石(1级)","宝石",1,10],[4004,"红晶石(1级)","宝石",1,10],[4005,"绿晶石(1级)","宝石",1,10],[4006,"纯净黄晶石(1级)","宝石",1,20],[4008,"纯净红晶石(1级)","宝石",1,20],[4010,"紫玉(1级)","宝石",1,10],[4011,"变石(1级)","宝石",1,10],[4012,"石榴石(1级)","宝石",1,10],[4013,"尖晶石(1级)","宝石",1,10],[4014,"黄玉(1级)","宝石",1,10],[4015,"皓石(1级)","宝石",1,10],[4016,"月光石(1级)","宝石",1,10],[4017,"碧玺(1级)","宝石",1,10],[4018,"纯净黄玉(1级)","宝石",1,20],[4019,"纯净皓石(1级)","宝石",1,20],[4020,"纯净月光石(1级)","宝石",1,20],[4021,"纯净碧玺(1级)","宝石",1,20],[4022,"血精石(1级)","宝石",1,10],[4023,"祖母绿(1级)","宝石",1,10],[4024,"猫眼石(2级)","宝石",2,30],[4025,"虎眼石(2级)","宝石",2,30],[4026,"黄晶石(2级)","宝石",2,30],[4028,"红晶石(2级)","宝石",2,30],[4029,"绿晶石(2级)","宝石",2,30],[4034,"紫玉(2级)","宝石",2,30],[4035,"变石(2级)","宝石",2,30],[4036,"石榴石(2级)","宝石",2,30],[4037,"尖晶石(2级)","宝石",2,30],[4038,"黄玉(2级)","宝石",2,30],[4039,"皓石(2级)","宝石",2,30],[4041,"碧玺(2级)","宝石",2,30],[4046,"血精石(2级)","宝石",2,30],[4048,"猫眼石(3级)","宝石",3,100],[4052,"红晶石(3级)","宝石",3,100],[4059,"变石(3级)","宝石",3,100],[4062,"黄玉(3级)","宝石",3,100],[4063,"皓石(3级)","宝石",3,100],[4065,"碧玺(3级)","宝石",3,100],[4073,"虎眼石(4级)","宝石",4,350],[4075,"蓝晶石(4级)","宝石",4,350],[4085,"尖晶石(4级)","宝石",4,350],[4086,"黄玉(4级)","宝石",4,350],[5007,"棉布碎片","材料",0,1],[5008,"1级棉布","材料",0,5],[5009,"2级棉布","材料",0,20],[5010,"3级棉布","材料",0,80],[5011,"4级棉布","材料",0,300],[5012,"5级棉布","材料",0,1000],[5016,"秘银碎片","材料",0,1],[5017,"1级秘银","材料",0,5],[5018,"2级秘银","材料",0,20],[5019,"3级秘银","材料",0,80],[5020,"4级秘银","材料",0,300],[5021,"5级秘银","材料",0,1000],[5022,"6级秘银","材料",0,3500],[5025,"低级根骨丹","材料",0,60],[5026,"中级根骨丹","材料",0,100],[5027,"高级根骨丹","材料",0,400],[5038,"新莽神符1级","材料",0,30],[5050,"低级强化精华","材料",0,30],[5051,"高级强化精华","材料",0,80],[5052,"低级宝石镶嵌符","材料",0,30],[5053,"高级宝石镶嵌符","材料",0,120],[5058,"低级宝石合成符","材料",0,50],[5059,"高级宝石合成符","材料",0,100],[5069,"高级宝石摘除符","材料",0,80],[5277,"万灵石5级","材料",0,50],[98901,"神兵符","材料",0,50],[30008048,"金刚锉","材料",0,1000]];

const GEM_NAME_RE = /^(.+?)\((\d)级\)$/;

/**
 * 按名称将可回收物品归入菜单分类。
 *
 * @param {string} name 物品名称
 * @param {string} [category] 回收面板分类（宝石/材料/装备）
 * @returns {{ kind: 'gem' | 'cotton' | 'mithril' | 'lingshi' | 'material', family?: string, level?: number }} 分类结果
 */
export function classifyRecycleItem(name, category = '') {
  const text = String(name || '');
  const gem = text.match(GEM_NAME_RE);
  if (category === '宝石' || gem) {
    return gem ? { kind: 'gem', family: gem[1], level: Number(gem[2]) } : { kind: 'gem', family: text, level: 0 };
  }
  if (text.includes('万灵石')) return { kind: 'lingshi' };
  if (text.includes('棉布')) return { kind: 'cotton' };
  if (text.includes('秘银')) return { kind: 'mithril' };
  return { kind: 'material' };
}

const DEFAULT_COMMAND_TIMEOUT_MS = 30000;
const COMMIT_RETRY_LIMIT = 2;
const COMMIT_RETRY_DELAY_MS = 1500;
const PENDING_ERROR_CODES = new Set(['TIMEOUT', 'DISCONNECTED', 'RECYCLE_PENDING']);
const BIND_MODES = new Set(['all', 'bound', 'unbound']);
const MAX_EQUIP_STARS = 20;

/**
 * 将任意值钳制为指定范围内的整数。
 *
 * @param {unknown} value 原始值
 * @param {number} min 最小值
 * @param {number} max 最大值
 * @param {number} fallback 非法时的默认值
 * @returns {number} 钳制后的整数
 */
function clampInt(value, min, max, fallback) {
  const num = Math.trunc(Number(value));
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * 规范化回收模板：补全默认值、去重并剔除非法字段。
 *
 * @param {object} raw 前端提交或磁盘读取的模板
 * @returns {{ id: string, name: string, enabled: boolean, accountIds: string[], times: string[], items: Array<object>, allLingshi: boolean, equip: object, createdAt: number, updatedAt: number }}
 */
export function normalizeRecycleTemplate(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const accountIds = [
    ...new Set(
      (Array.isArray(src.accountIds) ? src.accountIds : [])
        .filter((id) => typeof id === 'string' && id.trim())
        .map((id) => id.trim()),
    ),
  ];
  const times = [
    ...new Set(
      (Array.isArray(src.times) ? src.times : DEFAULT_RECYCLE_TIMES)
        .map((t) => String(t || '').trim())
        .filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)),
    ),
  ].sort();

  const seenGroups = new Set();
  const items = [];
  for (const rule of Array.isArray(src.items) ? src.items : []) {
    const group = String(rule?.group || '').trim();
    if (!/^item\d+$/.test(group) || seenGroups.has(group)) continue;
    seenGroups.add(group);
    items.push({
      group,
      name: String(rule.name || group),
      category: String(rule.category || ''),
      keep: clampInt(rule.keep, 0, 9999999, 0),
      limit: clampInt(rule.limit, 1, RECYCLE_DAILY_GROUP_CAP, RECYCLE_DAILY_GROUP_CAP),
      bind: BIND_MODES.has(rule.bind) ? rule.bind : 'all',
    });
  }

  const equipSrc = src.equip && typeof src.equip === 'object' ? src.equip : {};
  const minStars = clampInt(equipSrc.minStars, 1, MAX_EQUIP_STARS, 1);
  const maxStars = Math.max(minStars, clampInt(equipSrc.maxStars, 1, MAX_EQUIP_STARS, 5));
  const now = Date.now();

  return {
    id: typeof src.id === 'string' && src.id.trim() ? src.id.trim() : `rtpl_${crypto.randomBytes(6).toString('hex')}`,
    name: String(src.name || '').trim().slice(0, 40) || '回收模板',
    enabled: src.enabled !== false,
    accountIds,
    times: times.length > 0 ? times : [...DEFAULT_RECYCLE_TIMES],
    items,
    allLingshi: src.allLingshi !== false,
    equip: {
      enabled: Boolean(equipSrc.enabled),
      minStars,
      maxStars,
      bind: BIND_MODES.has(equipSrc.bind) ? equipSrc.bind : 'all',
    },
    createdAt: Number(src.createdAt) || now,
    updatedAt: Number(src.updatedAt) || now,
  };
}

/**
 * 判断回收行的绑定状态是否满足规则的绑定范围。
 *
 * @param {{ bound: boolean }} row 回收面板行
 * @param {'all' | 'bound' | 'unbound'} bind 绑定范围
 * @returns {boolean} 是否匹配
 */
function matchBind(row, bind) {
  if (bind === 'bound') return Boolean(row.bound);
  if (bind === 'unbound') return !row.bound;
  return true;
}

/**
 * 根据模板与回收面板行计算本次回收清单（纯函数）。
 * 每个物品分组：可收数量 = min(今日剩余额度, 持有总数 - 保留数, 符合绑定范围的数量)，优先回收绑定物品。
 * 开启 allLingshi 时，所有等级的万灵石按「不保留、收满、不限绑定」回收。
 *
 * @param {Array<object>} rows RECYCLE list 返回的 panel.rows
 * @param {object} template 规范化后的回收模板
 * @returns {{ items: Array<{ key: string, count: number }>, lines: Array<{ key: string, group: string, name: string, bound: boolean, count: number }> }}
 */
export function planRecycleItems(rows, template) {
  const tpl = normalizeRecycleTemplate(template);
  const ruleByGroup = new Map(tpl.items.map((rule) => [rule.group, rule]));
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.key || !row.group || !(Number(row.count) > 0)) continue;
    if (!groups.has(row.group)) groups.set(row.group, []);
    groups.get(row.group).push(row);
  }

  const items = [];
  const lines = [];
  for (const [group, groupRows] of groups) {
    const isEquip = groupRows.some((r) => r.category === '装备' || Number(r.stars) > 0);
    let bind;
    let keep = 0;
    let limit = RECYCLE_DAILY_GROUP_CAP;
    let starOk = () => true;
    if (isEquip) {
      if (!tpl.equip.enabled) continue;
      bind = tpl.equip.bind;
      starOk = (r) => Number(r.stars) >= tpl.equip.minStars && Number(r.stars) <= tpl.equip.maxStars;
    } else {
      const lingshiRule =
        tpl.allLingshi && classifyRecycleItem(groupRows[0].name, groupRows[0].category).kind === 'lingshi'
          ? { bind: 'all', keep: 0, limit: RECYCLE_DAILY_GROUP_CAP }
          : null;
      const rule = ruleByGroup.get(group) || lingshiRule;
      if (!rule) continue;
      ({ bind, keep, limit } = rule);
    }

    const usable = groupRows.filter((r) => !r.blocked);
    const used = Math.max(0, ...usable.map((r) => Number(r.used) || 0));
    const quota = Math.max(0, Math.min(limit, RECYCLE_DAILY_GROUP_CAP) - used);
    const held = usable.reduce((sum, r) => sum + Number(r.count), 0);
    const eligible = usable
      .filter((r) => matchBind(r, bind) && starOk(r))
      .sort((a, b) => Number(b.bound) - Number(a.bound) || Number(b.count) - Number(a.count));
    let remaining = Math.min(quota, Math.max(0, held - keep));
    for (const row of eligible) {
      if (remaining <= 0) break;
      const count = Math.min(remaining, Number(row.count));
      remaining -= count;
      items.push({ key: row.key, count });
      lines.push({ key: row.key, group, name: row.name, bound: Boolean(row.bound), count });
    }
  }
  return { items, lines };
}

/**
 * 发送一条 RECYCLE_COMMAND 并按 requestId 等待对应的 RECYCLE_RESPONSE / ERROR 回包。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @param {object} payload 指令负载（action/items/token/requestId）
 * @param {number} timeoutMs 超时毫秒
 * @returns {Promise<object>} 成功回包的 data；失败时抛出带 code 的错误
 */
function sendRecycleCommand(session, payload, timeoutMs) {
  const requestId = payload.requestId || crypto.randomUUID();
  const fail = (message, code) => Object.assign(new Error(message), { code });
  if (!isSessionOnlineWithRole(session)) {
    return Promise.reject(fail('账号连接已断开', 'DISCONNECTED'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.gameClient.off('packet', onPacket);
      session.gameClient.off('stateChange', onStateChange);
      if (err) reject(err);
      else resolve(data);
    };
    const onPacket = (packet) => {
      if (packet?.type !== 'RECYCLE_RESPONSE' && packet?.type !== 'ERROR') return;
      const rid = packet.requestId ?? packet.data?.requestId;
      if (rid !== requestId) return;
      if (packet.type === 'RECYCLE_RESPONSE' && packet.success !== false) finish(null, packet.data || {});
      else finish(fail(packet.message || '回收操作失败', packet.errorCode || 'OPERATION_FAILED'));
    };
    const onStateChange = ({ connectionState }) => {
      if (connectionState !== 'online') finish(fail('账号连接已断开', 'DISCONNECTED'));
    };
    const timer = setTimeout(() => finish(fail('回收结果暂未确认（超时）', 'TIMEOUT')), timeoutMs);
    timer.unref?.();
    session.gameClient.on('packet', onPacket);
    session.gameClient.on('stateChange', onStateChange);
    if (!session.gameClient.send('RECYCLE_COMMAND', { ...payload, requestId })) {
      finish(fail('发送回收指令失败（连接不可用）', 'DISCONNECTED'));
    }
  });
}

/**
 * 将回执格式化为中文收益描述。
 *
 * @param {{ gift?: number, cotton?: number, mithril?: number } | null} receipt 回收回执
 * @returns {string} 收益文本
 */
export function formatRecycleReceipt(receipt) {
  if (!receipt) return '本次到账为 0';
  return (
    [
      receipt.gift && `${receipt.gift} 赠送元宝`,
      receipt.cotton && `${receipt.cotton} 棉布碎片`,
      receipt.mithril && `${receipt.mithril} 秘银碎片`,
    ]
      .filter(Boolean)
      .join(' · ') || '本次到账为 0'
  );
}

/**
 * 判断账号当前是否可执行回收，不可执行时返回原因。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @returns {string} 不可执行原因；空字符串表示可执行
 */
export function getRecycleBlockReason(session) {
  if (!isSessionOnlineWithRole(session)) return '账号未在线或角色数据尚未加载';
  if (session.takeoverActive || session.connectionState === 'yielded') return '账号处于弹窗接管或让位状态';
  if (session.recycleBusy) return '账号正在执行物品回收';
  if (session.gemSynthBusy || session.itemTransferBusy || session.yuanbaoTransferBusy) {
    return '账号正在执行合宝石或归集任务';
  }
  const mapId = Number(session.characterStore.role?.mapId);
  if (RESTRICTED_MAP_IDS.has(mapId)) return '角色位于副本、试炼或活动地图中';
  return '';
}

/**
 * 为单账号按模板执行一次物品回收：
 * 暂停托管 → 停战 → 前往洛阳 → list → 按模板计算 → preview（剔除到账为 0 的行）→ commit → 回原地图 → 恢复托管。
 *
 * @param {object} params 执行参数
 * @param {import('./account-session.mjs').AccountSession} params.session 目标账号会话
 * @param {object} params.template 回收模板
 * @param {boolean} [params.dryRun=false] 仅预览收益不提交
 * @param {number} [params.commandTimeoutMs=10000] 单条协议超时毫秒
 * @param {number} [params.retryDelayMs=1500] 提交结果待确认时的重试间隔毫秒
 * @returns {Promise<{ accountId: string, status: 'done' | 'preview' | 'nothing' | 'skipped' | 'failed' | 'pending', message: string, lines: Array<object>, receipt: object | null, rows: Array<object> }>}
 */
export async function executeItemRecycle({
  session,
  template,
  dryRun = false,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  busyWaitTimeoutMs,
  retryDelayMs = COMMIT_RETRY_DELAY_MS,
}) {
  const result = {
    accountId: session.config.id,
    status: 'skipped',
    message: '',
    lines: [],
    receipt: null,
    rows: [],
  };
  const blockReason = getRecycleBlockReason(session);
  if (blockReason) {
    result.message = blockReason;
    return result;
  }

  const store = session.characterStore;
  const originalMapId = Number(store.role?.mapId);
  const wasAutopilotEnabled = Boolean(session.controller?.enabled);
  let switchedMap = false;
  session.setRecycleBusy?.(true);
  if (wasAutopilotEnabled) {
    session.controller.pause('正在执行物品回收', false);
  }

  try {
    await waitControllerNotBusy(session, busyWaitTimeoutMs);
    if (originalMapId !== RECYCLE_NPC_MAP_ID) {
      await stopBattleAndWaitIdle(session);
      await sendGameCommand(session, 'ENTER_MAP', { mapId: RECYCLE_NPC_MAP_ID }, 'ENTER_MAP_RESPONSE', commandTimeoutMs);
      switchedMap = true;
    }

    const listData = await sendRecycleCommand(session, { action: 'list' }, commandTimeoutMs);
    result.rows = Array.isArray(listData?.panel?.rows) ? listData.panel.rows : [];
    let { items } = planRecycleItems(result.rows, template);
    if (items.length === 0) {
      result.status = 'nothing';
      result.message = '背包中没有符合模板的可回收物品';
      return result;
    }

    let quote = (await sendRecycleCommand(session, { action: 'preview', items }, commandTimeoutMs)).quote;
    const zeroKeys = new Set((quote?.lines || []).filter((l) => !(Number(l.received) > 0)).map((l) => l.key));
    if (zeroKeys.size > 0) {
      items = items.filter((it) => !zeroKeys.has(it.key));
      if (items.length === 0) {
        result.status = 'nothing';
        result.message = '符合模板的物品本次到账均为 0，已跳过';
        return result;
      }
      quote = (await sendRecycleCommand(session, { action: 'preview', items }, commandTimeoutMs)).quote;
    }
    result.lines = (quote?.lines || []).map((l) => ({
      name: l.name,
      bound: Boolean(l.bound),
      count: Number(l.count) || 0,
      received: Number(l.received) || 0,
      reward: l.reward || '',
    }));
    result.receipt = quote?.receipt
      ? { gift: quote.receipt.gift || 0, cotton: quote.receipt.cotton || 0, mithril: quote.receipt.mithril || 0 }
      : null;

    if (dryRun) {
      result.status = 'preview';
      result.message = `预计获得 ${formatRecycleReceipt(result.receipt)}`;
      return result;
    }

    const commitPayload = { action: 'commit', items, token: quote.receipt.token, requestId: crypto.randomUUID() };
    let commitData = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        commitData = await sendRecycleCommand(session, commitPayload, commandTimeoutMs);
        break;
      } catch (err) {
        const canRetry = PENDING_ERROR_CODES.has(err.code) && attempt < COMMIT_RETRY_LIMIT;
        if (!canRetry || !isSessionOnlineWithRole(session)) {
          result.status = PENDING_ERROR_CODES.has(err.code) ? 'pending' : 'failed';
          result.message = PENDING_ERROR_CODES.has(err.code) ? `回收结果待确认：${err.message}` : err.message;
          return result;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }

    const receipt = commitData?.receipt;
    if (receipt) {
      result.receipt = { gift: receipt.gift || 0, cotton: receipt.cotton || 0, mithril: receipt.mithril || 0 };
    }
    if (commitData?.roleInfo?.role) {
      store.setCharacterData(commitData.roleInfo);
    } else if (commitData?.role) {
      store.setCharacterData(commitData);
    } else {
      await sendGameCommand(session, 'ROLE_SYNC', {}, 'ROLE_SYNC_RESPONSE', commandTimeoutMs).catch(() => {});
    }
    const total = result.lines.reduce((sum, l) => sum + l.count, 0);
    result.status = 'done';
    result.message = `回收 ${result.lines.length} 项共 ${total} 件，获得 ${formatRecycleReceipt(result.receipt)}`;
    session.controller?.log(`物品回收完成：${result.message}`, 'success');
    return result;
  } catch (err) {
    result.status = 'failed';
    result.message = err?.message || '回收执行异常';
    return result;
  } finally {
    if (
      switchedMap &&
      originalMapId !== PARTY_ONLY_MAP_ID &&
      Number(store.role?.mapId) !== originalMapId &&
      isSessionOnlineWithRole(session)
    ) {
      await sendGameCommand(session, 'ENTER_MAP', { mapId: originalMapId }, 'ENTER_MAP_RESPONSE', commandTimeoutMs).catch(
        () => {},
      );
    }
    session.setRecycleBusy?.(false);
    if (wasAutopilotEnabled && isSessionOnlineWithRole(session) && !session.controller?.enabled) {
      try {
        await session.controller.start();
      } catch {
        // 恢复失败交由保活巡检兜底
      }
    }
  }
}
