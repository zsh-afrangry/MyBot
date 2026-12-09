状态：已完成（2026-12-05，一二期全量生产启用及真人 QQ 验收；配装导出与地图暂缓）

# 星原 Wiki 领域系统与 AI 技能

## 功能

**将 [星原档案室](https://promilia.wiki/) 公开资料、同源计算、个人账号档案与公开媒体整合为可发现、可查询、可计算、可交付的领域系统，支撑 AI 回答主人围绕《蓝色星原：旅谣》提出的各类问题。**

- 独立插件 `kurumi-promilia` 覆盖 16 类公开资料的文本、数值和关联，及 16 类同源计算；模块与资源以 [`policy.js`](../chatbot/plugins/kurumi-promilia/policy.js) 为准。现有 [E7](27_E7数据插件设计.md) 独立保留。
- **目录 → 结构 → 所需数据**，按需取字段、筛选、分页和组合；不限预设问答，不为每个页面、锚点或参数组合创建工具。
- AI 拆解目标、澄清约束、选择有理由的候选、试算、复用结果并调整策略；启发式比较不宣称全局最优。
- 私有试算方案支持保存、查询、修改、比较、跨会话及重启续接，记录假设而非账号事实。
- **个人账号档案闭环**：支持以站点标准 `yoyo-data`（`schema_version: 1`，UTF-8 JSON，上限 20 MiB，`data.json`）通过 QQ 落地文件导入、查询、导出与清空，并允许 `calculate` 显式引用账号实况作为输入基准；不登录游戏或直接读取浏览器 IndexedDB。
- **Wiki 公开媒体与视频**：支持发现与按需发送全站公开图片（单轮最多 4 张）、角色语音（支持 `.mp3` 音频文件与 QQ 语音条双形态，由主人指定或 AI 自判）以及 `/videos` 视频库元数据检索与 `.mp4` 视频文件发送（不做视频抽帧理解）。
- 配装导出文件、地图与点位暂缓，不纳入当前范围。

## 接口

| 接口 | 用途 |
| --- | --- |
| `kurumi_promilia`：`discover` | 模块、资源、能力目录及按需 `usage`/`query`/`plans`/`account`/`media`/计算契约 |
| `schema`、`search`、`read` | 结构、真实 ID、公开字段及关联；不接受任意网址 |
| `calculate`、`result` | 面板、技能、整队伤害、破韧、反制、捕获、训练、生产、养成、牧场、采集及重置；支持 `useAccount: true` 显式结合个人账号实况，持久结果可投影续读或复用 |
| `plan_list/get/save/compare` | 本身份的私有试算方案；版本冲突与请求幂等约束 |
| `account_import_preview/import/summary/query/export/clear` | `yoyo-data` 个人账号档案预览、导入、脱敏摘要、分区查询、标准导出与清空；切换 UID 与清空经 `personal_confirmation(domain=promilia_account)` 确认 |
| `media_list`、`media_send` | 公开详情图片/语音与 `/videos` 元数据发现，以及经 QQ 投递多图、音频（`deliveryMode=auto/file/voice`）和视频文件 |

参数、示例、单位、默认值、限制及适配步骤维护在[插件使用与适配手册](../chatbot/plugins/kurumi-promilia/README.md)，动态可选项由工具契约和来源结构发现。权限（`promilia.read`、`promilia.calculate`、`promilia.plans.*`、`promilia.account.*`、`promilia.media.send`）遵循[文档 24](24_统一身份与权限管理.md)，二次确认遵循[文档 6](6_二次确认.md)，部署键（含 `importRoot`）遵循[配置契约](../config/README.md)。

## 原理

- `index.js` 组合可信宿主身份、权限、日志、确认后端与 `createQqDelivery` 投递适配；`service.js` 编排公开取数、投影及私有状态；`account.js`/`account-grounding.js` 处理账号协议校验、路径边界与计算融合；`media-content.js`/`media.js` 处理媒体发现、有界缓存与 `ffmpeg` 原子转码；`calculator.js` 装配数据和纯公式，分层遵循[文档 21](21_后端职责分层与可插拔实现.md)。
- 公开资料从 `catalogs/<模块>.json.gz` 与 `details/<模块>/<ID>.json.gz` 读取，Next 页面（含 `/videos`）仅做无执行静态数据提取；生产仅固定来源 HTTPS GET，两并发、有界下载/解压/解析，已审脚本核验原始 SHA256 且绝不执行下载代码。
- 没有查询接口的计算按同版公开前端逻辑独立适配，保留 float32、逐命中 round-to-even 和未核实条件；开发基准在无网络 VM 调用已审原函数，不提交无许可证前端源码整包。
- 存储物理分离：公共缓存（`public-cache.sqlite` + `cacheRoot/media/` 有界 LRU）可重建；私有试算（`plans.sqlite`）与个人账号档案（`accounts.sqlite`，单身份绑定单 UID，保留未知扩展字段，默认 UID 打码）独立隔离，互不干扰。
- 账号档案导入复用[文档 32](32_QQ渠道与SnowLuma.md) `qq-inbox` 受控目录（单文件 ≤ 20 MiB，防 symlink/穿越）；严守「已观测 ≠ 0 ≠ 未观测」，`useAccount: true` 时工具返回 `accountSnapshot` 供模型内部核对，面向主人的自然语言回复按需自然表达、避免机械免责声明。
- 媒体投递严禁模型自造 URL，仅允许已核验详情或 `/videos` 索引产出的 `mediaId`/`videoId`：图片单轮上限 4 张（单图 ≤ 8 MiB，超限 `.webp` 自动转码兜底）；音频 `file` 模式由本机 `ffmpeg` 转 `.mp3`、`voice` 模式原 `.ogg` 交 QQ 语音通道（未就绪 fail-closed）；视频单条上限 50 MiB，由 `ffmpeg` 将站点 `.webm` 轻量转 `.mp4`（H.264/AAC）后经受控 `allowedRoots` 投递，超限返回元数据、封面与直链。

## 限制与已知问题

- 网站由第三方维护，公开资源不是有稳定性承诺的 API，脚本/schema 变化需开发复核，不能自动执行陌生实现。
- 页面国服公测 `3217420`、更新日志热更 `3292500`、字段来源与 `promilia-3217420-v2` 计算模型分别保留；数值基线是复现同版 Wiki，盾前估算、配置概率、连续工量优化与随机/周期期望不等同实战保证。
- 行情页“今日行情待同步”、`/source` 返回 404，不编造实时价格或缺失字段；未知、部分观测与明确 0 保持区分。
- 配装导出文件、地图与点位暂缓，未纳入当前实现。

## 如何验证

```bash
git diff --check
npm --prefix chatbot/plugins/kurumi-promilia run build
npm --prefix chatbot/plugins/personal-confirmation run build
node --test chatbot/tests/promilia/*.test.mjs chatbot/tests/access-control/*.test.mjs chatbot/tests/backend-boundaries/natural-confirmation-permissions.test.mjs chatbot/tests/qq-delivery/*.test.mjs
node chatbot/scripts/access-control.mjs --check
node chatbot/tests/promilia/acceptance-numeric.mjs --data "$PWD/test-output/promilia/research" --out "$PWD/test-output/promilia/numeric-new.json" --live-wiki
node chatbot/scripts/scenario-acceptance.mjs --target isolated --scenario promilia --out "$PWD/test-output/promilia/host-new.json"
node chatbot/scripts/scenario-acceptance.mjs --target isolated --scenario promilia --model --out "$PWD/test-output/promilia/model-new.json"
```

验收结论：一期已通过同版数值基准 16,779 项（及扩展对照 16,959 项）、隔离 18 轮真模全量（38 份结果）与生产核验；二期已通过离线及真实 `ffmpeg 4.4.2` 单测 128/128、真实 6.01 MiB `data.json`（`export_revision: 3`）10/10 沙盒验真、真实联网 `/videos`/立绘/语音转码验真、四项收尾自检，以及真人 QQ 实测私聊 `data.json` 正式入库（`accounts.sqlite` `archives=1`）、结合账号计算面板、多图立绘、视频转码与描述、音频文件与 QQ 语音条投递（`--turn-audit` 0 错误、0 越权、0 静默丢消息）。
