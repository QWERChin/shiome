import type { JsonObject, SourceRuntime } from '@shiome/shared';
import { BangumiSourceRuntime } from './bangumi/runtime.js';
import { BulletinSourceRuntime } from './bulletin/runtime.js';
import { CatalogSourceRuntime } from './catalog/runtime.js';
import { EhentaiSourceRuntime } from './ehentai/runtime.js';
import { ExhentaiSourceRuntime } from './exhentai/runtime.js';
import { FanzaSourceRuntime } from './fanza/runtime.js';
import { Fc2SourceRuntime } from './fc2/runtime.js';
import { GigaViewerSourceRuntime } from './gigaviewer/runtime.js';
import { JavBusSourceRuntime } from './javbus/runtime.js';
import { JavDbSourceRuntime } from './javdb/runtime.js';
import { JavMenuSourceRuntime } from './javmenu/runtime.js';
import { JmSourceRuntime } from './jm/runtime.js';
import { MangaDexSourceRuntime } from './mangadex/runtime.js';
import { MgstageSourceRuntime } from './mgstage/runtime.js';
import { CaribbeancomSourceRuntime } from './studios/caribbeancom.js';
import {
  OnePondoSourceRuntime,
  PacoPacoMamaSourceRuntime,
  TenMusumeSourceRuntime,
} from './studios/d2pass.js';
import { SuwayomiSourceRuntime } from './suwayomi/runtime.js';
import { TelegramSourceRuntime } from './telegram/runtime.js';
import {
  ArchiveSourceRuntime,
  TestDedicatedSourceRuntime,
  TestPoolSourceRuntime,
} from './test-archive/runtime.js';

export interface CreateSourceRuntimeOptions {
  enableTestSources?: boolean;
  worldPath?: string;
  scenarioDir?: string;
  config?: JsonObject;
}

export class UnknownSourceError extends Error {
  public readonly code = 'UNKNOWN_SOURCE';
  public readonly sourceId: string;

  public constructor(sourceId: string) {
    super(`未知的来源模块：${sourceId}`);
    this.name = 'UnknownSourceError';
    this.sourceId = sourceId;
  }
}

export const BUILTIN_RUNTIME_IDS = [
  'telegram',
  'mangadex',
  'gigaviewer',
  'bangumi',
  'suwayomi',
  'exhentai',
  'ehentai',
  'jm',
  'javdb',
  'javbus',
  'javmenu',
  'fanza',
  'fc2',
  'mgstage',
  '1pondo',
  '10musume',
  'pacopacomama',
  'caribbeancom',
  'catalog',
  'bulletin',
] as const;

const TEST_RUNTIME_IDS = [
  'archive',
  'test-a',
  'test-b',
  'test-c',
  'test-dedicated',
  'test-auth-ordinary',
] as const;

