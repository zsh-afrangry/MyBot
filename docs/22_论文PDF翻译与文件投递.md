状态：已完成（2026-11-22，逐份交付反馈隔离验收）

# 论文 PDF 翻译与文件投递

## 功能

主人告诉 Kurumi 一篇或多篇论文，它找到公开 PDF，翻译后通过 QQ 文件或邮件附件交付。网站不能下载时，说明原因，请主人通过 QQ 上传 PDF，进入同一条处理链。每篇独立反馈，不把部分成功说成整批完成。

- 采用多个基础工具加一个按需启动的后台翻译任务，不是通用 Workflow 或 DAG 引擎。模型理解需求、选论文、组合步骤，后端掌管文件、进程、状态和投递。
- 论文来源：公开论文网站，或已登记身份通过 QQ 上传的 PDF。
- 产物：dual（原文译文对照，默认）、mono（纯译文）、both（两份都发）。
- 投递：QQ 文件只发回请求人本人；邮件走 `email_draft`、`personal_confirmation`、`email_send` 的自然语言二次确认。收件人来源、附件快照和大小限制见[文档20](20_邮件能力与横切扩展.md)，确认机制见[文档6](6_二次确认.md)。
- 不做：群聊、登录受限论文、OCR、GPU、自动重译、自动重发、跨厂商回退。

## 接口

### 工具

| 工具 | 动作与要点 | 权限点 |
| --- | --- | --- |
| `kurumi_translate` | `start`/`status`/`list`/`cancel`，使用真实 `documentId`/`jobId`。返回排队不代表完成 | `papers.translate`、`papers.read`、`papers.cancel` |

