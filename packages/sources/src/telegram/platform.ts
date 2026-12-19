import os from 'node:os';
import type { ICorePlatform } from '@mtcute/core';
import { redactSecretString } from '../shared/credentials.js';

export interface ShiomeNodePlatformOptions {
  logLevel?: number;
  onLog?: (level: number, tag: string, message: string) => void;
}

/**
 * Worker-safe mtcute platform implementation for Shiome:
 * - Does NOT attach process SIGINT/SIGTERM/beforeExit hooks (worker-entry owns shutdown).
 * - Redacts potential secrets before forwarding any log line.
 */
export class ShiomeNodePlatform implements ICorePlatform {
  readonly #logLevel: number;
  readonly #onLog?: (level: number, tag: string, message: string) => void;

  public constructor(options: ShiomeNodePlatformOptions = {}) {
    const envLevel = Number.parseInt(
      process.env.SHIOME_TELEGRAM_LOG_LEVEL ?? '',
      10,
    );
    this.#logLevel =
      options.logLevel ?? (Number.isFinite(envLevel) ? envLevel : 1);
    this.#onLog = options.onLog;
  }

  public getDeviceModel(): string {
    return `Shiome Node.js/${process.version} (${os.type()} ${os.arch()})`;
  }

  public getDefaultLogLevel(): number {
    return this.#logLevel;
  }

  public beforeExit(_fn: () => void): () => void {
    // Lifecycle is managed explicitly by TelegramSourceRuntime.shutdown().
    return () => {};
  }

  public log(
    _color: number,
    level: number,
    tag: string,
    fmt: string,
    args: unknown[],
  ): void {
    if (!this.#onLog) {
      return;
    }
    const rendered = [fmt, ...args.map((a) => String(a))].join(' ');
    this.#onLog(level, tag, redactSecretString(rendered));
  }
}
