状态：已完成（2026-12-05，L1 QQ 语音条通道与 L2 DeepSeek/Edge TTS 合成、kurumi-sim 真实模型及真人 QQ 实聊试听验收）

# Kurumi 语音条与语音合成

本文定义 QQ 私聊语音条（`record` / PTT，区别于[文档 32](32_QQ渠道与SnowLuma.md) 中的 `.mp3` 等音频文件发送）的底层投递通道（L1），以及 Kurumi 主动开口说话的 TTS 语音合成与发送工具（L2）。

## 功能

- **L1（QQ 语音条投递通道）**：在 `chatbot/packages/qq-delivery/voice.js` 提供通用私聊语音条发送原语 `sendVoice`，接受受控目录内的本地音频文件（`.ogg`、`.mp3`、`.wav`、`.amr`、`.silk`，上限 10 MiB），经 OneBot `send_private_msg` 的单段 `record` 交由 SnowLuma 原生转码为 NTQQ Silk 语音条发送；支持幂等账本、分类日配额与每次发送前授权复核。
- **L2（TTS 语音合成与 `kurumi_voice` 工具）**：
  - 共享包 `chatbot/packages/voice-tts/` 提供可插拔 `VoiceProvider` 注册表（`providerId/voiceId` 限定音色）、串行队列（最多排队 3 条，超时丢弃）、`.part` 原子磁盘缓存与自动淘汰；内置 **DeepSeek 官方 TTS**（`deepseek/stella` 海星女声·默认、`deepseek/tide` 暗潮男声，复用 `DEEPSEEK_API_KEY`，输出 `.wav`）与 **Edge TTS**（`edge/zh-CN-XiaoyiNeural` 晓伊等 4 个中文音色，输出 `.mp3`）。
  - `chatbot/plugins/kurumi-qq/src/voice.js` 注册 owner-only 工具 `kurumi_voice`（`list` / `speak`），主人要求发语音时调用，闲聊/问候等短句场景可自然轻量使用；严肃任务、长回复或含代码/链接/数据表时只发文字；已发成功的语音不重复文字复述。成员、`researcher` 及原生 `tts` 保持禁用。

## 接口

- **底层投递（`chatbot/packages/qq-delivery/`）**：
  - `sendVoice({ cfg, to, filePath, contentType, key, signal, dailyLimit = 20, assertDirectAdapterHandoff, allowedRoots })` 及 `createQqDelivery(cfg).sendVoice(...)` → `Promise<{ channel: 'kurumi-qq', messageId: string, replayed?: boolean }>`。
  - `contentType` 支持 `'audio/ogg' | 'audio/mpeg' | 'audio/wav' | 'audio/x-wav' | 'audio/amr' | 'audio/silk'`，单文件上限 10 MiB；账本前缀 `voice:` + `subjectDeliveryPrefix` + `key`。
- **工具与权限**：
  - 工具 `kurumi_voice`：参数 `action`（`list` | `speak`）、`text`（≤ 300 字）、可选 `voice`（默认 `deepseek/stella`）、可选 `rate`（`+0%` / `-10%` 等）。
  - 权限：`voice.speak`（owner-only，登记于 `chatbot/packages/access-control/permissions.js` 与 `config/access-control.json`，[文档 24](24_统一身份与权限管理.md)）。
- **配置键（`config/runtime.config.json` -> `channels.kurumi-qq.voice`）**：
  - `defaultVoice`（仓库值 `"deepseek/stella"`）、`dailyLimit`（`20`）、`maxTextChars`（`300`）。

## 原理

- **SnowLuma 1.14.21 原生 Silk 转码**：SnowLuma 内置原生 `ffmpegAddon.linux.x64.node`（`convertToNTSilkTct` 与 `getDuration`），收到 OneBot `record` 消息段（`file://` 本地路径）后自动将常见音频转为 NTQQ Silk 并上传，无需外部 Silk 编码器。
- **TTS 合成与安全隔离**：`chatbot/packages/voice-tts/` 不反向依赖任何插件，遵循[文档 21](21_后端职责分层与可插拔实现.md)；合成结果原子落盘至 `<stateDir>/voice-cache/`（权限 `0700`/`0600`），日志仅记录字数、音色与耗时，不记录正文原文或密钥；Edge TTS 依赖通过动态 `import` 按需加载，避免可选依赖故障影响宿主启动。

## 限制与已知问题

- OneBot `record` 消息段不支持与 `text`/`image` 混拼在同条消息内，`sendVoice` 严格发送单段 `record`。
- DeepSeek 官方 TTS 接口不支持 `rate` 语速参数（仅 Edge TTS 生效）；单条合成文本上限 300 字，每日受 `dailyLimit` 配额保护。

## 如何验证

```bash
node --test chatbot/tests/voice-tts/*.test.mjs chatbot/tests/qq-delivery/*.test.mjs chatbot/tests/access-control/*.test.mjs chatbot/tests/acceptance/kurumi-sim.test.mjs
npm --prefix chatbot/plugins/kurumi-qq test
node chatbot/scripts/access-control.mjs --check
```

离线单测（`voice-tts` 5/5、`qq-delivery` 6/6、`access-control` 全量、`kurumi-sim` 13/13、`kurumi-qq` 82/82）、`kurumi-sim` 三轮真实模型验证（DeepSeek 海星、Edge 晓伊、成员隔离，0 错误/0 越权）、四项收尾自检以及本人 QQ 客户端双音色对比与生产实聊发语音均已验收通过。
