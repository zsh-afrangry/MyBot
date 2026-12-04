状态：开发中（L1 QQ 语音条投递通道开发中；L2 TTS 语音合成与主动说话待完成）

# Kurumi 语音条与语音合成

本文定义 QQ 私聊语音条（`record` / PTT，区别于[文档 32](32_QQ渠道与SnowLuma.md) 中的 `.mp3` 等音频文件发送）的底层投递通道（L1），以及未来 Kurumi 主动开口说话的 TTS 语音合成与触发策略（L2）。

## 功能

- **L1（QQ 语音条投递通道）**：在 `chatbot/packages/qq-delivery/` 提供通用私聊语音条发送原语 `sendVoice`，接受受控目录内的本地音频文件（`.ogg`、`.mp3`、`.wav`、`.amr`、`.silk`），经 OneBot `send_private_msg` 的 `record` 消息段交由 SnowLuma 原生转码为 NTQQ Silk 语音条发送；支持幂等账本、分类日配额与每次发送前授权复核。
- **L2（TTS 语音合成与主动说话，待完成）**：支持可插拔多 Provider TTS 合成（文本转语音）、音色选择、缓存与队列保护、以及 Kurumi 决定何时发语音条 vs 文字的策略与工具接口。

## 接口

- `qq-delivery` 导出 `sendVoice({ cfg, to, filePath, contentType, key, signal, dailyLimit = 20, assertDirectAdapterHandoff, allowedRoots })` 及 `createQqDelivery(cfg).sendVoice(...)`：
  - 返回 `Promise<{ channel: 'kurumi-qq', messageId: string, replayed?: boolean }>`。
  - `contentType` 支持 `'audio/ogg' | 'audio/mpeg' | 'audio/wav' | 'audio/amr' | 'audio/silk'`，单文件上限 **10 MiB**。
  - 必须显式提供 `allowedRoots`（由插件组合入口绑定受控缓存/目录），底层 `realpath` + `lstat` 复核普通文件并拦截符号链接逃逸。
  - 账本前缀 `voice:` + `subjectDeliveryPrefix` + `key`，独立分类日配额。

## 原理

- **SnowLuma 1.14.21 原生 Silk 转码**：核验 `/home/afrangry/snowluma/runtime/index.mjs`（`loadPtt` → `encodeSilk`）确认，SnowLuma 内置原生 `ffmpegAddon.linux.x64.node`（`convertToNTSilkTct` 与 `getDuration`），收到 OneBot `record` 消息段（本地路径或 `base64://`）后自动把常见音频格式转为 NTQQ Silk 并上传，无需外部 Silk 编码器。
- **DeepSeek Harness 先例调研（供 L2 复用）**：调研本机 `dsh-pet` v0.4.9（`/var/lib/dsh/.dsh/profiles/web/node_modules/dsh-pet/src/host/voice/`）的语音架构：
  1. 可插拔 `VoiceProvider` 注册表（`providerId/voiceId` 统一限定音色，内置与第三方无特权路径）；
  2. 两条已验证上游：DeepSeek 官方 TTS（`POST https://api.deepseek.com/v1/tools/tts`，复用 `DEEPSEEK_API_KEY`，输出 `.wav`，音色 `stella`/`tide`）与 Edge TTS（`@andresaya/edge-tts`，免费免 Key，输出 `.mp3`，默认 `zh-CN-XiaoyiNeural`）；
  3. 工程保护：单次文本 ≤ 500 字、串行排队（上限 3，超等丢弃）、`.part` 原子落盘缓存与淘汰、日志只记字数与耗时不记正文原文。

## 限制与已知问题

- **L2（TTS 语音合成与主动说话）尚未实现**：当前仅具备 L1 语音条发送通道，可发送已有受控音频（如[文档 39](39_星原Wiki领域系统与AI技能.md) 角色语音 `.ogg`），不具备文本转语音合成或 Kurumi 主动发语音能力。
- OneBot `record` 消息段不支持与 `text`/`image` 混拼在同条消息内（QQ 协议要求语音条为独立消息），`sendVoice` 严格发送单段 `record`。
- 语音条客户端实际音质、时长显示与可播放性依赖 SnowLuma 与手机/PC QQ 客户端实测。

## 如何验证

```bash
node --test chatbot/tests/qq-delivery/*.test.mjs
npm --prefix chatbot/plugins/kurumi-qq test
```

## 进行中：L1 语音条通道与 L2 TTS 待办

- **L1（已完成实现与本人 QQ 平台受理实测，待主人复核与试听）**：
  - [x] `transport.js` 放行单段 `record` 消息段校验，新增 `voice.js`（`sendVoice`、`MAX_VOICE_BYTES = 10 MiB`、`VOICE_TYPES` 白名单、`allowedRoots` 路径边界复核、独立 `voice:` 账本前缀与日配额）。
  - [x] `createQqDelivery(cfg)` 导出 `sendVoice`。
  - [x] `kurumi-sim`（`onebot-peer.mjs` / `sim-channel.mjs`）支持捕获 `record` 消息段并输出 `savedRecords` / `totalRecords`。
  - [x] 本机 SnowLuma 向主人本人 QQ 实发 1 条测试语音条并取得平台受理回执（经 SnowLuma 原生 `encodeSilk` 自动转码；客户端试听由主人验收）。
- **L2（待完成，后续单独规划）**：
  - [ ] 选定默认 TTS Provider（DeepSeek TTS / Edge TTS / 定制音色）与配额/费用边界。
  - [ ] 设计 `chatbot/packages/voice-tts/` 共享包（借鉴 `dsh-pet` 的注册表 + 串行队列 + 原子缓存）。
  - [ ] 设计 Kurumi 语音工具、权限登记（`permissions.js`）与“何时发语音 vs 发文字”人设策略。
