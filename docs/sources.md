# 来源实测笔记

**2026-12-12，未登录访客视角。** 部分站点要求先完成年龄确认。这里只记录设计所需的汇总和限制，不附真实订阅、会话、磁链或媒体。站点随时可能变化，接入时应重新抽查。

## 标签与发布时间

| 来源 | 当时验证的行为 | 对刷新逻辑的影响 |
|---|---|---|
| FANZA | 返回 285 个分类。单标签及双标签 AND 查询可用，双标签抽查前三条详情均符合 | 分类筛选和严格时间排序是两种能力，不能混用 |
| 一本道、天然むすめ、パコパコママ | 三站分类页可读；公开最新目录每页 50 条，各取两页，按 Release 日期倒序，包含分类 ID | 可直接看分类页，或取目录后在本地过滤。分类 ID 保留站点归属 |
| Caribbeancom | 两个分类各抽查首屏 30 条，日期均为倒序 | 验证了分类页，未验证任意多标签组合 |

FANZA 的 4K 分类使用 `RELEASE_DATE` 排序时，第一页按 `deliveryStartAt` 观察最晚为 12 月 10 日，第二页却有 12 月 12 日的条目。单靠“翻到旧日期就停止”会漏项。建议保留一段重叠扫描范围，按稳定标识去重，并显示本次覆盖范围。有限回扫不是全量保证。

## 榜单、搜索和详情分别记录

- 项目文档列出的 18 个榜单来源中，12 个当次能匿名读到条目。市场榜包括 FANZA、FC2、四个原厂站、DLsite 和虎之穴；站内榜包括 E-Hentai、nhentai、绅士漫画和 JavMenu。
- MGStage、Hanime1、MissAV、JableTV、SupJav、JM 当次未能用普通访客请求验证。遇到 403 或请求不被接受，不能推断一定要登录。
- 另测 JavDB 日、周、月榜，各读到 60 条。匿名搜索曾连续返回 403，同期公开榜单及详情仍可读。因此状态应细到操作，不要因搜索失败就停掉整站更新。

## 首对来源核验

