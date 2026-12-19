#!/usr/bin/env bash
set -euo pipefail

# Repeatable, fully offline fictional walkthrough for Shiome (潮目).
# Uses an ephemeral SHIOME_DATA_DIR under /tmp (never writes inside the repo)
# and exits non-zero if any step or invariant assertion fails.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

DATA_DIR="$(mktemp -d /tmp/shiome-demo.XXXXXX)"
SERVER_LOG="${DATA_DIR}/server.log"
SERVER_PID=""
BASE_URL=""

cleanup() {
  local exit_code=$?
  if [[ -n "${SERVER_PID}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill -TERM "${SERVER_PID}" 2>/dev/null || true
    for _ in $(seq 1 40); do
      if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
        break
      fi
      sleep 0.1
    done
    if kill -0 "${SERVER_PID}" 2>/dev/null; then
      kill -KILL "${SERVER_PID}" 2>/dev/null || true
    fi
    wait "${SERVER_PID}" 2>/dev/null || true
  fi

  if [[ "${KEEP_DEMO_DATA:-0}" == "1" ]]; then
    echo "[demo] KEEP_DEMO_DATA=1 已保留演练目录：${DATA_DIR}"
  else
    rm -rf "${DATA_DIR}"
  fi
  exit "${exit_code}"
}
trap cleanup EXIT INT TERM

if ! command -v node >/dev/null 2>&1; then
  echo "[demo] 错误：未找到 node（需要 Node.js >= 24）" >&2
  exit 1
fi

start_server() {
  local label="$1"
  : > "${SERVER_LOG}"

  if [[ -n "${SHIOME_BIN:-}" ]]; then
    SHIOME_DATA_DIR="${DATA_DIR}" \
    SHIOME_HOST="127.0.0.1" \
    SHIOME_PORT="0" \
    SHIOME_POLL_INTERVAL_MS="3600000" \
      "${SHIOME_BIN}" >"${SERVER_LOG}" 2>&1 &
  else
    local cli_entry="${REPO_ROOT}/packages/server/dist/cli.js"
    local web_dist="${REPO_ROOT}/packages/web/dist"
    if [[ ! -f "${cli_entry}" ]]; then
      echo "[demo] 错误：未找到 ${cli_entry}，请先执行 pnpm build 或通过 SHIOME_BIN 指定二进制。" >&2
      exit 1
    fi
    SHIOME_DATA_DIR="${DATA_DIR}" \
    SHIOME_HOST="127.0.0.1" \
    SHIOME_PORT="0" \
    SHIOME_WEB_DIST="${web_dist}" \
    SHIOME_POLL_INTERVAL_MS="3600000" \
      node "${cli_entry}" >"${SERVER_LOG}" 2>&1 &
  fi
  SERVER_PID=$!

  BASE_URL=""
  for _ in $(seq 1 100); do
    if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
      echo "[demo] 错误：服务进程（${label}）意外退出，日志如下：" >&2
      cat "${SERVER_LOG}" >&2
      exit 1
    fi
    if grep -q "http://127.0.0.1:" "${SERVER_LOG}" 2>/dev/null; then
      BASE_URL="$(grep -oE 'http://127\.0\.0\.1:[0-9]+' "${SERVER_LOG}" | head -n 1)"
      break
    fi
    sleep 0.1
  done

  if [[ -z "${BASE_URL}" ]]; then
    echo "[demo] 错误：等待服务监听超时（${label}），日志如下：" >&2
    cat "${SERVER_LOG}" >&2
    exit 1
  fi

  echo "[demo] 已启动 Shiome（${label}）：${BASE_URL} (PID=${SERVER_PID}, DATA_DIR=${DATA_DIR})"
}

stop_server() {
  if [[ -n "${SERVER_PID}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill -TERM "${SERVER_PID}" 2>/dev/null || true
    for _ in $(seq 1 60); do
      if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
        break
      fi
      sleep 0.1
    done
    if kill -0 "${SERVER_PID}" 2>/dev/null; then
      echo "[demo] 错误：服务未在规定时间内优雅退出" >&2
      cat "${SERVER_LOG}" >&2
      exit 1
    fi
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
  SERVER_PID=""
}

run_walkthrough_phase() {
  local phase="$1"
  BASE_URL="${BASE_URL}" DATA_DIR="${DATA_DIR}" DEMO_PHASE="${phase}" node --input-type=module - <<'EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const BASE_URL = process.env.BASE_URL;
const DATA_DIR = process.env.DATA_DIR;
const PHASE = process.env.DEMO_PHASE;
const STATE_FILE = path.join(DATA_DIR, 'demo-assertions-state.json');

async function api(method, urlPath, body) {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

async function apiOk(method, urlPath, body, expectedStatus) {
  const res = await api(method, urlPath, body);
  if (expectedStatus !== undefined) {
    assert.equal(
      res.status,
      expectedStatus,
      `${method} ${urlPath} 期望状态码 ${expectedStatus}，实际 ${res.status}：${res.text}`,
    );
  } else {
    assert.ok(
      res.status >= 200 && res.status < 300,
      `${method} ${urlPath} 请求失败 (${res.status})：${res.text}`,
    );
  }
  return res.json;
}

async function waitForQueryRefresh(queryId, afterRefreshId) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const data = await apiOk('GET', `/api/refreshes?query_id=${queryId}&limit=5`);
    const latest = data.refreshes[0];
    if (latest && latest.id > afterRefreshId && latest.status !== 'running') {
      return latest;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`等待查询 ${queryId} 刷新结束超时`);
}

async function getLatestRefreshId(queryId) {
  const data = await apiOk('GET', `/api/refreshes?query_id=${queryId}&limit=1`);
  return data.refreshes[0]?.id ?? 0;
}

async function triggerAndWait(subId, queryId) {
  const prevId = await getLatestRefreshId(queryId);
  const trigger = await apiOk('POST', `/api/subscriptions/${subId}/refresh`);
  assert.equal(trigger.subscription_id, subId);
  assert.equal(trigger.results.length, 1);
  const outcome = trigger.results[0].outcome;
  assert.ok(
    outcome === 'started' || outcome === 'queued',
    `触发订阅 ${subId} 刷新结果异常：${JSON.stringify(trigger.results[0])}`,
  );
  return waitForQueryRefresh(queryId, prevId);
}

async function getQueryView(subId) {
  const data = await apiOk('GET', '/api/subscriptions');
  const sub = data.subscriptions.find((s) => s.id === subId);
  assert.ok(sub, `未找到订阅 ${subId}`);
  return sub.queries[0];
}

async function authorizeBulletin(accountRef, code) {
  const started = await apiOk('POST', '/api/sources/bulletin/auth/start', {
    account_ref: accountRef,
  });
  assert.equal(started.step.status, 'pending_input');
  const submitted = await apiOk(
    'POST',
    `/api/sources/bulletin/auth/${encodeURIComponent(started.step.session_id)}/submit`,
    { input: code },
  );
  assert.equal(submitted.step.status, 'ready');
  assert.equal(submitted.account.auth_status, 'ready');
  return submitted;
}

if (PHASE === 'main') {
  console.log('==> [步骤 0] 检查空库启动、静态 Web 页面与零常驻采集进程');
  const health = await apiOk('GET', '/api/health');
  assert.equal(health.ok, true);

  const webRes = await fetch(`${BASE_URL}/`);
  assert.equal(webRes.status, 200, '根路径应返回已构建的 Web UI');
  const html = await webRes.text();
  assert.ok(html.includes('Shiome') || html.includes('潮目'), '根路径 HTML 应包含 Shiome/潮目');

  const initSubs = await apiOk('GET', '/api/subscriptions');
  assert.equal(initSubs.subscriptions.length, 0, '空库启动不应自动创建订阅');

  const initInbox = await apiOk('GET', '/api/inbox');
  assert.equal(initInbox.counts.all, 0);
  assert.equal(initInbox.counts.unread, 0);

  const initSources = await apiOk('GET', '/api/sources');
  const sourceIds = initSources.sources.map((s) => s.descriptor.id).sort();
  assert.deepEqual(sourceIds, [
    '10musume',
    '1pondo',
    'bangumi',
    'bulletin',
    'caribbeancom',
    'catalog',
    'ehentai',
    'exhentai',
    'fanza',
    'fc2',
    'gigaviewer',
    'javbus',
    'javdb',
    'javmenu',
    'jm',
    'mangadex',
    'mgstage',
    'pacopacomama',
    'suwayomi',
    'telegram',
  ]);
  for (const s of initSources.sources) {
    assert.equal(s.process_state, 'stopped', `空库时来源 ${s.descriptor.id} 不应拉起子进程`);
  }

  const initRuntime = await apiOk('GET', '/api/runtime');
  assert.equal(initRuntime.ordinary_pool.used_slots, 0, '空库时普通池应为 0 进程');
  assert.equal(initRuntime.dedicated_processes.length, 0, '空库时专用进程应为 0');
  assert.equal(initRuntime.active_refreshes.length, 0);
  console.log('    通过：全部 20 个内置来源（含 18 个真实来源与 catalog/bulletin）可见，0 订阅，0 运行中采集子进程。');

  console.log('==> [步骤 1] 授权虚构登录来源 bulletin（demo-account，验证码 246810）');
  await authorizeBulletin('demo-account', '246810');
  console.log('    通过：demo-account 授权状态为 ready。');

  console.log('==> [步骤 2] 创建订阅 A（bulletin/harbor-watch）与订阅 B（catalog/weekly）');
  const subARes = await apiOk(
    'POST',
    '/api/subscriptions',
    {
      name: '订阅 A · 港湾观测频道',
      enabled: true,
      interval_s: 3600,
      queries: [
        {
          source_id: 'bulletin',
          account_ref: 'demo-account',
          kind: 'channel',
          params: { channel: 'harbor-watch', include_text_only: true, max_pages: 3 },
        },
      ],
    },
    201,
  );
  const subBRes = await apiOk(
    'POST',
    '/api/subscriptions',
    {
      name: '订阅 B · 本周精选榜单',
      enabled: true,
      interval_s: 3600,
      queries: [
        {
          source_id: 'catalog',
          kind: 'ranking',
          params: { board: 'weekly', limit_pages: 2 },
        },
      ],
    },
    201,
  );
  const subAId = subARes.subscription.id;
  const queryAId = subARes.subscription.queries[0].id;
  const subBId = subBRes.subscription.id;
  const queryBId = subBRes.subscription.queries[0].id;
  console.log(`    通过：订阅 A(#${subAId}/Q${queryAId})、订阅 B(#${subBId}/Q${queryBId}) 创建成功。`);

  console.log('==> [步骤 3] 阶段 1 基线刷新：建立可浏览基线，未读数为 0');
  await apiOk('PUT', '/api/demo/world', { stage: 1 });
  const [refA1, refB1] = await Promise.all([
    triggerAndWait(subAId, queryAId),
    triggerAndWait(subBId, queryBId),
  ]);
  assert.equal(refA1.status, 'ok');
  assert.equal(refB1.status, 'ok');

  const inboxStage1 = await apiOk('GET', '/api/inbox?filter=all');
  assert.equal(inboxStage1.counts.unread, 0, '首次基线完成后未读数必须为 0');
  assert.equal(inboxStage1.counts.baseline, 6, '阶段 1 基线应包含 6 部虚构存量作品');
  assert.equal(inboxStage1.counts.all, 6);

  const qA1 = await getQueryView(subAId);
  const qB1 = await getQueryView(subBId);
  assert.ok(qA1.last_success_at !== null && !qA1.is_baseline_pending);
  assert.ok(qB1.last_success_at !== null && !qB1.is_baseline_pending);
  assert.equal(qA1.checkpoint?.after_id, '40');
  console.log('    通过：6 部基线作品可浏览，未读数 = 0，A 游标 = 40。');

  console.log('==> [步骤 4] 阶段 2 增量刷新：W7 跨来源合并与共享已读');
  await apiOk('PUT', '/api/demo/world', { stage: 2 });
  const [refA2, refB2] = await Promise.all([
    triggerAndWait(subAId, queryAId),
    triggerAndWait(subBId, queryBId),
  ]);
  assert.equal(refA2.status, 'ok');
  assert.equal(refB2.status, 'ok');

  const inboxStage2 = await apiOk('GET', '/api/inbox?filter=all');
  const w7List = inboxStage2.items.filter((w) => w.title === '潮汐图谱');
  assert.equal(w7List.length, 1, 'W7《潮汐图谱》应合并为 1 部作品');
  const w7 = w7List[0];
  assert.equal(w7.is_unread, true);
  assert.equal(w7.hits.length, 2, 'W7 应保留两个来源的命中原因');
  assert.deepEqual(
    w7.hits.map((h) => h.source_id).sort(),
    ['bulletin', 'catalog'],
  );
  assert.ok(
    w7.keys.some((k) => k.namespace === 'catalog.gallery' && k.value === '0007'),
    '应保留前导零标识 catalog.gallery:0007',
  );

  // 通过订阅 A 筛选看到 W7 并标记已读
  const inboxSubA = await apiOk('GET', `/api/inbox?filter=unread&subscription_id=${subAId}`);
  const w7InSubA = inboxSubA.items.find((w) => w.id === w7.id);
  assert.ok(w7InSubA, '按订阅 A 筛选应包含未读的 W7');
  assert.equal(w7InSubA.hits.length, 2, '按订阅 A 筛选时仍应展示 W7 的全部命中原因');

  await apiOk('POST', `/api/works/${w7.id}/read`);

  const inboxSubBAll = await apiOk('GET', `/api/inbox?filter=all&subscription_id=${subBId}`);
  const w7InSubB = inboxSubBAll.items.find((w) => w.id === w7.id);
  assert.ok(w7InSubB, '按订阅 B 筛选应看到 W7');
  assert.equal(w7InSubB.is_unread, false, '在 A 标已读后，从 B 看 W7 也必须已读');
  assert.ok(w7InSubB.read_at !== null);

  const inboxSubBUnread = await apiOk('GET', `/api/inbox?filter=unread&subscription_id=${subBId}`);
  assert.equal(inboxSubBUnread.items.length, 0, '订阅 B 未读列表应已清空');
  console.log('    通过：W7《潮汐图谱》合并为 1 部作品、2 条命中原因，A 标已读后 B 同步已读。');

  console.log('==> [步骤 5] 阶段 3 分页失败（A auth_required）与有效空结果（B ok）对照');
  const qABeforeStage3 = await getQueryView(subAId);
  const qBBeforeStage3 = await getQueryView(subBId);
  await apiOk('PUT', '/api/demo/world', { stage: 3 });

  const [refA3, refB3] = await Promise.all([
    triggerAndWait(subAId, queryAId),
    triggerAndWait(subBId, queryBId),
  ]);
  assert.equal(refA3.status, 'failed');
  assert.equal(refA3.error_code, 'auth_required');
  assert.equal(refA3.batches, 1, 'A 应保留第 1 批写入记录');

  assert.equal(refB3.status, 'ok');
  assert.equal(refB3.batches, 1);
  assert.equal(refB3.scanned, 0, 'B 应正常返回 0 条目的有效空列表');

  const qAAfterStage3 = await getQueryView(subAId);
  const qBAfterStage3 = await getQueryView(subBId);
  assert.equal(
    qAAfterStage3.last_success_at,
    qABeforeStage3.last_success_at,
    'A 第 2 页失败不得推进 last_success_at',
  );
  assert.deepEqual(
    qAAfterStage3.checkpoint,
    qABeforeStage3.checkpoint,
    'A 第 2 页失败不得推进 checkpoint',
  );
  assert.equal(qAAfterStage3.auth_status, 'auth_required');
  assert.ok(
    qBAfterStage3.last_success_at >= qBBeforeStage3.last_success_at,
    'B 有效空结果应正常推进 last_success_at',
  );

  const inboxStage3 = await apiOk('GET', `/api/inbox?filter=all&subscription_id=${subAId}`);
  assert.ok(
    inboxStage3.items.some((w) => w.title === '暗流速写'),
    'A 第 1 批提交的《暗流速写》必须可见',
  );
  console.log('    通过：A 保留上次成功时间与第 1 批《暗流速写》，B 有效空结果成功。');

  console.log('==> [步骤 6] 重新授权 A 并执行阶段 4 重叠恢复（W8 新增一次、W7 维持已读）');
  await authorizeBulletin('demo-account', '246810');
  await apiOk('PUT', '/api/demo/world', { stage: 4 });
  const [refA4, refB4] = await Promise.all([
    triggerAndWait(subAId, queryAId),
    triggerAndWait(subBId, queryBId),
  ]);
  assert.equal(refA4.status, 'ok');
  assert.equal(refB4.status, 'ok');

  const qAAfterStage4 = await getQueryView(subAId);
  assert.ok(qAAfterStage4.last_success_at > qAAfterStage3.last_success_at);
  assert.equal(qAAfterStage4.checkpoint?.after_id, '46');

  const inboxStage4 = await apiOk('GET', '/api/inbox?filter=all');
  const w8List = inboxStage4.items.filter((w) => w.title === '远港星图');
  assert.equal(w8List.length, 1, 'W8《远港星图》应只新增一次');
  assert.equal(w8List[0].is_unread, true);
  assert.equal(w8List[0].hits.length, 2, 'W8 应合并两个来源的命中原因');

  const w7AfterStage4 = inboxStage4.items.find((w) => w.id === w7.id);
  assert.ok(w7AfterStage4);
  assert.equal(w7AfterStage4.is_unread, false, '重叠恢复后 W7 必须保持已读');
  assert.equal(
    inboxStage4.items.filter((w) => w.title === '暗流速写').length,
    1,
    '重叠恢复不得重复创建《暗流速写》',
  );
  console.log('    通过：A 游标推进至 46，W8《远港星图》新增一次，W7 保持已读。');

  console.log('==> [步骤 7] 阶段 5 补链自动归并与同名待核对候选确认合并');
  const manuscriptBefore = inboxStage4.items.find((w) => w.title === '静海测绘手稿');
  assert.ok(manuscriptBefore, '阶段 2 引入的《静海测绘手稿》应存在');
  await apiOk('POST', `/api/works/${manuscriptBefore.id}/read`);

  await apiOk('PUT', '/api/demo/world', { stage: 5 });
  const [refA5, refB5] = await Promise.all([
    triggerAndWait(subAId, queryAId),
    triggerAndWait(subBId, queryBId),
  ]);
  assert.equal(refA5.status, 'ok');
  assert.equal(refB5.status, 'ok');

  const inboxStage5BeforeAccept = await apiOk('GET', '/api/inbox?filter=all');
  const manuscriptsAfter = inboxStage5BeforeAccept.items.filter(
    (w) => w.title === '静海测绘手稿',
  );
  assert.equal(manuscriptsAfter.length, 1, '补链后《静海测绘手稿》应自动归并为 1 部作品');
  assert.equal(manuscriptsAfter[0].hits.length, 2, '补链归并后应包含双来源命中');
  assert.ok(
    manuscriptsAfter[0].keys.some(
      (k) => k.namespace === 'catalog.gallery' && k.value === '0010',
    ),
    '补链后应带有 catalog.gallery:0010 标识',
  );
  assert.equal(manuscriptsAfter[0].is_unread, false, '补链自动归并必须保留原已读状态');

  const sameTitleBefore = inboxStage5BeforeAccept.items.filter(
    (w) => w.title === '黑潮航海志',
  );
  assert.equal(sameTitleBefore.length, 2, '同名无标识作品在确认前应保持独立展示');

  const pendingReviews = await apiOk('GET', '/api/reviews?status=pending');
  const candidate = pendingReviews.reviews.find(
    (r) => r.left.title === '黑潮航海志' && r.right.title === '黑潮航海志',
  );
  assert.ok(candidate, '应生成《黑潮航海志》待核对候选');

  const decision = await apiOk(
    'POST',
    `/api/reviews/${candidate.left_ref}/${candidate.right_ref}/accept`,
  );
  assert.equal(decision.review.status, 'accepted');
  assert.ok(decision.merged_into_work_id > 0);

  const pendingAfterAccept = await apiOk('GET', '/api/reviews?status=pending');
  assert.equal(
    pendingAfterAccept.reviews.filter((r) => r.left.title === '黑潮航海志').length,
    0,
  );
  const inboxAfterAccept = await apiOk('GET', '/api/inbox?filter=all');
  assert.equal(
    inboxAfterAccept.items.filter((w) => w.title === '黑潮航海志').length,
    1,
    '确认候选合并后《黑潮航海志》应合并为 1 部作品',
  );
  console.log('    通过：补链归并保留已读，同名候选《黑潮航海志》经确认后合并。');

  const snapshot = {
    subAId,
    queryAId,
    subBId,
    queryBId,
    w7Id: w7.id,
    manuscriptId: manuscriptsAfter[0].id,
    w8Id: w8List[0].id,
    totalWorks: inboxAfterAccept.counts.all,
    unreadWorks: inboxAfterAccept.counts.unread,
    acceptedReviews: (await apiOk('GET', '/api/reviews?status=accepted')).reviews.length,
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(snapshot, null, 2));
} else if (PHASE === 'restart') {
  console.log('==> [步骤 8] 重启同一 SHIOME_DATA_DIR：校验持久化状态与重放幂等性');
  const snapshot = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));

  assert.ok(fs.existsSync(path.join(DATA_DIR, 'shiome.db')), 'SQLite 数据库文件应持久化在 DATA_DIR');

  const runtimeAfterBoot = await apiOk('GET', '/api/runtime');
  assert.equal(runtimeAfterBoot.ordinary_pool.used_slots, 0);
  assert.equal(runtimeAfterBoot.dedicated_processes.length, 0);

  const subsAfterBoot = await apiOk('GET', '/api/subscriptions');
  assert.equal(subsAfterBoot.subscriptions.length, 2, '重启后两条订阅应保留');

  const sourcesAfterBoot = await apiOk('GET', '/api/sources');
  const bulletinSource = sourcesAfterBoot.sources.find((s) => s.descriptor.id === 'bulletin');
  const demoAccount = bulletinSource?.accounts.find((a) => a.account_ref === 'demo-account');
  assert.equal(demoAccount?.auth_status, 'ready', '重启后不拉起进程也应展示已授权状态');

  const inboxAfterBoot = await apiOk('GET', '/api/inbox?filter=all');
  assert.equal(inboxAfterBoot.counts.all, snapshot.totalWorks);
  assert.equal(inboxAfterBoot.counts.unread, snapshot.unreadWorks);
  assert.equal(
    inboxAfterBoot.items.find((w) => w.id === snapshot.w7Id)?.is_unread,
    false,
    '重启后 W7 仍应为已读',
  );
  assert.equal(
    inboxAfterBoot.items.find((w) => w.id === snapshot.manuscriptId)?.is_unread,
    false,
    '重启后补链归并作品仍应为已读',
  );
  assert.equal(
    inboxAfterBoot.items.find((w) => w.id === snapshot.w8Id)?.is_unread,
    true,
    '重启后 W8 仍应为未读',
  );

  const readonlySummary = await apiOk('GET', '/api/readonly/summary');
  assert.equal(readonlySummary.counts.all, snapshot.totalWorks);
  assert.equal(readonlySummary.counts.unread, snapshot.unreadWorks);

  // 在阶段 5 重放刷新，确认完全幂等
  const [replayA, replayB] = await Promise.all([
    triggerAndWait(snapshot.subAId, snapshot.queryAId),
    triggerAndWait(snapshot.subBId, snapshot.queryBId),
  ]);
  assert.equal(replayA.status, 'ok');
  assert.equal(replayB.status, 'ok');

  const inboxAfterReplay = await apiOk('GET', '/api/inbox?filter=all');
  assert.equal(inboxAfterReplay.counts.all, snapshot.totalWorks, '重放不应产生重复作品');
  assert.equal(inboxAfterReplay.counts.unread, snapshot.unreadWorks, '重放不应产生重复未读');
  assert.equal(
    inboxAfterReplay.items.find((w) => w.id === snapshot.w7Id)?.is_unread,
    false,
    '重放后 W7 仍应保持已读',
  );
  const reviewsAfterReplay = await apiOk('GET', '/api/reviews?status=pending');
  assert.equal(reviewsAfterReplay.reviews.length, 0, '重放不应重新生成已合并候选');
  console.log('    通过：重启恢复完整保留订阅、授权、作品与已读状态，阶段 5 重放完全幂等。');
} else {
  throw new Error(`未知阶段：${PHASE}`);
}
EOF
}

assert_double_start_rejected() {
  echo "==> [锁校验] 验证同一 SHIOME_DATA_DIR 运行期间禁止双启"
  local dup_log="${DATA_DIR}/double-start.log"
  local dup_status=0
  if [[ -n "${SHIOME_BIN:-}" ]]; then
    SHIOME_DATA_DIR="${DATA_DIR}" \
    SHIOME_HOST="127.0.0.1" \
    SHIOME_PORT="0" \
      timeout 10 "${SHIOME_BIN}" >"${dup_log}" 2>&1 || dup_status=$?
  else
    SHIOME_DATA_DIR="${DATA_DIR}" \
    SHIOME_HOST="127.0.0.1" \
    SHIOME_PORT="0" \
    SHIOME_WEB_DIST="${REPO_ROOT}/packages/web/dist" \
      timeout 10 node "${REPO_ROOT}/packages/server/dist/cli.js" >"${dup_log}" 2>&1 || dup_status=$?
  fi
  if [[ "${dup_status}" -eq 0 || "${dup_status}" -eq 124 ]]; then
    echo "[demo] 错误：同一状态目录并发双启未被拒绝（exit=${dup_status}），日志：" >&2
    cat "${dup_log}" >&2
    exit 1
  fi
  echo "    通过：并发双启被实例锁立即拒绝（exit=${dup_status}）。"
}

start_server "首次启动"
run_walkthrough_phase "main"
assert_double_start_rejected
stop_server

start_server "同目录重启"
run_walkthrough_phase "restart"
stop_server

echo
echo "[demo] 全部离线虚构演练步骤通过（阶段 1–5 + 持久化重启 + 重放幂等）。"
