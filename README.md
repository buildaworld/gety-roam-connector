# Roam Research → Gety 连接器

把 Roam 图谱里的每一页变成一个 Gety 文档，并把页面里引用的图片、PDF、Office 文件也索引成独立文档。

本项目是对早期版本的整体重写：职责划分更清楚、状态更紧凑、失败分级更准确。

## 特点

- **一页一文档**，正文按块顺序渲染成 Markdown（每层 3 空格缩进）。Roam 特有的写法会转成 Markdown：`{{[[TODO]]}}`/`{{[[DONE]]}}` → 复选框 + `[TODO]`/`[DONE]` 字面标记，`^^高亮^^` → `==高亮==`，`#.bg-red-200` 之类样式宏剥掉，标题块提升成 `#` 行，`((uid))` 块引用后面补上被引用块的文字摘要，`{{[[video]]: url}}`/`{{audio: url}}` 变成可点的链接，`{{[[diagram]]}}` 变成一行标签，`{{c1::答案}}` 变成 `==答案==`。
- **增量**：新页面按 `created` 水位线探测；改动过的页面按 `edited` 变体重读，内容指纹（SHA-256 前 32 位）不变就不发文档。
- **全量重扫**：每 N 轮（默认 12）走一次完整 walk，兜住探针漏掉的页面；读满 `PAGE_READ_LIMIT = 100_000` 条时自动降级为 UID 扫描，删除不会因为一次截断而误发。
- **附件独立文档**：Roam 托管的任何文件，加上任何公网主机上的图片，都会单独建文档（`doc_type = roam:attachment`），`metadata.url` 指向**引用该文件的 Roam 块**，`file_url` 指向文件本身；标题优先用作者写的链接文字，其次才是文件名。
- **可检索的元数据**：`metadata` 里带 `type`（`page`/`daily_note`）、`daily_date`（Daily Notes 的 ISO 日期，如 `2022-08-30`）、`namespace` / `namespace_path`（`Projects/2026/Q3` → `Projects`、`Projects > 2026 > Q3`）、`linked_pages`（出链页面的标题）、`backlinks`，都进了索引字段。
- **双通道链接**：`metadata.url` 按 `open_target` 走桌面 `roam://` 或网页 `roamresearch.com`；`web_url` / `app_url` 两个都记，换设置不用重建索引。
- **只有一个读取引擎**：附件一律交给 Gety 自带的解析引擎——把它丢进一个 Gety 已经在索引的暂存目录，文本从索引里读回来。没有 key、不上传、不依赖第三方服务，和 Dropbox 连接器走同一条路径；连接器自己不再带任何格式解析器。
- **失败分级**：瞬时错误进 6 小时冷却；404/410、拿到 HTML 登录页、超出 12 MB、判定无文字的文件永久跳过，不再每轮重试。

## v0.3.0 新特性

