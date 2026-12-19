# SQLite 数据模型

**提议 · 2026-12-12。** 下列 SQL 用于评审表关系和离线验证，不是应用迁移。数据库放在实例的本地状态目录，不进仓库或 Nix Store。核心启用 WAL，每个连接开启外键检查。时间点统一用 UTC 毫秒，原站日期单独保留。

## 谁命中了什么

一条[查询](../GLOSSARY.md#订阅与刷新)命中的是一条**作品引用**。一则消息可以介绍两部作品，两则消息也可以指向同一部作品。

```text
订阅 A → 查询 A → 命中 → 消息 43 中的图谱 ──→ W7（已读）
订阅 B → 查询 B → 命中 → 目录条目 7 的正文 ──↗
订阅 C → 查询 C → 命中 → 消息 43 中的笔记 ──→ W8（未读）
```

按 A 筛选时，先找 A 命中的作品，再取这些作品的全部命中原因。结果只有 W7，显示 A 和 B；不能因为同属消息 43 就把 W8 也选进来。

## 订阅与进度

一条订阅可以有多条查询，每条查询独立刷新。更换账号、频道、来源或筛选条件时，停用旧查询并为新条件建立基线，保留旧命中。同一账号重新授权、订阅改名、调整频率、暂停或兼容升级不重建基线。

```sql
CREATE TABLE source_state (
  source_id TEXT PRIMARY KEY NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0,1)),
  not_before INTEGER
);

CREATE TABLE account_state (
  source_id TEXT NOT NULL,
  account_ref TEXT NOT NULL,
  auth_status TEXT NOT NULL CHECK (auth_status IN ('unknown','ready','auth_required','confirmation_required')),
  not_before INTEGER,
  PRIMARY KEY (source_id, account_ref)
);

CREATE TABLE subscriptions (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  interval_s INTEGER NOT NULL CHECK (interval_s > 0)
);

CREATE TABLE queries (
  id INTEGER PRIMARY KEY,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions,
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

CREATE TABLE refreshes (
  id INTEGER PRIMARY KEY,
  query_id INTEGER NOT NULL REFERENCES queries,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('running','ok','failed','interrupted')),
  batches INTEGER NOT NULL DEFAULT 0,
  scanned INTEGER NOT NULL DEFAULT 0,
  coverage TEXT,
  error_code TEXT
);

CREATE UNIQUE INDEX one_active_refresh
  ON refreshes(query_id) WHERE status = 'running';
```

- 来源随应用发布，Web 记录用户暂停的来源。来源暂停或订阅关闭时停止调度。升级后暂时缺少某个来源时保留查询、历史和启停状态。
- `account_ref` 是来源内稳定的逻辑账号引用，公开查询留空。Web 读取最近的授权状态，实际会话由[来源模块](source-interface.md#账号与查询分开)单独管理。明确需要重新授权或确认时暂停该账号的自动刷新，其他账号和公开查询不受影响。进程退出不等于授权失效。
- 取来源、账号、查询的 `not_before` 中最晚的有效期限。未设置的期限不限制刷新。手动刷新可忽略 `next_due_at`，不能越过限流；派发前复查，防止已排队的同账号查询继续请求。一个频道受限不应被当成整个账号受限。
- 最近尝试取该查询最新的刷新记录。是否仍在建基线看 `last_success_at IS NULL`，不能看进度是否为空：公开榜单每次都可能从首页重读。

## 作品与命中

```sql
CREATE TABLE works (
  id INTEGER PRIMARY KEY,
  first_seen_at INTEGER NOT NULL,
  baseline INTEGER NOT NULL CHECK (baseline IN (0,1)),
  read_at INTEGER
);

CREATE TABLE work_keys (
  namespace TEXT NOT NULL,
  value TEXT NOT NULL,
  work_id INTEGER NOT NULL REFERENCES works,
  PRIMARY KEY (namespace, value)
);

CREATE TABLE entries (
  id INTEGER PRIMARY KEY,
  source_id TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  published TEXT,
  UNIQUE (source_id, remote_id)
);

CREATE TABLE refs (
  id INTEGER PRIMARY KEY,
  entry_id INTEGER NOT NULL REFERENCES entries,
  local_id TEXT NOT NULL,
  title TEXT NOT NULL,
  metadata_json TEXT,
  key_namespace TEXT,
  key_value TEXT,
  work_id INTEGER NOT NULL REFERENCES works,
  CHECK ((key_namespace IS NULL) = (key_value IS NULL)),
  UNIQUE (entry_id, local_id)
);

CREATE TABLE hits (
  query_id INTEGER NOT NULL REFERENCES queries,
  ref_id INTEGER NOT NULL REFERENCES refs,
  first_hit_at INTEGER NOT NULL,
  PRIMARY KEY (query_id, ref_id)
);

CREATE TABLE reviews (
  left_ref INTEGER NOT NULL REFERENCES refs,
  right_ref INTEGER NOT NULL REFERENCES refs,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','rejected')),
  reason TEXT,
  CHECK (left_ref < right_ref),
  PRIMARY KEY (left_ref, right_ref)
);
```

**身份与重放。** 来源 ID 取自当前查询。按来源和条目 ID 找到 `entries`，再按条目内稳定 ID 找到 `refs`。同一引用重现时更新本次提供的元数据，缺省字段不清空旧值。重复命中保留最早时间，不删除其他查询已发现的引用。未读数只统计 `works` 中 `baseline = 0 AND read_at IS NULL` 的行，不按命中数求和。

**基线与新增。** `baseline = 1` 表示作品至今只有基线命中。仅在增量刷新首次插入一条新命中时将它置为 0；重扫已有命中不改变它，基线同步也不把它改回 1。A 建基线、B 查新增同时发现 W7，无论谁先写，都只有一条新增。已读时间始终保留。

**跨站匹配。** `refs` 保存这条引用给出的标识，`work_keys` 保存已经确认的标识归属。先查键再建作品，查找和写入在同一个写事务内。单作品消息补链接时更新原引用；只有原作品尚无其他确定标识，且两部作品的引用之间没有否决记录，才自动归并。改链与已有标识冲突时保留原归属，交由人工核对。已否决的配对不重复提示。

**核对与合并。** 将引用 ID 从小到大配对，重复建议不能覆盖已有决定。可选模型只提供理由，不直接改作品或已读。合并时保留最早发现的作品，同一时间以较小 ID 为先。`baseline` 取两者较小值，`read_at` 取最近的非空时间。把所有标识和引用归到保留项，再删除被合并项。命中仍指向原引用。整个操作一次提交，不产生新的未读。资源版本与已入库状态不参与首版判重。

## 刷新事务

1. **领取查询。** 主进程按查询合并手动与定时请求，等待空位时不占写事务。可以派发时才写入 `running`，使用该刷新记录的 ID 关联[进程间消息](source-interface.md#进程间交付)。同一查询已在执行则复用该轮状态。网络请求、进程通信和模型调用均在事务外。
2. **收到一批。** 按[来源接口](source-interface.md#一次刷新)校验后，用 `BEGIN IMMEDIATE` 开始短事务。核对刷新 ID、`running` 状态和下一批序号，再查作品标识，写入作品、条目、引用和命中，累加批次和检查数。按上面的基线规则处理新命中，不重置已读。提交后才确认这一批，不推进查询进度。
3. **完整成功。** 收到明确的成功结果且至少一批已提交后，在一个事务中按刷新 ID 将仍为 `running` 的本轮改为 `ok`，记录结束时间和覆盖范围，更新查询的成功时间、进度与下次调度时间。若本轮已取消或失败，状态更新未命中，不能写查询进度。即使没有新增也记成功。
4. **失败或中断。** 记录失败原因及已完成范围，保留上次成功时间和进度。限流时按错误范围保存截止时间，不缩短已有等待。暂停来源、关闭订阅或替换查询时，在同一事务将相关在途刷新改为 `interrupted`。主进程取得实例锁后将遗留的 `running` 标为 `interrupted`，再启动调度。失败或中断按订阅频率安排下一轮，避免立即循环重试。重放从上次成功位置开始，未完成的基线仍按基线处理。

例如 A 第一页写入 W7，用户随即标已读，第二页失败。B 成功也不能替 A 推进进度。A 恢复时重读 W7 并发现 W8，最终 W7 保留已读和两条命中，只有 W8 新增。
