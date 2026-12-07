/**
 * Shadow DOM 样式注入：将原版 TLPanel 的悬浮弹窗无缝融合为全尺寸暗黑鎏金内嵌工作台。
 * 注意：绝不在 .shell 上设置 transform 或 filter，以免破坏内部 position: fixed 的 tooltip 坐标。
 */
export const TL_PANEL_EMBED_CSS = `
:host,
:host([data-theme="dark"]),
:host([data-theme="light"]) {
  --bg: #141519;
  --surface: #1c1f26;
  --surface-alt: #111318;
  --control: #242833;
  --stroke: rgba(255, 255, 255, 0.12);
  --stroke-strong: rgba(255, 255, 255, 0.28);
  --divider: rgba(255, 255, 255, 0.075);
  --text: #f4f2ec;
  --text-strong: #ffffff;
  --text-2: #bdb9af;
  --text-3: #8c887e;
  --accent: #e6c473;
  --accent-hover: #f2d48a;
  --on-accent: #161104;
  --accent-text: #fff4d6;
  --accent-soft: rgba(230, 196, 115, 0.22);
  --ok: #6ccb5f;
  --warn: #ffb454;
  --err: #ff8c98;
  --hover: rgba(255, 255, 255, 0.075);
  --pressed: rgba(255, 255, 255, 0.04);
  --shadow: 0 18px 48px rgba(0, 0, 0, 0.52);
  color-scheme: dark;
  display: block !important;
  width: 100% !important;
  height: 100% !important;
  font-family: "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif !important;
}

/* 隐藏悬浮胶囊、关闭按钮、浅色主题切换按钮与含统计日志的全量导出按钮 */
.hud,
.head [data-action="close"],
.head [data-action="theme"],
[data-action="exportFull"] {
  display: none !important;
}

/* 主面板铺满宿主舞台，取消固定定位和拖拽光标 */
.shell {
  position: relative !important;
  inset: auto !important;
  left: 0 !important;
  top: 0 !important;
  right: auto !important;
  bottom: auto !important;
  width: 100% !important;
  height: 100% !important;
  max-width: none !important;
  max-height: none !important;
  border-radius: 0 !important;
  border: 0 !important;
  box-shadow: none !important;
  background: var(--bg) !important;
}

.head {
  cursor: default !important;
  padding: 10px 20px !important;
  background: linear-gradient(180deg, rgba(226, 189, 107, 0.04) 0%, rgba(20, 21, 25, 0) 100%) !important;
  border-bottom: 1px solid var(--divider) !important;
}

.head strong {
  font-size: 13px !important;
  letter-spacing: 0.02em;
  color: var(--text-strong);
}

.main {
  grid-template-columns: 204px minmax(0, 1fr) !important;
  border-top: 0 !important;
}

.side {
  background: var(--surface-alt) !important;
  border-right: 1px solid var(--divider) !important;
}

.search-box {
  padding: 10px !important;
}

.page-tabs {
  border-right: 0 !important;
  padding: 4px 8px 12px !important;
  gap: 2px;
}

.group-heading {
  font-size: 11px !important;
  font-weight: 600 !important;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-3) !important;
  margin-top: 10px;
  padding: 4px 10px 2px !important;
}

.group-heading:first-child {
  margin-top: 2px;
}

.page-tabs button {
  height: 31px !important;
  padding: 0 10px 0 12px !important;
  border-radius: 6px !important;
  font-size: 13px !important;
  color: var(--text-2) !important;
}

.page-tabs button:hover:not(.active) {
  background: var(--hover) !important;
  color: var(--text) !important;
}

.page-tabs button.active,
.page-tabs button.active:hover {
  background: linear-gradient(90deg, rgba(230, 196, 115, 0.24), rgba(230, 196, 115, 0.08)) !important;
  color: #fff4d6 !important;
  font-weight: 600 !important;
}

.page-tabs button.active::before {
  top: 6px !important;
  bottom: 6px !important;
  width: 3px !important;
  background: var(--accent) !important;
}

/* 顶部/商会 Tab 与商会规则选中按钮高对比度增强 */
.tabs button {
  color: var(--text-2) !important;
}

.tabs button:hover:not(.active) {
  color: var(--text) !important;
  background: var(--hover) !important;
}

.tabs button.active,
.trade-tabs button.active,
.tabs button.active:hover,
.trade-tabs button.active:hover {
  background: rgba(230, 196, 115, 0.22) !important;
  color: #fff4d6 !important;
  font-weight: 600 !important;
  box-shadow: inset 0 0 0 1px rgba(230, 196, 115, 0.48) !important;
}

.trade-rule-tabs button {
  color: var(--text) !important;
  border: 1px solid transparent !important;
  border-radius: 6px !important;
}

.trade-rule-tabs button.active,
.trade-rule-tabs button.active:hover {
  background: rgba(230, 196, 115, 0.18) !important;
  border-color: rgba(230, 196, 115, 0.48) !important;
  color: #fff4d6 !important;
}

.trade-rule-tabs button.active .trade-rule-name {
  color: #fff4d6 !important;
  font-weight: 600 !important;
}

.trade-rule-tabs button.active .trade-rule-summary {
  color: #e4dfd2 !important;
}

/* 分段切换按钮（统计时间范围、评分方案等）高对比度增强 */
.segmented button {
  background: #20242e !important;
  border-color: rgba(255, 255, 255, 0.14) !important;
  color: #cbc7bd !important;
  border-radius: 6px !important;
}

.segmented button:hover:not([aria-pressed="true"]) {
  background: #292e3b !important;
  color: #f4f2ec !important;
}

.segmented button[aria-pressed="true"],
.segmented button[aria-pressed="true"]:hover {
  background: rgba(230, 196, 115, 0.24) !important;
  border-color: #e8c675 !important;
  color: #fff4d6 !important;
  font-weight: 600 !important;
  box-shadow: inset 0 0 0 1px rgba(230, 196, 115, 0.22) !important;
}

.page-header {
  padding: 10px 20px !important;
  background: rgba(17, 18, 22, 0.5) !important;
}

.page-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-strong);
}

.body {
  padding: 16px 20px 24px !important;
}

.group {
  border-radius: 8px !important;
  border-color: var(--stroke) !important;
  background: var(--surface) !important;
  margin-top: 12px !important;
}

.group:first-child {
  margin-top: 0 !important;
}

.group > summary {
  min-height: 42px !important;
  padding: 8px 14px !important;
}

.section-content {
  padding: 2px 14px 12px !important;
}

.stat-tile {
  background: rgba(17, 18, 22, 0.72) !important;
  border-color: var(--stroke) !important;
  border-radius: 8px !important;
  padding: 10px 12px !important;
}

.footer {
  padding: 10px 20px !important;
  background: var(--surface-alt) !important;
  border-top: 1px solid var(--divider) !important;
}

.btn {
  border-radius: 6px !important;
  background: #222631 !important;
  border-color: rgba(255, 255, 255, 0.16) !important;
  color: #f2f0ea !important;
}

.btn:hover:not(:disabled):not(.primary) {
  background: #2b303e !important;
  border-color: rgba(230, 196, 115, 0.52) !important;
  color: #fff4d6 !important;
}

.btn.primary:not(:disabled) {
  background: linear-gradient(180deg, #edd085 0%, #dcaf55 100%) !important;
  border-color: #e8c675 !important;
  color: #161104 !important;
  font-weight: 600 !important;
}

.btn.primary:hover:not(:disabled) {
  background: linear-gradient(180deg, #f5da93 0%, #e5bc66 100%) !important;
  color: #120d02 !important;
}

.btn.primary:disabled {
  background: rgba(255, 255, 255, 0.09) !important;
  border-color: rgba(255, 255, 255, 0.12) !important;
  color: rgba(244, 242, 236, 0.5) !important;
  opacity: 1 !important;
}

.btn.subtle,
.text-button,
.icon-button {
  background: transparent !important;
  border-color: transparent !important;
  color: #f0d287 !important;
}

.control-input,
.control-select {
  border-radius: 6px !important;
  color: #f4f2ec !important;
  background: #20242f !important;
}

.control-select option {
  background: #1b1e27;
  color: #f4f2ec;
}

input[role="switch"]:checked {
  background: #e6c473 !important;
  border-color: #e6c473 !important;
}

input[role="switch"]:checked::before {
  background: #161104 !important;
}

/* 商会上架扩容与全量选品组合控件增强 */
.trade-layout {
  grid-template-columns: minmax(210px, 236px) minmax(0, 1fr) !important;
  align-items: start;
}

.trade-rule-tabs {
  max-height: 440px !important;
  overflow-y: auto !important;
  border-right: 0 !important;
  border: 1px solid var(--divider) !important;
}

.trade-sidebar-actions {
  display: flex !important;
  flex-wrap: wrap !important;
  gap: 6px !important;
  margin-top: 8px !important;
}

.trade-sidebar-actions .btn {
  flex: 1 1 auto;
  justify-content: center;
  font-size: 12px !important;
  padding: 0 10px !important;
}

.trade-cap-hint {
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-3);
  line-height: 1.4;
}

.trade-item-combo-field {
  display: grid !important;
  gap: 6px !important;
}

.trade-item-combo-control {
  display: flex !important;
  align-items: center !important;
  gap: 8px !important;
  max-width: none !important;
  width: 100% !important;
}

.trade-item-combo-control .control-input {
  flex: 1 1 auto !important;
  min-width: 0 !important;
  max-width: none !important;
}

.trade-pick-btn {
  flex: 0 0 auto !important;
  white-space: nowrap !important;
  padding: 0 10px !important;
  font-size: 12px !important;
}

.trade-rule .control-select[data-trade-field="item"] {
  max-width: none !important;
}

/* 优雅细滚动条 */
::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.14);
  border-radius: 999px;
}

::-webkit-scrollbar-thumb:hover {
  background: rgba(226, 189, 107, 0.45);
}

@media (max-width: 819px) {
  .main {
    display: flex !important;
    flex-direction: column !important;
  }
}
`;
