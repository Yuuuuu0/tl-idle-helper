# TL挂机助手 · 纯 CLI 多账号无头托管矩阵

面向网页游戏「天龙八部挂机版」（`gjtl.jayczee.top` / `tl.jayczee.top` / `tl2.jayczee.top:11212` / `tl3.jayczee.top:11212`）的**纯 CLI 多账号无头（Headless）托管系统**与 **Web 矩阵控制台**。

本项目无需启动 Chromium 或任何浏览器进程，直接以纯 Node.js 三通道 WebSocket 协议并发运行多个账号，并在独立的 `node:vm` 沙箱中动态加载上游 [YatsukiRenka/tl-idle-helper](https://github.com/YatsukiRenka/tl-idle-helper) 的核心挂机策略脚本 `tl-autopilot.user.js`——既不重复造轮子，又可随时在控制台一键热更新上游最新策略。

---

## 核心特性

- **纯无头低开销多开**：每个账号运行在独立 `node:vm` 上下文与独立持久化目录，无需浏览器即可在普通 Linux VPS 上 7×24 小时并发托管十余个大号/小号，零界面渲染常驻开销。
- **动态脚本与一键无感热更新**：仓库本身不耦合上游脚本副本，运行期脚本保存在 `cli/data/tl-autopilot.user.js`：
  - 全新环境首次启动自动通过默认加速通道（`v4.gh-proxy.org` → `jsDelivr CDN` → `GitHub Raw`）下载并校验落盘；
  - 控制台顶栏提供 **「更新脚本」** 入口，支持自定义加速/镜像源、在线版本对比、写前双份语法编译校验、旧版自动备份（`.bak`）与一键回滚；
  - 更新完成后自动对全部在线账号执行无感热重载，**不断开游戏连接、不中断当前挂机托管**。
- **过夜断线自动重连与自动恢复托管**：
  - 内置建连后登录握手超时强杀、WS 协议层 Ping/Pong 心跳探测半开僵尸连接、服务端临时维护/限流拒登退避重试与随机抖动退避；
  - 持久化每个账号的托管意愿（`断线/重启自动托管`），服务重启、网络闪断或超时自暂停后自动重连并恢复挂机；同时严格尊重用户手动暂停与「阵亡次数达到策略限制」等安全策略暂停，避免误恢复；
  - 启动自动连接内置错峰调度，避免多账号同毫秒冲击登录。
- **大号 OAuth + 小号账密全支持**：
  - 小号支持账密直连；
  - 主账号支持粘贴浏览器 `game_session` JSON（控制台内置一键复制 F12 提取命令，自动解析 `username` 与 `sessionToken`）。
- **4001 防互顶让位机制**：在浏览器手动登录正在挂机的账号时，CLI 收到 `4001` 会立即让位暂停绝不反顶；默认 `15 分钟`后自动尝试接回（可按账号自定义分钟数或设为仅手动），也可随时点击主动让位或立即接管。
- **矩阵级效率工具**：
  - 顶栏全局聚合在线/托管数及每小时总经验、总净金、棉布/秘银碎片产能；
  - 侧栏支持一键全矩阵或按筛选子集批量启停托管、连接、让位、断开；
  - 支持将源账号策略按分组（如挂机日常、商会交易、出售补药、宝石工艺等）或全量一键克隆至多个小号，轻松组建小号供养大号产销闭环；
  - 支持按回收模板为不同账号每日定时前往洛阳顾惜物自动回收宝石、材料与星级装备（大号小号可分别配置保留规则）；
  - 支持全矩阵配置备份导出（可选脱敏或含登录凭证）与单账号纯策略配置导入导出（不含历史统计与日志，与原版油猴配置互通）；
  - 管理端 WebSocket 启用 `perMessageDeflate` 压缩、同区服共享静态表缓存与动态字段差量推送，跨公网 SSH 隧道切号响应流畅。

---

## 目录结构

```text
.
├── cli/
│   ├── src/                    # 纯 CLI 无头多账号后端（Node.js ESM，仅依赖 ws）
│   │   ├── index.mjs           # CLI 入口、冷启动脚本自动下载与优雅退出刷盘
│   │   ├── game-client.mjs     # 三通道（主通道 + battle + messages）WS 客户端与心跳/重连
│   │   ├── account-session.mjs # 单账号隔离 VM 会话、4001 让位状态机、看门狗自愈与热重载
│   │   ├── account-manager.mjs # 多账号管理、错峰连接、批量操作、策略克隆与矩阵备份
│   │   ├── runtime-loader.mjs  # 挂机脚本元数据解析、语法校验、无头 VM 与浏览器内核切片
│   │   ├── script-updater.mjs  # 上游脚本在线检查、加速链回退、自动备份与回滚
│   │   ├── character-store.mjs # 角色属性、装备、背包与战斗快照状态仓库
│   │   ├── item-recycle.mjs    # 洛阳顾惜物物品回收协议编排与模板回收数量计算
│   │   ├── recycle-service.mjs # 回收模板持久化、每日定时调度与执行记录
│   │   ├── server.mjs          # 本地 HTTP REST + /api/ws 实时推送 + 静态控制台托管
│   │   ├── storage.mjs         # 单账号隔离 FileLocalStorage 与日志库
│   │   └── serializer.mjs      # 支持嵌套 Map/Set 的 Tagged JSON 序列化
│   ├── test/                   # 后端端到端协议、保活自愈、API 与脚本热更新测试
│   ├── web/                    # Vue 3 + Ant Design Vue 多账号矩阵控制台源码与单测
│   └── data/                   # 运行期数据目录（已 gitignore：accounts.json、各号配置日志与 tl-autopilot.user.js）
└── LICENSE
```

---

## 快速开始

### 环境要求

- **Node.js** `>= 22.0.0`

### 1. 安装依赖并构建控制台

```bash
cd cli
npm install
npm --prefix web install
npm run build:web
```

### 2. 启动托管服务

```bash
cd cli
npm start
```

首次启动若 `cli/data/tl-autopilot.user.js` 不存在，服务会自动通过默认加速通道下载最新上游脚本并完成校验，随后在 `http://127.0.0.1:3210` 启动控制台。

支持以下命令行参数与环境变量：

| 参数 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--host <地址>` | `HOST` | `127.0.0.1` | 监听地址（默认仅本机回环，不对外暴露公网端口） |
| `--port <端口>` | `PORT` | `3210` | 监听端口 |
| `--data-dir <目录>` | - | `./data` | 账号配置、日志与运行期挂机脚本存放目录 |
| `--script-url <链接>` | `SCRIPT_URL` | `v4.gh-proxy.org` 加速链 | 首次启动自动下载挂机脚本的上游链接 |
| `--no-auto-connect` | - | `false` | 启动时不自动连接已勾选自动连接的账号 |

---

## Linux 云服务器（VPS）长期部署

建议使用 `systemd` 守护常驻运行（示例假设代码位于 `/opt/tl-idle-helper`）：

```ini
# /etc/systemd/system/tl-idle-helper.service
[Unit]
Description=TL Idle Helper Headless CLI Multi-Account Service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/tl-idle-helper/cli
ExecStart=/usr/bin/node /opt/tl-idle-helper/cli/src/index.mjs --host 127.0.0.1 --port 3210
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

启用并启动服务：

```bash
systemctl daemon-reload
systemctl enable --now tl-idle-helper.service
systemctl status tl-idle-helper.service
```

需要管理账号、调整策略或更新脚本时，在本机建立 SSH 本地端口转发：

```bash
ssh -N -L 3210:127.0.0.1:3210 root@你的服务器IP
```

然后在本机浏览器打开 `http://127.0.0.1:3210` 即可进入多账号矩阵控制台。关闭浏览器页面或断开 SSH 隧道不影响服务器后台持续挂机。

更多账号接入、大小号商会供养配置、4001 让位与脚本更新说明，请查阅 [cli/README.md](cli/README.md)。

---

## 运行测试

```bash
# 后端协议、看门狗自愈、API 与脚本热更新测试
npm --prefix cli test

# 前端核心代理与同步单测
npm --prefix cli/web test
```

> 首次在全新克隆目录运行后端测试时，测试前置钩子会自动检查并将最新挂机脚本缓存至 `cli/data/tl-autopilot.user.js`。

---

## 致谢与许可

本项目无头托管运行时加载的核心游戏挂机策略、实战评分与配置面板代码来自上游开源项目：

- **[YatsukiRenka/tl-idle-helper](https://github.com/YatsukiRenka/tl-idle-helper)**：核心挂机策略脚本 `tl-autopilot.user.js` 及持续维护；
- **[doai](https://greasyfork.org/users/1663189-doai)** 与 **[JimChan](https://greasyfork.org/users/1194127-jimchan)**：上游原版托管助手架构与评分基础工作。

本仓库以 [MIT 许可](LICENSE) 发布。