- **策略收敛自动清理**：`pollAttachments` 入口按 `ocr_mode` 与 `enable_deletes` 做原生对账——`off` / 关闭附件时清理全部已索引附件文档；`ocr_mode=pdf` 时仅清理 `kind=image` 的历史文档、旧式非 emitted 图片重试项与已删页孤儿文档（v0.3 嗅探封堵留下的 `blockedByOcrMode` 记录保留作零下载跳过缓存）。按 200 ID/帧通过官方 SDK `del(id)` 删除并同步裁剪 `state.attachments`、刷新 `attachment_docs`，中断可续跑。v0.3.0 持久化 `record.kind`；旧记录缺 `kind` 先按 URL 后缀快判，无后缀 `file` 按 `pageUid` 分批（每批 40 页）`client.listPages({uids})` + `collectAttachments(page)` 回填真实语法类型（0 误删无后缀 PDF、0 漏删无后缀图片、已删页孤儿顺手清理）。
- **无后缀图片字节嗅探封堵**：`extract.ts` 对无后缀链接在 `stagedType` 嗅探出图片且 `!settings.images` 时直接 `deferred` 并持久化 `kind: 'image'` / `blockedByOcrMode`，后续轮询零下载；`plan.ts` 对图片 `deferred` 按 `ocrImages`（`settings.images`）决定是否唤醒。
- **Staging 原子写与残影自洁**：暂存文件先写入 `.tmp` 再 `rename` 为最终名；删除暂存文件后补一次去抖 `connector poll` 清除 folder source 残影。
- **SchemaDrift 显式报错**：`native/db.ts` 读取 `PRAGMA table_info` 校验必备列；缺表仍视为尚未建索引，缺列立刻抛 `SchemaDriftError`，不静默吞错。
- **`metadata.block_uids`**：页面正文 100% 保持不变；`WireDoc.metadata` 新增 `block_uids` 对象，键是最终 `content` 的 1-based 行号字符串（`"1"` 起），值是渲染在该行的 block UID 字符串，即 `{"<行号>": "<block uid>"}`。行号以最终 `content` 为准：日报日期头插入 H1 后自动 +2 偏移，末尾追加的 backlinks 不会改变前面块的行号。映射按 JSON UTF-8 字节数限制在 16 KiB 内（保持行号前缀连续），超出时输出到上限并设 `metadata.block_uids_truncated: true`。Gety 0.8.0 `gety doc` 实测完整回传 metadata（32,120 B 无截断），文档内容上限 10 MB、metadata 无额外小上限；`PAGE_DOC_VERSION` 升到 3 触发页面首次重推一次。
- **发布打包**：`deno task package` 生成 `release/manifest.json` 与 `release/roam-<version>.zip`（zip 根目录即 `manifest.json`、`dist/main.js`、`dist/main.js.map`、`icon.svg`、`icon.png`，无外层目录）。

## 安装

```bash
cd RoamResearch-connector
DENO_DIR="$PWD/.deno" deno task build      # 产出 dist/main.js
gety connector install . --config '{"graph":"demo","api_token":"..."}'
```

`api_token` 需要 **只读** token：Roam → Settings → Graph → API tokens。

重新安装会丢配置，必须同时传 `--config`（或装好后 `gety connector configure <id> --secret api_token=...`）。只改代码的话重建后 `gety connector restart <id>` 即可。

## 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `graph` | — | 图谱名称（`roam://#/app/<graph>/…` 里的那一段） |
| `api_token` | — | 只读 API token |
| `namespace` | 空 | 只同步该命名空间下的页面（`project` 命中 `project/x`，不命中 `project-notes`）；空表示全部 |
| `include_daily_notes` | true | 是否包含 Daily Notes 页 |
| `enable_deletes` | true | 关闭后只增不删（永远不发删除） |
| `open_target` | `desktop` | 结果点开用哪条通道：`desktop`（`roam://`，能定位到块）或 `web`（`roamresearch.com`） |
| `rescan_interval_polls` | 24 | 每多少轮做一次全量重扫（默认调度 5 分钟一轮，即 2 小时） |
| `extract_attachments` | true | 是否把附件建成独立文档 |
| `attachment_poll_cap` | 100 | 每轮最多处理多少个待办附件（manifest 默认 300） |
| `attachment_concurrency` | 12 | 附件下载/解析并发，上限 32 |
| `ocr_mode` | `images` | `off`（只留元数据并自动清理全部附件文档）/ `images`（所有附件都交给引擎）/ `pdf`（只交文档、图片不处理并自动清理历史图片文档） |
| `staging_path` | `~/.gety-roam-staging` | 本地引擎的暂存目录；文件只在这里停留一次提取的时间 |
| `max_staging_files` | 10 | 同时躺在暂存目录里的文件上限，也兼作并发上限 |
| `max_file_size_mb` | 50 | 单个附件的大小上限；字节在提取期间驻留内存，所以这个值就是内存峰值的天花板 |
| `native_wait_seconds` | 10 | 单个文件等引擎多久；等不到就留到下一轮（2 分钟后重试），不算失败 |

## 它是怎么跑的

`poll()` 只做四件事：读配置 → 恢复状态 → 建客户端（`probe()` 一次问出这个图谱支持哪些查询属性）→ 交给 `syncGraph()`。

`syncGraph()` 是三阶段状态机，阶段存在 state 里，跨 poll 续跑：

