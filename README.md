# Roam Research → Gety 连接器

将 Roam Research 图谱中的页面与每日笔记索引为 Gety 可搜索文档，并把附件的文字内容一并纳入索引。

## 核心特性

- **页面同步**：一页一文档，按块顺序渲染为 Markdown（3 空格缩进）；支持 Daily Notes、命名空间过滤、增量探针与全量重扫，正文末尾附反向链接摘要。
- **Roam 语法适配**：任务、标题、高亮、属性、块别名、媒体组件、LaTeX 公式等渲染为可读 Markdown；块引用展开为被引用块的文字（未解析时保留 `((uid))`）。
- **附件解析**：Roam 托管文件与公网图片生成独立文档，由 Gety 本地内置引擎提取文本，不上传第三方服务；按文件指纹、冷却与失败分级避免重复下载。
- **`ocr_mode` 策略收敛**：支持 `images` / `pdf` / `off` 三档；缩小解析范围或关闭附件时，下一轮同步会通过官方删除事件自动清理不再符合策略的已索引附件文档（受 `enable_deletes` 控制，200 ID/帧、可中断续跑）；无后缀图片经字节嗅探识别，不会反复下载。
- **块级行号映射**：页面 `content` 保持原样，`WireDoc.metadata.block_uids` 提供行号到 block UID 的映射，便于从搜索命中定位回 Roam 块。
- **稳定同步**：新页面/编辑水位线探针、当日日记热读、附件暂存原子写入；索引表结构异常时显式报错。

## 快速安装

要求 Gety 0.8.0 或更高版本。

### 推荐：通过 Gety 界面安装

在 Gety 客户端中添加远程 GitHub 连接器，仓库填 `buildaworld/gety-roam-connector`，然后按表单配置：

- **图谱名称**：`roam://#/app/<your-graph-name>/…` 中的图谱名；
- **图谱 API Token**：Roam 只读 Graph API Token（获取方法见下文）；
- **索引 Roam 附件**：默认关闭，只索引页面与基础元数据；
- **附件解析范围（`ocr_mode`）**：默认「关闭（`off`）」。

如需额外提取 PDF/Office 附件文字，请在表单中打开「索引 Roam 附件」并把「附件解析范围」选为「仅文档（`pdf`）」——只解析文档附件，跳过图片下载与图片 OCR。

保存后连接器会自动启动首轮全量同步。安装或保存时若提示「此连接器不在沙箱中运行」，属正常预期，详见「关于 Full access 权限说明」。

### 命令行安装

`graph` 与 `api_token` 均为必填项，安装时需一并提供（`--secret api_token` 会交互读取 Token，不会写入命令历史）：

```bash
gety connector install --github buildaworld/gety-roam-connector \
  --set 'graph="<your-graph-name>"' \
  --secret api_token \
  --yes
```

默认只同步页面与元数据（不索引附件）。如需开启 PDF/Office 附件解析，追加：

```bash
--set 'extract_attachments=true' --set 'ocr_mode="pdf"'
```

只传仓库名而不填必填项会报 `config field graph is required`；也可以安装后在 Gety 的连接器设置界面补填或修改配置。

### 获取 Roam API Token

在 Roam 中打开 **Settings → Graph → API tokens**，创建一个**只读** Graph API Token（需要图谱管理员权限），填入连接器的 `api_token` 配置项。

## 关于 Full access 权限说明

安装时 Gety 可能提示「此连接器不在沙箱中运行，可以访问你能访问的一切」。这是预期行为：开启附件解析后，连接器需要调用本机 `sqlite3` 与 `gety` CLI 复用 Gety 本地解析引擎，并读写本地暂存目录、读取 Gety 本地数据库。按 Gety 的权限模型，调用外部子进程属于 Full access，无法放入受限沙箱；本仓库源码公开、已脱敏，可在审阅后放心安装。

## 配置项

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `graph` | — | 图谱名称（`roam://#/app/<graph>/…` 中的 `<graph>`） |
| `api_token` | — | Roam 只读 Graph API Token |
| `include_daily_notes` | `true` | 是否索引 Daily Notes |
| `namespace` | 空 | 仅索引指定命名空间；为空表示全图谱 |
| `open_target` | `desktop` | 结果打开方式：`desktop`（`roam://`）或 `web`（`roamresearch.com`） |
| `page_mode` | `full` | 同步模式：`full` 全量重扫 / `new_pages` 优先新页面 |
| `rescan_interval_polls` | `24` | `new_pages` 模式每 N 轮做一次全量重扫 |
| `enable_deletes` | `true` | 允许页面删除与附件策略清理；关闭后只增不删 |
| `extract_attachments` | `false` | 是否为附件创建独立文档（默认关闭） |
| `ocr_mode` | `off` | 附件解析范围，见下表（需同时开启 `extract_attachments`） |
| `staging_path` | `~/.gety-roam-staging` | 本地解析引擎暂存目录 |
| `max_staging_files` | `10` | 暂存文件数上限 |
| `max_file_size_mb` | `50` | 单附件大小上限 |
| `native_wait_seconds` | `10` | 单文件等待引擎解析的秒数 |
| `attachment_poll_cap` | `300` | 每轮最多处理的附件数 |
| `attachment_concurrency` | `12` | 附件下载/解析并发数 |

### `ocr_mode` 三档

| 值 | 行为 |
| --- | --- |
| `images` | 解析全部附件（图片与文档） |
| `pdf` | 仅解析文档附件（PDF、Office 等），跳过图片，并自动清理已索引的图片附件文档 |
| `off` | 默认。仅保留 Roam 页面与元数据，并自动清理全部已索引附件文档 |

自动清理受 `enable_deletes` 控制；从 `pdf` 切回 `images` 后，符合策略的附件会在后续轮询中重新解析。

## `metadata.block_uids`

页面文档的 `content` 保持按块渲染的 Markdown 不变；`WireDoc.metadata.block_uids` 额外提供块行号到 Roam block UID 的映射：

```json
{
  "block_uids": {
    "5": "oSWibd2Y5",
    "6": "lypBtZYl"
  }
}
```

- 键为最终 `content` 中 **1-based 行号**字符串，值为该行起始 block 的 UID。
- Daily Note 的日期头会在标题后插入 2 行，映射行号已自动 `+2` 偏移；末尾追加的 backlinks 不影响块行号。
- 映射对象 JSON 体积上限为 **16 KiB**（UTF-8）；超大页按行号前缀截断，并在 `metadata.block_uids_truncated` 标记为 `true`。
- 其他常用元数据包括 `type`（`page` / `daily_note`）、`daily_date`、`namespace`、`linked_pages`、`backlinks`、`url`、`web_url` 与 `app_url`。

## 本地开发与测试

```bash
deno task check   # 类型检查
deno task test    # 单元测试
deno task build   # 构建 dist/main.js
```

## License

[MIT](LICENSE) © buildaworld
