import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { SourceDescriptor } from '@shiome/shared';
import { BUILTIN_SOURCES } from '@shiome/sources';
import { createFastifyServer } from './api/server.js';
import {
  ShiomeDatabase,
  ShiomeRepository,
  type ShiomeRepositoryOptions,
} from './db/index.js';
import { InstanceLock } from './lock.js';
import {
  SourceProcessPool,
  type SourceProcessPoolOptions,
} from './pool/index.js';
import { RefreshScheduler } from './scheduler/index.js';

export const SHIOME_VERSION = '0.1.0';

export interface ShiomeAppOptions {
  stateDir: string;
  host?: string;
  port?: number;
  webDistDir?: string;
  extraDescriptors?: readonly SourceDescriptor[];
  enableTestSources?: boolean;
  worldPath?: string;
  repositoryOptions?: ShiomeRepositoryOptions;
  poolOptions?: Partial<
    Omit<SourceProcessPoolOptions, 'stateDir' | 'getDescriptors' | 'repo'>
  >;
  schedulerOptions?: {
    pollIntervalMs?: number;
  };
  autoStartScheduler?: boolean;
  logger?: boolean;
}

export interface ShiomeStartInfo {
  host: string;
  port: number;
  url: string;
}

export interface ShiomeApp {
  readonly app: FastifyInstance;
  readonly db: ShiomeDatabase;
  readonly repo: ShiomeRepository;
  readonly pool: SourceProcessPool;
  readonly scheduler: RefreshScheduler;
  readonly lock: InstanceLock;
  readonly stateDir: string;
  readonly recoveredRefreshes: number;
  start(): Promise<ShiomeStartInfo>;
  close(): Promise<void>;
}

