状态：已完成（2026-12-05，SnowLuma 私聊防抖、20 MiB 主人文件落地与私聊多图/受控文件/视频真人 QQ 验收；群聊/频道暂不接入）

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

## 接口

在 [`config/runtime.config.json`](../config/runtime.config.json) 的 `channels.kurumi-qq` 调整参数，按[配置同步契约](../config/README.md#应用与生效)生效。

| 配置键 | 仓库值 | 作用 |
| --- | ---: | --- |
| `inboundDebounceMs` | 5000 | 静默时间，范围 0–10000 ms；省略或设为 0 时即时处理 |
| `inboundDebounceMaxWaitMs` | 15000 | 从首条起的最长收集时间，范围 1–60000 ms；缺省 10000 ms，须不小于静默时间 |

`chatbot/packages/qq-delivery/` 导出原语：

- `sendImages({ cfg, to, images, text, key, signal, dailyLimit = 20, assertDirectAdapterHandoff, feedback })` → `Promise<{ channel: 'kurumi-qq', messageIds: string[], replayed?: boolean }>`
- `sendFile({ cfg, to, filePath, fileName, contentType, kind, text, key, signal, dailyLimit = 20, assertDirectAdapterHandoff, allowedRoots, apiCall })` → `Promise<{ channel: 'kurumi-qq', messageId?: string, fileId: string | null, replayed?: boolean }>`
- `MAX_WORKSPACE_FILE_BYTES`（20 MiB）、`MAX_PRIVATE_FILE_BYTES`（50 MiB）、`PRIVATE_FILE_KINDS`、`resolveControlledFile`

## 原理

`kurumi-qq` 在身份、会话路由校验和入站去重后，按会话使用 [OpenClaw 入站防抖 SDK](https://docs.openclaw.ai/plugins/sdk-channel-inbound#debouncing)。重连的重复事件不延长窗口。每条消息独立保留账本记录，主人活动在接收时上报。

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
npm --prefix chatbot/plugins/kurumi-qq test
node chatbot/scripts/log-query.mjs --since 20m --last-turns 8 --format table --no-text
```

离线单测（`media-delivery` 6/6、`kurumi-sim` 13/13、`kurumi-qq` 82/82）、隔离 Gateway 闭环、以及本人 QQ 真人连续多条防抖、多图批量发送、`.wav`/`.json`/H.264+AAC `.mp4` 私聊文件接收与播放均已验收通过。
