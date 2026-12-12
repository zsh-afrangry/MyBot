状态：已完成（2026-12-05，L1 QQ 语音条通道与 L2 DeepSeek/Edge TTS 合成、kurumi-sim 真实模型及真人 QQ 实聊试听验收）

# Kurumi 语音条与语音合成

本文定义 Kurumi 主动开口说话的 TTS 语音合成与 `kurumi_voice` 发送工具。合成结果经 QQ 私聊语音条（`record` / PTT）发出；投递原语 `sendVoice`、SnowLuma Silk 转码与消息段限制归[文档 32](32_QQ渠道与SnowLuma.md#私聊出站投递)。

## 功能

- **TTS 合成**：共享包 `chatbot/packages/voice-tts/` 提供可插拔 `VoiceProvider` 注册表（`providerId/voiceId` 限定音色）、串行队列（最多排队 3 条，超时丢弃）、`.part` 原子磁盘缓存、自动淘汰与默认音色失败自动回退；内置 **Edge TTS**（`edge/zh-CN-XiaoxiaoNeural` 晓晓·默认等 4 个中文音色，免密钥输出 `.mp3`）、**火山方舟豆包 TTS**（`volc-ark/gentle` 温柔女声·默认回退、`volc-ark/lively`、`volc-ark/calm`，调用 `POST {BASEURL1}/contents/generations` 模型 `doubao-seed-audio-1-5-261128`，复用 `BASEURL1_APIKEY1`，输出 `.wav` 并记录 `usage.duration_ms`）与可选的 **DeepSeek TTS** 适配器（生产未配置密钥）。
- **`kurumi_voice` 工具**：`chatbot/plugins/kurumi-qq/src/voice.js` 注册 owner-only 工具 `kurumi_voice`（`list` / `speak`），主人要求发语音时调用，闲聊/问候等短句场景可自然轻量使用；严肃任务、长回复或含代码/链接/数据表时只发文字；已发成功的语音不重复文字复述。成员、`researcher` 及原生 `tts` 保持禁用。

## 接口

- **工具与权限**：
  - 工具 `kurumi_voice`：参数 `action`（`list` | `speak`）、`text`（≤ 300 字）、可选 `voice`（默认 `edge/zh-CN-XiaoxiaoNeural`）、可选 `rate`（`+0%` / `-10%` 等）。合成成功时返回 `voice`、`cached`，火山方舟另返回 `durationMs`（毫秒）；触发回退时返回 `fallbackFrom`。
  - 权限：`voice.speak`（owner-only，登记于 `chatbot/packages/access-control/permissions.js` 与 `config/access-control.json`，[文档 24](24_统一身份与权限管理.md)）。
- **配置键（`config/model-routing.json` -> `slots.voice`，编译至 `channels.kurumi-qq.voice`）**：
  - `defaultVoice`（仓库值 `"edge/zh-CN-XiaoxiaoNeural"`）、`fallbacks`（仓库值 `["volc-ark/gentle"]`）、`dailyLimit`（`20`）、`maxTextChars`（`300`）。

## 原理

- **TTS 合成与安全隔离**：`chatbot/packages/voice-tts/` 不反向依赖任何插件，遵循[文档 21](21_后端职责分层与可插拔实现.md)；合成结果原子落盘至 `<stateDir>/voice-cache/`（权限 `0700`/`0600`），日志仅记录字数、音色、耗时与 `durationMs`，不记录正文原文或密钥；火山方舟下载音频前校验 `https:` 且拒绝回环/内网地址；Edge TTS 依赖通过动态 `import` 按需加载，避免可选依赖故障影响宿主启动。

## 限制与已知问题

- 仅 Edge TTS 与火山方舟豆包支持 `rate` 语速参数（DeepSeek TTS 适配器不支持）；单条合成文本上限 300 字，每日受 `dailyLimit` 配额保护；显式指定 `voice` 时只调用所选音色，不触发默认回退链。

## 如何验证

```bash
node --test chatbot/tests/voice-tts/*.test.mjs chatbot/tests/qq-delivery/*.test.mjs chatbot/tests/access-control/*.test.mjs chatbot/tests/acceptance/kurumi-sim.test.mjs
npm --prefix chatbot/plugins/kurumi-qq test
node chatbot/scripts/access-control.mjs --check
```

离线单测（含 Edge / 火山方舟豆包 provider、自动回退、SSRF 拦截、`qq-delivery`、`access-control`、`kurumi-sim`、`kurumi-qq`）与 2026-12-13 真实探针（`edge/zh-CN-XiaoxiaoNeural` 合成 `.mp3`、`volc-ark/gentle` 调用 `doubao-seed-audio-1-5-261128` 合成 `.wav` 并记录 `usage.duration_ms`）及真人 QQ 语音条试听均已验收通过。

## 进行中：voice-tts 补声明 package.json exports

- 发现日期：2026-12-12（运行 `chatbot/tests/backend-boundaries/dependencies.test.mjs` 时顺手发现）。
- 现象与影响：`chatbot/packages/voice-tts/package.json` 未声明 `exports` 公共入口，导致后端边界依赖测试 `dependencies.test.mjs` 报错阻断。
- 进展（2026-12-13）：已在 `chatbot/packages/voice-tts/package.json` 补齐 `"exports": { ".": "./index.js" }`，`voice-tts` 与 `kurumi-qq` 离线测试全过，`dependencies.test.mjs` 已越过 `voice-tts` 公共入口检查（随后暴露 `kurumi-host-control/proactive/adapters.js` 的 5 处既有边界违规，另行登记于[文档 21](21_后端职责分层与可插拔实现.md)）；待主人复核后收口删除本节。