interface ResolvedHttpTestOptions {
  allowLoopbackForTests?: boolean;
  baseUrlOverride?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function resolveOptions(options: CreateSourceRuntimeOptions = {}): {
  enableTestSources: boolean;
  worldPath?: string;
  scenarioDir?: string;
} {
  const cfg = options.config;
  const enableTestSources = Boolean(
    options.enableTestSources ?? cfg?.enable_test_sources,
  );
  const worldPath =
    options.worldPath ?? readNonEmptyString(cfg?.world_path);
  const scenarioDir =
    options.scenarioDir ?? readNonEmptyString(cfg?.scenario_dir);

  return { enableTestSources, worldPath, scenarioDir };
}

function resolveHttpTestOptions(
  sourceId: string,
  cfg?: JsonObject,
): ResolvedHttpTestOptions {
  // Production default: strictly zero test overrides (HTTPS allowlists only).
  if (!cfg || cfg.allow_loopback_for_tests !== true) {
    return {};
  }

  const overrides = isPlainObject(cfg.base_url_overrides)
    ? cfg.base_url_overrides
    : undefined;
  const baseUrlOverride = overrides
    ? readNonEmptyString(overrides[sourceId])
    : undefined;
  const minIntervalMs =
    typeof cfg.min_interval_ms === 'number' &&
    Number.isFinite(cfg.min_interval_ms) &&
    cfg.min_interval_ms >= 0
      ? cfg.min_interval_ms
      : undefined;
  const timeoutMs =
    typeof cfg.timeout_ms === 'number' &&
    Number.isFinite(cfg.timeout_ms) &&
    cfg.timeout_ms > 0
      ? cfg.timeout_ms
      : undefined;

  return {
    allowLoopbackForTests: true,
    ...(baseUrlOverride !== undefined ? { baseUrlOverride } : {}),
    ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export function listRegisteredSourceIds(
  options: Pick<CreateSourceRuntimeOptions, 'enableTestSources' | 'config'> = {},
): string[] {
  const { enableTestSources } = resolveOptions(options);
  return enableTestSources
    ? [...BUILTIN_RUNTIME_IDS, ...TEST_RUNTIME_IDS]
    : [...BUILTIN_RUNTIME_IDS];
}

export function hasSourceRuntime(
  sourceId: string,
  options: Pick<CreateSourceRuntimeOptions, 'enableTestSources' | 'config'> = {},
): boolean {
  return listRegisteredSourceIds(options).includes(sourceId);
}

export function createSourceRuntime(
  sourceId: string,
  options: CreateSourceRuntimeOptions = {},
): SourceRuntime {
  const { enableTestSources, worldPath, scenarioDir } = resolveOptions(options);
  const cfg = options.config;

  switch (sourceId) {
    case 'telegram':
      return new TelegramSourceRuntime();
    case 'mangadex':
      return new MangaDexSourceRuntime(
        resolveHttpTestOptions('mangadex', cfg),
      );
    case 'gigaviewer':
      return new GigaViewerSourceRuntime(
        resolveHttpTestOptions('gigaviewer', cfg),
      );
    case 'bangumi':
      return new BangumiSourceRuntime(resolveHttpTestOptions('bangumi', cfg));
    case 'suwayomi': {
      const httpOpts = resolveHttpTestOptions('suwayomi', cfg);
      return new SuwayomiSourceRuntime({
        ...(httpOpts.baseUrlOverride !== undefined
          ? { baseUrlOverride: httpOpts.baseUrlOverride }
          : {}),
        ...(httpOpts.timeoutMs !== undefined
          ? { timeoutMs: httpOpts.timeoutMs }
          : {}),
      });
    }
    case 'exhentai':
      return new ExhentaiSourceRuntime(resolveHttpTestOptions('exhentai', cfg));
    case 'ehentai':
      return new EhentaiSourceRuntime(resolveHttpTestOptions('ehentai', cfg));
    case 'jm':
      return new JmSourceRuntime(resolveHttpTestOptions('jm', cfg));
    case 'javdb':
      return new JavDbSourceRuntime(resolveHttpTestOptions('javdb', cfg));
    case 'javbus':
      return new JavBusSourceRuntime(resolveHttpTestOptions('javbus', cfg));
    case 'javmenu':
      return new JavMenuSourceRuntime(resolveHttpTestOptions('javmenu', cfg));
    case 'fanza':
      return new FanzaSourceRuntime(resolveHttpTestOptions('fanza', cfg));
    case 'fc2':
      return new Fc2SourceRuntime(resolveHttpTestOptions('fc2', cfg));
    case 'mgstage': {
      const httpOpts = resolveHttpTestOptions('mgstage', cfg);
      const overrides =
        cfg?.allow_loopback_for_tests === true &&
        isPlainObject(cfg.base_url_overrides)
          ? cfg.base_url_overrides
          : undefined;
      const rankingBaseUrlOverride = overrides
        ? readNonEmptyString(overrides.mgstage_ranking)
        : undefined;
      const catalogBaseUrlOverride = overrides
        ? readNonEmptyString(overrides.mgstage_catalog)
        : undefined;
      return new MgstageSourceRuntime({
        ...httpOpts,
        ...(rankingBaseUrlOverride !== undefined
          ? { rankingBaseUrlOverride }
          : {}),
        ...(catalogBaseUrlOverride !== undefined
          ? { catalogBaseUrlOverride }
          : {}),
      });
    }
    case '1pondo':
      return new OnePondoSourceRuntime(resolveHttpTestOptions('1pondo', cfg));
    case '10musume':
      return new TenMusumeSourceRuntime(
        resolveHttpTestOptions('10musume', cfg),
      );
    case 'pacopacomama':
      return new PacoPacoMamaSourceRuntime(
        resolveHttpTestOptions('pacopacomama', cfg),
      );
    case 'caribbeancom':
      return new CaribbeancomSourceRuntime(
        resolveHttpTestOptions('caribbeancom', cfg),
      );
    case 'catalog':
      return new CatalogSourceRuntime({ worldPath, scenarioDir });
    case 'bulletin':
      return new BulletinSourceRuntime({ worldPath, scenarioDir });
    default:
      break;
  }

  if (enableTestSources) {
    switch (sourceId) {
      case 'archive':
        return new ArchiveSourceRuntime({ worldPath, scenarioDir });
      case 'test-a':
      case 'test-b':
      case 'test-c':
        return new TestPoolSourceRuntime(sourceId, { scenarioDir });
      case 'test-dedicated':
      case 'test-auth-ordinary':
        return new TestDedicatedSourceRuntime(sourceId, {
          worldPath,
          scenarioDir,
        });
      default:
        break;
    }
  }

  throw new UnknownSourceError(sourceId);
}