**2026-12-13 设计更新。** 以下 Reader 记录保留作历史对照。Shiome 将[内置 Telegram 来源](design.md#内置来源与交付方式)，不再要求访问 Reader 的回环接口。旧测试不能替代新客户端的授权和读取验收。

**2026-12-12：接口和榜单结构可用作设计依据，真实交集未测。**

**Telegram Reader。** 历史核验时独立服务启用在外部部署主机上，MCP 仅监听回环地址。与 Reader 在同一网络命名空间的客户端可直接调用 `read_messages`，无需 Hermes。该方法不标已读，不维护消费者游标；服务还提供下载工具，Shiome 不调用它们。

- 按 `chat.id + message.id` 标识消息。查新增时，`after_id` 取上次完整成功的最大消息 ID，把每页的 `next_before_id` 传给下一页的 `before_id`，直到返回空游标。不能按返回条数提前停止。
- Reader 的 13 项相关测试通过。另用虚构频道在进程内调用实际 MCP 接口，分页返回 2、2、0 条，重读首页一致，翻页期间插入的消息在下一轮读到。正文、隐藏链接、按钮和网页预览都能提供链接，未触发下载。
- 同一测试中，旧消息编辑后 ID 不变，只查新增看不到修改；重读首页能拿到 `edited` 和修改后的正文。若链接是后来补上的，仅按 ID 增量刷新会漏掉匹配证据。
- 未登录或授权被撤销时，Reader 可能不再提供 HTTP 服务，须由原服务侧重新登录。仅凭连接失败不能判断登录过期。

**E-Hentai。** 本轮核对的是 [Galleries Yesterday 第 1 页](https://e-hentai.org/toplist.php?tl=15)和[第 2 页](https://e-hentai.org/toplist.php?p=1&tl=15)的网页快照，分别覆盖第 1–50、51–100 名。名次不是稳定标识，也不是发布日期顺序。按[站点 API 说明](https://ehwiki.org/wiki/API)，画廊链接包含画廊 ID 和访问令牌；比对只需提取同站画廊 ID，不必请求详情或保存令牌。

**未验证项。** 当前开发环境无法直连榜单或访问 Reader 主机的回环接口。未检查线上会话、目标频道或真实交集。快照中的 100 个名次不代表 100 部可访问的独立作品；只含 Telegraph 中转链接的消息也不能算已匹配。

### Telegram 客户端选型记录

2026-12-13，TypeScript 路线优先验证第三方客户端 [mtcute](https://mtcute.dev/)；经离线 Nix 沙箱实测，已放弃依赖 `better-sqlite3` 的 `@mtcute/node`，改用 `@mtcute/core` + `@mtcute/wasm` + `@fuman/node` + Node 24 内置 `node:sqlite` 的零原生编译方案（详见下文「Telegram `mtcute` 实测结论」）。以下是此前 Python 方案的历史对照。

2026-12-13，直接用 Telethon 1.45.0 的历史迭代器和虚构的频道响应，不依赖 Reader。第一页只返回 2 条，正常续页时共读到 5 条；第二页超时会抛出异常，空列表则正常结束。另一个反例故意让第二页重复上一页末条，迭代器只给出前 2 条便结束。该反例偏离[正常偏移语义](https://core.telegram.org/api/offsets)，不能据此认定线上会漏项。实现时要区分到达旧进度、已到末尾和无法确认覆盖范围。未登录真实账号。

## 去重和元数据

从两站首页、JavMenu 周榜和 JavDB 月榜共抽取 55 个番号，47 个完成同番号对照。其余 8 个因搜索 403、详情 404 或编号前缀不同排除，未按零资源计。

| 样本 | JavBus 不同 BTIH | JavDB 不同 BTIH | 共有 | 并集 |
|---|---:|---:|---:|---:|
| 首页 15 部 | 29 | 31 | 13 | 47 |
| 周榜 20 部 | 255 | 87 | 79 | 263 |
| 月榜 12 部 | 220 | 71 | 67 | 224 |
| 合计 47 部 | 504 | 189 | 159 | 534 |

这批样本的哈希交并比为 29.8%。不同哈希不一定意味着不同作品或文件内容；没有验证文件、可下载性或做种情况。两站都有有效日期的 46 部中仅 6 部日期一致。JavDB 在该样本中能提供评分和评分人数，JavBus 的发行商字段更常见。

**设计建议**：分开记录作品、来源条目和资源版本。元数据保留来源，不用某一站的日期覆盖另一站；匹配不了的记录进入待核对列表。“已在库”“已发现”“已读”是三个不同状态。

## Hentai-Park 复用评审

**2026-12-13 初筛与逐站点评审。** 在仓库外用 [Node 开发宿主](https://github.com/twobirdsfly/Hentai-Park/blob/4167a89c0f0fc06c6437315b20294fd934004dd9/tools/source-runner/host.mjs#L175-L204)加载 10 个原版站点脚本，以虚构响应回放 41 个场景。相关脚本在 `ab93b9a` 和 `4167a89` 两个快照的文件哈希一致。正式逐站点静态评审与取舍见 [Hentai-Park 逐站点评审](hentai-park-review.md)（固定提交 `4167a89c0f0fc06c6437315b20294fd934004dd9`）：全部目标站点均采用「参考上游行为、独立实现」，未引入上游源码或运行时（Telegram 插件明确排除）。以下保留初筛观察，不代表站点当前可访问。

| 候选 | 观察与取舍 |
|---|---|
| [E-Hentai](https://github.com/twobirdsfly/Hentai-Park/blob/4167a89c0f0fc06c6437315b20294fd934004dd9/assets/sources/ehentai.js#L333-L434) | 26 条榜单记录会追加两次元数据请求。两条元数据均失败时仍可返回空列表。只考虑列表解析与分页，独立检查页面结构，按画廊 ID 匹配。 |
| FANZA、原厂目录 | FANZA 搜索和分类榜对同一原始条目生成不同 ID；单分类榜不能代替多标签查询。原厂目录可续页并能识别缺失分片，但稀疏筛选可能扫描大量分片。 |
| JavDB、JavBus | 部分 404 和列表容器内卡片结构变化会被当成空列表。接入前须能区分无新增与未完整检查。 |
| DLsite、虎之穴、MGStage、FC2、JavMenu | 可选择性评审列表与搜索方法；虚构样例不证明浏览器访问、登录或真实分页可用。 |

[Telegram 插件](https://github.com/twobirdsfly/Hentai-Park/blob/4167a89c0f0fc06c6437315b20294fd934004dd9/assets/sources/telegram_entry.mjs#L375-L385)另做静态检查，不计入上述 10 个脚本。授权读取和[公开预览](https://github.com/twobirdsfly/Hentai-Park/blob/4167a89c0f0fc06c6437315b20294fd934004dd9/assets/sources/telegram_entry.mjs#L560-L590)都可能过滤纯文字消息，不能用于需要提取纯文字链接的订阅。

早期核验使用的上游快照：

- [站点清单](https://github.com/twobirdsfly/Hentai-Park/blob/ab93b9a97d119dcd7f364f68d684182aeb7aa47d/docs/SITES.md)
- [FANZA 分类查询](https://github.com/twobirdsfly/Hentai-Park/blob/ab93b9a97d119dcd7f364f68d684182aeb7aa47d/assets/sources/catalog-fanza.js#L153-L207) 与 [原厂目录分页](https://github.com/twobirdsfly/Hentai-Park/blob/ab93b9a97d119dcd7f364f68d684182aeb7aa47d/assets/sources/catalog-studios.js#L67-L176)
- [JavBus 元数据](https://github.com/twobirdsfly/Hentai-Park/blob/ab93b9a97d119dcd7f364f68d684182aeb7aa47d/assets/sources/metadata-javbus.js#L219-L283) 与 [JavDB 元数据](https://github.com/twobirdsfly/Hentai-Park/blob/ab93b9a97d119dcd7f364f68d684182aeb7aa47d/assets/sources/metadata-javdb.js#L132-L186)

## 2026-12-13 至 2026-12-18 真实来源落地摘要与边界

### 17 个内置真实来源落地摘要

基于 [Hentai-Park 逐站点评审](hentai-park-review.md)（锁定提交 `4167a89c0f0fc06c6437315b20294fd934004dd9`）与 [普通漫画接入设计](design.md#普通漫画一般向连载--单行本接入设计)（2026-12-18），综合架构宿主耦合、访问合规红线、刷新契约差异与上游 `AGPL-3.0-only` 许可等多方面因素，目标站点均采用「**参考上游行为、独立实现**」或独立自研，不引入 `park_runtime.js` 或任何第三方插件宿主与脚本；Telegram 上游插件明确排除，改以 `mtcute` 独立自研。共落地 **17 个内置真实来源**（即时频道 `telegram`；一般向普通漫画 `mangadex`、`gigaviewer`、`bangumi`；18x 漫画画廊 `ehentai`、`exhentai`、`jm`；AV 核心 `javdb`、`javbus`、`javmenu`；AV 榜单与原厂 `fanza`、`fc2`、`mgstage`、`1pondo`、`10musume`、`pacopacomama`、`caribbeancom`，外加 2 个离线虚构演练来源共计 **19 个内置来源**），统一遵循：

- 所有 HTTP 来源走 `SafeHttpClient`（仅 `https:`、固定主机白名单、手动逐跳校验重定向、拒下媒体二进制、不绕过年龄门/登录/反爬）；
- 榜单与普通目录严格分离，E-Hentai、JavMenu、Bangumi 等来源**仅提取页面或接口中真实存在的正整数名次**，绝不按列表位置或数组下标伪造 `metadata.rank`；
- 一般向连载漫画遵循「单话 / 单卷作为 `work`」约定，在 `SOURCE_CATEGORIES` 中通过 `'manga'`（普通漫画）与 `'comic'`（漫画画廊（18x））明确分区隔离；
- 收件箱仅对匹配来源允许白名单的公开 `https:` `metadata.url` 提供点击式「打开原站」链接（不自动请求，绝不拼接敏感/私有地址或将中转链接当作原站链接）。

逐站查询能力与限制详表见 [README 内置来源完成与限制清单](../README.md#内置来源完成与限制清单)。

### Telegram `mtcute` 实测结论（2026-12-13 / 2026-12-18 更新）

在 Node `v24.22.3`、pnpm `12.9.0` 与 Nix `2.35.6` 离线 `stdenvNoCC` 沙箱中对两条集成路线做了隔离实测：

- **`@mtcute/node@0.32.9`（放弃）**：引入 58 个传递依赖，核心阻塞为原生 C++ 模块 `better-sqlite3@12.11.1`。在 `pnpm install --ignore-scripts` 与无编译器沙箱下运行 `prepare()` 会因缺少 `better_sqlite3.node` 绑定失败，且包内自带进程信号钩子与下载辅助方法，不利于子进程生命周期管理。
- **`@mtcute/core@0.32.9` + `@mtcute/wasm@0.32.9` + `@fuman/node@0.0.24` + Node 24 内置 `node:sqlite`（采用）**：仅 10 个生产依赖、**零 `.node` 原生编译**、零 lifecycle scripts，完整保留 `stdenvNoCC` 离线 Nix 构建。从只读 `/nix/store` 启动并通过了 WASM AES-IGE 加解密往返、SQLite WAL `0o600` 会话重启持久化、`exportSession`/`importSession`、`tl.RpcError` 错误分类与实体链接提取验证。
- **运行时、范围与传输边界**：落地独立多步授权（含可选 2FA，零回显）、按账号复用连接、单次刷新取消不断开共享连接、第 1 页恒重读捕捉编辑、增量分页缺口保护（耗尽页数未追到旧游标时报错不跳缺口）、`FLOOD_WAIT_%d` 归账号级限流（`scope: 'account'`）且不误判授权失效、严禁下载媒体或标记账号已读。**范围边界：** 明确**仅支持广播频道（broadcast channel）**；解析到个人用户、机器人、私聊、普通群或讨论群/超级群（`megagroup`）时，在调用 `getHistory` 读取消息前直接以 `invalid_query` 拒绝，绝不拉取消息。**传输支持：** 当外部设置 `NODE_USE_ENV_PROXY=1` 与标准 `HTTPS_PROXY`/`HTTP_PROXY` 环境变量时，自动经 `HTTP/1.1 CONNECT` 隧道连接 Telegram 数据中心并遵循 `NO_PROXY`（绝不写死代理地址；SOCKS/MTProxy 暂未内置）。

### 跨站强标识命名空间与中转链接分离规则

全系统采用 **4 个既有媒体命名空间 + 10 个一般向普通漫画命名空间**（外部 ID 均为字符串并保真，证据不足时留空 `key`，严禁以标题、模糊文本或中转链接伪造强标识；一般向连载按单话/单卷产出主 `ref.key`，其余归一化跨站键以 `"<namespace>:<value>"` 保存在 `metadata.alternate_keys`）：

| 类别 / 命名空间 | 规范格式 | 共用来源与说明 |
|---|---|---|
| `ehentai.gallery` | `ehentai.gallery:<gid>` | 纯数字画廊 ID，彻底剥离 10 位访问 token；`ehentai`、`exhentai`、`telegram` 共用 |
| `jm.album` | `jm.album:<digits>` | 纯数字专辑 ID（去除 `JM` 前缀）；`jm`、`telegram` 共用 |
| `av.code` | `av.code:<CODE>` | 规范化大写番号；原厂无码强制带厂牌前缀（`1PONDO-`、`10MUSUME-`、`PACO-`、`CARIB-`）防碰撞；`javdb`、`javbus`、`javmenu`、`fanza`（仅 AV 分区）、`mgstage`、原厂四站、`telegram` 共用 |
| `fc2.ppv` | `fc2.ppv:<digits>` | 纯数字 PPV 编号（去除 `FC2-PPV-` 前缀）；`fc2`、`javdb`、`javbus`、`javmenu`、`telegram` 共用 |
| 普通漫画系列 / 单行本 / 话级 | `manga.mangadex`、`manga.mu`（含 Base36 与 `legacy:` 隔离）、`manga.anilist`、`manga.mal`、`manga.bangumi`、`book.isbn`（13 位校验）、`manga.chapter`、`manga.volume`、`mangadex.chapter`、`gigaviewer.episode` | `mangadex`、`gigaviewer`、`bangumi` 与 `telegram` 共用，精确格式与保守校验见 [普通漫画接入设计](design.md#3-普通漫画跨站强标识命名空间与保守规则) |

**中转链接分离规则：** 解析 Telegram 消息（正文、caption、隐藏链接 `text_link`、网页预览与内联 URL 按钮）时，直接命中的上述强标识写入 `ref.key`；而 `telegra.ph`、`graph.org`、`t.me` 及短链等中转链接一律保留在 `metadata.relay_urls`，并通过 `metadata.match_kind`（`direct` / `relay_only` / `text_only`）明确区分。仅含中转链接的消息不自动归并到具体画廊或作品，也不自动抓取中转页面。

### 离线验证、实测记录（2026-12-13 / 2026-12-17–18）与未验边界

- **纯离线验证（已完成）**：全部 17 个真实来源均通过离线夹具、本机回环模拟服务器或替身客户端（`FakeTelegramClientAdapter`）完成了单测与集成测试，覆盖白名单、参数防注入、榜单/目录与真实名次边界、Telegram 仅限广播频道校验、普通漫画单话/单卷 `work` 边界与 `nsfw` 隔离、12 类错误语义、跨站 SQLite 强标识去重、同源模板标题引发的 `pending_reviews` 噪音治理与安全幂等清理，以及私网授权保护（按底层 TCP socket 对端地址放行回环、RFC1918 LAN、Tailscale `100.64.0.0/10`、IPv6 ULA 及对应 IPv4-mapped IPv6，非私网返回 `403 AUTH_PRIVATE_NETWORK_ONLY` 且零进程拉起，非回环遮蔽 `active_auth_session` / `active_auth_session_id` / 2FA `hint`）。
- **2026-12-13 匿名公开只读实测（仅记脱敏计数与状态）**：
  - **8 个匿名来源成功**：`ehentai`（昨日榜 2 页 100 个 ID、热门 73）；`fanza`（真实榜单 2 页 40 个 ID，39 条具跨站键、排名 1–40；普通目录 24）；`javbus`（新作 2 页 60）；`javmenu`（周期榜 2 页 46、最新 23）；原厂四站（`1pondo` 周榜 2 页 100，其余三站 `10musume`、`pacopacomama`、`caribbeancom` 周榜各 50；普通目录 `1pondo` 50 / `10musume` 50 / `pacopacomama` 50 / `caribbeancom` 30）。
  - **2 个来源 HTTP 403 诚实归类 `limited`**：`jm`、`mgstage`。
  - **2 个来源返回确认页诚实归类 `confirmation_required`（不绕过）**：`javdb`（34/34 原始查询形状核对匹配描述符、未迁移）、`fc2`。
  - **Nix 单包全链路端到端验证（`x86_64-linux`，与上述两页实测属不同批次、不相加）**：以已构建的 `x86_64-linux` Nix 单包与全新临时库测试 12 个匿名来源第 1 页：8 站共 323 条 → 322 部基线作品（1 部跨站命中）；另 2 站 `limited`、2 站 `confirmation_required`，均未推进成功时间。
- **2026-12-17/18 真实账号实测与跨站真实交集（严格脱敏）**：
  - **`telegram`**：通过私网（LAN / Tailscale）完成独立多步授权，凭据与会话以 `0700`/`0600` 落盘，服务日志 0 报错 / 0 凭据泄漏；外部标准环境变量触发的 `HTTP CONNECT` 代理隧道工作正常；服务冷重启免重登后连续定时与手动刷新 46+ 次稳定通过；某真实广播频道 100 条消息提取 `79` 个不同 `ehentai.gallery` ID，与 `ehentai` 昨日榜（100 条）实测命中 **`3` 部跨站真实交集并自动合并**（[首个实现计划](implementation-plan.md#4-接入两个真实来源并验收)第 4 节交集验收通过）。
  - **`exhentai`**：通过私网独立 3 步授权（`0600` 落盘，日志 0 泄漏），服务冷重启 11 小时后免重登，实测全部 4 类只读查询通过（`popular` 63、`search` 25、`watched` 0 合法空、`favorites` 0 合法空）；`exhentai` 发现的 88 个不同 ID 与 `ehentai` 昨日榜（100 条）实测命中 **`10` 部跨站真实交集并自动合并**。同步落实 4000ms 默认页间隔与真实 IP 封禁文案（`This IP address...` / `excessive request rate` / `The ban expires in ...`）的 `retry_after_s` 退避解析。
  - **待核对噪音治理（2026-12-18）**：针对真实频道复用固定模板首行引发的同源 `pending_reviews` 组合爆炸，已在核心仓库层落地低区分度/占位标题过滤、同命名空间冲突强标识拦截、同频道/高频模板抑制与启动期安全幂等清理（绝不触碰 `accepted`/`rejected` 与强标识冲突审单），完成离线验证。
- **尚未验证范围**：新接入的 3 个普通漫画来源（`mangadex`、`gigaviewer`、`bangumi`）尚未做线上实网冒烟；上述 403/确认页受限站点的在线内容解析及未覆查询尚未在线实测；NixOS 持久化部署与数据迁出临时目录、Hermes 只读接口接入、现有任务切换与可选模型辅助去重均尚未执行。离线夹具验证不代表站点永久可用。
