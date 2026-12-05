状态：开发中（图片双路衔接与自然过渡已实现、待部署验收；既有 QQ 能力已验收）

# QQ 渠道与 SnowLuma

本文按接入方式记录 QQ 的消息行为、配置和验证，范围包括 SnowLuma、QQ 开放平台和 QQ 开发者平台。当前功能只涉及 SnowLuma 的 OneBot 私聊。服务和启停见[文档 9](9_QQ融合助手架构与开发计划.md#服务)，链路查询见[文档 18](18_跨模块链路日志查询.md)，QQ 语音条（`record`）与未来 TTS 合成见[文档 40](40_Kurumi语音条与语音合成.md)。

## 功能

### SnowLuma 私聊入站防抖

同一私聊的普通文本按到达顺序收集。每来一条就重新计静默时间；默认静默 5 秒或从批次首条起满 15 秒时提交。批次内各条之间用换行分隔，交给宿主处理一轮。

命令、带码确认和含引用或媒体的消息单独处理。收到这类消息时，先提交同一会话内已收集的文本，再提交该消息。

### 主人私聊文件落地工作区

当 `kurumi-host-control` 启用并配置 `hostPaths.defaultWorkspace`，且主人具备 `documents.read` 时，主人 QQ 私聊发送的非 PDF 常见办公/文本文件（`xlsx`、`csv`、`tsv`、`docx`、`txt`、`md`、`json`，单文件 ≤ 20 MiB）由 `qq-delivery.stageAttachment` 清洗文件名（中和红线文件名）后保存至默认工作区 `qq-inbox/<YYYY-MM-DD>/`，并将 `staged_to_workspace` 真实路径交由当前回合的 `office_read` 或后续导入工具处理。PDF 仍按[文档22](22_论文PDF翻译与文件投递.md)进入文档库；成员入口严格维持仅限 PDF。

### 私聊多图与受控文件出站

共享包 `chatbot/packages/qq-delivery/` 向各业务插件提供通用私聊多图与受控文件发送原语（通过 `createQqDelivery(cfg)` 暴露）：

- **批量多图（`sendImages`）**：支持单轮 1–8 张图片（单图 ≤ 8 MiB，支持 PNG/JPEG/GIF/WEBP），整批前置魔数与 MIME 校验，可选附言（≤ 500 字）随首张图发送，后续图片按 `segmentDelayMs` 节流发出，逐张子键入账并共享图片分类日配额。
- **受控文件（`sendFile`）**：脱离论文 PDF 库耦合，走 OneBot `upload_private_file`（上传超时 180 秒，单文件 ≤ 50 MiB），覆盖音频（`.mp3`/`.wav`/`.ogg`/`.m4a`）、视频（`.mp4`）与文档（`.json`/`.pdf`/`.txt`/`.md`/`.csv`/`.tsv`/`.xlsx`/`.docx`）；调用方须显式提供 `allowedRoots`，底层 `realpath` 复核普通文件并拦截符号链接逃逸，支持可选伴随文本、独立 `file:` 账本前缀与分类日配额。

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
- `MAX_WORKSPACE_FILE_BYTES`（20 MiB）、`MAX_PRIVATE_FILE_BYTES`（50 MiB）、`PRIVATE_FILE_KINDS`、`resolveControlledFile`

## 原理

`kurumi-qq` 在身份、会话路由校验和入站去重后，按会话使用 [OpenClaw 入站防抖 SDK](https://docs.openclaw.ai/plugins/sdk-channel-inbound#debouncing)。重连的重复事件不延长窗口。每条消息独立保留账本记录，主人活动在接收时上报。

频道通过 SDK 的 `suppressDefaultToolProgressMessages: true` 接管进度呈现，使隐藏工具摘要时仍能接收 preamble 回调；自带工具进度文本保持抑制，自然过渡经 `progress.js` 统一门控后交给原私聊投递器。

一批最多收集 16 条、正文合计 16,000 个 UTF-16 单元，超过上限分成下一批。模型收到合并的正文，宿主同时收到原消息 ID 列表，并继续管理回合排队。命令和依赖原消息的可信请求取批次最后一条的原文和消息标识；[二次确认](6_二次确认.md)和显式记忆请求宜单独发送，待该轮处理后再发下一条。

多图与受控文件出站复用 `Ledger`（叠加 `subjectDeliveryPrefix` 实现按收件人隔离的幂等与日配额），每次物理发送前复核 `assertDirectAdapterHandoff?.()`；大文件采用本地受控路径直接上传，避免内存 base64 膨胀；`sendFile` 的伴随文本在文件上传成功后以独立子键 `file:<key>:text` 发送。`kurumi-sim` 的 `onebot-peer.mjs` 同步支持捕获 55 MiB 内文件上传与多图/语音条消息段。

## 限制与已知问题

- 单独一条普通文本也会等静默窗口。一轮对话仍可能因工具调用发出多次模型请求。
- 缓冲只驻留进程内存。账号正常关闭时，仍在缓冲中的消息标记为失败；进程重启不重放缓冲。
- 视频出站统一走 `upload_private_file` 发送 `.mp4` 文件，不接入 OneBot `video` 内嵌消息段。
- 群聊入口保持关闭，QQ 频道与 QQ 空间暂不接入。

## 如何验证

按[文档 9](9_QQ融合助手架构与开发计划.md#开发与验证)准备本地 SDK 并构建确认核心后运行：

```bash
node --test chatbot/tests/qq-delivery/media-delivery.test.mjs chatbot/tests/acceptance/kurumi-sim.test.mjs
node --test chatbot/plugins/kurumi-qq/test/progress-transitions.test.js
node --test chatbot/plugins/kurumi-qq/test/*.test.js
node chatbot/scripts/log-query.mjs --since 20m --last-turns 8 --format table --no-text
```

离线单测（`media-delivery` 6/6、`kurumi-sim` 13/13、`kurumi-qq` 82/82）、隔离 Gateway 闭环、以及本人 QQ 真人连续多条防抖、多图批量发送、`.wav`/`.json`/H.264+AAC `.mp4` 私聊文件接收与播放均已验收通过。

## 进行中：当前图片上传衔接与 QQ 自然过渡

- 需求：解决当前 QQ 图片传给浏览器上传失败的问题；长任务及时发送简短、符合人格与实际进展的过渡语，开始查看、检索无结果或切换渠道时自然说明。
- 已核实（图片上传）：2026-12-05 的入站图片已由 `kurumi-qq` 正常保存至运行根下的 `media/inbound/`（浏览器原生允许通过 `media://inbound/<文件名>` 直接上传）；问题在于模型实际拿到的是 OpenClaw 为看图临时拷贝的 `workspace/media/inbound/openclaw-staged-<uuid>/...` 副本路径，因而被浏览器拒绝。随后用 Python 复制图片的 `exec` 因访问 `.openclaw-fusion` 被 `host_guard_redline_denied` 拦截（L3 红线按预期生效，不放宽红线，也不将 QQ 媒体迁入 `kurumi-fusion` 仓库；权限边界归[文档37](37_编码委托扩展与受控电脑管理.md#可信宿主与路径红线)）。
- 已核实（过渡语）：OpenClaw 2026.12.1 的 `agent-runner-run` 在 `disableBlockStreaming: true` 及排队/注入路径将 `onPartialReply`/`onAssistantMessageStart` 置空；`gpt-6.1-sol` 的 commentary 可通过 `onItemEvent` preamble 或 commentary block 到达。2026-12-05 的长回合仅投递最终回复，原因是频道只消费 partial 与工具开始回调，且空缓冲未在成功最终回复时保留过渡计数。
- 方案与进度：
  - 图片双路衔接（M2.1 源码与离线用例已实现，未部署）：主人 QQ 每轮最多接收三张图片（含表情图），保持宿主看图 `media`，并附带经转义的 `<qq_inbound_images>`：`mediaRef` 为 `media://inbound/<文件名>`，供浏览器直接上传；启用默认工作区时，`stageWorkspaceImage` 校验普通文件、8 MiB 上限、图片魔数及工作区路径，原子抄送至 `kurumi-space/qq-inbox/<YYYY-MM-DD>/`，以 `workspacePath` 供本地脚本/工具处理，不做自动清理。复制失败仅警告、不影响当前图片看图或引用；成员不执行抄送、不接收双路引用。保留 `.openclaw-fusion` L3 红线不变。
  - 自然过渡与静默兜底（M2.2）：源码与离线场景覆盖 preamble/partial/block 三路径、统一门控、取消清理和无正文计数，规则见本文“回合进度与静默兜底”。真实模型语感与部署后前后端链路待编排端验收；措辞原则归[文档25](25_人格、记忆与会话连续性.md#功能)。预计耗时的长检索任务委派 `sessions_spawn` 需另补提示词触发边界与媒体回传实测。
  - 上下文窗口：`gpt-6.1-sol` 维持当前 `contextWindow: 272000` 不调大，后续结合工具结果裁剪/闲置静默压缩控制体积。
- 验收标准：离线覆盖当前图片来源校验、双路引用/工作区落盘与成员隔离边界、符号链接拦截、进度去重/计数及取消后停止发送；隔离复现缺失 partial 与 commentary block 投递；模拟 QQ 同时核对短过渡语前端实收与后端回合审计，再以真实模型检查语感。
- 验收结果（M2.2）：自然过渡 49 项离线场景通过（含真实 OpenClaw buffered dispatcher、默认隐藏工具摘要、静默兜底与取消竞态）；现有渠道全量测试因沙箱禁止监听 `127.0.0.1`（`listen EPERM`）阻塞，待编排端重跑；未部署、未进行真实模型或 QQ 验收。
- 待确认：子代理媒体回传细则及会话闲置压缩策略；真实模型验收会调用付费模型，无需生产临时身份。图片双路衔接与自然过渡待编排端部署、模拟 QQ/浏览器及真实模型验收。
