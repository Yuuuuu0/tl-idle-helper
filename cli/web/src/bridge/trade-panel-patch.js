/**
 * 原版 TLPanel 商会交易面板增强补丁。
 * 在不破坏 Shadow DOM 增量渲染机制的前提下：
 * 1. 将上架物品选择从「仅限背包现有物品下拉框」升级为「全量游戏物品清单联想输入 + 自定义名称/ID」；
 * 2. 解除 10 条规则上限（支持最多 200 条），优化多规则滚动列表；
 * 3. 在商会交易面板内嵌「物品清单 / 自定义列表」入口按钮，无缝联动 Vue 批量选品与自定义列表弹窗。
 */
import {
  TRADE_CATEGORY_OPTIONS,
  TRADE_MAX_RULES_LIMIT,
  buildCatalogLookup,
  computeAccountTradableStock,
  parseSellItemInput,
  resolveSellItemDisplayName,
  resolveSellItemInputText,
} from '../utils/trade-helpers.js';

const PATCHED_SYMBOL = Symbol.for('tl.cli.tradePanelPatched');
const BOUND_TRIGGER_SYMBOL = Symbol.for('tl.cli.tradeCatalogTriggerBound');

let sharedCatalogLookup = buildCatalogLookup([]);

/**
 * HTML 属性与文本安全转义。
 * @param {unknown} v 待转义值
 * @returns {string}
 */
