/**
 * 多账号矩阵指挥台静态常量与枚举元数据定义。
 */

/** 门派编号映射表（与游戏本体及 tl-autopilot.user.js 一致） */
export const SECT_NAMES = [
  '',
  '少林',
  '明教',
  '丐帮',
  '武当',
  '峨眉',
  '星宿',
  '天龙',
  '天山',
  '逍遥',
];

/** 预设区服地址列表 */
export const SERVER_PRESETS = [
  { label: '默认 · gjtl', value: 'https://gjtl.jayczee.top' },
  { label: '二区 · tl2', value: 'https://tl2.jayczee.top:11212' },
  { label: '一区 · tl', value: 'https://tl.jayczee.top:1212' },
  { label: '三区 · tl3', value: 'https://tl3.jayczee.top:11212' },
];

/** 浏览器 F12 提取主账号 Session 的快捷命令（新版 tlbb-v2 走内存会话实时重连握手提取，旧版回退 sessionStorage） */
export const OAUTH_EXTRACT_COMMAND =
  "copy(await (async()=>{const s=document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get('session');if(!s){const c=sessionStorage.getItem('game_session');if(c)return c;throw new Error('未检测到已登录的游戏会话，请先登录进入角色后再执行');}const v=s?.view?.value??s?.view;if(!s?.command||v?.phase!=='online')throw new Error('请先在页面登录并进入游戏角色后再执行');return new Promise((ok,no)=>{const raw=WebSocket.prototype.send;let sock=null,done=false,fbTm=0;const end=(e,r)=>{if(done)return;done=true;WebSocket.prototype.send=raw;clearTimeout(tm);clearTimeout(fbTm);e?no(e):ok(r);};const tm=setTimeout(()=>end(new Error('提取超时，请重试')),10000);WebSocket.prototype.send=function(d){if(!sock&&String(this.url||'').indexOf('lane=')===-1){sock=this;setTimeout(()=>sock.close(),0);return;}try{const p=JSON.parse(d);if(p?.type==='RECONNECT'&&p.payload?.sessionToken){const fb=JSON.stringify({username:p.payload.username,sessionToken:p.payload.sessionToken});this.addEventListener('message',ev=>{try{const m=JSON.parse(ev.data);if(m?.type==='LOGIN_FAILED'||(m?.type==='RECONNECT_RESPONSE'&&m.success===false)){end(new Error(m.message||'登录会话已失效，请重新登录后提取'));return;}if(m?.type==='RECONNECT_RESPONSE'&&m.data?.sessionToken){end(null,JSON.stringify({username:m.data.username||p.payload.username,sessionToken:m.data.sessionToken}));}}catch{}});fbTm=setTimeout(()=>{if(!done)end(null,fb);},2500);}}catch{}return raw.apply(this,arguments);};if(s.command('CHAT_HISTORY',{})===false)end(new Error('当前连接未就绪，请稍后重试'));});})())";

/**
 * 连接状态展示元信息映射（严格对齐 api-contract.md connectionState 枚举）。
 */
export const CONNECTION_STATE_META = {
  online: { label: '在线', tone: 'ok', short: 'LIVE' },
  connecting: { label: '连接中', tone: 'warn', short: 'CONN' },
  reconnecting: { label: '重连中', tone: 'warn', short: 'RETRY' },
  yielded: { label: '顶号让位', tone: 'yield', short: 'YIELD' },
  auth_failed: { label: '认证失效', tone: 'err', short: 'AUTH' },
  disconnected: { label: '未连接', tone: 'muted', short: 'OFF' },
};

/**
 * 策略批量克隆模块清单（严格覆盖 api-contract.md 第 5.7 节全部 20 个分组键）。
 */
export const CLONE_SECTIONS = [
  // 高频核心经济与供养组
  { key: 'trade', label: '商会交易', desc: '上架、采购与倒货规则', group: 'economy', altPreset: true },
  { key: 'sell', label: '装备材料出售', desc: '品质过滤、套装与保留策略', group: 'economy', altPreset: true },
  { key: 'warehouse', label: '自动存仓', desc: '装备与材料自动入库规则', group: 'economy', altPreset: true },
  { key: 'potions', label: '自动吃药', desc: '气血内力阈值与智能用药顺序', group: 'economy', altPreset: true },
  { key: 'shop', label: '自动买药', desc: '补药库存阈值与批量采购', group: 'economy', altPreset: true },
  { key: 'budget', label: '每日预算', desc: '金币经验保留与每日消耗额度', group: 'economy', altPreset: true },

  // 挂机与日常活动组
  { key: 'battle', label: '选图挂机', desc: '挂机地图、智能选图、地宫组队', group: 'combat', altPreset: true },
  { key: 'activities', label: '日常活动', desc: '珍珑、伪宋军、熊林、天灵丹、赐福', group: 'combat', altPreset: true },
  { key: 'welfare', label: '快活叁福彩', desc: '币种、倍数与自动投注设置', group: 'combat', altPreset: false },
  { key: 'arena', label: '比武天梯', desc: '挑战倍率、点赞、领奖与冲榜', group: 'combat', altPreset: false },
  { key: 'rings', label: '新三环', desc: '每日轮数、战前补给与神兵符兑换', group: 'combat', altPreset: false },
  { key: 'invasion', label: '宵小入侵', desc: '回大理间隔、等队时长与领奖', group: 'combat', altPreset: false },

  // 成长、装备与工艺组
  { key: 'growth', label: '人物心法升级', desc: '目标等级、心法优先级设置', group: 'growth', altPreset: true },
  { key: 'gear', label: '自动换装', desc: '实战评分、换装核对与攻坚方案', group: 'growth', altPreset: true },
  { key: 'gems', label: '宝石工艺', desc: '打孔、镶嵌、合成与雕琢策略', group: 'growth', altPreset: false },
  { key: 'smithy', label: '铁匠神器', desc: '鉴定、强化、神器冶炼与打造', group: 'growth', altPreset: false },
  { key: 'craft', label: '裁缝御赐', desc: '棉布秘银打造与万灵石兑换', group: 'growth', altPreset: false },
  { key: 'pets', label: '珍兽托管', desc: '出战、孵蛋筛选、鉴定、繁殖与喂养', group: 'growth', altPreset: false },
  { key: 'hidden', label: '暗器养成', desc: '领取、洗炼属性品质与经验喂养', group: 'growth', altPreset: false },

  // 系统恢复组
  { key: 'reconnect', label: '断线重连', desc: '断线恢复托管与重连调度设置', group: 'system', altPreset: true },
];

/** 克隆模块分组标题 */
export const CLONE_SECTION_GROUPS = [
  { key: 'economy', title: '经济与补给' },
  { key: 'combat', title: '挂机与日常' },
  { key: 'growth', title: '成长与工艺' },
  { key: 'system', title: '调度与连接' },
];
