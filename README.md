# Shiome · 潮目

个人资源订阅中心。打开一个收件箱，就能知道关注的来源更新了什么、哪些作品已经见过、哪些订阅没能检查。

**当前阶段（2026-12-19 · 真实账号与一般向普通漫画实测通过 + Suwayomi 只读桥接接入）：** 已实现可运行的 TypeScript 全栈应用、单包 Nix 构建（含 `@mtcute/wasm` 零原生编译依赖）与 NixOS 模块。后端基于 Node.js 24+（内置 `node:sqlite` WAL）与 Fastify，采用[精简版 C 来源进程池](docs/design.md#采集进程池精简版-c)；前端为 Vue 3 + TypeScript 中文界面。现已内置 **20 个来源**：**18 个真实来源**（即时频道 `telegram`；一般向普通漫画 `mangadex`、`gigaviewer`、`bangumi`、`suwayomi`；18x 漫画画廊 `ehentai`、`exhentai`、`jm`；影视榜单与目录 `javdb`、`javbus`、`javmenu`、`fanza`、`fc2`、`mgstage`、`1pondo`、`10musume`、`pacopacomama`、`caribbeancom`）与 **2 个保留可用的离线虚构演练来源**（`catalog`、`bulletin`）。

所有真实来源均采用「参考上游行为、独立实现」或独立自研（未引入 Hentai-Park 或 Venera 插件宿主与上游脚本；Telegram 由 `@mtcute/core` + `@mtcute/wasm` + `node:sqlite` 内置专用进程实现，不另装 Telegram Reader，详见[Hentai-Park 逐站点评审](docs/hentai-park-review.md)、[普通漫画接入设计](docs/design.md#普通漫画一般向连载--单行本接入设计)与[来源实测笔记](docs/sources.md)）。空库启动时**零订阅、零运行中子进程**；真实订阅在 Web 按需手动创建，只读浏览绝不触发外网请求。**验证边界（截至 2026-12-19）：** 全部 18 个真实来源均已完成离线夹具/回环/替身验证；**2026-12-13 匿名公开实测**中 8 站成功、2 站 403 归 `limited`、2 站确认页归 `confirmation_required`（不绕过）；**2026-12-17/18 真实账号实测**中 `telegram` 与 `exhentai` 均完成私网独立登录（`0700`/`0600` 落盘、日志 0 报错/0 泄漏）、冷重启免重登刷新及与 `ehentai` 昨日榜的真实跨站交集自动合并（`telegram` 命中 3 部、`exhentai` 命中 10 部），同源模板标题引发的 `pending_reviews` 噪音亦已完成治理并实网收口；**2026-12-18 普通漫画线上冒烟**中 `mangadex`、`gigaviewer`、`bangumi` 全部一次通过；`suwayomi` 已对齐 Suwayomi-Server v2.1.1867 真实 `/api/graphql` Schema 并通过离线回环验证。**尚未验证范围：** 受限匿名站在线内容解析、可选模型辅助去重及 Hermes 只读接入与任务切换。

## 快速启动与离线演练

需要 **Node.js >= 24** 与 **pnpm**（或通过 Nix 提供）。运行数据库、实例锁与会话文件必须留在仓库外（通过 `SHIOME_DATA_DIR` 指定，默认落在 `$XDG_STATE_HOME/shiome` 或 `~/.local/state/shiome`）。

```bash
# 本地构建并启动 Web 服务（默认 http://127.0.0.1:3845）
pnpm install && pnpm build
SHIOME_DATA_DIR="$(mktemp -d /tmp/shiome.XXXXXX)" pnpm start

# 或使用 Nix（当前目录若未初始化 Git，本地命令请使用 path:.）
nix develop path:.
SHIOME_DATA_DIR="$(mktemp -d /tmp/shiome-nix.XXXXXX)" nix run path:.

# 一键运行可重复离线虚构演练（阶段 1–5 + 重启持久化 + 重放幂等）
./scripts/demo.sh
```

所有来源都作为[内置模块](docs/design.md#内置来源与交付方式)随 Shiome 发布。用户在 Web 管理来源账号、频道、榜单和筛选条件。普通构建、预览与 Nix Web 仅展示 18 个真实来源，2 个虚构演练来源与演练分区仅在 Vite 开发模式（`pnpm dev:web`）可见；安装、空库启动或升级均不自动创建订阅、不拉起采集子进程、不访问外部站点。

## 安全与私网（LAN / Tailscale）使用边界

- **默认本机监听与私网访问：** 服务默认监听 `127.0.0.1:3845` 不变。当主动将 `SHIOME_HOST` 绑定到局域网或 Tailscale 地址时，可信私网设备可直接只读浏览收件箱、来源目录、订阅列表、运行状态与 `/api/readonly/summary`，创建或手动/定时刷新公开只读来源（如 `ehentai`、`javdb`、`fanza` 等），并直接在 Web 完成账号授权。
- **私网账号授权校验与非回环状态保护：** 所有 `POST /api/sources/:sourceId/auth/*` 写接口均按底层 TCP socket 对端地址校验（绝不信任 `Host`、`X-Forwarded-For`、`Forwarded` 等可伪造请求头，也不以私网地址冒充身份认证），仅放行回环（`127.0.0.0/8`、`::1`）、家庭局域网 RFC1918（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）、Tailscale CGNAT（`100.64.0.0/10`）、IPv6 ULA（`fc00::/7`，含 Tailscale IPv6）及对应 IPv4-mapped IPv6；公网、链路本地、未指定、缺失或不可解析地址一律返回 **`403 AUTH_PRIVATE_NETWORK_ONLY`** 且零子进程拉起。同时，非回环请求（含 LAN 与 Tailscale）访问 `GET /api/sources`、`PATCH /api/sources/:id`、`GET /api/runtime` 与 `GET /api/readonly/summary` 仍**不返回**正在进行的 `active_auth_session`、`active_auth_session_id` 或 2FA `hint`，仅有当前提交授权表单通过 POST 响应中的 `step` 获取进度；远程通过 HTTP 打开授权表单时，界面会展示非阻塞提示「此页使用 HTTP，请仅在可信网络或 Tailscale 连接下提交」。
- **凭据隔离与零回显：** 账号凭据与会话以 `0700` 目录 / `0600` 文件权限保存在仓库外 `SHIOME_DATA_DIR` 内；Web 界面、API 响应与服务日志永不回显凭据、Cookie、令牌或 `api_hash`；绝不读取或共用浏览器、Hermes 或 Telegram Reader 的现有会话。
- **固定主机白名单、安全外链与只读发现红线：** 每个 HTTP 来源均锁定只读 `https:` 固定允许主机白名单，手动逐跳校验重定向（最多 5 跳），拒绝用户传入任意 URL；收件箱仅对匹配来源允许白名单的公开 `https:` `metadata.url` 提供点击式「打开原站」链接（仅点击访问、不自动请求，绝不拼接敏感/私有地址或透传中转链接）；不做媒体下载、发帖或修改订阅源账号；不做任何登录绕过、验证码识别、年龄门/地区门自动点击或反爬破解，遇限制诚实返回 `limited`、`confirmation_required` 或 `auth_required`。

## 内置来源完成与限制清单

> **验证口径（2026-12-19）：** 下表区分离线夹具/回环/替身验证、**2026-12-13 匿名公开实测**、**2026-12-17/18 真实账号与普通漫画实测**的脱敏计数及状态；2 个虚构来源仅用于纯离线演练。榜单来源（如 E-Hentai、JavMenu、Bangumi）仅提取页面/接口中真实存在的正整数名次，绝不按列表位置伪造 `metadata.rank`。

| 来源 ID | 名称 / 类别 / 访问方式 | 已支持查询（严格区分榜单、目录与连载发布单元） | 验证状态 | 已知限制与未验范围 |
|---|---|---|---|---|
| `telegram` | Telegram 频道 · 即时频道 · 账号授权（专用进程） | `channel`（仅限广播频道 `@username` 或 `-100...`，非榜单；支持纯文字/隐藏链接/标签/评分线索、首页重读捕捉编辑、本地关键词过滤） | **2026-12-17/18 真实账号实测通过**：私网独立多步授权（`0700`/`0600` 落盘、日志 0 报错/0 泄漏）、冷重启免重登、连续定时/手动刷新 46+ 次；某广播频道 100 条消息提取 79 个不同 `ehentai.gallery` ID，与 `ehentai` 昨日榜实测跨站合并 **3** 部 | **仅支持广播频道（broadcast channel）**，解析到个人用户/机器人/私聊/普通群/讨论群（`megagroup`）在拉取任何消息前直接报 `invalid_query` 拒绝；支持本机回环、LAN 与 Tailscale 私网分步授权（含 2FA），非回环不外显进行中的授权步骤；启用 `NODE_USE_ENV_PROXY=1` 时可继承标准 `HTTPS_PROXY`/`HTTP_PROXY` 走 `HTTP CONNECT` 隧道并遵循 `NO_PROXY`（绝不写死代理地址，SOCKS/MTProxy 仍未内置）；`telegra.ph`/`t.me` 等中转链接不自动归并或抓取 |
| `mangadex` | MangaDex · 普通漫画 · 公开只读（普通池） | `latest_chapters`（按 `zh`/`zh-hk`/`ja`/`en` 多语与 `safe`/`suggestive` 隔离追更，支持可选 `manga_id` 单部连载追更，单话作独立 `work`）；`manga_list`（关注/评分/最近更新/最新收录与检索，绝不伪造名次） | **2026-12-18 线上冒烟通过**：`latest_chapters`（`zh,zh-hk`、`safe_suggestive`、1 页）扫到 **50 话**（简中 23 / 繁中 27，全年龄 34 / 轻度 16，0 条 18x），48 条产出跨站话级键 | 仅访问 `api.mangadex.org` 只读接口（点击外链至 `mangadex.org`），严格排除 `erotica`/`pornographic`；支持 `links.mu` Base36 安全解码与跨站话级复合键；遇 429/403 解析 `Retry-After` / `X-RateLimit-Retry-After` 归 `limited`；不下载章节图片 |
| `gigaviewer` | GigaViewer 日漫官站 · 普通漫画 · 公开只读（普通池） | `site_feed`（固定 14 个日本大社官方站群全站 RSS）；`series_feed`（单部连载 RSS 2.0 / Atom 1.0 追更，单话作独立 `work`） | **2026-12-18 线上冒烟通过**：`site_feed`（`shonenjumpplus`）扫到 **59 话**，59/59 含精确 `gigaviewer.episode` 键与官站外链 | 纯日文官站固定主机白名单（涵盖少年 Jump+、となりのヤングジャンプ、コミックDAYS、サンデーうぇぶり、くらげバンチ等 14 站），拒收任意 URL；25 位超长 `series_id`/`episode_id` 字符串保真；404 归 `invalid_query`，畸形/HTML 归 `parse_failed` |
| `bangumi` | Bangumi 漫画书目 · 普通漫画 · 公开只读（普通池） | `catalog`（`type=1, cat=1001` 评分排行/发售日期/热度）；`search`（中文关键词与标签检索，固定 `nsfw: false`）；`volumes`（单次只读请求筛选 `单行本` 卷目，零 N+1 扇出） | **2026-12-18 线上冒烟通过**：`catalog`（`sort=rank`、1 页）扫到 **30 条**漫画书目，30/30 含真实 `rank`，4 条提取出规范 `ISBN-13` | 仅访问 `api.bgm.tv` 公开 v0 只读接口（点击外链至 `bgm.tv`）；仅提取真实正整数 `rank`（`0` 不伪造）；从 `infobox` 严格校验提取 ISBN-13/ISBN-10 写入 `metadata.isbn` 与 `alternate_keys`；不适合逐话连载追更，聚焦中文书目、单行本与 ISBN 对照 |
| `suwayomi` | Suwayomi 书架桥接 · 普通漫画 · 实例配置只读（普通池） | `library_updates`（书架最新章节更新，支持按分类 ID/关键词筛选）；`manga_chapters`（按 Suwayomi 漫画数字 ID 追更，单话作独立 `work`） | **离线回环测试通过，已对齐 Suwayomi-Server v2.1.1867 真实 `/api/graphql` Schema** | 仅通过实例级环境变量 `SHIOME_SUWAYOMI_URL`（及可选 `SHIOME_SUWAYOMI_WEB_URL` / `SHIOME_SUWAYOMI_TOKEN`）注入自托管 Suwayomi 地址，绝不从网页表单接收任意 URL、不触发下载、不修改 Suwayomi 已读状态 |
| `ehentai` | E-Hentai · 漫画画廊（18x） · 公开只读（普通池） | 真实榜单 `toplist`（昨日/月/年/总）；单页 `popular`；公开列表与标签 `search`（`e-hentai.org`） | 离线夹具验证；**2026-12-13 实测**：昨日榜 2 页 100 个 ID、热门 73；**2026-12-17/18 实测**：昨日榜 100 条分别与 `telegram`（3 部）及 `exhentai`（10 部）跨站自动合并 | 纯列表 HTML 零 `gdata` POST；仅提取可靠真实名次、绝不伪造名次；强标识 `ehentai.gallery:<gid>` 剥离 token；支持 4000ms 默认页间隔与真实 IP 封禁文案（`The ban expires in ...`）退避解析；搜索在线未测 |
| `exhentai` | ExHentai · 漫画画廊（18x） · 账号授权（普通池） | 无独立榜单；支持里站 `search`、`popular`、`watched`（已关注标签）、`favorites`（只读收藏夹，`exhentai.org`） | **2026-12-17/18 真实账号实测通过**：私网独立 3 步授权（`0600` 落盘、日志 0 泄漏）、冷重启 11 小时后免重登实测 4 类只读查询全通过（`popular` 63、`search` 25、`watched` 0 合法空、`favorites` 0 合法空），88 个不同 ID 与 `ehentai` 昨日榜跨站合并 **10** 部 | 严格锁定 `exhentai.org`，绝不回退表站；Sad Panda/401 报 `auth_required`，普通 403/IP 封禁（含真实封禁倒计时文案解析）报 `limited`，空白 200 报 `parse_failed`；默认 4000ms 页间隔 |
| `jm` | 18comic / JM · 漫画画廊（18x） · 公开只读（普通池） | 真实榜单 `ranking`（日/周/月/总）；目录 `catalog`（最新分类，非榜单）；`search`（固定白名单镜像） | 离线夹具验证；**2026-12-13 实测**：HTTP 403，诚实归类 `limited` | 仅公开 Web HTML，零私有移动端加密/签名协议与图片还原；固定镜像白名单（`18comic.vip`/`18comic.org`/`jmcomic.me`）；遇 Cloudflare/403/年龄门诚实报错不绕过；线上内容解析未测 |
| `javdb` | JavDB · 影视榜单与目录 · 公开只读（普通池） | 真实榜单 `ranking`（日/周/月）；目录/条件 `tags`（多 `c<数字>`）、`video_code`、`maker`、`series`、`home`（`vft`/`vst`）；独立 `search`（`javdb.com`） | 离线夹具验证；**本轮独立实测（2026-12-13）：确认页诚实归类 `confirmation_required`（不绕过）**；34/34 原始查询形状核对匹配描述符（未迁移） | 拒绝任意 URL 与非 `c<数字>` 注入；HTTP 403 按单查询隔离（`scope: 'query'`）不停用榜单；不读取/导入 Hermes 列表，不绕过确认页/年龄门/登录墙；线上内容解析未测 |
| `javbus` | JavBus · 影视榜单与目录 · 公开只读（普通池） | 无榜单；支持有码/无码 `latest` 新作、`entity`（分类/女优/系列/制作商/发行商/导演）、`search`（`www.javbus.com`） | 离线夹具验证；**本轮独立实测（2026-12-13）：新作 2 页 60** | 不虚构榜单；不抓取详情与磁链；遇年龄门或地区驾考验证诚实报 `confirmation_required` 不绕过；404 报 `invalid_query` 不吞为空；实体列表与搜索仅离线验证 |
| `javmenu` | JavMenu · 影视榜单与目录 · 公开只读（普通池） | 真实榜单 `ranking`（有码/无码日/周/月）；目录 `latest`；`search`（`javmenu.com`） | 离线夹具验证；**本轮独立实测（2026-12-13）：周期榜 2 页 46、最新 23** | 同源白名单解析链接；仅从显式排名徽章提取真实名次、绝不伪造名次；搜索本地过滤原站回落的无关最新卡片；遇年龄门或 403/429 诚实报错；搜索仅离线验证 |
| `fanza` | FANZA · 影视榜单与目录 · 公开只读（普通池） | 真实销量榜 `ranking`（日/周/月/趋势）；目录 `catalog`（1–5 项多标签 AND，非榜单）；`search`（官方只读 GraphQL） | 离线夹具验证；**本轮独立实测（2026-12-13）：真实榜单 2 页 40 个 ID（39 条具跨站键，排名 1–40）、普通目录 24** | `RELEASE_DATE` 扫满窗口不早停；统一 `fanza:<floor>:<cid>`，仅 `av` 分区映射 `av.code`，`amateur`/`anime` 留空强标识；可能受地域限制（403 报 `limited`）；搜索与多标签组合仅离线验证 |
| `fc2` | FC2 PPV · 影视榜单与目录 · 公开只读（普通池） | 真实销量榜 `ranking`（实时/日/周/月/年）；`search`（无全站最新目录，`adult.contents.fc2.com`） | 离线夹具验证；**本轮独立实测（2026-12-13）：确认页诚实归类 `confirmation_required`（不绕过）** | 不以销量榜冒充最新目录；搜索限定结果主容器排除推荐位；登录跳转不跟随直报 `auth_required`，年龄门报 `confirmation_required`；强标识 `fc2.ppv:<digits>`；受确认页限制，线上列表解析未测 |
| `mgstage` | MGStage · 影视榜单与目录 · 公开只读（普通池） | 真实销量榜 `ranking`（HTML 日/周/月 + 频道）；目录 `catalog`（JSON 最新/人气，非榜单）；`search`（JSON） | 离线夹具验证；**本轮独立实测（2026-12-13）：HTTP 403，诚实归类 `limited`** | 严格区分 `www.mgstage.com` 榜单与 `sp.mgstage.com` 目录；地域限制/403 报 `limited`（`scope: 'source'`），年龄门报 `confirmation_required` 不绕过；线上内容解析未测 |
| `1pondo` | 一本道 (1Pondo) · 影视榜单与目录 · 公开只读（普通池） | 真实人气榜 `ranking`（日/周/月 JSON）；目录 `catalog`（有界分片 1–5 片，非榜单，`www.1pondo.tv`） | 离线夹具验证；**本轮独立实测（2026-12-13）：周榜 2 页 100、普通目录 50** | 每片约 50 条，严禁无界扫全库；支持本站纯数字分类 `UC` 与本地关键词过滤；强标识带 `1PONDO-` 前缀防碰撞；分类过滤仅离线验证 |
| `10musume` | 天然むすめ (10musume) · 影视榜单与目录 · 公开只读（普通池） | 真实人气榜 `ranking`（日/周/月 JSON）；目录 `catalog`（有界分片 1–5 片，非榜单，`www.10musume.com`） | 离线夹具验证；**本轮独立实测（2026-12-13）：周榜 50、普通目录 50** | 同 D2Pass JSON 边界（残缺分片报 `parse_failed`，后续分片 404 保首批报 `unreachable`）；强标识带 `10MUSUME-` 前缀；分类过滤仅离线验证 |
| `pacopacomama` | パコパコママ (Pacopacomama) · 影视榜单与目录 · 公开只读（普通池） | 真实人气榜 `ranking`（日/周/月 JSON）；目录 `catalog`（有界分片 1–5 片，非榜单，`www.pacopacomama.com`） | 离线夹具验证；**本轮独立实测（2026-12-13）：周榜 50、普通目录 50** | 同 D2Pass JSON 边界（分类 ID 保留本站归属，不跨站混用）；强标识带 `PACO-` 前缀；分类过滤仅离线验证 |
| `caribbeancom` | Caribbeancom (加勒比) · 影视榜单与目录 · 公开只读（普通池） | 真实榜单 `ranking`（周/月 HTML）；目录 `catalog`（最新/纯数字分类，非榜单）；`search`（EUC-JP，`www.caribbeancom.com`） | 离线夹具验证；**本轮独立实测（2026-12-13）：周榜 50、普通目录 30** | 内置 `TextDecoder('euc-jp')` 编解码，无法编码为 EUC-JP 的关键词报 `invalid_query`；强标识带 `CARIB-` 前缀；EUC-JP 搜索仅离线验证 |
| `catalog` | 潮汐目录 · 离线演练 · 公开虚构（普通池） | 虚构 `ranking`（周/月/新锐）、`topic`（主题检索） | 离线演练与自动化测试通过 | 纯离线虚构演练来源，无外网主机，不访问任何真实站点（供 `./scripts/demo.sh` 与界面演练使用） |
| `bulletin` | 汐信简报 · 离线演练 · 账号虚构（专用进程） | 虚构 `channel`（增量读取，支持纯文字与合集消息） | 离线演练与自动化测试通过 | 纯离线虚构演练来源，无外网主机，不访问真实站点（用于演练多步授权、专用进程与分页故障恢复） |

## 一个具体例子

你关注某个作者，也订阅了一个站点的周榜。同一部作品同时出现在两处，收件箱只显示一次，并注明两个命中原因。周榜下一次刷新失败时，旧结果仍然可见，页面显示上次成功时间，不能把这次失败算成“没有更新”。

Shiome 自己管理订阅、调度和刷新进度，不依赖 Hermes 或模型在线。下载、转存、整理和阅读播放继续交给现有工具。

### 给 Agent 的只读接口

与网页共用同一服务。下面的 GET 只读已保存的结果，不会访问来源、标记已读或启动下载。示例 ID 均为虚构。

| 目的 | GET 路径 | 返回内容 |
|---|---|---|
| 发现支持的查询 | `/api/readonly/sources` | 非演练来源、查询类型、字段说明与暂停状态，不含账号 |
| 检查订阅 | `/api/readonly/status` | 调度状态、全局计数、各查询的 ID、启停、周期、最近成功时间和检查范围，不含作品或实际查询条件 |
| 排查某次检查 | `/api/readonly/status?query_id=7` | 指定查询状态和最近五次检查，错误只返回错误码 |
| 查某个来源的作品 | `/api/readonly/inbox?source_id=suwayomi&filter=all&search=示例` | 按作品分页，只显示该来源中匹配条件的命中，支持用 `query_id` 收窄 |
| 按频道消息计数 | `/api/readonly/telegram?query_id=7&after_id=120` | 消息编号、媒体标志和关联作品状态，见下节 |

收件箱必填 `source_id`，不接受 Telegram。默认 `filter=unread`；`new` 含已读新增，`baseline` 是基线，另有 `read`、`all`。标题检索只匹配该命中的标题、系列名或原名，不搜索链接和同一作品的其他来源。`limit` 为 1–200（默认 50），`offset` 按作品数递增，直到达到 `total`。查询未启用、检查失败或仅有部分结果时，空页不能证明没有更新。

原来的 `/api/readonly/summary` 和 `/api/inbox` 供完整视图使用，可能附带其他来源的命中。不要把完整响应直接传给模型。

### 核对 Telegram 旧进度

在「订阅管理 → Telegram 频道 → 按消息核对」填入同一频道上次检查到的消息 ID，查看其后已收录的消息（填 `0` 查看全部）。首次同步的基线不算未读，所以交接时不能只看未读摘要。

也可选取旧整理账本 `.organize-state.json`。浏览器按数字频道 ID 匹配，用 `checked_id` 查看后续消息，再用该查询全部已存消息比对等待、已受理、失败、跳过四类记录。文件不上传，不需要在服务端挂载旧目录。**未见**只表示 Shiome 没有对应命中，不证明文件没下载。核对不会访问 Telegram、改已读、推进进度或补交任务。

只读客户端使用 `GET /api/readonly/telegram?query_id=7&after_id=120&limit=200`（虚构示例）。按消息 ID 升序返回严格大于 `after_id`（默认 0）的记录。将 `next_after_id` 传给下一页，直到它为 `null`；每页 1–200 条。先看最近刷新和筛选情况，分页游标不等于成功检查点。见[核对口径](docs/design.md#telegram-消息核对已决定)。

对于需要完整原文与隐藏链接的私网内部消费者，另提供私网限定的 `GET /api/internal/telegram/messages?query_id=7&after_id=120&limit=100`（`limit` 1–500，默认 100；按 `message_id` 升序返回原始正文、`hidden_links` 与网页预览 `media`，并受与账号授权相同的私网 socket 校验保护，非私网返回 `403 AUTH_PRIVATE_NETWORK_ONLY`）。该原始表与 `/api/readonly/*` 及 `work_keys` 严格隔离，不会向只读摘要或强标识泄漏原站 token 与完整正文。

## 本地开发、构建与测试

```bash
pnpm install
pnpm build       # 构建 @shiome/shared、@shiome/sources、@shiome/server、@shiome/web
pnpm typecheck   # 全工作区 TypeScript / vue-tsc 类型检查
pnpm test        # Vitest 离线自动化测试（均使用 /tmp 临时目录）
```

前后端热重载开发模式（分两个终端运行）：

```bash
# 终端 1：后端 API（监听 127.0.0.1:3845）
SHIOME_DATA_DIR="$(mktemp -d /tmp/shiome-dev.XXXXXX)" pnpm dev:server

# 终端 2：Vite 前端（默认 http://localhost:5173，自动代理 /api 到 127.0.0.1:3845）
pnpm dev:web
```

可用环境变量：`SHIOME_DATA_DIR`、`SHIOME_HOST`（默认 `127.0.0.1`）、`SHIOME_PORT`（默认 `3845`）、`SHIOME_WEB_DIST`、`SHIOME_POOL_MAX_SLOTS`（默认 `4`）、`SHIOME_POOL_IDLE_TTL_MS`（默认 `600000`）、`SHIOME_POLL_INTERVAL_MS`（默认 `5000`）、以及可选的 `SHIOME_SUWAYOMI_URL` / `SHIOME_SUWAYOMI_WEB_URL` / `SHIOME_SUWAYOMI_TOKEN`。

## Nix 与 NixOS

本仓库提供 `flake.nix`，输出包含 `devShells`、`packages.<system>.default`、`apps.<system>.default` 与 `nixosModules.default`。单一自包含包采用 `stdenvNoCC` 离线构建，包含主进程、采集子进程入口、全部 20 个内置来源（含 `@mtcute/wasm` WebAssembly 加密模块，零 `.node` 原生编译依赖）与静态 Web 资源。

> **提示：** 若当前工作目录尚未初始化 Git 仓库，请在本地执行 Nix 命令时使用 `path:.`（例如 `nix build path:.`、`nix run path:.`、`nix develop path:.`）。

```bash
# 进入开发环境（提供 Node 24+、pnpm、sqlite3）
nix develop path:.

# 构建单一自包含包（主进程、采集子进程入口、内置来源与静态 Web 资源）
nix build path:.

# 直接运行（将运行数据放在仓库外）
SHIOME_DATA_DIR="$(mktemp -d /tmp/shiome-nix.XXXXXX)" nix run path:.
```

### 外部系统代理环境变量说明

- Nix 包装脚本默认启用 `NODE_USE_ENV_PROXY=1`，以便外部环境按需传入标准系统代理环境变量（`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`）时，Node.js 内置 HTTP/HTTPS 客户端可直接生效。本地直接运行 `pnpm start` 时也可自行设置 `NODE_USE_ENV_PROXY=1`。
- **产品代码、脚本与 Nix 配置绝不写死任何主机或代理地址。** 在 NixOS 服务中，宿主如需走代理，可通过 `systemd.services.shiome.environment` 或 `systemd.services.shiome.serviceConfig.EnvironmentFile` 从外部传入。
- **Telegram 传输与代理说明：** `telegram` 来源底层采用 `@fuman/node` 原始 MTProto TCP 传输；当设置 `NODE_USE_ENV_PROXY=1`（或 `true`）且存在标准 `HTTPS_PROXY` / `HTTP_PROXY` 环境变量时，会自动通过 `HTTP/1.1 CONNECT` 隧道连接 Telegram 数据中心并遵循 `NO_PROXY` 规则（绝不写死任何主机或代理地址）。暂未内置 SOCKS（如 `socks5://`）或 MTProxy 协议，若需使用此类代理仍需依靠外部网络路由或 HTTP 代理转换层。

### NixOS 模块示例

在 NixOS 配置中引入 `shiome.nixosModules.default`（单 systemd 服务 `shiome.service`，使用 `DynamicUser`、`StateDirectory` 与 `KillMode = "control-group"`，确保主进程退出时同步回收子进程；当前仅通过纯配置 `nix eval` 验证，尚未实际部署运行）：

```nix
{
  imports = [ inputs.shiome.nixosModules.default ];

  services.shiome = {
    enable = true;
    host = "127.0.0.1";
    port = 3845;
    stateDir = "/var/lib/shiome";
    dynamicUser = true; # 设为 false 可使用静态系统用户 shiome，便于直接迁移或备份 stateDir
    poolMaxSlots = 4;
    poolIdleTtlMs = 600000;
    pollIntervalMs = 5000;
    openFirewall = false;
    environment = {
      # 可选：按宿主环境注入标准代理变量或 SHIOME_SUWAYOMI_URL / SHIOME_SUWAYOMI_WEB_URL
    };
  };
}
```

## 可重复离线虚构演练

### 1. 一键自动化脚本

```bash
# 使用工作区构建产物执行完整演练（阶段 1–5 + 同目录重启 + 重放幂等）
./scripts/demo.sh

# 也可直接验证 Nix 构建产物
SHIOME_BIN=./result/bin/shiome ./scripts/demo.sh
```

脚本会在 `/tmp/shiome-demo.XXXXXX` 下启动临时实例，完整验证空库零常驻进程、登录授权、基线建库、W7 跨来源合并与共享已读、分页中途失效与有效空列表对照、重新授权重叠恢复新增 W8、补链归并、同名候选确认合并，以及重启后的持久化与重放幂等，结束后自动清理临时目录（设置 `KEEP_DEMO_DATA=1` 可保留查看）。

### 2. Web 界面交互演练（仅 Vite 开发模式）

普通运行（默认 `http://127.0.0.1:3845`）的 Web 界面不显示离线演练分区；如需直接验证普通或 Nix 构建产物，请使用上方的 `./scripts/demo.sh`。浏览器交互演练请按上方「本地开发、构建与测试」启动 `pnpm dev:server` 与 `pnpm dev:web`（Vite 默认端口 `5173`）：

1. 打开 `http://localhost:5173`，在 **来源与账号** 可见 17 个内置真实来源（含即时频道、普通漫画、漫画画廊（18x）与影视榜单与目录）；切换至 **离线演练** 分类标签（或在「全部」下展开离线演练分区）可见 `catalog`「潮汐目录」与 `bulletin`「汐信简报」，此时无订阅、无运行中的采集子进程。
2. 在 **离线演练** 分类下点击 `bulletin` 卡片上的 **授权账号**：账号填写 `demo-account`，演示验证码输入 `246810`（输入 `000000` 可体验二次确认流程）。
3. 点击来源卡片上的查询类型快捷按钮直接打开预选的新建订阅表单（也可在 **订阅管理** 手动新建；点击快捷按钮仅预填来源与查询类型，不自动创建订阅或发起请求），提交两条订阅：
   - 订阅 A：点击 `bulletin` 的 **+ 订阅频道** → `harbor-watch`（选择 `demo-account`）。
   - 订阅 B：点击 `catalog` 的 **+ 周期榜单** → `weekly`（本周精选）。
4. 在 **来源与账号** 的 **离线演练** 分区下方依次切换阶段 1 → 5，并在 **订阅管理** 点击刷新：
   - **阶段 1（基线存量）：** 建立 6 部基线作品，收件箱未读数为 0。
   - **阶段 2（跨来源命中）：** 两边同时命中《潮汐图谱》（`catalog.gallery:0007`），合并为 1 条未读并展示两个命中原因；在一边标已读后另一边同步已读。
   - **阶段 3（分页失效与空列表对照）：** `bulletin` 第 1 批写入《暗流速写》后在第 2 页返回 `auth_required` 且保留上次成功时间；`catalog` 返回有效空列表并正常成功。
   - **阶段 4（重叠恢复）：** 重新授权 `demo-account` 后刷新，重叠重读已见作品并从第 2 页补齐《远港星图》，已读状态保持不变。
   - **阶段 5（补链归并与候选核对）：** 《静海测绘手稿》补齐标识后自动归并；同名无标识的《黑潮航海志》进入 **待核对**，人工确认后才合并。

## 从这里开始

- [第一版设计](docs/design.md) — 已决定的范围、技术选型与待验证的设计。
- [术语表](GLOSSARY.md) — 订阅、查询、作品、来源条目与命中。
- [来源模块接口草案](docs/source-interface.md) — 账号连接、分页、成功进度和失败语义。
- [数据库模型草案](docs/data-model.md) — 如何记录命中、合并作品和恢复刷新。
- [首个实现计划](docs/implementation-plan.md) — 如何验证两个来源和一个收件箱。
- [启动 prompt](START.md) — 首次设计评审的原始任务。
- [Hermes 现状与迁移边界](docs/hermes.md) — 现有任务、账号归属、可复用的代码。
- [来源实测笔记](docs/sources.md) — 标签、分页、日期、排行、`mtcute` 选型、强标识与跨站去重边界。
- [Hentai-Park 逐站点评审](docs/hentai-park-review.md) — 锁定提交 `4167a89c` 的逐站静态评审与独立实现规格。
- [协作约定](AGENTS.md) — 在此目录工作的 Agent 共用。
