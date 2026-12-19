#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { createShiomeApp, InstanceLockError } from './index.js';

interface CliConfig {
  stateDir: string;
  host: string;
  port: number;
  webDistDir?: string;
  worldPath?: string;
  poolMaxSlots: number;
  poolIdleTtlMs: number;
  pollIntervalMs: number;
  help: boolean;
}

function parsePositiveIntEnv(
  raw: string | undefined,
  fallback: number,
  name: string,
): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`环境变量 ${name} 必须是正整数，收到：${raw}`);
  }
  return value;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`端口必须是 0–65535 之间的整数，收到：${raw}`);
  }
  return value;
}

function defaultStateDir(): string {
  const xdgStateHome = process.env.XDG_STATE_HOME?.trim();
  const base =
    xdgStateHome && xdgStateHome.length > 0
      ? xdgStateHome
      : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'shiome');
}

function parseArgs(argv: readonly string[]): CliConfig {
  let stateDir = process.env.SHIOME_DATA_DIR?.trim() || defaultStateDir();
  let host = process.env.SHIOME_HOST?.trim() || '127.0.0.1';
  let port = parsePort(process.env.SHIOME_PORT, 3845);
  let webDistDir = process.env.SHIOME_WEB_DIST?.trim() || undefined;
  let worldPath = process.env.SHIOME_WORLD_PATH?.trim() || undefined;
  let help = false;

  const poolMaxSlots = parsePositiveIntEnv(
    process.env.SHIOME_POOL_MAX_SLOTS,
    4,
    'SHIOME_POOL_MAX_SLOTS',
  );
  const poolIdleTtlMs = parsePositiveIntEnv(
    process.env.SHIOME_POOL_IDLE_TTL_MS,
    600_000,
    'SHIOME_POOL_IDLE_TTL_MS',
  );
  const pollIntervalMs = parsePositiveIntEnv(
    process.env.SHIOME_POLL_INTERVAL_MS,
    5_000,
    'SHIOME_POLL_INTERVAL_MS',
  );

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--data-dir' && argv[i + 1]) {
      stateDir = argv[++i]!;
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[++i]!;
    } else if (arg === '--port' && argv[i + 1]) {
      port = parsePort(argv[++i], port);
    } else if (arg === '--web-dist' && argv[i + 1]) {
      webDistDir = argv[++i]!;
    } else if (arg === '--world-path' && argv[i + 1]) {
      worldPath = argv[++i]!;
    } else {
      throw new Error(`未知参数：${arg}（使用 --help 查看用法）`);
    }
  }

  return {
    stateDir: path.resolve(stateDir),
    host,
    port,
    webDistDir,
    worldPath,
    poolMaxSlots,
    poolIdleTtlMs,
    pollIntervalMs,
    help,
  };
}

function printHelp(): void {
  console.log(`Shiome · 潮目 个人资源订阅中心

用法:
  shiome [选项]

选项:
  --data-dir <路径>     状态与数据库目录 (默认: $SHIOME_DATA_DIR 或 $XDG_STATE_HOME/shiome)
  --host <地址>         监听地址 (默认: $SHIOME_HOST 或 127.0.0.1)
  --port <端口>         监听端口 (默认: $SHIOME_PORT 或 3845)
  --web-dist <路径>     前端静态文件目录 (默认: $SHIOME_WEB_DIST 或自动探测)
  --world-path <路径>   虚构演练状态文件路径 (默认: $SHIOME_WORLD_PATH)
  -h, --help            显示帮助信息

环境变量:
  SHIOME_DATA_DIR, SHIOME_HOST, SHIOME_PORT, SHIOME_WEB_DIST,
  SHIOME_POOL_MAX_SLOTS, SHIOME_POOL_IDLE_TTL_MS,
  SHIOME_POLL_INTERVAL_MS, SHIOME_WORLD_PATH`);
}

async function main(): Promise<void> {
  const config = parseArgs(process.argv.slice(2));
  if (config.help) {
    printHelp();
    return;
  }

  const shiome = await createShiomeApp({
    stateDir: config.stateDir,
    host: config.host,
    port: config.port,
    webDistDir: config.webDistDir,
    worldPath: config.worldPath,
    poolOptions: {
      ordinaryMaxSlots: config.poolMaxSlots,
      ordinaryIdleTtlMs: config.poolIdleTtlMs,
    },
    schedulerOptions: {
      pollIntervalMs: config.pollIntervalMs,
    },
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`\n[shiome] 收到 ${signal}，正在优雅停止服务与采集子进程...`);
    shiome
      .close()
      .then(() => {
        console.log('[shiome] 已安全停止。');
        process.exit(0);
      })
      .catch((err: unknown) => {
        console.error('[shiome] 停止过程发生错误：', err);
        process.exit(1);
      });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  const info = await shiome.start();
  console.log(`[shiome] 潮目已启动：${info.url}`);
  console.log(`[shiome] 状态目录 (SHIOME_DATA_DIR)：${shiome.stateDir}`);
  if (shiome.recoveredRefreshes > 0) {
    console.log(
      `[shiome] 启动恢复：已将 ${shiome.recoveredRefreshes} 条遗留未完成刷新标为中断。`,
    );
  }
}

main().catch((err: unknown) => {
  if (err instanceof InstanceLockError) {
    console.error(
      `[shiome] 启动失败：状态目录已被另一个 Shiome 实例占用（${err.message}）。同一状态目录不允许双启。`,
    );
    process.exit(1);
  }
  console.error(
    `[shiome] 启动失败：${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
