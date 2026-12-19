# Hentai-Park 上游评审与 Stage 2 实现规格

> **评审基线 · 2026-12-13（纯静态代码审查，未执行任何上游脚本）：** 锁定 `twobirdsfly/Hentai-Park` 提交 [`4167a89c0f0fc06c6437315b20294fd934004dd9`](https://github.com/twobirdsfly/Hentai-Park/tree/4167a89c0f0fc06c6437315b20294fd934004dd9)，结合 41 场景离线回放（`results.json`）与 [来源实测笔记](sources.md)（2026-12-12/13）。文中端点与页面结构仅反映核验日期下的现状，不作为站点永久保证。

---

## 1. 评审原则、许可与统一约束

### 1.1 综合取舍与许可说明

- **策略结论**：目标 10 组来源均采用**「参考上游行为、独立实现」**（以 Shiome 内置 TypeScript 模块实现，不引入 `assets/runtime/park_runtime.js` 或上游插件脚本）。
- **评估依据（多因素综合，而非单一许可原因）**：
  1. **架构与宿主耦合**：上游脚本强依赖 `Park` 运行时、无头浏览器自动回退（`park_runtime.js#L193-L315`）及详情/下载/磁链/互动等非发现链路，无法直接满足 Shiome 轻量化发现订阅接口。
  2. **访问合规红线**：上游多站包含年龄确认/地区验证自动交互、会话导入或私有移动端协议；Shiome **严禁**复用上游登录、认证、反爬或访问限制绕过逻辑，所有来源仅使用**公开正常访问的 HTML 或官方公开只读接口**，遇限制诚实返回对应错误码。
  3. **刷新契约差异**：上游普遍存在 404/容器骨架变化误判为空列表、榜单追加批量元数据、不同入口 ID 不一致、无界扫全库或缺失目标查询入口等问题。
  4. **许可因素**：上游声明 `AGPL-3.0-only`（`LICENSE`、`docs/DEVELOPMENT.md#L194-L196`），Telegram 插件另依赖 `GPL-3.0` 的 `@mtproto/core@6.3.0`（`docs/SOURCE_API.md#L783-L792`）。直接整合上游源码会引入对应源码提供与署名合规维护成本，作为评估因素之一促使团队优先独立实现。

### 1.2 跨站强标识与错误语义基线

- **强标识命名空间**（外部 ID 均为字符串、保留前导零；证据不足时留空 `key`，严禁以标题、模糊文本或 `telegra.ph` 等中转链接伪造强标识）：
  - `ehentai.gallery:<gid>`（纯数字，剥离 10 位访问 token；E-Hentai / ExHentai / Telegram 共用）
  - `jm.album:<digits>`（纯数字，去 `JM` 前缀；JM / Telegram 共用）
  - `av.code:<CODE>`（大写标准番号如 `SSIS-001`、`300MIUM-1024`；原厂无码强制带厂牌前缀防碰撞：`1PONDO-`、`10MUSUME-`、`PACO-`、`CARIB-`）
  - `fc2.ppv:<digits>`（纯数字，去 `FC2-PPV-` 前缀；FC2 / JavDB / JavMenu / JavBus / Telegram 共用）
- **统一错误码边界**（对齐 `@shiome/shared` `ERROR_CODES`）：
  - `auth_required`：仅在缺少本地账号凭据，或收到明确未登录/无权限信号（HTTP 401、明确登录页/跳转、Sad Panda `image/*`）时触发；**普通 HTTP 403 与无明确信号的空响应体均不得单独推断为账号过期**。
  - `confirmation_required`：检测到年龄门、内容警告或人机/地区确认页时立即停止并返回，绝不自动交互绕过。
  - `limited`：HTTP 403、HTTP 429（解析 `Retry-After`）、Cloudflare 拦截、IP/地域封禁或账号限流；按真实影响面细化 `scope`（`query` / `account` / `source`）。
  - `unreachable`：DNS/TLS/连接失败、超时、HTTP 5xx 或无法解释的断流空响应。
  - `parse_failed`：DOM/JSON/GraphQL 结构变更、列表容器有卡片但有效解析为 0、无明确空结果提示的 0 条、编码/分片校验异常。
  - `invalid_query` / `invalid_checkpoint`：非法查询参数、目录/实体/分类页 404（不得吞成空列表）、不兼容游标。

---

## 2. 逐站点评审总表

| 来源（Shiome 规划 `id`） | 上游文件（`4167a89`） | 能力范围（严格区分榜单 / 目录 / 搜索） | 上游主要风险与排除项 | 决策 |
|---|---|---|---|---|
| **E-Hentai** (`ehentai`, public) | `ehentai.js` (`L50-L60`, `L228-L256`, `L333-L467`) | **真实周期榜** `toplist`、**热门** `popular`、**最新/搜索** `search` | 榜单追加 `gdata` POST（`results.json` `EH-ranking` 26 条耗 3 RPC）；`gdata` 失败静默变空（`EH-all-err`）；正则盲扫漏检结构变更（`EH-structure`）；ID 含 token；排除写操作 `interaction`（`L134-L192`）、详情/图片下载 | 参考行为独立实现 |
| **ExHentai** (`exhentai`, account) | `ehentai.js` (`L194-L226`, `L298-L319`, `L424-L435`) | **里站热门** `popular`、**里站最新/搜索** `search`（不虚构里站榜单） | 上游 `toplist` 硬编码回退 `e-hentai.org`（`L432`）；`status()` 不验远端（`L222-L225`）；仅判 `!body.trim()` 漏判 Sad Panda `image/gif` 且易把普通空体误判过期 | 参考行为独立实现（与表站拆源） |
| **18comic / JM** (`jm`, public) | `jm.js` (`L29-L160`, `L404-L467`) | 公开可读的**日/周/月/总榜**、`latest` 分类目录、`search` | 上游使用私有移动端加密/签名协议并在 `init()` 中探测外链/IP 与下载 1KB 封面（`L174-L328`）；403 错归为 `NETWORK`（`L335`）；排除私有协议、图片还原与详情/评论 | 参考行为独立实现（仅公开只读 Web HTML） |
| **JavBus** (`javbus`, public) | `metadata-javbus.js` (`L112-L218`) | **无榜单**；有码/无码新作、分类 `genre`、实体页（女优/系列/制作商/发行商/导演）、`search` | 上游含地区/年龄验证自动交互（`L7-L99`）；404 与空 `#waterfall` 骨架均被当有效空列表（`JB-404`/`JB-skeleton`）；缺实体列表入口；排除详情与磁链 AJAX | 参考行为独立实现 |
| **JavDB** (`javdb`, public) | `metadata-javdb.js` (`L27-L131`) | 补齐 **6 类入口**：`rankings`（日/周/月榜）、`tags`（多参数 `c<数字>`）、`video_codes`、`makers`、`series`、`home`（`/?vft=`），另配独立 `search` | 上游缺失上述 5 类入口；含年龄门自动交互（`L8-L14`）；404 与空 `.movie-list` 骨架被当空列表（`JDB-404`/`JDB-skeleton`）；403 未按单查询隔离；排除详情与磁链 | 参考行为独立实现 |
| **FANZA** (`fanza`, public) | `catalog-fanza.js` (`L15-L84`, `L153-L229`) | **真实周期销量榜**（`ppvContentRanking`）与**普通最新/多标签 AND 分类目录/搜索**（`legacySearchPPV`） | 目录（`AV:<cid>`）与榜单（`<cid>`）ID 不一致；分类榜不支持多标签 AND 与 `RELEASE_DATE`（`F-genre-multi`/`F-genre-by-date`）；`RELEASE_DATE` 存在跨页日期乱序；排除女优榜、评论与详情 | 参考行为独立实现 |
| **JavMenu** (`javmenu`, public) | `catalog-javmenu.js` (`L6-L82`, `L128-L143`) | **真实站内周期榜**（日/周/月）、**普通最新/分类目录**、`search` | 榜单正则硬编码绝对主机（`L133`）；列表/榜单漏检年龄门；搜索无匹配时原站回落最新片需本地过滤（`L72-L75`）；排除详情 | 参考行为独立实现 |
| **原厂四站** (`1pondo` / `10musume` / `pacopacomama` / `caribbeancom`, public) | `catalog-studios.js` (`L14-L193`, `L269-L314`) | **真实官方人气榜**（周/月）与**普通最新/分类目录**（加勒比另支持搜索） | 稀疏筛选无界扫全库分片（`S-nomatch` 达 8 RPC）；榜单丢站点前缀致 ID 不一致（`L292`/`L306` vs `L92`/`L168`）；加勒比需 EUC-JP 编解码；排除女优榜、评论与详情 | 参考行为独立实现（按站拆 4 源） |
| **FC2** (`fc2`, public) | `catalog-fc2.js` (`L41-L100`, `L173-L217`) | **真实 PPV 销量榜**（实时/日/周/月/年）与 **`search`**（**无真实最新目录**） | 上游以销量榜充当 `feed`；含年龄门自动交互（`L15-L20`）与账号登录；榜单页漏检登录跳转与年龄门；搜索扫全页链接易误抓推荐位；排除卖家榜、评论与详情 | 参考行为独立实现 |
| **MGStage** (`mgstage`, public) | `catalog-mgs.js` (`L15-L70`, `L123-L140`) | **真实官方销量榜**（HTML 日/周/月 + 频道）与**普通最新/热门目录/搜索**（JSON） | 含年龄门自动交互（`L15-L19`）；榜单页漏检年龄门；JSON 目录未统一地域 403 为 `limited`；排除详情与样张 | 参考行为独立实现 |
| **Telegram** (`telegram`, account, dedicated) | `telegram_entry.mjs`（见 `sources.md#L70`、`index.json#L716-L724`、`SOURCE_API.md#L783-L792`） | 频道历史增量订阅、纯文字/隐藏链接/标签/评分线索提取与中转链接分离 | `telegram_entry.mjs#L375-L385`（授权读取）与 `#L560-L590`（公开预览）均过滤纯文字消息；`windowed` 浏览缺乏编辑回扫与游标覆盖语义；GPL-3.0 `@mtproto/core` 叠加 AGPL | **完全排除**，由 `mtcute` 独立自研 |

> **注（`results.json` 代号对照）**：41 场景离线回放中 `JM-*` 对应 **`catalog-javmenu.js`（JavMenu）**，而非 `jm.js`（禁漫天堂）；`DL-*`/`TR-*` 对应不在本轮接入范围的 DLsite 与虎之穴。

---

## 3. Stage 2 各站点精简实现规格与测试要点

> **共用要求**：所有来源严格限制在 `allowed_hosts` 白名单内使用 `https:`，不接受用户传入任意 URL；重定向手动逐跳校验（<=5 跳）；拦截媒体二进制下载；排行榜与可能跨页乱序的目录统一返回 `coverage: 'window', checkpoint: null`，按 `limit_pages` / `limit_chunks` 全扫窗口并依靠核心强标识去重，**绝不因遇到旧日期提前停止**。

### 3.1 E-Hentai (`ehentai`) 与 ExHentai (`exhentai`)

- **隔离与白名单**：
  - `ehentai`（`public`）：`['e-hentai.org']`（严禁请求 `api.e-hentai.org` 或详情页）。
  - `exhentai`（`account`）：`['exhentai.org']`（**严禁包含 `e-hentai.org`，绝不允许静默回退或拿表站数据冒充里站**）。
- **只读端点与查询**：
  - `ehentai`：`toplist` -> `GET /toplist.php?tl=<15|13|12|11>[&p=<page-1>]`（默认 2 页覆盖前 100 名）；`popular` -> `GET /popular`；`search` -> `GET /?f_search=&f_cats=&advsearch=1&f_srdd=&f_spf=&f_spt=&f_sto=&next=<gid>`。
  - `exhentai`：`popular` -> `GET /popular`；`search` -> `GET /?f_search=&f_cats=&...&f_sh=&next=<gid>`（无独立榜单）。凭据仅本机 loopback 录入并 0o600 落盘，授权校验须实时访问 `https://exhentai.org/` 验证出现合法 HTML 列表容器后才标 `ready`。
- **解析、错误语义与测试要点**：
  - 纯 HTML 列表解析（零 `gdata` POST）：兼容 `toplist.php` 表格 `table.itg tr` 与主站/里站 `table.itg` / `div.itg.gld` 列表布局，直接提取 `gid`（剥离 10 位 token）、标题、分类、日期、列表标签与页数。
  - **ExHentai 错误语义**：缺少本地凭据、HTTP 401、Sad Panda `image/*` 响应或明确无里站权限提示 -> `auth_required`（`scope: 'account'`）；**普通 HTTP 403 / 429 / IP 临时封禁 -> `limited`（绝不误判账号过期）**；**无明确未登录信号的空响应体 -> `parse_failed` 或 `unreachable`（不得单凭空体判账号过期）**；内容警告页 -> `confirmation_required`。
  - 有效空结果须命中明确空提示（如 `No unfiltered results` / `No hits found`）且卡片数为 0，否则 0 条一律 `parse_failed`。
  - 标识：`EntryItem.id = "<sourceId>:<gid>"`，`WorkKey = ehentai.gallery:<gid>`。

### 3.2 18comic / JM (`jm`)

- **访问原则（硬性约束）**：**严禁采用上游的私有移动端签名、加密/解密协议或启动期探活**；仅通过公开正常访问的 Web HTML 列表/榜单/搜索页面实现只读发现。
- **白名单与只读端点**：固定公开 Web 主机白名单（如 `['18comic.vip', '18comic.org']` 等明确公开只读站点域，不拉取外部动态域名列表、不下载媒体）；
  - `ranking`（日榜 / 周榜 / 月榜 / 总榜）：公开周期排行列表页（`t=t` / `t=w` / `t=m` / `t=a` 等公开时间范围参数 + `o=mv` + `page=<p>`，`coverage: 'window'`）；
  - `latest`（最新/分类列表）：公开分类/最新目录页（`o=mr` 等排序 + `page=<p>`）；
  - `search`（搜索与分页）：公开搜索页（关键词、排序与 `page=<p>`）。
- **解析、错误语义与测试要点**：
  - 从公开列表卡片提取专辑数字 ID（校验 `/^\d{3,9}$/`）、标题、作者/分类与更新时间；`EntryItem.id = "jm:<id>"`，`WorkKey = jm.album:<id>`。
  - 遇到 Cloudflare、人机验证或 HTTP 403/429 时**诚实返回 `limited` 或 `confirmation_required`**（绝不绕过、不回退私有加密接口）；有效空结果须有明确无结果文案，否则 0 条报 `parse_failed`。

### 3.3 JavBus (`javbus`)

- **白名单**：`['www.javbus.com', 'javbus.com']`。
- **只读端点（无榜单）**：
  - `latest`：`GET /[uncensored/][page/<p>]?magnet=<all|exist>`
  - `genre`：`GET /[uncensored/]genre/<genre_id>[/<p>]?magnet=<all|exist>`（`genre_id` 校验 `/^[a-z0-9_-]{1,32}$/i`）
  - `entity`：`GET /[uncensored/]<star|series|studio|label|director>/<entity_id>[/<p>]?magnet=<all|exist>`
  - `search`：`GET /[uncensored/]search/<encodeURIComponent(keyword)>[/<p>]?magnet=<all|exist>`
- **解析、错误语义与测试要点**：
  - 卡片 `#waterfall a.movie-box`，提取同源路径 `/<id>`、标题、首个 `<date>` 为番号、次个 `<date>` 为 `published`；分页查 `#next` / `.pagination li.active + li a`。
  - 遇年龄确认或地区验证页一律返回 `confirmation_required`（严禁自动绕过）；403/429 -> `limited`；目录/分类/实体页 404 -> `invalid_query`（不吞为空）；`#waterfall` 含未解析卡片或无明确 `.alert`/`.not-found` 空提示时 0 条报 `parse_failed`。
  - 标识：`EntryItem.id = "javbus:<id>"`，`WorkKey` 经 `normalizeAvKey(code)` 映射。

### 3.4 JavDB (`javdb`)

- **白名单**：`['javdb.com', 'www.javdb.com']`。
- **6 类合法结构化查询 + 独立 `search`**（严禁接收任意 URL，不读/导入真实订阅，保留站点原意）：
  1. `tags`（多参数 `c<数字>` 组合）：`GET /tags[/<uncensored|western|fc2>]?<cN=...>&[vft=...&][vst=...&]page=<p>`（严格校验每个标签键匹配 `/^c\d{1,3}$/` 且值匹配 `/^[0-9a-z,_-]{1,64}$/i`，拒绝未知参数）。
  2. `video_codes`（番号前缀）：`GET /video_codes/<prefix>?[f=<filter>&]page=<p>`（`prefix` 校验 `/^[A-Za-z0-9_-]{1,32}$/`，`f` 限白名单：`all`/`download`/`cnsub`/`preview`/`playable`/`single`）。
  3. `makers`（制作商）：`GET /makers/<id>?[f=<filter>&]page=<p>`（`id` 校验 `/^[A-Za-z0-9_-]{1,64}$/`）。
  4. `series`（系列）：`GET /series/<id>?[f=<filter>&]page=<p>`（`id` 校验 `/^[A-Za-z0-9_-]{1,64}$/`）。
  5. `rankings`（真实日/周/月榜）：`GET /rankings/<type>?p=<daily|weekly|monthly>[&t=<censored|uncensored|western>][&page=<page>]`（`type` 校验 `/^[a-z0-9_-]{1,32}$/i`，`coverage: 'window'`）。
  6. `home`（首页及分区 `/?vft=`）：`GET /[<censored|uncensored|western|fc2>]?[vft=...&][vst=...&]page=<p>`（`vft`/`vst` 校验 `/^[0-9a-z_-]{1,16}$/i`）。
  7. `search`（独立搜索）：`GET /search?q=<kw>&f=<filter>&page=<p>`。
- **解析、错误语义与测试要点**：
  - 卡片 `.movie-list a.box[href*="/v/"]`：取站内短码 `vid`、`.video-title strong` 番号、标题、`.meta` 发布日期与 `.score .value` 评分；分页 `a.pagination-next:not([disabled]), a[rel="next"]`。
  - 年龄弹窗 -> `confirmation_required`；登录跳转/登录表单页 -> `auth_required`（`scope: 'query'`）；**403/429 -> `limited` 且 `scope: 'query'`**（保证搜索 403 不影响同站榜单）；404 -> `invalid_query`；无明确 `.empty-message` 或 `.movie-list` 内有未解析卡片 -> `parse_failed`。
  - 标识：`EntryItem.id = "javdb:<vid>"`，`WorkKey` 经 `normalizeAvKey(code)` 映射。

### 3.5 FANZA (`fanza`)

- **白名单**：`['api.video.dmm.co.jp']`（官方公开只读 GraphQL 接口，带 `Referer`/`Origin: https://video.dmm.co.jp` 与 `Fanza-Device: BROWSER`）。
- **查询类型（严格区分榜单与目录）**：
  1. `ranking`（真实官方周期销量榜 — `ppvContentRanking`）：`floor`（`AV`/`AMATEUR`/`ANIME`）、`period`（`trending`/`daily`/`weekly`/`monthly`）、`limit_pages`（每页 20 条，`offset=(page-1)*20`）。
  2. `catalog`（普通最新/多标签 AND 分类目录 — `legacySearchPPV`）：`floor`、`sort`（`RELEASE_DATE`/`SALES_RANK_SCORE`/`SALES_COUNT`/`REVIEW_RANK_SCORE`）、`genre_ids`（可选逗号分隔数字 ID，上限 5 个，组合 `filter: { genreIds: { ids, op: "AND" } }`）、`limit_pages`（每页 24 条）。**`RELEASE_DATE` 跨页日期可能倒挂，必须全扫 `limit_pages` 窗口，严禁按日期早停。**
  3. `search`（关键词搜索 — `legacySearchPPV`）：同上附加 `queryWord`。
- **解析、错误语义与测试要点**：
  - 统一 `EntryItem.id = "fanza:<floor>:<cid>"`（修复上游榜单与目录 ID 不一致）；仅对符合规则的 `AV` CID 经 `normalizeAvKey(cid, 'fanza')` 产出 `av.code`，不确定的 `AMATEUR`/`ANIME` 留空 `key`。
  - 真实周期榜第 1 页为空或含 `data.errors` 报 `parse_failed`（403/429 报 `limited`）；`legacySearchPPV` 仅无错误且 `contents: []` 才算有效空。

### 3.6 JavMenu (`javmenu`)

- **白名单**：`['javmenu.com', 'www.javmenu.com']`。
- **查询类型**：
  1. `ranking`（真实站内周期榜）：`GET /zh/rank/censored/<day|week|month>`（单页，`coverage: 'window'`）。
  2. `latest`（最新/分类目录）：`GET /zh/<censored|uncensored|western|fc2>/filter?page=<p>&order=<order>&sort=<sort>[&c=<genre_id>]`。
  3. `search`（搜索）：`GET /zh/search?wd=<kw>&page=<p>&order=<order>&sort=<sort>`。
- **解析、错误语义与测试要点**：
  - 统一先 `new URL(href, base)` 校验同源再解析 `/zh/<slug>`，消除绝对主机硬编码；全页面统一检测年龄门（`confirmation_required`）。
  - 搜索保留本地关键词过滤（剔除原站无匹配时回落的无关最新片），过滤前仍须校验原页面卡片结构以防改版漏报 `parse_failed`；过滤后 0 命中即 `hasNext = false`。
  - 标识：`EntryItem.id = "javmenu:<CODE>"`，`WorkKey = normalizeAvKey(code)`。

### 3.7 原厂四站（`1pondo`、`10musume`、`pacopacomama`、`caribbeancom`）

- **拆分为 4 个独立来源**（单站单主机白名单，故障与限流隔离）：
  - D2Pass JSON 三站：`1pondo`（`www.1pondo.tv`）、`10musume`（`www.10musume.com`）、`pacopacomama`（`www.pacopacomama.com`）。
    - `ranking`（真实官方人气榜）：`GET /dyn/phpauto/movie_lists/list_<weekly|monthly>_0.json`（单页，0 条报 `parse_failed`）。
    - `latest`（有界分片最新目录）：顺序拉取 `/dyn/phpauto/movie_lists/list_newest_<offset>.json`（每片约 50 条），强制限制 `limit_chunks`（默认 2、上限 6，**严禁无界扫全库**），支持本地按 `UC`（数字分类 ID）与关键词过滤；严格校验 `SplitSize`、`TotalRows` 与 `Rows.length === Math.min(SplitSize, TotalRows - start)`，残缺分片报 `parse_failed`。
  - HTML + **EUC-JP** 站：`caribbeancom`（`www.caribbeancom.com`）。
    - 所有页面按原始字节读取并以 `TextDecoder('euc-jp')` 解码；搜索词按 EUC-JP 百分号编码（不可编码字符报 `invalid_query`）。
    - `ranking`：`GET /ranking/<weekly|monthly>.html`（`.is-movie-ranking a.entry`）；`latest`：`GET /listpages/<category><page>.htm`（默认 `all`，`.grid.is-movie .entry`）；`search`：`GET /search/?q=<eucjp>`；空结果须匹配明确日文空提示否则报 `parse_failed`。
- **标识一致性**：榜单与目录统一 `EntryItem.id = "<site>:<movieId>"`，`WorkKey` 必带厂牌前缀（`av.code:1PONDO-<id>` / `10MUSUME-<id>` / `PACO-<id>` / `CARIB-<id>`）。

### 3.8 FC2 (`fc2`)

- **白名单**：`['adult.contents.fc2.com']`（重定向到登录页主机/路径时不跟随，直接识别为 `auth_required`）。
- **查询类型（无真实最新目录，不以榜充新）**：
  1. `ranking`（真实 PPV 销量榜）：`GET /ranking/article/<realtime|daily|weekly|monthly|yearly>?page=<1..5>`（每页 20 条，`.c-rankbox-100 > .c-ranklist-110`）。
  2. `search`（PPV 搜索）：`GET /search/?q=<kw>&page=<p>[&type=<type>]`（先判空提示再在搜索主容器提取商品链接，分页对比 trimmed 关键词）。
- **错误与标识**：榜单与搜索统一检测年龄门（`confirmation_required`）与登录跳转（`auth_required`）；403/429 报 `limited`（不猜登录）；0 条且无空提示报 `parse_failed`。`EntryItem.id = "fc2:<digits>"`，`WorkKey = fc2.ppv:<digits>`。

### 3.9 MGStage (`mgstage`)

- **白名单**：`['www.mgstage.com', 'sp.mgstage.com']`。
- **查询类型（严格区分 HTML 销量榜与 JSON 目录）**：
  1. `ranking`（真实官方销量榜 — HTML）：`GET https://www.mgstage.com/ranking/ranking.php?id=<channel><day|week|month>`（`channel`: `''`/`mgs_`/`shiroutotv_`/`nanpatv_`/`luxutv_`，单页）。
  2. `catalog` / `search`（普通最新/热门目录与搜索 — JSON）：`GET https://sp.mgstage.com/api/n/search/index.php?type=top&page=<p>&sort=<new|popular>[&genre=...][&maker=...][&search_word=...]`。
- **错误与标识**：HTML 与 JSON 接口统一检测年龄门（`confirmation_required`）及地域 403/429（`limited`, `scope: 'source'`）；JSON 校验 `Array.isArray(search_result)` 与 `all_pages_count` 合法性。`EntryItem.id = "mgstage:<SKU>"`（大写），`WorkKey = normalizeAvKey(sku)`。

### 3.10 Telegram（明确排除上游插件）

- **排除依据**：
  1. `assets/sources/telegram_entry.mjs#L375-L385`（授权读取）与 `#L560-L590`（公开预览，承接 [来源实测笔记](sources.md#hentai-park-复用评审) 对提交 `4167a89` 的静态核验记录）均会过滤无媒体附件的纯文字消息，且 `index.json#L716-L724` 定位为视频订阅，与 Shiome 提取纯文字、隐藏链接、标签、评分线索及区分 `telegra.ph` 中转链接的需求直接冲突。
  2. `park_runtime.js#L1143` 的 `windowed` 浏览模式不具备编辑回扫与严格 `after_id` 游标覆盖语义。
  3. 叠加 `GPL-3.0` `@mtproto/core@6.3.0`（`docs/SOURCE_API.md#L783-L792`）与外部会话导入模式，不符合 Shiome 内置独立分步授权架构。
- **Stage 2 落地**：由 `tg-dev` 基于 `tg-spike` 实测的 `@mtcute/core` 零原生编译方案在专用进程中独立实现。

---

## 4. Stage 2 离线回归测试必测清单

每个来源模块须通过纯离线夹具覆盖以下 8 类场景（测试仅使用虚构标题/编号，禁止真实凭据与外部联网）：
1. **正常列表 / 真实榜单**（含跨页分页与窗口上限停止）
2. **明确有效空结果**（交付 `scanned: 0, items: []` 并正常成功）
3. **结构变化 / 容器骨架空转**（返回 `parse_failed`，绝不推进进度）
4. **HTTP 404**（目录/分类/实体页报 `invalid_query`，绝不当空列表）
5. **HTTP 403 / 429 与地域限制**（报 `limited` 及正确 `scope`，绝不误报登录失效）
6. **年龄门 / 验证页**（报 `confirmation_required`，绝不自动点击或绕过）
7. **明确未登录信号 vs 可疑空体**（ExHentai/JavDB/FC2 验证二者不混淆，且 ExHentai 绝不回退 E-Hentai）
8. **同站不同入口 ID 与跨站 `WorkKey` 一致性**（含分页中途失败不推进进度、保留已提交批次）
