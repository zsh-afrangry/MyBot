状态：已完成（2026-12-06，防抖、双路入站图片、自然过渡与静默兜底、多图/受控文件出站验收）

# QQ 渠道与 SnowLuma

本文按接入方式记录 QQ 的消息行为、配置和验证，范围包括 SnowLuma、QQ 开放平台和 QQ 开发者平台。当前功能只涉及 SnowLuma 的 OneBot 私聊。服务和启停见[文档 9](9_运行维护.md#服务)，链路查询见[文档 18](18_跨模块链路日志查询.md)，TTS 语音合成与 `kurumi_voice` 工具见[文档 40](40_Kurumi语音条与语音合成.md)。

## 功能

### SnowLuma 私聊入站防抖

同一私聊的普通文本按到达顺序收集。每来一条就重新计静默时间；默认静默 5 秒或从批次首条起满 15 秒时提交。批次内各条之间用换行分隔，交给宿主处理一轮。

命令、带码确认和含引用或媒体的消息单独处理。收到这类消息时，先提交同一会话内已收集的文本，再提交该消息。

### 主人私聊文件与图片落地工作区

当 `kurumi-host-control` 启用并配置 `hostPaths.defaultWorkspace`，且主人具备 `documents.read` 时，主人 QQ 私聊发送的非 PDF 常见办公/文本文件（`xlsx`、`csv`、`tsv`、`docx`、`txt`、`md`、`json`，单文件 ≤ 20 MiB）由 `qq-delivery.stageAttachment` 清洗文件名（中和红线文件名）后保存至默认工作区 `qq-inbox/<YYYY-MM-DD>/`，并将 `staged_to_workspace` 真实路径交由当前回合的 `office_read` 或后续导入工具处理。PDF 按下节[私聊文件入站与分流](#私聊文件入站与分流)进入受管文档库；成员入口严格维持仅限 PDF。

主人 QQ 私聊入站图片（含表情图，每轮最多 3 张）在保持宿主看图 `media` 的同时，向当前回合注入经转义的 `<qq_inbound_images>` 双路径上下文：`mediaRef` 为 `media://inbound/<文件名>`（供浏览器直接上传），并在启用默认工作区时由 `stageWorkspaceImage` 校验普通文件、8 MiB 上限、图像魔数与符号链接祖先，原子抄送（`0600`）至 `kurumi-space/qq-inbox/<YYYY-MM-DD>/`（不自动清理），提供 `workspacePath` 供本地脚本处理；抄送失败仅告警不阻断看图。成员不执行抄送且不接收双路引用，`.openclaw-fusion` 的 L3 宿主红线保持不变（见[文档37](37_编码委托扩展与受控电脑管理.md)）。

### 私聊文件入站与分流

已登记身份私聊发送的 PDF 经可信入口与受控下载登记为[受管文档](35_PDF受管文档与长文档阅读.md#受管文档)；主人的非 PDF 文件按上节落地工作区。接线在 `chatbot/plugins/kurumi-qq/src/{attachments,inbound}.js`。

- QQ 文件 URL 取自已鉴权 OneBot 的 `get_private_file_url`，忽略消息正文里的任何 URL。只允许已登记的 QQ CDN，或公开 IPv4 的固定 `/asn.com/` 路径；IPv4 以固定的 `multimedia.nt.qq.com.cn` 做 SNI 和证书校验，不关闭 TLS 验证。内网和保留地址拒绝。
- 每条消息最多处理前 3 个文件，超量标为 `not_processed`。只有标为 `.pdf` 的候选会下载，随后校验真实字节。`qq_attachment_results` 逐项给出 `registered`、`unsupported_type`、`rejected`、`download_failed`、`validation_failed`、`import_failed`、`not_processed`，只有 `registered` 带本次真实文档 ID。文件名和扩展名是不可信数据。
- 收到文件不等于请求翻译。成功的 PDF 结合本次文字和前文待续请求处理，用途不明先问。失败附件不能拿历史 PDF 顶替。只有失败附件、没有文字、引用和有效媒体时，由 QQ 频道生成绑定会话的模型说明，不派发业务工具，没有固定兜底文案。带文字的附件消息交给模型。
- 追踪事件 `paper.qq_receive`（类型、状态、错误码、成功 ID）和 `paper.qq_ingress_route`（是否派发模型）可按 QQ 消息 ID 查询，不记文件名、正文和签名 URL。查询见[文档18](18_跨模块链路日志查询.md)。

### 私聊出站投递

共享包 `chatbot/packages/qq-delivery/` 是论文、编码、E7、语音条与 QQ 频道自身私聊出站的唯一实现，通过 `createQqDelivery` 暴露，统一负责目标校验、分类日配额和投递账本：

- **文档、文本与单图（`sendDocument`、`sendText`、`sendImage`）**：图片校验二进制签名和大小，使用独立滚动额度与持久回执。
- **批量多图（`sendImages`）**：支持单轮 1–8 张图片（单图 ≤ 8 MiB，支持 PNG/JPEG/GIF/WEBP），整批前置魔数与 MIME 校验，可选附言（≤ 500 字）随首张图发送，后续图片按 `segmentDelayMs` 节流发出，逐张子键入账并共享图片分类日配额。
- **受控文件（`sendFile`）**：脱离论文 PDF 库耦合，走 OneBot `upload_private_file`（上传超时 180 秒，单文件 ≤ 50 MiB），覆盖音频（`.mp3`/`.wav`/`.ogg`/`.m4a`）、视频（`.mp4`）与文档（`.json`/`.pdf`/`.txt`/`.md`/`.csv`/`.tsv`/`.xlsx`/`.docx`）；调用方须显式提供 `allowedRoots`，底层 `realpath` 复核普通文件并拦截符号链接逃逸，支持可选伴随文本、独立 `file:` 账本前缀与分类日配额。
- **语音条（`sendVoice`，`voice.js`）**：接受受控目录内的本地音频文件（`.ogg`、`.mp3`、`.wav`、`.amr`、`.silk`，上限 10 MiB），经 OneBot `send_private_msg` 的单段 `record` 发送为 QQ 语音条（PTT），区别于 `sendFile` 发出的音频文件；同样支持幂等账本、分类日配额与每次发送前授权复核。

### 回合进度与静默兜底

模型自然过渡通过 preamble、工具开始前的 partial 缓冲和直接 commentary block 投递，共用每轮精确文本去重、20 秒最小间隔和最多 6 条的门控。preamble 的 `update` 按 item 缓冲，在工具开始时取最新文本；`end` 或省略 phase 时立即尝试投递。最终回复维持独立的可见性规则。

一轮开始后 90 秒仍无可见投递时，宿主根据是否已开始工具执行发送一次简短等待提示，不获取当前会话的工作准入、不启动额外模型请求。成功投递过渡语或最终回复、回合结束及取消均停止计时。`qq.progress_summary` 在门控或兜底活动时记录预留过渡数、兜底尝试标记和 `empty/duplicate/throttled/capped` 计数；不记录聊天正文、过渡语或工具参数。发送失败保留去重及条数预留，实际投递仍以出站账本为准。

## 接口

在 [`config/runtime.config.json`](../config/runtime.config.json) 的 `channels.kurumi-qq` 调整参数，按[配置同步契约](../config/README.md#应用与生效)生效。

| 配置键 | 配置值 / 缺省值 | 作用 |
| --- | ---: | --- |
| `inboundDebounceMs` | 5000 | 静默时间，范围 0–10000 ms；省略或设为 0 时即时处理 |
| `inboundDebounceMaxWaitMs` | 15000 | 从首条起的最长收集时间，范围 1–60000 ms；缺省 10000 ms，须不小于静默时间 |
| `progressMinIntervalMs` | 20000（缺省） | 自然过渡最小间隔；0 允许连续投递 |
| `progressMaxCount` | 6（缺省） | 每轮最多自然过渡数；0 关闭自然过渡 |
| `silenceFallbackMs` | 90000（缺省） | 一次性无可见投递兜底；≤ 0 关闭 |

`chatbot/packages/qq-delivery/` 导出原语：

- `sendImages({ cfg, to, images, text, key, signal, dailyLimit = 20, assertDirectAdapterHandoff, feedback })` → `Promise<{ channel: 'kurumi-qq', messageIds: string[], replayed?: boolean }>`
- `sendFile({ cfg, to, filePath, fileName, contentType, kind, text, key, signal, dailyLimit = 20, assertDirectAdapterHandoff, allowedRoots, apiCall })` → `Promise<{ channel: 'kurumi-qq', messageId?: string, fileId: string | null, replayed?: boolean }>`
- `sendVoice({ cfg, to, filePath, contentType, key, signal, dailyLimit = 20, assertDirectAdapterHandoff, allowedRoots })` → `Promise<{ channel: 'kurumi-qq', messageId: string, replayed?: boolean }>`；`contentType` 为 `audio/ogg`、`audio/mpeg`、`audio/wav`、`audio/x-wav`、`audio/amr`、`audio/silk` 之一，账本前缀 `voice:` + `subjectDeliveryPrefix` + `key`
- `MAX_WORKSPACE_FILE_BYTES`（20 MiB）、`MAX_PRIVATE_FILE_BYTES`（50 MiB）、`PRIVATE_FILE_KINDS`、`resolveControlledFile`

## 原理

`kurumi-qq` 在身份、会话路由校验和入站去重后，按会话使用 [OpenClaw 入站防抖 SDK](https://docs.openclaw.ai/plugins/sdk-channel-inbound#debouncing)。重连的重复事件不延长窗口。每条消息独立保留账本记录，主人活动在接收时上报。

频道通过 SDK 的 `suppressDefaultToolProgressMessages: true` 接管进度呈现，使隐藏工具摘要时仍能接收 preamble 回调；自带工具进度文本保持抑制，自然过渡经 `progress.js` 统一门控后交给原私聊投递器。

一批最多收集 16 条、正文合计 16,000 个 UTF-16 单元，超过上限分成下一批。模型收到合并的正文，宿主同时收到原消息 ID 列表，并继续管理回合排队。命令和依赖原消息的可信请求取批次最后一条的原文和消息标识；[二次确认](6_二次确认.md)和显式记忆请求宜单独发送，待该轮处理后再发下一条。

各出站原语复用 `Ledger`（叠加 `subjectDeliveryPrefix` 实现按收件人隔离的幂等与日配额），每次物理发送前复核 `assertDirectAdapterHandoff?.()`；大文件采用本地受控路径直接上传，避免内存 base64 膨胀；`sendFile` 的伴随文本在文件上传成功后以独立子键 `file:<key>:text` 发送。`kurumi-sim` 的 `onebot-peer.mjs` 同步支持捕获 55 MiB 内文件上传与多图/语音条消息段。

语音条依赖 SnowLuma 1.14.21 内置的原生 `ffmpegAddon.linux.x64.node`（`convertToNTSilkTct` 与 `getDuration`）：收到 `record` 消息段（`file://` 本地路径）后自动把常见音频转为 NTQQ Silk 并上传，无需外部 Silk 编码器。

## 限制与已知问题

- 单独一条普通文本也会等静默窗口。一轮对话仍可能因工具调用发出多次模型请求。
- 缓冲只驻留进程内存。账号正常关闭时，仍在缓冲中的消息标记为失败；进程重启不重放缓冲。
- 视频出站统一走 `upload_private_file` 发送 `.mp4` 文件，不接入 OneBot `video` 内嵌消息段。
- OneBot `record` 消息段不能与 `text`/`image` 混在同一条消息里，`sendVoice` 只发送单段 `record`。
- 群聊入口保持关闭，QQ 频道与 QQ 空间暂不接入。

## 如何验证

按[文档 9](9_运行维护.md#开发与验证)准备本地 SDK 并构建确认核心后运行：

```bash
node --test chatbot/tests/qq-delivery/*.test.mjs chatbot/tests/acceptance/kurumi-sim.test.mjs
node --test chatbot/plugins/kurumi-qq/test/progress-transitions.test.js
node --test chatbot/plugins/kurumi-qq/test/*.test.js
node chatbot/scripts/log-query.mjs --since 20m --last-turns 8 --format table --no-text
```

离线单测（`media-delivery` 6/6、`kurumi-sim` 13/13、`kurumi-qq` 175/175 含 `workspace-image-ingress` 与 `progress-transitions`）、`kurumi-sim` 真实模型入站图片脚本处理、隔离 Gateway 闭环，以及本人 QQ 真人连续多条防抖、多图批量发送、`.wav`/`.json`/H.264+AAC `.mp4` 私聊文件接收与播放，以及语音条 `record` 发送与客户端试听均已验收通过。

## 进行中：OpenClaw 模型回退系统提示直出 QQ 且滞后清除

- 现象：2026-12-10 13:43 主模型 `cortex-high/gpt-6.1-sol` 正常回复且未发生 fallback，但 QQ 私聊收到 `↪️ Model Fallback cleared: cortex-high/gpt-6.1-sol (was deepseek/deepseek-flash)`。追溯日志，该状态残留自 2026-12-06 16:32 的一次超时回退，期间 12-07～12-09 多轮主模型带工具调用的回合均未清除 `fallbackNotice`，直到 12-10 首个无工具纯文本回合才触发清除并直发前端。
- 影响：英文系统调试提示与已过时的内部模型名直接暴露到私聊，破坏人设且容易误导为当次触发了回退。
- 待办：查明 12-07～12-09 带工具回合未清除 `fallbackNotice` 的具体条件；评估在 `kurumi-qq` 出站层拦截或转译 `isFallbackNotice` 系统消息并补离线测试。
- 发现日期：2026-12-10。
