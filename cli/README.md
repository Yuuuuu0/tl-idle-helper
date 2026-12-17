# TL挂机助手 · 纯 CLI 多账号托管服务指南

基于上游 [YatsukiRenka/tl-idle-helper](https://github.com/YatsukiRenka/tl-idle-helper) 的 `tl-autopilot.user.js` 策略与评分内核构建的无头（Headless）纯 CLI 多账号矩阵挂机后端与 Web 管理控制台。无需启动 Chromium 浏览器即可在本地或 Linux 云服务器低开销并发托管多个账号，完整保留商会自动交易（大小号定向供养）、日常副本、选图挂机、实战评分换装、宝石工艺、珍兽繁殖等全部能力。

---

## 环境要求

- **Node.js** `>= 22.0.0`

## 快速开始

### 1. 安装依赖与构建管理控制台

```bash
cd cli
npm install
npm --prefix web install
npm run build:web
```

> 若已在本地构建过 `cli/web/dist/` 并同步至服务器，在 VPS 上只需在 `cli/` 下执行 `npm install --omit=dev`（仅安装单个轻量依赖 `ws`）即可直接运行。

### 2. 启动纯 CLI 托管服务

```bash
cd cli
npm start
# 或自定义监听地址、端口、数据目录与首次脚本拉取源：
# node src/index.mjs --host 127.0.0.1 --port 3210 --data-dir ./data --script-url https://v4.gh-proxy.org/https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js
```

- 服务默认仅监听本机回环地址 `127.0.0.1:3210`，不在公网暴露任何端口。
- 首次启动时若 `cli/data/tl-autopilot.user.js` 不存在，服务会自动通过默认加速通道下载并校验落盘；若检测到旧版仓库根目录遗留的脚本，也会自动平滑迁移至 `cli/data/`。

### 3. Linux 云服务器（VPS）长期运行与 SSH 隧道管理

推荐使用 `systemd` 托管（或使用 `pm2`）：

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

```bash
# 启用并启动 systemd 服务
systemctl daemon-reload
systemctl enable --now tl-idle-helper.service

# 或使用 pm2 守护
pm2 start src/index.mjs --name tl-idle-cli --cwd /opt/tl-idle-helper/cli
```

需要修改策略配置、查看收益曲线或更新脚本时，在个人电脑终端开启 SSH 本地端口转发：

```bash
ssh -N -L 3210:127.0.0.1:3210 user@your-vps-ip
```

随后在本机浏览器打开 `http://127.0.0.1:3210` 即可进入**多账号矩阵控制台**（关闭网页不影响 VPS 后台持续挂机，无人访问控制台时零额外渲染开销）。

---

## 核心使用指南

### 1. 添加主账号（OAuth）与子账号（账密）

- **子账号（供养小号）**：点击右上角「新增账号」，选择「子账号（账密直连）」，填入区服（如 `https://tl2.jayczee.top:11212`）及账号密码即可连接。
- **主账号（LinuxDo OAuth 大号）**：
  1. 先在本机浏览器打开游戏网页完成 OAuth 登录并进入角色；
  2. 打开浏览器开发者工具（F12 -> Console），粘贴弹窗提供的提取命令并回车：
     ```js
     copy(sessionStorage.getItem('game_session'))
     ```
  3. 在「新增账号」中选择「主账号（OAuth Session）」，将剪贴板内容粘贴到 JSON 输入框，系统会自动识别回填 `username` 与 `sessionToken`；保存连接后即可接管（注意：切勿在浏览器点击“退出登录”，直接关闭标签页即可保持 `sessionToken` 有效）。

### 2. 过夜断线自动重连与自动恢复托管

- **底层防掉线保活**：每个账号内置登录握手超时监控（`20s`）、WS 协议层 Ping/Pong 心跳探测半开僵尸连接（`25s/10s`）、服务端维护/限流临时拒登自动退避重试，以及带随机抖动的指数退避重连（`3s ~ 30s`）。
- **自动恢复托管**：点击「启动托管」或「全部启动」后，系统会持久化该账号的托管意愿（在编辑账号弹窗中也可手动切换 **「断线/重启自动托管」**）。之后无论是夜间网络闪断、游戏服重启、CLI 服务重启，还是 4001 顶号倒计时到期接回，上线后均会自动重新开始挂机。
- **超时自暂停看门狗自愈**：若运行中因网络波动触发「服务器 10 分钟内 3 次没有回应」等超时暂停，看门狗会自动重连并恢复托管；但对于用户手动暂停或「阵亡次数达到策略限制」等安全暂停，系统会严格尊重、绝不误恢复。

### 3. 挂机脚本手动检查更新与无感热重载

- 点击顶栏右上角 **「更新脚本」** 按钮打开脚本管理弹窗，可查看当前版本号、文件大小、内容指纹与历史备份版本。
- 默认拉取源为 GitHub 加速链接 `https://v4.gh-proxy.org/https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js`，同时内置 **`v4.gh-proxy.org` → `jsDelivr CDN` → `GitHub Raw`** 三级自动回退；也支持粘贴任意自定义 GitHub 页面链接、Raw 链接或代理镜像链接。
- 更新前会对下载内容执行 `@version` 元数据校验、脚本边界识别与无头/浏览器双份 `vm.Script` 语法编译校验，校验通过后自动备份旧版至 `cli/data/tl-autopilot.user.js.bak` 并原子写入。
- 更新或回滚完成后自动对全部运行中账号执行无感热重载，**保持游戏 WebSocket 在线与托管不中断**；如需加载新版右侧配置面板 UI，点击弹窗内的「刷新页面载入新版配置面板」即可。

### 4. 小号供养大号（批量控制、策略克隆与导入导出）

- **全矩阵批量控制**：左侧编队栏内置批量启停托管、批量连接/恢复、批量让位与断开操作（连接自动错峰）。
- **策略批量克隆**：先配好 1 个小号的挂机地图、自动存仓与「商会交易 -> 上架」规则并保存，点击顶栏 **「策略克隆」** 选择该小号作为源账号，勾选其余小号和目标分组（或全量同步），即可一键完成全矩阵策略同步；大号开启「商会交易 -> 采购 -> 只买指定卖给我的商品」即形成自动供养闭环。
- **精简导入导出**：
  - 顶栏 **「矩阵导入/导出」** 支持导出全矩阵编队与各号策略配置（不含历史统计与日志，默认安全脱敏，也可勾选含凭证用于迁服一键建号恢复）；
  - 单账号顶栏支持导出/导入纯策略配置 JSON，与原版油猴脚本配置 100% 互通。

### 5. 本机浏览器手动上号游玩（4001 防互顶让位）

- **自动识别顶号让位**：当你在浏览器直接登录某个正在 CLI 挂机的账号时，CLI 收到 `4001` 通知后会立即进入「顶号让位中」状态并停止重连，绝不会反顶浏览器会话。
- **自动接回**：新增账号默认设置 **15 分钟**自动接回（可在编辑账号弹窗修改为任意分钟数，或填 `0` 设为仅手动恢复），也可随时点击「让位给浏览器」或「立即恢复接管」。
- 若主账号在浏览器重新执行了一次 OAuth 登录导致 `sessionToken` 轮换，恢复前点击「编辑/更新凭证」粘贴最新 `game_session` 即可。

### 6. 物品回收模板（洛阳顾惜物）

- 顶栏 **「物品回收」** 可新建多个回收模板，每个模板选择生效账号（一个账号只能属于一个模板）、每日执行时间点（北京时间，默认 23:30）、要回收的宝石/材料及其「背包保留数量 / 每日上限（默认收满 1000）/ 绑定范围」，以及可选的星级装备回收星级范围。
- 到点后按模板对生效账号逐个执行：暂停托管 → 停战 → 前往洛阳 → 按今日剩余额度计算 → 预览并剔除到账为 0 的物品 → 提交 → 返回原地图并恢复托管；离线、接管/让位或位于副本中的账号会被跳过并记录原因。
- 支持「预览收益」（只预览不提交）与「立即执行」，执行记录可在弹窗「执行记录」页查看。

---

## 数据持久化与安全

- 所有账号配置、单账号策略、日志及运行期挂机脚本均存放在 `cli/data/`（已加入 `.gitignore`，不污染 Git 工作区）：
  - `cli/data/accounts.json`：账号元数据与凭证，写入时强制设置 `0600` 仅属主可读写；
  - `cli/data/accounts/<accountId>/`：各账号完全隔离的 `local-storage.json` 与 `logs.json`；
  - `cli/data/tl-autopilot.user.js` 与 `tl-autopilot.user.js.bak`：运行期挂机脚本与最近一次更新前备份。
  - `cli/data/recycle.json`：物品回收模板、已确认可回收物品与执行记录。

---

## 运行测试

```bash
cd cli
npm test
npm --prefix web test
```
