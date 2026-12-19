import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  BaseSqliteStorage,
  BaseSqliteStorageDriver,
  type ISqliteDatabase,
  type ISqliteStatement,
} from '@mtcute/core';

export interface NodeSqliteStorageOptions {
  disableWal?: boolean;
  busyTimeoutMs?: number;
}

/**
 * Zero-native-addon SQLite database adapter for mtcute backed by Node 24's built-in `node:sqlite`.
 * Keeps Nix packaging strictly `stdenvNoCC` with `--ignore-scripts` and zero C++ compilation.
 */
export class NodeSqliteDatabaseAdapter implements ISqliteDatabase {
  readonly #db: DatabaseSync;
  readonly #filename: string;
  readonly #isMemory: boolean;
  #txDepth = 0;
  #closed = false;

  public constructor(
    filename: string,
    options: NodeSqliteStorageOptions = {},
  ) {
    this.#filename = filename;
    const isMemory = filename === ':memory:';
    this.#isMemory = isMemory;
    if (!isMemory) {
      const dir = path.dirname(filename);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Best-effort permission tightening
      }
    }

    this.#db = new DatabaseSync(filename);

    if (!isMemory) {
      try {
        fs.chmodSync(filename, 0o600);
      } catch {
        // File may not exist yet prior to first write on some filesystems
      }
      const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
      this.#db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))};`);
      if (!options.disableWal) {
        this.#db.exec('PRAGMA journal_mode = WAL;');
      }
      try {
        fs.chmodSync(filename, 0o600);
      } catch {
        // Best-effort permission tightening
      }
    }
  }

  #bindArgs(params: unknown[]): SQLInputValue[] {
    return params.map((p) => (p === undefined ? null : (p as SQLInputValue)));
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public transaction<F extends (...args: any[]) => any>(fn: F): F {
    return ((...args: Parameters<F>): ReturnType<F> => {
      const isOuter = this.#txDepth === 0;
      const savepoint = `mtcute_sp_${this.#txDepth}`;
      this.#txDepth += 1;
      this.#db.exec(isOuter ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
      try {
        const result = fn(...args);
        this.#db.exec(isOuter ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (err) {
        try {
          this.#db.exec(
            isOuter ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${savepoint}`,
          );
        } catch {
          // Ignore rollback failure when connection is already aborted
        }
        throw err;
      } finally {
        this.#txDepth -= 1;
      }
    }) as F;
  }

  public prepare<BindParameters extends unknown[]>(
    sql: string,
  ): ISqliteStatement<BindParameters> {
    const stmt = this.#db.prepare(sql);
    return {
      run: (...params: BindParameters): void => {
        stmt.run(...this.#bindArgs(params));
      },
      get: (...params: BindParameters): unknown =>
        stmt.get(...this.#bindArgs(params)),
      all: (...params: BindParameters): unknown[] =>
        stmt.all(...this.#bindArgs(params)),
    };
  }

  public exec(sql: string): void {
    this.#db.exec(sql);
  }

  public checkpoint(): void {
    if (this.#closed || this.#isMemory) {
      return;
    }
    try {
      this.#db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      // Best-effort WAL flush so independent readers immediately see committed rows
    }
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.chmodSync(`${this.#filename}${suffix}`, 0o600);
      } catch {
        // Companion WAL files may not exist or already be checkpointed
      }
    }
  }

  public close(): void {
    if (this.#closed) {
      return;
    }
    this.checkpoint();
    this.#closed = true;
    this.#db.close();
  }
}

export class NodeSqliteStorageDriver extends BaseSqliteStorageDriver {
  public readonly filename: string;
  public readonly options: NodeSqliteStorageOptions;
  #nodeDb: NodeSqliteDatabaseAdapter | null = null;

  public constructor(
    filename = ':memory:',
    options: NodeSqliteStorageOptions = {},
  ) {
    super();
    this.filename = filename;
    this.options = options;
  }

  public isLoaded(): boolean {
    return this.loaded;
  }

  public checkpoint(): void {
    if (!this.loaded || !this.#nodeDb) {
      return;
    }
    this.#nodeDb.checkpoint();
  }

  public override _createDatabase(): ISqliteDatabase {
    const db = new NodeSqliteDatabaseAdapter(this.filename, this.options);
    this.#nodeDb = db;
    return db;
  }
}

export class NodeSqliteStorage extends BaseSqliteStorage {
  public readonly filename: string;
  public readonly options: NodeSqliteStorageOptions;
  readonly #nodeDriver: NodeSqliteStorageDriver;

  public constructor(
    filename = ':memory:',
    options: NodeSqliteStorageOptions = {},
  ) {
    const driver = new NodeSqliteStorageDriver(filename, options);
    super(driver);
    this.#nodeDriver = driver;
    this.filename = filename;
    this.options = options;
  }

  public isLoaded(): boolean {
    return this.#nodeDriver.isLoaded();
  }

  public checkpoint(): void {
    this.#nodeDriver.checkpoint();
  }
}