1. `pages` — 读页面（首轮全量；之后是水位线探针或全量重扫），逐页比对指纹，发出变更与新增。全量读取**先取 UID 清单、再按 150 篇一批读页面**：真机量到 200 篇约 1.8 MB，整图一次 pull 是三十多 MB，这种体积的响应正是「body 读到一半连接被重置」的来源。
2. `uids` — 只在某次读取被 `PAGE_READ_LIMIT` 截断时进入：按 UID 分片确认哪些页面真的还在。
3. `uid_prune` — 确认完再发删除。

删除永远最后发，而且只删「这一轮确认过不在」的页面；`enable_deletes` 关闭时一步都不走。

短轮询（`new_pages` 模式）除了按创建时间取新页，还会做两件更贴近真实编辑习惯的事：

- **编辑水位线**：同时按 `edit/time` 拉一遍「改了但没新建」的页面。日常写作绝大多数是往旧页面里追加，只看 `create/time` 会让这类修改要等下一次全量重扫才进索引。
- **当日日记热读**：日记的 uid 就是日期（`MM-DD-YYYY`），所以直接按 uid 读今天和昨天各一次。这是全图变更最密集的地方，而代价只是一次几毫秒的查询；内容没变时指纹相同，不会产生任何写入。

所以一次编辑通常在 5 分钟内的下一轮轮询就可见，而不是等 `rescan_interval_polls` 轮（默认 2 小时）。

每篇文档都带 `doc_updated_at`（优先 `edit/time`，没有就用 `create/time`）——没有这个字段，五千篇旧笔记在 Gety 里会全部显示成「刚刚同步」。

链接标题的解析有三级：块自己拉回来的 `:node/title` → 这一轮读到的页面 → `state.titles` 里历次轮询攒下的标题。最后一级是给短轮询用的：今天新建的日记里引用三年前的页面，那次轮询根本没读过那个页面，只有持久化的字典能把它叫出名字。

`probe()` 是**由富到简**降级的：先问最全的形状（时间、顺序、标题），被 400 拒绝就去掉一档重试，成功的形状记进 `state.capabilities`，之后不再重试。反过来（先问最简形状）会永远学不到「这个图谱其实有时间戳」，`new_pages` 模式就会静默退化成每轮全量。

## 附件流水线

```
收集引用（每页、每块、按出现顺序）
  → 去重 + 拒绝内网地址（SSRF 防护）
  → 只对已有记录的文件发 HEAD 探针（etag/last-modified/length 组成指纹）
  → plan：无记录 / 冷却已过 / 永久失败 / 等 OCR / 形状过旧 / 指纹变了 → 待办
  → 预算切片 + 并发下载 → 交给 Gety 引擎读 → 有文字就建文档
  → 每成功一个发一个文档；结尾统一发删除
```

几个刻意的选择：

- **指纹相同就完全不下载**。这是「OCR 不会每轮重跑」的唯一保证。有些图片 CDN 对 HEAD 返回 403 而 GET 正常，所以探针失败时只要旧记录有指纹就当作未变化。
- **`LINK_VERSION` 是文档形状的版本号**。改文档形状就 +1，旧记录重做**一次**，让已入库的文档也换成新形状。
- **每一轮轮询都处理附件**，不只是全量扫描：新粘贴的图片在下一轮（默认 5 分钟）就开始下载，`pending` 的记录 2 分钟后重试，不用等 2 小时一次的全量扫描。
- **没产出文档的文件不会因为「指纹没变」被退休**：指纹相同只说明字节没变，OCR 没跑完就仍然是待办，否则冷却一过它就永远不会再被尝试。
- **只有全量扫描才会删附件文档**：短轮询只读两三页，把「没看到」当成「已删除」会在五分钟内清空整个附件索引。
- **冷却与永久失败写进记录**，重启进程也不会重试。
- **OCR 配额错误按服务端给的 `retryDelay` 冷却**，不是一律 6 小时。
- **`[no text]` 单独处理**：引擎说「没有文字」时直接判永久跳过，不会变成一个 8 字符的失败。
- **本地引擎是异步的**：文件写进暂存目录、请求 Gety 轮询那个目录、再按内容哈希的名字把行读回来。等不到就返回 `pending`，下一轮再读——`pending` 是「还没轮到」，不是「读不出来」。
- **图片不看托管方**：只有非图片链接要求是 Roam 托管，所以 Readwise、Telegram、Twitter 的图片都会 OCR；同时拒绝 `localhost`、私有网段和 `file://`。
- **每处理完一批就交一次状态**：文档和记录它们的 state 在同一帧里发出，所以中途被打断也不会重下重 OCR；状态不再等到「满 5 批」才写。
- **写入暂存的文件是成批处理的**：一次轮询覆盖一批文件，等待中的文件共用一次数据库查询，注册暂存数据源用的是 Promise 单例。否则 10 路并发会派生出几十个 `sqlite3` 进程，还会在 Gety 里登记出十个同名数据源。

