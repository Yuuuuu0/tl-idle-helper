/**
 * Shadow DOM 样式注入：将原版 TLPanel 的悬浮弹窗无缝融合为全尺寸暗黑鎏金内嵌工作台。
 * 注意：绝不在 .shell 上设置 transform 或 filter，以免破坏内部 position: fixed 的 tooltip 坐标。
 */
export const TL_PANEL_EMBED_CSS = `
:host,
:host([data-theme="dark"]),
:host([data-theme="light"]) {
  --bg: #141519;
  --surface: #1b1d23;
  --surface-alt: #111216;
  --control: #22252e;
  --stroke: rgba(255, 255, 255, 0.085);
  --stroke-strong: rgba(255, 255, 255, 0.22);
  --divider: rgba(255, 255, 255, 0.06);
  --text: #f0eee9;
  --text-strong: #ffffff;
  --text-2: #a5a198;
  --text-3: #736f67;
  --accent: #e2bd6b;
  --accent-hover: #f0cf84;
  --on-accent: #1d1604;
  --accent-text: #edd08c;
  --accent-soft: rgba(226, 189, 107, 0.14);
  --ok: #6ccb5f;
  --warn: #ffb454;
  --err: #ff8c98;
  --hover: rgba(255, 255, 255, 0.055);
  --pressed: rgba(255, 255, 255, 0.03);
  --shadow: 0 18px 48px rgba(0, 0, 0, 0.52);
  color-scheme: dark;
  display: block !important;
  width: 100% !important;
  height: 100% !important;
  font-family: "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif !important;
}

/* 隐藏悬浮胶囊、关闭按钮和浅色主题切换按钮 */
.hud,
.head [data-action="close"],
.head [data-action="theme"] {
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
}

.page-tabs button:hover {
  background: var(--hover) !important;
  color: var(--text) !important;
}

.page-tabs button.active {
  background: linear-gradient(90deg, rgba(226, 189, 107, 0.14), rgba(226, 189, 107, 0.04)) !important;
  color: var(--accent-text) !important;
}

.page-tabs button.active::before {
  top: 6px !important;
  bottom: 6px !important;
  width: 2.5px !important;
  background: var(--accent) !important;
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
}

.control-input,
.control-select {
  border-radius: 6px !important;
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
