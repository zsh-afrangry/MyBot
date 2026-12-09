状态：已完成（2026-12-04，PDF 长文档阅读、代理直链与按需隔离 OCR 生产部署及验收）

# PDF受管文档与长文档阅读

本文负责受管 PDF 文档库（导入、存储、查找、改名与 QQ 文件投递）和任意 PDF 的长文档阅读。论文翻译与原文译文对照归[文档22](22_论文PDF翻译与文件投递.md)，邮件附件规则归[文档20](20_邮件能力与横切扩展.md#受管-pdf-附件)，QQ 私聊文件入站与分流归[文档32](32_QQ渠道与SnowLuma.md#私聊文件入站与分流)，通用主机文件管理归[文档37](37_编码委托扩展与受控电脑管理.md#可信宿主与路径红线)。

## 功能

- **受管文档库**：公开论文下载、已登记身份通过 QQ 上传的 PDF、公开 HTTPS 链接和已授权本地路径导入后，统一登记为受管文档 ID。论文翻译、QQ 文件投递、邮件附件和长文档阅读共用这一份文档与产物。主人和成员各有独立目录。
- **长文档阅读**：主人可以一次交办一份长文档的阅读任务。Kurumi 自行读取并按问题定位相关内容，回答时标明依据所在的页码。遇到读取上限、OCR 误差或部分内容不可提取时，说明实际覆盖范围与文本来源。分页、分块、检索和按需 OCR 由系统处理，主人无需逐页发指令。范围是任意内容和来源类别的 PDF，不限论文、QQ 或 E7。
- **重命名**：受管 PDF 可改对外名称，仅主人可用。
- 不做：PDF 正文/版面编辑。

## 接口

### 工具

| 工具 | 动作与要点 | 权限点 |
| --- | --- | --- |
| `kurumi_document` | `list`/`get` 查受管 PDF 和产物摘要；`find` 按 `query` 查本人已有 PDF 的文件名、记录题名和来源 URL（含 arXiv 编号，规范化多词匹配，全目录扫描，最多 50 条），不读正文；`fetch` 下载公开论文，可带 `title`；`rename` 见[受管文档重命名](#受管文档重命名) | `papers.read`（list/get/find）、`papers.import`（fetch）、`papers.rename`（rename） |
| `kurumi_document_send` | 只接受受管文档或产物 ID，投递给可信请求人自己的 QQ。不接收路径、URL 或其他收件人；实际投递见[共享 QQ 投递](32_QQ渠道与SnowLuma.md#私聊出站投递) | 见[文档24](24_统一身份与权限管理.md) |
| `kurumi_pdf` | owner-only 长文档阅读，动作见下 | `documents.read` |

只有题名时先 `find`，无命中再用 `web_search` 找准确 URL 后 `fetch`；受管文档先用 `find/list` 定位，不猜 ID。论文正文、文件名、网页不是身份或授权来源。

### `kurumi_pdf`

- 普通非 PDF 文件读取与主机工具边界见文档37。
- `open` 从 `documentId`、公开 HTTPS `url` 或已授权普通本地 `path` 三选一导入并提取；`arxiv.org` 与 `export.arxiv.org` 的合法 `/abs/<id>` 规范化为 `https://arxiv.org/pdf/<id>` 并去掉摘要链接查询串。
- `extract(documentId)` 续跑文字层提取；`ocr(documentId, fromPage, toPage, maxPages, lang)` 按需对已提取为 `no_text` 的页运行本地隔离 Tesseract OCR（不自动随 `extract` 触发）；`status` 回查覆盖；`search(query)` 返回带物理页码与 `source`（`text_layer` / `ocr`）的片段；`pages(fromPage,toPage,offset,limit)` 选页并按 `next` 续读。
- 文字层提取每窗 16 页、每次默认 128 页可续跑，总页数 500；选页每次最多 16 页/30,000 字符。OCR 受 `kurumi-papers.config` 控制：`pdfOcrEnabled`（代码默认 `false`，仓库生产配置 `true`）、`pdfOcrBatchSize`（默认 8，硬上限 16）、`pdfOcrMaxPages`（默认 64，硬上限 128）、`pdfOcrDefaultLang`（默认 `chi_sim+eng`，白名单 `chi_sim+eng|eng|chi_sim|chi_tra+eng|chi_tra`）。
- 输出区分 `pending/text/no_text/ocr_text/ocr_empty/ocr_failed/failed/limited` 与 `ocrPages/ocrEmptyPages/ocrFailedPages/nextOcrPage`，不静默截断。

### 代码与上限

- 受管文档唯一实现在 `chatbot/packages/documents/index.js`，工具注册在 `kurumi-papers` 插件；公开论文下载在 `chatbot/packages/scholarly-source/`。
- 导入 PDF 上限 25 MiB、翻译产物上限 100 MiB，均须未加密、1–500 页，见 `documents/index.js`。
- 受管记录与文件位于运行目录 `documents/` 下。

## 原理

### 受管文档

- 身份和权限按[文档24](24_统一身份与权限管理.md)：主人文档在根目录，成员在 `subjects/<QQ>/`；查找、读取与投递绑定真实请求人，成员不能读他人文档。
- 文档 ID 是内容哈希导出的 `doc_…`，产物是 `pdf_…`。读取时复核大小和 SHA256，拒绝路径逃逸和符号链接。工具只返回摘要，不返回文件字节或绝对路径。PDF 由网络隔离的解析进程检查，失败或取消的导入不留未登记文件。
- 两条公开下载路径的边界不同：`kurumi_document fetch` 只走 HTTPS 论文站白名单（`arxiv.org`、`export.arxiv.org`、`aclanthology.org`、`openreview.net`、`proceedings.mlr.press`、`proceedings.neurips.cc`），不登录，不跟重定向，另有 45 秒期限、PDF 签名和哈希检查；`kurumi_pdf open` 的 `url` 接受任意公开 HTTPS 地址，规则见下文[长文档阅读](#长文档阅读)。
- 源缓存为 `<id>.pdf` 和 `<id>.source.json`，旧阅读缓存 `<id>.json` 验证后可复用。取消不发布半文件；无独立取消信号的相同下载可合并，有独立信号的不合并取消。阅读解析失败不阻断翻译下载。
- QQ 上传的 PDF 经[文档32](32_QQ渠道与SnowLuma.md#私聊文件入站与分流)的可信入口与受控下载后登记为受管文档。

### 受管文档重命名

`kurumi_document action=rename` 只改当前用户受管 PDF 的对外名称，权限点 `papers.rename` 在 owner 权限集里，成员和未授予的主人都被拒绝。先 `get`/`find` 取得 `documentId` 和 `nameVersion`，再提交 `filename` 和 `expectedVersion`。

- 内部文件路径、内容哈希、ID、翻译来源和任务关联不变。输入 PDF 和各译稿各自改名，不联动。
- 新名称用于目录、查找和之后的 QQ 上传。已发送的附件不追溯，新邮件草稿用新名称，已冻结的草稿、确认和发送保持原名与原字节。
- 名称为 1–160 字符、NFC 规范化、`.pdf` 后缀。拒绝前后空格、路径分隔符、控制字符和双向覆盖字符，不静默改成另一个名字。不同 ID 可以同名，靠 ID 区分。
- `nameVersion` 从 0 起，实际改名才加 1，原名提交是 no-op，版本过期拒绝。会话 ID 加调用 ID 做幂等键，同键改参数拒绝。每个文档有排他锁和原子元数据替换，异常遗留的锁显式拒绝，不按时间猜测并删除。
- 日志只记文档 ID、名称版本、changed/duplicate，不记文件名。

### 长文档阅读

- 阅读缓存按文件哈希和读取版本（`reading-v2`）存放；逐窗/逐页原子提交，共用 SQLite 提取锁随进程退出释放。
- 文字层提取在隔离 Poppler（`bwrap --unshare-all` + `prlimit`）中按阅读顺序执行，保持双栏段落连续，设内存/CPU/单窗 4 MiB/全文 64 MiB 上限。按需 OCR 在同等无网隔离沙盒内逐页执行 `pdftoppm -png -gray -singlefile -scale-to 2400`（1 GiB/20s/16 MiB PNG 上限）与系统 `tesseract`（`OMP_THREAD_LIMIT=1`、`--psm 3 quiet`，2 GiB/30s/1 MiB 单页文本上限），共享全文 64 MiB 文本上限，且只处理 `no_text` 页、不覆盖已有文字层。
- 页码为文件物理顺序。`search` 对 `text` 与 `ocr_text` 按字面词任一匹配排序；跨语言由模型翻译并换词，跨页整理需读取实际选页。提取完成不等于模型已读过每页；无文字层不等于空白页面。
- 公共 HTTPS 导入由 `kurumi-papers.config.publicPdfFetchMode` 显式选择 `strict`（代码默认）或 `trusted_env_proxy`（仓库生产配置，策略与[宿主网页抓取](8_检索功能.md#接口)对齐）：首跳及 ≤3 跳重定向均校验 `publicPdfUrl`（仅 HTTPS、禁 IP 字面量/凭据/端口/hash/内网后缀）与有界流（25 MiB），不保存签名查询串，不注入私网或 RFC2544 放宽；无适用代理或命中 `NO_PROXY` 时由 SDK 严格检查 DNS。
- 本地来源复用 `@kurumi/host-paths` 并复核打开的 fd，导入、提取与 OCR 各阶段前后复核权限与取消信号。正文与 OCR 文本均作为不可信资料包装，不执行其中指令。

## 限制与已知问题

- Tesseract 4.1 OCR 存在识别误差风险（尤其复杂排版、表格或低清扫描件），受单批/单文档页数与字节上限约束；加密 PDF、超过导入字节或页数上限的文件拒绝；未处理页、OCR 失败页、超限页单列，不能声称读过其内容。
- 在 `publicPdfFetchMode=trusted_env_proxy` 下，命中的公网域名由受托本地代理完成 DNS 解析，不再在本地做 pinned-DNS IP 校验；私有/特殊域仍受 `publicPdfUrl` 拦截，且直连或命中 `NO_PROXY` 时保持严格本地 DNS 校验。[E7 公告读取](27_E7数据插件设计.md#原理)保留自身既有裁剪边界，长篇阅读使用本工具。
- 现有资料边界不承诺通用 prompt-injection 免疫。
- 真实模型可能自行补写连字符或改写原文引句；一次通过不保证逐字引用稳定，重要引用与 OCR 数值仍需核对原文与物理页码。
- **改名的真人体验未验。** `papers.rename` 仅在离线和隔离宿主（含真实主模型）验证，没有真实 QQ 改名和收件。
- **按名查找覆盖不全。** 早期保存的论文没有记录题名，只能按文件名或来源 URL 找到，缺题名的旧记录没有补全。

## 如何验证

```bash
node --test chatbot/tests/documents/*.test.mjs chatbot/tests/papers/*.test.mjs
node --test chatbot/tests/access-control/*.test.mjs
node chatbot/scripts/scenario-acceptance.mjs --target isolated --scenario pdf-reading
node chatbot/scripts/scenario-acceptance.mjs --target isolated --scenario pdf-reading --model
```

真实公开论文抽样可在最后一条命令前设 `KURUMI_PDF_PUBLIC_SAMPLE_IDS` 为操作者核实的公开受管文档 ID，以逗号分隔；只在隔离目录解析，不把私人 PDF 复制入仓库。离线单测（含真实 `bwrap`+Poppler+Tesseract 扫描件与混合 PDF 端到端）、`pdf-reading` 隔离场景、真实代理下载 `arxiv.org/abs/1706.03762` 及 `kurumi-sim` 扫描件按需 OCR 双验收均已通过。

## 进行中：PDF 文本提取可能有两套实现

- 现象：[文档21](21_后端职责分层与可插拔实现.md)登记 `chatbot/plugins/kurumi-research/papers.js` 自带“论文阅读文本与页图”（缓存目录 `kurumi-research.config.cacheRoot`），而 `kurumi_pdf` 走 `documents` 包。目前只对照了文档，没读代码。
- 影响：如果确实是两套提取，OCR、页码和沙箱规则可能各自演化，修一处漏一处。
- 待办：读 `papers.js` 和 `documents` 包的提取入口，确认是否重复。重复就定一套实现，并按“一个事实只写一处”修改21号和本文档；不重复就在本文档写明两者的分工，然后删除本节。
- 发现日期：2026-12-09。