function escHtml(v) {
  return String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

/**
 * 更新全局共享的游戏物品清单缓存索引。
 * @param {Array<object>} items 最新物品目录数组
 * @returns {ReturnType<typeof buildCatalogLookup>}
 */
export function setSharedItemCatalog(items) {
  sharedCatalogLookup = buildCatalogLookup(items);
  return sharedCatalogLookup;
}

/**
 * 读取当前共享的游戏物品清单查找索引。
 * @returns {ReturnType<typeof buildCatalogLookup>}
 */
export function getSharedCatalogLookup() {
  return sharedCatalogLookup;
}

/**
 * 为 TLPanel.Panel 原型安装商会自定义选品与规则扩容增强。
 * @param {object} core window.__TL_CORE__ 核心模块对象
 */
export function installTradePanelEnhancements(core) {
  const PanelClass = core?.TLPanel?.Panel;
  const TLPolicy = core?.TLPolicy;
  if (!PanelClass?.prototype || !TLPolicy) return;
  const proto = PanelClass.prototype;
  if (proto[PATCHED_SYMBOL]) return;

  const maxRules = Number(TLPolicy.TRADE_MAX_RULES) || TRADE_MAX_RULES_LIMIT;
  const categoryChoices = TRADE_CATEGORY_OPTIONS.map((c) => [c.key, c.label]);
  const kindLabels = { sell: '上架', buy: '采购' };

  /**
   * 解析上架物品展示名（优先查全量物品清单，其次查背包/仓库，彻底消除卖空后退化为“物品 #ID”的问题）。
   */
  proto.tradeSellName = function patchedTradeSellName(s, item) {
    return resolveSellItemDisplayName(item, s, sharedCatalogLookup);
  };

  /**
   * 构造上架物品输入框的 <datalist> 联想项：五大类 + 当前非绑库存 + 全量游戏物品清单。
   */
  proto.tradeSellDatalistHTML = function patchedTradeSellDatalistHTML(s) {
    const includeWarehouse = Boolean(this.pending?.trade?.fromWarehouse);
    const stock = computeAccountTradableStock(s, includeWarehouse);
    const seenValues = new Set();
    const options = [];

    const pushOption = (val, note = '') => {
      const cleanVal = String(val || '').trim();
      if (!cleanVal || seenValues.has(cleanVal)) return;
      seenValues.add(cleanVal);
      options.push(
        `<option value="${escHtml(cleanVal)}"${note ? ` label="${escHtml(note)}"` : ''}></option>`,
      );
    };

    for (const [, label] of categoryChoices) {
      pushOption(label, '转移大类（需指定买家）');
    }

    for (const entry of stock.byName.values()) {
      pushOption(entry.name, `当前可售库存 ×${entry.totalCount}`);
    }

    for (const catItem of sharedCatalogLookup.items) {
      const inStock =
        (catItem.id != null && stock.byId.get(catItem.id)?.totalCount) ||
        stock.byName.get(catItem.name)?.totalCount ||
        0;
      const metaParts = [];
      if (inStock > 0) metaParts.push(`库存×${inStock}`);
      if (catItem.id != null) metaParts.push(`#${catItem.id}`);
      if (catItem.desc) metaParts.push(catItem.desc);
      pushOption(catItem.name, metaParts.join(' · '));
    }

    return options.join('');
  };

  /**
   * 增强采购物品联想列表：同样合入全量游戏物品清单名称。
   */
  proto.tradeBuyNames = function patchedTradeBuyNames(s) {
    const bagNames = [
      ...TLPolicy.array(s?.bagItems),
      ...TLPolicy.array(s?.warehouseItems),
    ]
      .map((bag) => bag?.itemTmpl?.name)
      .filter(Boolean);
    const catalogNames = sharedCatalogLookup.items.map((item) => item.name).filter(Boolean);
    const merged = new Set([
      ...categoryChoices.map(([, label]) => label),
      ...bagNames,
      ...catalogNames,
    ]);
    return [...merged].map((name) => `<option value="${escHtml(name)}"></option>`).join('');
  };

  /**
   * 渲染单条上架规则表单：将物品下拉框升级为带全量联想与快捷选品按钮的组合输入控件。
   */
  proto.tradeSellHTML = function patchedTradeSellHTML(rule, s) {
    const field = (label, key, opts) => this.tradeField(label, key, rule[key], opts);
    const displayValue = resolveSellItemInputText(rule.item, s, sharedCatalogLookup);
    const itemControlHtml =
      '<label class="field trade-item-combo-field">' +
      '<span class="field-label"><span>物品</span>' +
      this.help('可直接输入或搜索任意游戏物品名称、模板 ID 或大类，无需背包中先持有该物品；也可点击右侧「清单选品」批量勾选') +
      '</span>' +
      '<span class="field-control trade-item-combo-control">' +
      `<input class="control-input" type="text" data-trade-field="item" aria-label="物品" list="tl-trade-sell-items" value="${escHtml(displayValue)}" placeholder="输入或搜索物品名 / 模板ID">` +
      '<button type="button" class="btn trade-pick-btn" data-action="openTradeCatalog" data-catalog-tab="catalog" title="从完整游戏物品清单中搜索或批量选择">清单选品</button>' +
      '</span></label>';

    return (
      itemControlHtml +
      field('最大个数', 'maxMode') +
      field(rule.maxMode ? '每单最大个数' : '每单个数', 'count', { min: 1, max: 9999999 }) +
      '<div class="trade-min">' +
      this.tradeMinHTML(rule) +
      '</div>' +
      field('计价方式', 'priceMode', {
        choices: [
          ['lot', '每单价格'],
          ['unit', '物品单价'],
        ],
      }) +
      '<div class="trade-price">' +
      this.tradeSellPriceHTML(rule) +
      '</div>' +
      '<div class="trade-preview">' +
      this.tradeSellPreview(rule) +
      '</div>' +
      field('指定角色ID', 'targetId', { text: true, placeholder: '可空；与名称二选一' }) +
      field('指定玩家名称', 'targetName', { text: true, placeholder: '可空；填完整名称' }) +
      field(this.tradeKeepLabel(), 'keep', { min: 0 })
    );
  };

  /**
   * 处理商会规则表单字段变更，支持自由输入物品名称、模板 ID 与大类。
   */
  proto.editTradeField = function patchedEditTradeField(control) {
    const ruleContainer = control.closest('.trade-rule');
    if (!ruleContainer) return;
    const { tradeKind: kind, tradeIndex: index } = ruleContainer.dataset;
    const rule = this.pending.trade[kind]?.[Number(index)];
    if (!rule) return;
    const field = control.dataset.tradeField;
    let value = control.type === 'checkbox' ? control.checked : control.value;

    if (field === 'item' && kind === 'buy') {
      value = categoryChoices.find(([, label]) => label === value)?.[0] || value;
      if (TLPolicy.tradeNeedsTarget(String(value).trim())) {
        rule.onlyMine = true;
      }
    } else if (field === 'item' && kind === 'sell') {
      value = parseSellItemInput(value, sharedCatalogLookup);
      if (value && !rule.on) {
        rule.on = true;
        const onCheckbox = ruleContainer.querySelector('[data-trade-field="on"]');
        if (onCheckbox) onCheckbox.checked = true;
      }
    } else if (typeof rule[field] === 'number') {
      value = Number(value);
    }

    rule[field] = value;
    this.dirty = true;
    this.paintDirty();
    this.paintTrade(this.controller.bridge.state());
  };

  /**
   * 增删重置规则：放开上限至 200 条。
   */
  proto.editTradeRules = function patchedEditTradeRules(action, button) {
    const row = button.closest('.trade-rule');
    const kind = row?.dataset.tradeKind || button.dataset.tradeKind;
    const rules = this.pending.trade[kind];
    if (!Array.isArray(rules)) return;
    const index = Number(row?.dataset.tradeIndex);

    if (action === 'tradeReset') {
      if (rules[index]) {
        this.controller.resetTradeProgress(rules[index].id);
        this.paintTrade(this.controller.bridge.state());
      }
      return;
    }
    if (action === 'tradeAdd' && rules.length < maxRules) {
      let id = TLPolicy.tradeRuleId();
      while (rules.some((r) => r.id === id)) id += '-';
      rules.push(TLPolicy.tradeRule({ onlyMine: true }, id, kind));
      this.tradeSelection[kind] = rules.length - 1;
    } else if (action === 'tradeDelete') {
      rules.splice(index, 1);
      this.tradeSelection[kind] = Math.max(0, index - 1);
    } else {
      return;
    }
    this.dirty = true;
    this.paintDirty();
    this.paintTrade(this.controller.bridge.state());
    const selected = this.root.querySelector('.trade-rule-tabs .active');
    (selected || this.root.querySelector('[data-action="tradeAdd"]'))?.focus();
  };

  /**
   * 渲染商会规则主布局：注入「物品清单 / 自定义列表」快捷按钮与上架物品联想 <datalist>。
   */
  proto.tradeRulesHTML = function patchedTradeRulesHTML(kind, s, view = this.tradeView(kind, s)) {
    const { rules, index, progress } = view;
    const label = kindLabels[kind];
    const list = rules.length
      ? '<div class="tabs trade-rule-tabs" role="tablist" aria-orientation="vertical" aria-label="' +
        label +
        '规则">' +
        rules
          .map((entry, i) =>
            this.tradeTabHTML(
              'tl-trade-rule-' + kind + '-' + i,
              'tl-trade-detail-' + kind,
              i === index,
              'tradeSelect',
              ' data-trade-kind="' + kind + '" data-trade-index="' + i + '"',
              this.tradeRuleSummary(kind, entry, s, progress),
            ),
          )
          .join('') +
        '</div>'
      : '<div class="trade-empty">还没有' + label + '规则</div>';

    const addBtn =
      rules.length < maxRules
        ? '<button type="button" class="btn" data-action="tradeAdd" data-trade-kind="' +
          kind +
          '">添加' +
          label +
          '规则</button>'
        : '';
    const catalogBtn =
      kind === 'sell'
        ? '<button type="button" class="btn primary trade-catalog-open-btn" data-action="openTradeCatalog" data-catalog-tab="catalog">物品清单 / 自定义列表</button>'
        : '';

    const actionsHtml =
      addBtn || catalogBtn
        ? `<div class="actions trade-sidebar-actions">${addBtn}${catalogBtn}</div>` +
          `<div class="trade-cap-hint">支持上限 ${maxRules} 条（游戏同时在售上限 25 单）</div>`
        : '';

    const datalistHtml =
      kind === 'buy'
        ? '<datalist class="trade-buy-items" id="tl-trade-buy-items">' +
          this.tradeBuyNames(s) +
          '</datalist>'
        : '<datalist class="trade-sell-items" id="tl-trade-sell-items">' +
          this.tradeSellDatalistHTML(s) +
          '</datalist>';

    return (
      '<div class="trade-layout"><div class="trade-sidebar-col">' +
      list +
      actionsHtml +
      '</div>' +
      (index < 0
        ? ''
        : '<div class="trade-detail" role="tabpanel" id="tl-trade-detail-' +
          kind +
          '" aria-labelledby="tl-trade-rule-' +
          kind +
          '-' +
          index +
          '">' +
          this.tradeDetailHTML(kind, s, view) +
          '</div>') +
      '</div>' +
      datalistHtml
    );
  };

  /**
   * 增量刷新商会面板：同步维护上架与采购双侧 <datalist> 缓存。
   */
  proto.paintTrade = function patchedPaintTrade(s) {
    this.paintFragment('.trade-status', this.tradeStatusHTML(s));
    const kind = this.tradeKind;
    const panel = this.root.querySelector('[data-trade-panel="' + kind + '"]');
    if (!panel) return;
    this.paintTradeTabs();
    const view = this.tradeView(kind, s);
    const { rules, index, progress, items } = view;
    const tabs = panel.querySelectorAll('[data-action="tradeSelect"]');
    if (!panel.querySelector('.trade-layout') || tabs.length !== rules.length) {
      if (this.tipAnchor?.closest('.trade-layout')) this.hideTooltip();
      panel.innerHTML = this.tradeRulesHTML(kind, s, view);
      delete this.fragmentKeys['.trade-buy-items'];
      delete this.fragmentKeys['.trade-sell-items'];
      return;
    }
    this.paintTradeRuleList(tabs, kind, s, view);
    if (kind === 'buy') this.paintFragment('.trade-buy-items', this.tradeBuyNames(s));
    if (kind === 'sell') this.paintFragment('.trade-sell-items', this.tradeSellDatalistHTML(s));
    if (index < 0) return;
    const detail = panel.querySelector('.trade-detail');
    const row = detail?.querySelector('.trade-rule');
    if (!row) return;
    if (Number(row.dataset.tradeIndex) !== index) {
      if (this.tipAnchor?.closest('.trade-detail')) this.hideTooltip();
      detail.innerHTML = this.tradeDetailHTML(kind, s, view);
      detail.setAttribute('aria-labelledby', tabs[index].getAttribute('id'));
      return;
    }
    const { rule, reason } = rules[index];
    const reasonNode = row.querySelector('.trade-reason');
    if (reasonNode && reasonNode.textContent !== reason) reasonNode.textContent = reason;
    if (kind === 'sell') this.paintTradeSell(row, rule, s, items);
    else this.paintTradeBuy(row, rule, progress);
  };

  /**
   * 增量刷新单条上架规则详情（编辑期间不强改当前聚焦的物品输入框文本，避免光标抖动）。
   */
  proto.paintTradeSell = function patchedPaintTradeSell(row, rule, s) {
    const itemInput = row.querySelector('[data-trade-field="item"]');
    if (itemInput && this.root.activeElement !== itemInput) {
      const expected = resolveSellItemInputText(rule.item, s, sharedCatalogLookup);
      if (itemInput.value !== expected) {
        itemInput.value = expected;
      }
    }
    this.paintTradeLabel(row, 'count', rule.maxMode ? '每单最大个数' : '每单个数');
    this.paintTradeMin(row, rule);
    this.paintTradeLabel(row, 'keep', this.tradeKeepLabel());
    const price = row.querySelector('.trade-price');
    if (
      price &&
      !price.querySelector(
        '[data-trade-field="' + (rule.priceMode === 'unit' ? 'unitPrice' : 'price') + '"]',
      )
    ) {
      price.innerHTML = this.tradeSellPriceHTML(rule);
    }
    const preview = row.querySelector('.trade-preview');
    const text = this.tradeSellPreview(rule);
    if (preview && preview.textContent !== text) preview.textContent = text;
  };

  proto[PATCHED_SYMBOL] = true;
}

/**
 * 在已实例化的 TLPanel ShadowRoot 上绑定「打开物品清单/自定义列表弹窗」按钮事件。
 * @param {object} panel TLPanel.Panel 实例
 * @param {(initialTab?: string) => void} onOpenCatalog 点击触发回调
 */
export function bindPanelTradeCatalogTrigger(panel, onOpenCatalog) {
  if (!panel?.root || panel[BOUND_TRIGGER_SYMBOL]) return;
  panel.root.addEventListener('click', (event) => {
    const btn = event.target?.closest?.('button[data-action="openTradeCatalog"]');
    if (!btn) return;
    event.preventDefault();
    event.stopPropagation();
    const initialTab = btn.dataset.catalogTab || 'catalog';
    onOpenCatalog?.(initialTab);
  });
  panel[BOUND_TRIGGER_SYMBOL] = true;
}
