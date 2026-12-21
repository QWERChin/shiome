import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS source_state (
  source_id TEXT PRIMARY KEY NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  not_before INTEGER
);

CREATE TABLE IF NOT EXISTS account_state (
  source_id TEXT NOT NULL,
  account_ref TEXT NOT NULL,
  auth_status TEXT NOT NULL CHECK (auth_status IN ('unknown','ready','auth_required','confirmation_required')),
  not_before INTEGER,
  PRIMARY KEY (source_id, account_ref)
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  interval_s INTEGER NOT NULL CHECK (interval_s > 0)
);

CREATE TABLE IF NOT EXISTS queries (
  id INTEGER PRIMARY KEY,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  source_id TEXT NOT NULL,
  account_ref TEXT,
  kind TEXT NOT NULL,
  params_json TEXT NOT NULL,
  retired_at INTEGER,
  next_due_at INTEGER NOT NULL,
  not_before INTEGER,
  last_success_at INTEGER,
  checkpoint_json TEXT
);

CREATE TABLE IF NOT EXISTS refreshes (
  id INTEGER PRIMARY KEY,
  query_id INTEGER NOT NULL REFERENCES queries(id),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('running','ok','failed','interrupted')),
  batches INTEGER NOT NULL DEFAULT 0,
  scanned INTEGER NOT NULL DEFAULT 0,
  coverage TEXT,
  error_code TEXT,
  error_message TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_refresh
  ON refreshes(query_id) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS works (
  id INTEGER PRIMARY KEY,
  first_seen_at INTEGER NOT NULL,
  baseline INTEGER NOT NULL CHECK (baseline IN (0, 1)),
  read_at INTEGER
);

CREATE TABLE IF NOT EXISTS work_keys (
  namespace TEXT NOT NULL,
  value TEXT NOT NULL,
  work_id INTEGER NOT NULL REFERENCES works(id),
  PRIMARY KEY (namespace, value)
);

CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY,
  source_id TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  published TEXT,
  UNIQUE (source_id, remote_id)
);

CREATE TABLE IF NOT EXISTS refs (
  id INTEGER PRIMARY KEY,
  entry_id INTEGER NOT NULL REFERENCES entries(id),
  local_id TEXT NOT NULL,
  title TEXT NOT NULL,
  metadata_json TEXT,
  key_namespace TEXT,
  key_value TEXT,
  work_id INTEGER NOT NULL REFERENCES works(id),
  CHECK ((key_namespace IS NULL) = (key_value IS NULL)),
  UNIQUE (entry_id, local_id)
);

CREATE TABLE IF NOT EXISTS hits (
  query_id INTEGER NOT NULL REFERENCES queries(id),
  ref_id INTEGER NOT NULL REFERENCES refs(id),
  first_hit_at INTEGER NOT NULL,
  PRIMARY KEY (query_id, ref_id)
);

CREATE TABLE IF NOT EXISTS reviews (
  left_ref INTEGER NOT NULL REFERENCES refs(id),
  right_ref INTEGER NOT NULL REFERENCES refs(id),
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','rejected')),
  reason TEXT,
  CHECK (left_ref < right_ref),
  PRIMARY KEY (left_ref, right_ref)
);

CREATE TABLE IF NOT EXISTS telegram_raw_messages (
  query_id INTEGER NOT NULL REFERENCES queries(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  message_id INTEGER NOT NULL CHECK (message_id > 0),
  date_iso TEXT NOT NULL,
  raw_text TEXT NOT NULL,
  hidden_links_json TEXT NOT NULL DEFAULT '[]',
  webpage_url TEXT,
  webpage_title TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (query_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_queries_subscription_id ON queries(subscription_id);
CREATE INDEX IF NOT EXISTS idx_queries_source_id ON queries(source_id);
CREATE INDEX IF NOT EXISTS idx_refs_work_id ON refs(work_id);
CREATE INDEX IF NOT EXISTS idx_refs_norm_title ON refs(LOWER(TRIM(title)));
CREATE INDEX IF NOT EXISTS idx_work_keys_work_id ON work_keys(work_id);
CREATE INDEX IF NOT EXISTS idx_hits_ref_id ON hits(ref_id);
CREATE INDEX IF NOT EXISTS idx_refreshes_query_id_desc ON refreshes(query_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews(status);
CREATE INDEX IF NOT EXISTS idx_telegram_raw_messages_query_channel
  ON telegram_raw_messages(query_id, channel_id);
`;

export class ShiomeDatabase {
  readonly stateDir: string;
  readonly dbPath: string;
  readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(stateDir: string) {
    this.stateDir = path.resolve(stateDir);
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.dbPath = path.join(this.stateDir, 'shiome.db');
    this.db = new DatabaseSync(this.dbPath);

    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA_SQL);
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
      this.txDepth = 1;
      try {
        const result = fn();
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          if (this.db.isTransaction) {
            this.db.exec('ROLLBACK');
          }
        } catch {
          // Preserve original error if rollback itself fails.
        }
        throw err;
      } finally {
        this.txDepth = 0;
      }
    }

    const savepoint = `sp_${this.txDepth}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    this.txDepth += 1;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch {
        // Preserve original error if savepoint rollback fails.
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  recoverInterruptedRefreshes(now = Date.now()): number {
    return this.transaction(() => {
      const staleRows = this.db
        .prepare(
          `SELECT r.id AS refresh_id, r.query_id, s.interval_s
           FROM refreshes r
           JOIN queries q ON q.id = r.query_id
           JOIN subscriptions s ON s.id = q.subscription_id
           WHERE r.status = 'running'`,
        )
        .all() as Array<{
        refresh_id: number;
        query_id: number;
        interval_s: number;
      }>;

      if (staleRows.length === 0) {
        return 0;
      }

      const updateRefresh = this.db.prepare(
        `UPDATE refreshes
         SET status = 'interrupted',
             ended_at = ?,
             error_code = 'worker_crashed',
             error_message = '进程重启，未完成的刷新已中断'
         WHERE id = ? AND status = 'running'`,
      );
      const updateQuery = this.db.prepare(
        `UPDATE queries
         SET next_due_at = ?
         WHERE id = ?`,
      );

      let recovered = 0;
      for (const row of staleRows) {
        const res = updateRefresh.run(now, row.refresh_id);
        if (Number(res.changes) > 0) {
          recovered += 1;
          updateQuery.run(now + row.interval_s * 1000, row.query_id);
        }
      }
      return recovered;
    });
  }

  checkIntegrity(): boolean {
    const integrityRows = this.db
      .prepare('PRAGMA integrity_check')
      .all() as Array<Record<string, unknown>>;
    const integrityOk =
      integrityRows.length === 1 && integrityRows[0]?.integrity_check === 'ok';
    if (!integrityOk) {
      return false;
    }
    const fkRows = this.db.prepare('PRAGMA foreign_key_check').all();
    return fkRows.length === 0;
  }

  close(): void {
    if (this.db.isOpen) {
      this.db.close();
    }
  }
}