受管文档工具 `kurumi_document`、`kurumi_document_send` 与查找、改名规则见[文档35](35_PDF受管文档与长文档阅读.md#工具)。

用 `kurumi_translate(action=status, jobId)` 查看每份译稿的登记结果和该任务的自动投递。用 `kurumi_document(action=get, documentId)` 回查单个产物的投递和草稿记录。两处均返回 `feedback`。QQ 上传历史和邮件草稿各最多返回最近 10 条匹配记录，更多记录以 `truncated` 标示。

服务端参数取自受管配置，模型不能传端点、密钥、命令、并发、预算或超时；原生主机工具的受管文件边界见[文档37](37_受控电脑管理.md#可信宿主与路径红线)。

### 默认与登记组合

每次可选厂商、渠道、准确模型、强度、源/目标语言、页码与产物类型，只固定本次任务。默认火山方舟 `volc-ark` / `deepseek-v4-1-flash-economy-261017` / `high`，使用经 `sync-credentials.mjs` 从 `credentials.env` 窄注入至 `paper-credentials.json` 的 `VOLC_ARK_API_KEY`；登记表 `chatbot/plugins/kurumi-papers/python/profiles.json` 由 Node 和 Python 共用，不做跨厂商自动回退。

| 厂商 / 渠道 | 模型 | 强度 | 说明 |
| --- | --- | --- | --- |
| Volcengine Ark / volc-ark（默认） | `deepseek-v4-1-flash-economy-261017` | low、medium、high | 原生 `/responses`，`max_output_tokens=32768`，批次用 `text.format=json_schema` |
| DeepSeek / official | `deepseek-flash`、`deepseek-v4-pro` | none、low、high、max | 可选登记；请求传 `max_output_tokens=393216`，批次用 `text.format=json_schema` |
| OpenAI / naiccc | `gpt-6.1-sol` | low、medium、high、xhigh、max | 可选登记；凭据按 014→030→040 选择；未登记可靠输出上限，不传该参数 |

只接 GPT 与 DeepSeek，不接 Grok。冲突组合和未登记模型直接拒绝，不静默替换，不切 Chat。指定厂商、模型或唯一渠道时推导其默认强度，不继承另一厂商的字段。`none` 的样式保留不稳定，仍可按明确指定执行。

### 配置键

`plugins.entries.kurumi-papers.config`，schema 在 `chatbot/plugins/kurumi-papers/openclaw.plugin.json`，生产值在 `config/runtime.config.json`。

| 配置键 | 源码缺省 | 生产值 | 范围与含义 |
| --- | --- | --- | --- |
| `liveTranslationEnabled` | false | true | 付费翻译开关 |
| `feedbackActions` | 三项启用 | 沿用默认 | 分别选择 `paper.translate`、`paper.qq_upload`、`paper.mail_draft` |
| `maxPages` | 30 | 50 | 1–500，本次页数上限，超限须明确页码，不截页 |
| `maxRequests` | 300 | 300 | 1–2000，所有实际 API 尝试共同计数 |
| `maxReportedTokens` | 150000 | 600000 | 100–2000000，整篇已报告 token 预算，不是金额硬上限 |
| `apiConcurrency` | 1 | 4 | 1–6，单篇在途请求数 |
| `apiQps` | 1 | 1 | 1–4，每秒新开请求数 |
| `batchValidationRetries` | 1 | 1 | 0–4，当前批次校验失败后的额外重试次数 |
| `channelRecoveryRetries` | 1 | 1 | 0–4，全部渠道冷却后的额外恢复轮数 |
| `requestIdleTimeoutSeconds` | 100 | 100 | 1–600，有效正文空闲期限 |
| `timeoutSeconds` | 1800 | 1800 | 30–1800，整篇 worker 执行期限，不含排队 |

固定边界（不是配置项）：

| 边界 | 值 | 位置 |
| --- | --- | --- |
| 任务队列 | 一次一篇，最多 5 篇等待 | `service.js` |
| 单请求总期限 | 600 秒，独立于正文空闲期限 | `python/responses.py` |
| worker 资源 | 地址空间 12 GiB、单文件 100 MiB、CPU 1200 秒 | `runner.js` 的 prlimit |

### 操作者命令

```bash
bash chatbot/scripts/setup-paper-translation.sh
node chatbot/scripts/import-paper-credentials.mjs --source /绝对路径/凭据资料.txt --destination /home/afrangry/.openclaw-fusion/paper-credentials.json
node chatbot/scripts/import-paper-credentials.mjs --provider deepseek --source /home/afrangry/.openclaw-fusion/runtime-env.json --destination /home/afrangry/.openclaw-fusion/paper-credentials.json --replace
```

安装与凭据导入是操作者写入步骤，不是模型工具。默认导入中转 GPT 段的三个指定变量，`--provider deepseek` 只取显式 JSON 来源中的 `DEEPSEEK_API_KEY`。已有目标拒绝覆盖，`--replace` 原子合并所选厂商并保留另一厂商，拒绝链接、非 0600 目标和未知旧字段。配置同步见[配置契约](../config/README.md)。

### 文件与路径

| 位置 | 内容 |
| --- | --- |
| [受管文档库](35_PDF受管文档与长文档阅读.md#代码与上限) | 导入、存储与查找，论文、QQ、邮件共用 |
| `chatbot/plugins/kurumi-papers/{index,profiles,service,runner,failure,notification,outputs}.js` | 工具、配置解析、任务、固定子进程、失败说明 |
| `chatbot/plugins/kurumi-papers/python/{engine,responses,http_worker}.py` | 排版适配、批次验证与有界恢复、可取消的一次性 HTTP |
| [共享 QQ 投递入口](32_QQ渠道与SnowLuma.md#私聊出站投递) | 论文文件和通知的实际投递 |
| [QQ 文件入站](32_QQ渠道与SnowLuma.md#私聊文件入站与分流) | PDF 接收与失败分流 |
| `/home/afrangry/.openclaw-fusion/documents/` | 受管记录、files、jobs、work、cache、`events.jsonl` |
| `/home/afrangry/.openclaw-fusion/paper-credentials.json` | 0600，GPT 凭据和 `DEEPSEEK_API_KEY` |
| `/home/afrangry/.openclaw-fusion/venvs/paper-translation/` | 独立 Python 环境，按锁文件重建 |

## 原理

```mermaid
flowchart LR
    A[论文名称或链接] --> B[模型检索准确公开来源] --> C[kurumi_document fetch] --> F[受管文档 ID]
    D[已登记身份 QQ 上传 PDF] --> E[可信入口与受控下载] --> F
    F --> G[kurumi_translate start] --> H[固定 Python CLI / BabelDOC]
    H --> I[原生 Responses / 有序凭据降级]
    H --> J[所选产物 ID]
    J --> K[请求人 QQ 文件投递]
    J --> L[email_draft / 确认 / email_send]
```

翻译进程生成产物后即退出，由 Node 后续投递，不为等邮件确认保留 Python 内存。不驻留翻译服务，不新增监听端口。排版引擎是 PDFMathTranslate-next 2.9.0 的 BabelDOC 0.6.2，配项目自有的 Responses translator，直接调用锁定引擎的同步 API。不用其默认 Chat translator，不改 site-packages，不启动 WebUI。升级这些版本须重新验收。

### 文件、来源和状态

- 身份和权限按[文档24](24_统一身份与权限管理.md)：主人文档在根目录，成员在 `subjects/<QQ>/`。查询、取消、重发和自动投递绑定真实请求人，后台结果不转发给主人。队列共用且逐篇串行，成员不能用邮件，也不能读他人文档和任务。
- 受管文档 ID、存储、公开下载与缓存见[文档35](35_PDF受管文档与长文档阅读.md#受管文档)；QQ 上传 PDF 的入站与分流见[文档32](32_QQ渠道与SnowLuma.md#私聊文件入站与分流)。
- 任务状态：queued → running → succeeded / failed / cancelled / interrupted。会话 ID 和调用 ID 生成幂等键，同键不同参数拒绝，重放不再付费。
- 投递状态与任务状态分开：`not_requested`、`dispatching`、`platform_accepted`、`failed_or_unknown`。succeeded 只表示产物已登记。Gateway 重启时未完成任务标为 interrupted，遗留的 dispatching 标为 `failed_or_unknown`，都不自动重译、不自动重发。
- QQ 按任务和产物类别定位本轮自动上传，按产物 ID 查询文件的上传历史。已受理、明确拒绝及回执未知各自显示。缺少文件关联的旧记录只展示可核实的事实。当前 QQ 文件回执只证明平台受理，客户端送达和已读仍为未知。
- 邮件草稿按冻结附件中的产物 ID 关联。仅有 `mail.history` 和 `email_outbox` 的主人可看草稿 ID 和创建时间。草稿是否已送交 SMTP 可用邮件回执核对。 [文档20](20_邮件能力与横切扩展.md)

### 后台失败说明

翻译失败、或译文已生成但投递失败或未知时，先保存 worker 用量、阶段和结构诊断，再生成白名单字段的 `failureSummary`，供 status、list 和通知共用。

- 说明区分：单篇 token 或请求上限、上游余额/配额/鉴权、渠道中断、总时限、输出校验、文件投递。`translation_budget_exhausted` 不解释成账号余额不足，未知用量不计作 0。
- 失败说明只使用响应状态、未完成原因和实际输出上限，不把上游任意正文带进通知。`max_output_tokens` 解释为本次输出（含推理）到限，`content_filter` 单独说明，缺少原因时不猜。
- status 和 list 只返回有界的任务视图和用量汇总，不含逐请求回执、请求人绑定和内部路径。
- 摘要交给请求人绑定的原会话和 Agent，经 `response-core` 与公开会话准入生成说明，沿用该会话的人格、近期聊天和模型。说明回合关闭工具执行，发送前复核身份和权限。不自动重译、不调预算、不换厂商、不重发文件，成员的结果不改发给主人。生成失败记 `generation_failed`，不发固定兜底，也不假记已通知。通知经 QQ 公开接口，沿用原幂等键，未知不补发。表达边界见[文档21](21_后端职责分层与可插拔实现.md)。

### 用量与空闲超时

- 从请求开始或最后一次非空白的 `response.output_text.delta` 计时。心跳、创建事件、思考事件和空白不重置。无正文超时先取消 HTTP 进程，记 `api_output_idle_timed_out_unknown` 和未知用量，再按下表切渠道或有限恢复，只重试当前批次。持续有正文仍受 600 秒单请求期限和整篇期限约束。
- 没有可见正文不证明上游没推理、没计费，本地取消也不保证上游停止计费。只有状态为 `completed`、报告了用量且校验通过的响应可用于译文。已报告的用量即使任务失败仍计入预算，未报告的渠道中断记 unknown。所有实际尝试共同消耗请求和用量预算，不自动重跑整篇。
- 校验通过的译文批次保留在本人缓存，整篇失败不清除已完成批次；同一模型、强度、语言和协议的后续任务可复用。单任务用量只统计本次实际 API 请求，不包含命中本地缓存的历史消耗。
- 每次请求独立上下文，不带 `previous_response_id`，顶层 `instructions` 明确。流式译文只采用终态 response 的完整 output_text 和用量，不采用 reasoning、部分 delta、空输出和 incomplete。任务回执保存请求数、实际模型、请求与回显强度、各类 token、responseId 和凭据名称，不保存密钥。
- 工具、后台任务、批次/API、缓存、引擎阶段、产物和投递进入共享执行树；实际请求/响应及回执通过主人日志查询按需展开。脱敏、保留、历史缺失和 token 汇总契约统一见[文档18](18_跨模块链路日志查询.md#用量与正文)。
- GPT 批次用原数组协议。DeepSeek 批次传 `text.format=json_schema`（`translations` 对象数组、原 ID 枚举）。无论 API 是否接受 schema，本地都核对条数、ID、非空译文和全部公式、样式标记；只允许去掉一个完整的外层 JSON 围栏，不从解释文字里抽取片段。源码、模型、强度和批次协议都进入缓存键。校验失败只记结构原因、数量和位置。

### 重试与渠道切换

实现在 `python/responses.py`。凭据按 014→030→040 选择，同模型同强度，不跨厂商回退。

| 情况 | 处理 |
| --- | --- |
| 明确鉴权失败 | 该凭据冷却 24 小时，直接切下一个 |
| 额度不足 | 直接切换，冷却 120 秒 |
| 短暂限流 | 同渠道退避一次，仍失败则切换并冷却 120 秒 |
| 临时渠道错误、连接或读取超时、流中断 | 切下一个并冷却 300 秒，每批每渠道每轮最多一次 |
| 可切换的 HTTP 状态 | 408、500、502、503、504、520、522、524、529 |
| 所有渠道暂不可用 | 按 `channelRecoveryRetries` 有界恢复，每轮最多等 330 秒，同渠道同时只做一个恢复探测，耗尽即终止 |
| 无鉴权证据的 403、参数或权限错误、错误的模型或强度 | 明确失败，不用换渠道掩盖 |
| 译文结构、公式、样式校验失败 | 按 `batchValidationRetries` 只重试当前批次，失败输出不缓存、不拼进译稿 |

冷却保存在该身份的缓存目录，供它后续任务使用。成功后解除该渠道的相应冷却。任务终态时停止准入并中断在途等待，已完成的响应仍计账。恢复受整篇时限和预算约束，不保证金额上限。`api_stream_error` 只说明没拿到该批完整响应，不能据此归因于厂商、中转或超时。

### Worker 隔离

固定 worker 只挂载系统文件、只读 Python/适配器/日志辅助模块、单任务目录与缓存、诊断目录，清空宿主环境，凭据只经 stdin 传入。取消或超时终止整个进程组。翻译允许出站网络，用于调用固定 API、下载布局模型和字体，网络并未隔离。备份和恢复规则见[文档12](12_系统资产、备份与回退.md)；恢复演练的副本会关闭 `liveTranslationEnabled` 并清空论文凭据。

## 限制与已知问题

- **性能边界。** 新身份首次使用在 API 前约有 5 分 55 秒公共资源初始化，全渠道冷却时等待很长；尚无共享资源预热优化，初始化和资源准备的细分计时及阶段内进度不完整。多人并发、长期压力和新成员冷启动的性能对照未覆盖。
- **030 凭据用量异常未查清。** 曾有 9 笔 030 的请求报告约 2.3 万输入 token，明显偏高，渠道侧来源和修复未处理。官方 DeepSeek 渠道成功不能说明它已修复。
- **缓存验收边界。** 逐任务缓存命中与来源关联可查；采集上线前的任务没有缓存轨迹，旧缓存可能来源未知，不能由请求数倒推历史命中。成员身份验收范围见[文档24](24_统一身份与权限管理.md)。
- **质量与强度范围。** MAX 冷缓存、全文逐字和公式校对未覆盖。DeepSeek Flash/low 的整篇结果不能替代 high 档的验收，V4 Pro 只测过短句。`none` 档的标记保持不稳定。
- **渠道可靠性。** 只测过真实短句、部分自然降级和故障注入，没有专门制造渠道耗尽、凭据吊销或每种切换顺序的真实故障，不保证所有凭据长期可用。
- **恢复范围。** Fusion 已有成套隔离恢复；它不证明含真实论文、译稿与在途任务的翻译交付恢复，也不证明真实凭据/API/QQ 可用，范围见[文档12](12_系统资产、备份与回退.md)。

## 如何验证

离线测试不外发、不调用付费 API；Node 用 `/usr/bin/node`，引擎用已安装的锁定 Python 环境：

```bash
/usr/bin/node --test chatbot/tests/papers/*.test.mjs
python3 chatbot/tests/papers/responses_test.py
python3 chatbot/tests/papers/concurrency_test.py
python3 chatbot/tests/papers/reliability_test.py
/home/afrangry/.openclaw-fusion/venvs/paper-translation/bin/python chatbot/tests/papers/engine_test.py
python3 chatbot/tests/papers/trace.test.py
/home/afrangry/.openclaw-fusion/venvs/paper-translation/bin/python chatbot/tests/papers/cache-trace.test.py
/usr/bin/node --test chatbot/plugins/kurumi-mail/test/*.test.js chatbot/plugins/kurumi-qq/test/*.test.js chatbot/tests/log-query/*.test.mjs
```

整篇翻译与主人/成员 QQ 收件已有真实验收；全文与公式质量、MAX、改名及长期体验需单独核验。

交付反馈场景使用模拟翻译器、回环 OneBot 和真实邮件草稿工具，覆盖两份生成、一份受理、另一份回执丢失并关联草稿，以及重启后的只读回查。

`chatbot/tests/papers/` 下的 `acceptance-*` 脚本不是离线测试。其中 `acceptance-host.mjs`、`acceptance-file-ingress.mjs`、`acceptance-api.py`、`acceptance.mjs` 会访问公开站点、调用真实模型或付费翻译 API，`acceptance.mjs` 加 `--send-qq` 或 `--send-mail` 才向本人外发；`acceptance-download.mjs` 只访问公开论文站点并校验 PDF，不调用模型和外发；`acceptance-worker.mjs`、`acceptance-notification-host.mjs` 只起隔离进程，不用凭据或外发。运行前先读脚本头部注释并取得授权，每次用新的 `--out`，不自动续跑付费任务。
