import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const activeInProcessLocks = new Map<string, InstanceLock>();

export class InstanceLockError extends Error {
  readonly code = 'INSTANCE_LOCKED' as const;
  readonly statusCode = 409 as const;
  readonly lockPath: string;
  readonly holderPid?: number;

  constructor(message: string, lockPath: string, holderPid?: number) {
    super(message);
    this.name = 'InstanceLockError';
    this.lockPath = lockPath;
    this.holderPid = holderPid;
  }
}

function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const e = err as {
    errcode?: unknown;
    errstr?: unknown;
    message?: unknown;
  };
  if (typeof e.errcode === 'number') {
    const primary = e.errcode & 0xff;
    if (primary === 5 || primary === 6) {
      return true;
    }
  }
  const text =
    typeof e.message === 'string'
      ? e.message.toLowerCase()
      : typeof e.errstr === 'string'
        ? e.errstr.toLowerCase()
        : '';
  return (
    text.includes('database is locked') ||
    text.includes('database table is locked') ||
    text.includes('sqlite_busy') ||
    text.includes('sqlite_locked')
  );
}

function closeLockDbQuietly(lockDb: DatabaseSync | null): void {
  if (!lockDb) {
    return;
  }
  try {
    if (lockDb.isOpen) {
      if (lockDb.isTransaction) {
        lockDb.exec('ROLLBACK;');
      }
      lockDb.close();
    }
  } catch {
    try {
      if (lockDb.isOpen) {
        lockDb.close();
      }
    } catch {
      // Ignore secondary close failure.
    }
  }
}

export class InstanceLock {
  readonly lockPath: string;
  readonly token: string;
  readonly pid: number;
  readonly acquiredAt: number;
  private readonly lockDb: DatabaseSync;
  private released = false;

  private constructor(
    lockPath: string,
    token: string,
    pid: number,
    acquiredAt: number,
    lockDb: DatabaseSync,
  ) {
    this.lockPath = lockPath;
    this.token = token;
    this.pid = pid;
    this.acquiredAt = acquiredAt;
    this.lockDb = lockDb;
  }

  static acquire(stateDir: string): InstanceLock {
    const resolvedDir = path.resolve(stateDir);
    fs.mkdirSync(resolvedDir, { recursive: true });
    const realDir = fs.realpathSync(resolvedDir);
    const lockPath = path.join(realDir, 'shiome.lock.db');

    if (activeInProcessLocks.has(lockPath)) {
      throw new InstanceLockError(
        `状态目录已被当前进程中的另一个 Shiome 实例锁定：${lockPath}`,
        lockPath,
        process.pid,
      );
    }

    let lockDb: DatabaseSync | null = null;
    try {
      lockDb = new DatabaseSync(lockPath, { timeout: 0 });
      lockDb.exec('PRAGMA busy_timeout = 0;');
      lockDb.exec('BEGIN IMMEDIATE;');
    } catch (err) {
      closeLockDbQuietly(lockDb);
      if (isSqliteBusyError(err)) {
        throw new InstanceLockError(
          `状态目录已被另一个 Shiome 实例占用：${lockPath}`,
          lockPath,
        );
      }
      throw err;
    }

    const token = crypto.randomUUID();
    const acquiredAt = Date.now();
    const lock = new InstanceLock(
      lockPath,
      token,
      process.pid,
      acquiredAt,
      lockDb,
    );
    activeInProcessLocks.set(lockPath, lock);
    return lock;
  }

  release(): void {
    if (this.released) {
      return;
    }
    this.released = true;
    activeInProcessLocks.delete(this.lockPath);
    closeLockDbQuietly(this.lockDb);
  }
}
