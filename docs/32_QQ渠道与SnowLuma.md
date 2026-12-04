状态：开发中（私聊防抖与主人办公文件落地已完成；私聊多媒体与文件投递扩展开发中）

# QQ 渠道与 SnowLuma

本文按接入方式记录 QQ 的消息行为、配置和验证，范围包括 SnowLuma、QQ 开放平台和 QQ 开发者平台。当前功能只涉及 SnowLuma 的 OneBot 私聊。服务和启停见[文档 9](9_QQ融合助手架构与开发计划.md#服务)，链路查询见[文档 18](18_跨模块链路日志查询.md)。

## 功能

### SnowLuma 私聊入站防抖

同一私聊的普通文本按到达顺序收集。每来一条就重新计静默时间；默认静默 5 秒或从批次首条起满 15 秒时提交。批次内各条之间用换行分隔，交给宿主处理一轮。

命令、带码确认和含引用或媒体的消息单独处理。收到这类消息时，先提交同一会话内已收集的文本，再提交该消息。

### 主人私聊文件落地工作区

当 `kurumi-host-control` 启用并配置 `hostPaths.defaultWorkspace`，且主人具备 `documents.read` 时，主人 QQ 私聊发送的非 PDF 常见办公/文本文件（`xlsx`、`csv`、`tsv`、`docx`、`txt`、`md`、`json`，单文件 ≤ 16 MiB）由 `qq-delivery.stageAttachment` 清洗文件名（中和红线文件名）后保存至默认工作区 `qq-inbox/<YYYY-MM-DD>/`，并将 `staged_to_workspace` 真实路径交由当前回合的 `office_read` 或后续导入工具处理。PDF 仍按[文档22](22_论文PDF翻译与文件投递.md)进入文档库；成员入口严格维持仅限 PDF。

## 接口

在 [`config/runtime.config.json`](../config/runtime.config.json) 的 `channels.kurumi-qq` 调整参数，按[配置同步契约](../config/README.md#应用与生效)生效。

| 配置键 | 仓库值 | 作用 |
| --- | ---: | --- |
| `inboundDebounceMs` | 5000 | 静默时间，范围 0–10000 ms；省略或设为 0 时即时处理 |
| `inboundDebounceMaxWaitMs` | 15000 | 从首条起的最长收集时间，范围 1–60000 ms；缺省 10000 ms，须不小于静默时间 |

## 原理

`kurumi-qq` 在身份、会话路由校验和入站去重后，按会话使用 [OpenClaw 入站防抖 SDK](https://docs.openclaw.ai/plugins/sdk-channel-inbound#debouncing)。重连的重复事件不延长窗口。每条消息独立保留账本记录，主人活动在接收时上报。

一批最多收集 16 条、正文合计 16,000 个 UTF-16 单元，超过上限分成下一批。模型收到合并的正文，宿主同时收到原消息 ID 列表，并继续管理回合排队。命令和依赖原消息的可信请求取批次最后一条的原文和消息标识；[二次确认](6_二次确认.md)和显式记忆请求宜单独发送，待该轮处理后再发下一条。

## 限制与已知问题

- 单独一条普通文本也会等静默窗口。一轮对话仍可能因工具调用发出多次模型请求。
- 缓冲只驻留进程内存。账号正常关闭时，仍在缓冲中的消息标记为失败；进程重启不重放缓冲。
- 群聊入口保持关闭，QQ 频道与 QQ 空间暂不接入。

## 如何验证

按[文档 9](9_QQ融合助手架构与开发计划.md#开发与验证)准备本地 SDK 并构建确认核心后运行：

```bash
npm --prefix chatbot/plugins/kurumi-qq test
node chatbot/scripts/log-query.mjs --since 20m --last-turns 8 --format table --no-text
```

隔离 OneBot WebSocket 与模拟模型派发、`kurumi-sim` 非 PDF 文件落地以及本人 QQ 真人连续多条防抖（5 秒静默 / 15 秒上限合并成一轮）均已验收通过。

## 进行中：私聊多媒体与文件投递扩展

当前阶段：**长任务自主模式执行中**（分支 `codex/qq-media-voice-delivery`）。

### 1. 需求与不做范围

- **要做**：
  1. 在 `chatbot/packages/qq-delivery/` 提供通用私聊多图发送原语 `sendImages`（1–8 张，单图 ≤ 8 MiB，支持可选附言、段间节流、整批前置校验、独立子键幂等与分类日配额）。
  2. 在 `chatbot/packages/qq-delivery/` 提供通用私聊文件发送原语 `sendFile`（脱离论文 PDF 库耦合，走 OneBot `upload_private_file`，覆盖音频 `.mp3`/`.wav`/`.ogg`/`.m4a`、视频 `.mp4`、文档 `.json`/`.pdf`/`.txt`/`.md`/`.csv`/`.xlsx`/`.docx`，单文件上限 50 MiB，强制受控目录白名单 `allowedRoots` 与 `realpath` 校验，支持可选伴随文本、独立账本前缀与分类日配额）。
  3. 将主人私聊入站办公/文本文件上限 `MAX_WORKSPACE_FILE_BYTES` 从 16 MiB 提升至 20 MiB，对齐[文档 39](39_星原Wiki领域系统与AI技能.md) `yoyo-data` 20 MiB 协议上限（成员入口维持仅限 PDF）。
  4. 适配 `kurumi-sim` 的 `onebot-peer.mjs`（文件捕获上限放宽至 55 MiB、补齐多图与文件上传/语音条断言）。
  5. 评估并记录本机 `ffmpeg` 补充状态（主人已授权安装；若无免密 `sudo` 则在结题待确认中给出单条安装命令）。
- **不做**：
  - 不修改 `kurumi-promilia` 业务插件代码（由主人并行推进，通过薄适配器消费 `createQqDelivery(cfg)`）。
  - 不接入 OneBot `video` 内嵌消息段（首版视频统一走 `upload_private_file` 发送 `.mp4` 文件）。
  - 不放宽运行期 agent 工具白名单或身份权限。
  - 语音条通道（`record`）与 TTS 合成独立归属[文档 40](40_Kurumi语音条与语音合成.md)。

### 2. 接口契约（`chatbot/packages/qq-delivery/`）

- `sendImages({ cfg, to, images, text, key, signal, dailyLimit = 20, assertDirectAdapterHandoff, feedback })` → `Promise<{ channel: 'kurumi-qq', messageIds: string[], replayed?: boolean }>`
- `sendFile({ cfg, to, filePath, fileName, contentType, kind, text, key, signal, dailyLimit = 20, assertDirectAdapterHandoff, allowedRoots, apiCall })` → `Promise<{ channel: 'kurumi-qq', messageId?: string, fileId?: string | null, replayed?: boolean }>`
- 同步暴露于 `createQqDelivery(cfg)`；幂等键统一由 `qq-delivery` 叠加 `subjectDeliveryPrefix` 写入 `Ledger`；每次平台发送前复核 `assertDirectAdapterHandoff?.()`。

### 3. 验收标准与授权范围

- **模型与身份声明**：不调用付费模型；不在生产登记临时验收身份。
- **授权追加**：主人已授权通过本机 SnowLuma 向登记主人本人 QQ 发送测试多图、测试 `.mp4` 文件与测试语音条以核验客户端实收可播放性；已授权本机安装 `ffmpeg`（无免密 sudo 时记入待确认）。
- **逐条判据**：
  1. `sendImages` 离线单测通过（1–8 张合法校验、超数/超 8 MiB/魔数不匹配拒绝、附言超 500 字拒绝、逐张子键幂等重放、分类日配额、授权复核）。（层级：离线单测）
  2. `sendFile` 离线单测通过（受控目录 `allowedRoots` 与符号链接逃逸拦截、类型/MIME/50 MiB 上限校验、`upload_private_file` 回执与幂等重放、可选伴随文本、分类日配额、授权复核）。（层级：离线单测）
  3. `MAX_WORKSPACE_FILE_BYTES = 20 MiB` 离线与 `kurumi-qq` 附件测试通过，成员仍仅限 PDF。（层级：离线单测）
  4. `kurumi-sim`（`onebot-peer.mjs`）捕获 50 MiB 内文件上传与多图/语音条消息段，全量相关离线测试无退化。（层级：隔离测试）
  5. 本机 SnowLuma 向主人本人 QQ 实发测试多图与测试 `.mp4` 文件获得平台受理回执，客户端实际渲染与播放列为“需主人验收”。（层级：真人 QQ）

### 4. 里程碑

1. **M1**：`qq-delivery` 实现 `sendImages`、`sendFile` 与 20 MiB 入站上限 + 完整离线单测。
2. **M2**：按[文档 40](40_Kurumi语音条与语音合成.md) 实现 L1 `sendVoice` 通道 + 离线单测。
3. **M3**：`kurumi-sim` 适配、全量回归与本人 QQ 实测、收尾自检与合入。

### 5. 执行记录

- **决策记录**：`sendVoice` 独立拆分至 `chatbot/packages/qq-delivery/voice.js` 避免与 `transport.js`/`files.js` 循环依赖；`sendFile` 伴随文本仅在 `upload_private_file` 成功后以独立子键 `file:<key>:text` 发送，避免文件上传失败时留下孤立说明文本；所有实测证据落 `test-output/qq-media-verify.json`（使用隔离临时 `stateDir`，未改生产账本）。
- **阻塞 / 待确认**：本机无免密 `sudo`，`sudo apt install -y ffmpeg` 需由主人输入密码执行；安装完成后再补验真实 `.mp4` 视频文件客户端播放。