## 反向链接与日期别名

- 每篇页面的正文末尾会追加 `### 🔗 反向链接`，列出引用它的页面标题与那一行的摘要（最多 12 条、每条 120 字；被超过 12 篇引用时标题会写明“全图共被 N 篇笔记引用，显示前 12 篇”）。摘要会剥掉 `{{…}}` 宏、图片与链接语法，只留可读的字。Roam 页面常常只有一行定义，真正的思考散落在引用它的日记里；把两者拼进同一篇文档，检索时才能一次拿到全貌。
- 入链关系**存在 state 里**，不是每轮从当轮读到的页面现算：`page_refs` 记录「这一页指向谁」，`backlinks` 记录「谁指向这一页，以及那句话」。读一页时先摘掉它上一轮的出边，再按新内容整页重挂，所以短轮询只读两三页也能给出完整的反向链接，不会把「被 24 篇引用」写成「被 2 篇引用」。代价是 state 变大：304 页的样本约 373 KB（其中入链 305 KB），3700 页的图谱估计 3～4 MB。
- 一页新增或删除引用时，被指向的那页本节会过时，但它这一轮没被读到；它会被记进 `refresh_uids`，下一轮按 uid 读回来重写（每次最多 20 页）。整轮全量扫描会整体重建索引，顺带清掉任何漂移。
- Daily Notes 的标题会变成 `October 19th, 2026 (2026-10-19 每日笔记)`，正文第一行补充 `> 📅 日期: 2026-10-19 | 星期: 一`。纯英文标题匹配不上「2026-10-19」「10月19日”这类查询。
- 块标题整体下移一级（Roam 的 Heading 1 → Markdown `##`）：页面标题是文档唯一的 H1，正文里再出现 H1 会被分块器当成第二个根节点。
- `Key:: Value` 写成 `**Key:** Value`；`[别名]([[页面]])` 与 `[别名](((uid)))` 保留别名同时保留目标；`{{calc: …}}`、`{{[[kanban]]}}`、`{{[[table]]}}` 之类的组件宏变成一行可读标签；`$…$` 与 `$$…$$` 会被整段保护起来，公式里的空格和反斜杠不会被清洗管道碰到。

## 附件读取引擎

附件不是发给某个 API，而是借 Gety 自己的解析器：

```
下载附件 → 写进 staging_path（文件名 = 内容哈希 + 扩展名）
        → 请求 Gety 轮询这个目录
        → 按文件名把 content 从本地库里读回来（sqlite3 只读 + BUSY 退避）
        → 组装文档，删掉暂存文件
```

需要的条件：

- 机器上装着 Gety，CLI 在 `/Applications/Gety.app/Contents/MacOS/gety` 或 `GETY_CLI_PATH` 指向的位置；
- 第一次用的时候，连接器会在 Gety 里注册一个名为 `Roam staging (internal)` 的文件夹数据源，指向 `staging_path`——那是它自己的工作目录，不要往里放别的东西；
- 提取完成的文件立刻删除；没等到结果的留在原地，下一轮按同名再读一次，不会重复下载。

等不到（`native_wait_seconds` 用尽）算「还没轮到」，两分钟后再试；读不出文字才算永久跳过。引擎是唯一路径：没有 key，也没有别的 provider 可以退回去。

实测（macOS，真实图谱）：

- 文件夹数据源不支持 `connector poll`（回 `capability not supported: manual_poll`），真正干活的是 Gety 的目录监视器——文件写进去以后它自己会扫，所以这个调用失败会被忽略，不影响结果；
- 目录**预热后**，从写入到行可读约 **0.5 秒**；但一个新注册的目录第一次索引要 **8 秒以上**（要先登记数据源再全量扫一遍），所以默认等待是 10 秒而不是 3 秒；
- 暂存目录不可写（比如默认的 `~/.gety-roam-staging` 落在受保护位置）会**直接报错**并指出改哪个配置，而不是让每个附件各自吃一次六小时冷却。