function resolveConfiguredSuwayomiWebHost(): string | null {
  const raw = process.env.SHIOME_SUWAYOMI_WEB_URL?.trim();
  if (!raw) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.port !== ''
    ) {
      return null;
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function mergeDescriptors(
  extraDescriptors?: readonly SourceDescriptor[],
): readonly SourceDescriptor[] {
  const suwayomiWebHost = resolveConfiguredSuwayomiWebHost();
  const baseDescriptors = suwayomiWebHost
    ? BUILTIN_SOURCES.map((desc) =>
        desc.id === 'suwayomi'
          ? {
              ...desc,
              allowed_hosts: Array.from(
                new Set([...(desc.allowed_hosts ?? []), suwayomiWebHost]),
              ),
            }
          : desc,
      )
    : BUILTIN_SOURCES;

  if (!extraDescriptors || extraDescriptors.length === 0) {
    return baseDescriptors;
  }
  const byId = new Map<string, SourceDescriptor>();
  for (const desc of baseDescriptors) {
    byId.set(desc.id, desc);
  }
  for (const desc of extraDescriptors) {
    byId.set(desc.id, desc);
  }
  return Array.from(byId.values());
}

export async function createShiomeApp(
  options: ShiomeAppOptions,
): Promise<ShiomeApp> {
  const stateDir = path.resolve(options.stateDir);
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3845;
  const startedAt = Date.now();

  // 1. Single-instance lock FIRST (throws InstanceLockError on double start)
  const lock = InstanceLock.acquire(stateDir);

  let db: ShiomeDatabase | null = null;
  let pool: SourceProcessPool | null = null;
  let scheduler: RefreshScheduler | null = null;
  let app: FastifyInstance | null = null;

  try {
    // 2. Open SQLite WAL DB and recover any interrupted refreshes before scheduling
    db = new ShiomeDatabase(stateDir);
    const recoveredRefreshes = db.recoverInterruptedRefreshes(Date.now());

    const descriptors = mergeDescriptors(options.extraDescriptors);
    const getDescriptors = (): readonly SourceDescriptor[] => descriptors;

    // 3. Initialize repository, process pool, and scheduler (NEVER spawns workers on empty DB)
    const repo = new ShiomeRepository(
      db,
      getDescriptors,
      options.repositoryOptions,
    );
    pool = new SourceProcessPool({
      stateDir,
      getDescriptors,
      repo,
      worldPath: options.worldPath,
      enableTestSources: options.enableTestSources,
      ...options.poolOptions,
    });
    scheduler = new RefreshScheduler(repo, pool, {
      pollIntervalMs: options.schedulerOptions?.pollIntervalMs,
      autoStart: false,
    });

    // 4. Register Fastify API & static web routes
    app = await createFastifyServer({
      deps: {
        repo,
        pool,
        scheduler,
        stateDir,
        worldPath: options.worldPath,
        version: SHIOME_VERSION,
        startedAt,
        getDescriptors,
      },
      webDistDir: options.webDistDir,
      logger: options.logger,
    });

    if (options.autoStartScheduler ?? true) {
      scheduler.start();
    }

    let closePromise: Promise<void> | null = null;
    let startedInfo: ShiomeStartInfo | null = null;

    const finalDb = db;
    const finalPool = pool;
    const finalScheduler = scheduler;
    const finalApp = app;

    return {
      app: finalApp,
      db: finalDb,
      repo,
      pool: finalPool,
      scheduler: finalScheduler,
      lock,
      stateDir,
      recoveredRefreshes,

      async start(): Promise<ShiomeStartInfo> {
        if (startedInfo) {
          return startedInfo;
        }
        await finalApp.listen({ host, port });
        const address = finalApp.server.address();
        const boundPort =
          address && typeof address === 'object' ? address.port : port;
        const boundHost =
          address && typeof address === 'object' ? address.address : host;
        startedInfo = {
          host: boundHost,
          port: boundPort,
          url: `http://${boundHost}:${boundPort}`,
        };
        return startedInfo;
      },

      close(): Promise<void> {
        if (!closePromise) {
          closePromise = (async () => {
            try {
              finalScheduler.stop();
              await finalPool.shutdown();
            } finally {
              try {
                await finalApp.close();
              } finally {
                try {
                  finalDb.close();
                } finally {
                  lock.release();
                }
              }
            }
          })();
        }
        return closePromise;
      },
    };
  } catch (err) {
    try {
      scheduler?.stop();
    } catch {
      // ignore cleanup error
    }
    try {
      if (pool) {
        await pool.shutdown();
      }
    } catch {
      // ignore cleanup error
    }
    try {
      if (app) {
        await app.close();
      }
    } catch {
      // ignore cleanup error
    }
    try {
      db?.close();
    } catch {
      // ignore cleanup error
    }
    lock.release();
    throw err;
  }
}

export { InstanceLock, InstanceLockError } from './lock.js';
export {
  DEFAULT_MAX_TELEGRAM_RAW_MESSAGES_PER_QUERY,
  ShiomeDatabase,
  ShiomeRepository,
  DomainValidationError,
  DomainNotFoundError,
  DomainConflictError,
  type ShiomeRepositoryOptions,
} from './db/index.js';
export {
  SourceProcessPool,
  type SourceProcessPoolOptions,
} from './pool/index.js';
export { RefreshScheduler } from './scheduler/index.js';
export {
  createFastifyServer,
  type CreateFastifyServerOptions,
} from './api/server.js';
export { registerApiRoutes, type ApiRouteDeps } from './api/routes.js';
export {
  AUTH_PRIVATE_NETWORK_ONLY_CODE,
  AUTH_PRIVATE_NETWORK_ONLY_MESSAGE,
  AuthPrivateNetworkOnlyError,
  assertPrivateNetworkAuthAllowed,
  evaluateRequestSecurity,
  getSocketRemoteAddress,
  isAuthRouteUrl,
  isLoopbackRemoteAddress,
  isPrivateNetworkAuthAllowed,
  redactSensitiveText,
  redactSensitiveValue,
} from './api/security.js';
