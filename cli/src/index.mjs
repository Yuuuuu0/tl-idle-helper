import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountManager } from './account-manager.mjs';
import { DEFAULT_ASSET_CACHE_MAX_BYTES } from './asset-cache.mjs';
import { ScriptUpdater } from './script-updater.mjs';
import { ControlServer } from './server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_ROOT_DIR = path.resolve(__dirname, '..');

const DEFAULT_ASSET_CACHE_MAX_MB = Math.round(DEFAULT_ASSET_CACHE_MAX_BYTES / (1024 * 1024));

/**
 * 解析 CLI 启动命令行参数（支持 --host / --port / --data-dir / --asset-cache-mb / --no-auto-connect / --help）。
 *
 * @param {Array<string>} [argv=process.argv.slice(2)] 命令行参数数组
 * @returns {{ host: string, port: number, dataDir: string, scriptUrl: string, assetCacheMb: number, autoConnect: boolean, help: boolean }} 解析结果
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const envCacheMb = Number(process.env.ASSET_CACHE_MAX_MB);
  const options = {
    host: process.env.HOST || '127.0.0.1',
    port: Number(process.env.PORT) || 3210,
    dataDir: path.resolve(CLI_ROOT_DIR, 'data'),
    scriptUrl: process.env.SCRIPT_URL || '',
    assetCacheMb:
      Number.isFinite(envCacheMb) && envCacheMb >= 0 ? envCacheMb : DEFAULT_ASSET_CACHE_MAX_MB,
    autoConnect: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--host' && argv[i + 1]) {
      options.host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      options.host = arg.slice('--host='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        options.port = parsed;
      }
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        options.port = parsed;
      }
    } else if (arg === '--data-dir' && argv[i + 1]) {
      options.dataDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--data-dir=')) {
      options.dataDir = path.resolve(arg.slice('--data-dir='.length));
    } else if (arg === '--script-url' && argv[i + 1]) {
      options.scriptUrl = argv[++i];
    } else if (arg.startsWith('--script-url=')) {
      options.scriptUrl = arg.slice('--script-url='.length);
    } else if (arg === '--asset-cache-mb' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 0) {
        options.assetCacheMb = parsed;
      }
    } else if (arg.startsWith('--asset-cache-mb=')) {
      const parsed = Number(arg.slice('--asset-cache-mb='.length));
      if (Number.isFinite(parsed) && parsed >= 0) {
        options.assetCacheMb = parsed;
      }
    } else if (arg === '--no-auto-connect') {
      options.autoConnect = false;
    }
  }

  return options;
}

/**
 * 打印命令行帮助说明。
 */
function printHelp() {
  console.log(`TL挂机助手 CLI 多账号无头托管服务

用法:
  node src/index.mjs [选项]

选项:
  --host <地址>       监听主机地址（默认: 127.0.0.1，支持环境变量 HOST）
  --port <端口>       监听端口（默认: 3210，支持环境变量 PORT）
  --data-dir <目录>        数据与日志持久化目录（默认: ./data）
  --asset-cache-mb <MB>    静态资源磁盘缓存上限 MB（默认: 1024，即 1GB；支持环境变量 ASSET_CACHE_MAX_MB）
  --script-url <链接>      首次启动自动下载挂机脚本的上游链接（默认使用 GitHub 加速通道）
  --no-auto-connect   启动时不自动连接 autoConnect=true 的账号
  -h, --help          显示帮助信息
`);
}

/**
 * CLI 服务主启动入口：初始化账号管理器、本地管理服务与优雅退出钩子。
 *
 * @returns {Promise<void>}
 */
export async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const scriptPath = path.join(options.dataDir, 'tl-autopilot.user.js');
  const bootstrapUpdater = new ScriptUpdater({ scriptPath });
  const scriptReady = await bootstrapUpdater.ensureScriptReady({
    sourceUrl: options.scriptUrl || undefined,
  });
  if (scriptReady.action === 'downloaded') {
    console.log(
      `[TL-CLI] 首次启动已自动下载挂机脚本 v${scriptReady.version}（来源：${scriptReady.resolvedUrl}）`,
    );
  } else if (scriptReady.action === 'migrated') {
    console.log(
      `[TL-CLI] 已将本地挂机脚本 v${scriptReady.version} 平滑迁移至 ${scriptReady.scriptPath}`,
    );
  }

  const accountManager = new AccountManager({ dataDir: options.dataDir, scriptPath });
  accountManager.recycle.start();
  const server = new ControlServer({
    accountManager,
    scriptPath,
    assetCacheMaxBytes: Math.floor(options.assetCacheMb * 1024 * 1024),
  });
  const listening = await server.listen({ host: options.host, port: options.port });

  const totalAccounts = accountManager.sessions.size;
  const connectedCount = options.autoConnect ? accountManager.startAutoConnect() : 0;

  console.log('============================================================');
  console.log('  TL挂机助手 · 纯 CLI 多账号无头托管服务 已启动');
  console.log('------------------------------------------------------------');
  console.log(`  本地控制台地址 : ${listening.url}`);
  console.log(`  数据持久化目录 : ${options.dataDir}`);
  console.log(`  挂机核心脚本   : v${scriptReady.version} (${scriptPath})`);
  console.log(`  已加载账号数量 : ${totalAccounts}（自动连接 ${connectedCount} 个）`);
  console.log('------------------------------------------------------------');
  console.log('  若部署在远程服务器，请在本机建立 SSH 隧道后访问：');
  console.log(`  ssh -L ${listening.port}:127.0.0.1:${listening.port} <user>@<server>`);
  console.log('  按 Ctrl+C 可安全刷盘并优雅退出。');
  console.log('============================================================');

  let shuttingDown = false;
  const gracefulShutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[TL-CLI] 收到 ${signal}，正在断开游戏连接并同步刷盘...`);
    try {
      await server.close();
    } catch (err) {
      console.error('[TL-CLI] 关闭管理服务异常:', err);
    }
    try {
      accountManager.shutdown();
    } catch (err) {
      console.error('[TL-CLI] 账号会话刷盘异常:', err);
    }
    console.log('[TL-CLI] 所有账号配置与日志已安全保存，退出完成。');
    process.exit(0);
  };

  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error('[TL-CLI] 启动失败:', err);
    process.exit(1);
  });
}