**网络**：请求超时 25 秒、最多 4 次尝试、指数退避（上限 10 秒），`Retry-After` 尊重到 30 秒。重试覆盖**整个交换**——建立连接、读响应头、读完 body 都在同一个循环里。大响应半途断开只会重发那一个分片（约 1.3 MB），不会让整轮轮询失败；服务端明确回 4xx 的请求不重试，而是交给形状降级。

## 已知边界

- 单篇页面正文上限 4 MiB（`MAX_PAGE_CONTENT_BYTES`），超出按 UTF-8 字符边界截断并写 `metadata.truncated = true`；正常笔记远低于这个量级，这道闸只拦导入事故。
- 任务行同时保留复选框和 `[TODO]`/`[DONE]` 字面词：分词会把 `- [ ]` 这类标点吃掉，只留复选框就搜不到「TODO」。

- `{{[[embed]]}}` 会渲染成 `📦 [嵌入块] 正文摘要`（拿不到正文时保留 uid），原文仍在别的页面单独索引；`{{[[excalidraw]]}}` 只有元数据。
- 外链只处理图片。Dropbox/Google Drive 的分享链接通常返回 HTML 预览页，会被判永久失败，而不是硬解析。
- 反向链接是**精确的**（来自持久化索引），但被指向的那页要等下一轮 `refresh_uids` 才重写：引用关系变化后，最多晚一个轮询周期（默认 5 分钟）反映到文档里。
- **所有附件都走同一个引擎**：PDF、`.docx`/`.xlsx`/`.pptx`/`.doc`/`.xls`、纯文本、图片、改名的文件，一律写进暂存目录由 Gety 读。连接器不再自带 zip/XML/PDF 解析器，产物因此只有约 100 KB；`ocr_mode = off` 时全部只有元数据。
- 单文件上限 12 MB（也受 Gety 10 MB 正文上限约束），超过即跳过。
- 以样式名命名的页面（`c-red`、`.bg-red-200`）如果没有自己的块，不会建成文档；它们只是别人上色的副产物，索引进来就是一堆空文档。
- 文件名从 URL 路径末段还原（`…/imgs%2Fapp%2Fdemo%2Fabc.jpg` → `abc.jpg`）；无扩展名的上传靠文件头嗅探 mime。
- `((uid))` 的摘要优先用本轮读到的块；读不到时用 Roam 随引用一起返回的 `:block/string`（`{:block/refs [:block/uid :node/title :block/string]}`），所以短轮询也能解引用几个月前的历史块。两者都没有才保留 uid 原样。
- `Key:: Value` 会写成 `**Key:** Value`，只在本行开头匹配；正文中间的双冒号保持原样。
- 层级超过 12 层的块不再加深缩进，但仍照常输出；缩进是 3 空格，和 Roam 的显示层级一致。

## 开发

```bash
DENO_DIR="$PWD/.deno" deno task test               # 单元测试
DENO_DIR="$PWD/.deno" deno task verify             # fmt + lint + check + test + build
DENO_DIR="$PWD/.deno" deno task runner --polls 1   # 用 .env 对着真实图谱跑一轮
```

`.env` 里放 `GETY_CONFIG_GRAPH` / `GETY_CONFIG_API_TOKEN`（可用 `dev/runner.ts` 提供的环境变量覆盖）。`dev/runs/` 下会留下每次运行的快照，方便对比状态变化。

## 目录

```
src/
  index.ts            connector 入口
  config.ts           配置归一化（默认值、夹紧、枚举）
  state.ts            state 形状与跨 poll 合并
  docs.ts             文档构造（页面 / 附件）
  roam/               API 客户端：查询变体、解析、渲染、链接、指纹、重试
  sync/               三阶段 walk 与 namespace
  attachments/        引用收集、下载、计划、轮询
  extract/            只留文本质量门槛（判定「读到的不是正文」）
  native/             附件引擎：CLI 调用、Gety 数据库读取、暂存目录往返
```
