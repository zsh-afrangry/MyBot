状态：开发中（一期已完成生产启用；二期需求澄清与方案评估中）

# 星原 Wiki 领域系统与 AI 技能

## 功能

**将 [星原档案室](https://promilia.wiki/) 整个网站变成可发现、可查询、可计算的领域系统，让 AI 学会使用这套系统，尽可能回答主人围绕《蓝色星原：旅谣》提出的任何问题。**

- 独立插件 `kurumi-promilia` 覆盖16类公开资料的文本、数值和关联，及16类计算；模块与资源以 [`policy.js`](../chatbot/plugins/kurumi-promilia/policy.js) 为准。现有 [E7](27_E7数据插件设计.md) 独立保留。
- **目录 → 结构 → 所需数据**，按需取字段、筛选、分页和组合；不限预设问答，不为每个页面、锚点或参数组合创建工具。
- AI 拆解目标、澄清约束、选择有理由的候选、试算、复用结果并调整策略；启发式比较不宣称全局最优。
- 私有方案支持保存、查询、修改、比较、跨会话及重启续接，记录假设而非账号事实。
- 个人账号导出／导入、个性化、浏览器互通、媒体与地图延期二次开发；不登录游戏或读取 IndexedDB。

## 接口

| 接口 | 用途 |
| --- | --- |
| `kurumi_promilia`：`discover` | 模块、资源、能力目录及按需使用／查询／方案／计算契约 |
| `schema`、`search`、`read` | 结构、真实ID、公开字段及关联；不接受任意网址 |
| `calculate`、`result` | 面板、技能、整队伤害、破韧、反制、捕获、训练、生产、养成、牧场、采集及重置；持久结果可投影续读或作为后续输入 |
| `plan_list/get/save/compare` | 本身份的私有试算；版本冲突与请求幂等约束 |

参数、示例、单位、默认值、限制及适配步骤维护在[插件使用与适配手册](../chatbot/plugins/kurumi-promilia/README.md)，动态可选项由工具契约和来源结构发现。权限遵循[文档24](24_统一身份与权限管理.md)，部署键遵循[配置契约](../config/README.md)。

## 原理

- `index.js` 组合可信宿主身份、权限与日志；`service.js` 编排公开取数、投影及私有状态；`calculator.js` 装配数据和独立表达的纯公式，分层遵循[文档21](21_后端职责分层与代码整理.md)。
- 从公开页面引用的 `catalogs/<模块>.json.gz` 发现ID，再取 `details/<模块>/<ID>.json.gz`；Next页面仅解析数据。锚点和浏览器展示状态不是独立能力，初始“正在读取”也不证明资料缺失。
- 生产仅固定来源HTTPS GET，两并发、有界下载／解压／解析；条件缓存、退避及旧数据回退带明确标签。脚本须匹配已审原始SHA256，只提取静态JSON，不执行下载代码或探测robots禁止路径。
- 没有查询接口的计算，按同版公开前端逻辑独立适配；保留float32、逐命中round-to-even和未核实条件。开发基准在无网络VM调用已审原函数，不以自己的实现输出证明自己正确，不提交无许可证前端源码整包。
- 公共缓存与私有方案／结果SQLite分离；私有归属来自可信调用者，效果与返回前复核授权。结果保留规范化输入、完整输出及来源／模型哈希；来源重叠哈希或模型变化拒绝混用旧引用。
- 使用说明、操作契约、可靠执行共同支撑AI组合分析；后端不靠预设问答或无意义穷举替代模型策略。

## 限制与已知问题

- 网站由第三方维护，主人没有源码或维护权限；公开资源不是有稳定性承诺的API，脚本／schema变化需开发复核，不能自动执行陌生实现。
- 页面国服公测 `3217420`、更新日志热更 `3292500`、字段来源与 `promilia-3217420-v2` 计算模型分别保留；资料推荐不证明最优，部分原生分段／定弦及服务器机制仍待核。
- 数值基线是复现同版Wiki，不是证明全部游戏机制。盾前估算、配置概率、连续工量优化、随机或周期期望均不等同实战保证。
- 行情页“今日行情待同步”、`/source`返回404；不编实时价格、库存或缺失字段。未知、部分观测与明确0不同。
- “尽可能回答任何问题”是覆盖目标，不保证每题有确定答案；模块代表样本不证明全部条目，真人客户端与主观体验另列主人验收。
- 隔离正式查询曾偶发模型前 JSON 解析失败，后续同版复跑通过且已核验网关清理；二期个人账号导入、立绘音视频媒体及地图暂缓，不纳入当前范围。

## 如何验证

```bash
git diff --check
npm --prefix chatbot/plugins/kurumi-promilia run build
node --test chatbot/tests/promilia/*.test.mjs chatbot/tests/access-control/*.test.mjs
node chatbot/tests/promilia/acceptance-numeric.mjs --data "$PWD/test-output/promilia/research" --out "$PWD/test-output/promilia/numeric-new.json" --live-wiki
node chatbot/scripts/scenario-acceptance.mjs --target isolated --scenario promilia --out "$PWD/test-output/promilia/host-new.json"
node chatbot/scripts/scenario-acceptance.mjs --target isolated --scenario promilia --model --out "$PWD/test-output/promilia/model-new.json"
```

证据必须用新路径。数值验收和场景均只读真实 Wiki、写隔离状态；最后一条调用付费模型，覆盖全分组及独立攻略题，不发真实 QQ 或登记生产身份。已通过领域与全部离线 1,096 项、独立同版数值 16,779 项（及扩展对照 16,959 项）、隔离 18 轮真实模型全量（38 份结果）与生产 7/7 权限及插件核验，历史 Cron 在现行健康检查中均已恢复正常。

## 进行中：二期能力扩展

当前阶段：**方案任务书已定稿草稿，待主人进一步提问微调后开工**（交互模式，尚未建工作树；QQ 侧两项底层能力仅定义契约，不在本次会话中实现）。

### 1. 需求与不做范围

- **要做**：
  1. **个人账号档案导入/导出与计算完整闭环**：以站点标准 `yoyo-data`（`schema_version: 1`，UTF-8 JSON，上限 20 MiB，见 `/help/data-import.md` 与 `/help/data-import.schema.json`）为唯一文件交换契约，支持导入、查询、导出及显式接入 16 类 `calculate` 与私有方案。
  2. **Wiki 全站公开图片按需多张发送**：覆盖 16 模块公开资料中的头像、立绘、图鉴等图片，配合 QQ 断句分段支持单轮按需多发。
  3. **语音/音频双发送形态**：支持音频文件（默认转 `.mp3`）与 QQ 语音条（原 `.ogg` 交由底层语音通道），允许主人指定或 Kurumi 自判。
  4. **视频元数据检索与文件发送**：接入站点 `/videos`（352 条视频）的标题、分类标签与关联资料页元数据，按文本检索定位视频并发送对应视频文件（默认轻量转 `.mp4`）。
- **不做 / 暂保留**：
  - 不登录游戏账号、不直接读写浏览器 IndexedDB、不执行未审核远程脚本、不做视频抽帧视觉理解。
  - **配装导出文件**：暂保留意见，后续优先评估「`promilia.wiki` 可导入 JSON」与「可读 Markdown/JSON 摘要文件」两种形态。
  - **地图与点位**：二期暂不处理，待主人先调研站点 `/map` 机制后再评估。
  - **QQ 侧两项外部依赖（纳入契约，本次不实现）**：① `chatbot/packages/qq-delivery/` 扩展私聊文件/视频/多图投递；② 主人平行推进的「让 Kurumi 会说话（通用 QQ 语音条能力）」。

### 2. 技术方案

- **三层解耦**：
  1. `kurumi-promilia` 领域层负责账号库、计算上下文融合、公开媒体/视频发现、固定源 HTTPS GET 下载、内容哈希校验、转码缓存与标准化交付请求；
  2. `deliveryAdapter` 抽象接口负责把图片批次、音频/视频/导出文件与语音条请求转交投递层（离线测试与 M1/M2 使用桩适配器验证，M3 接线真实 `qq-delivery` 与通用语音通道）；
  3. 未接入真实语音条通道前，`deliveryMode="voice"` 显式返回 `voice_channel_not_ready` 并提示可改发音频文件，不静默降级。
- **个人账号档案（`yoyo-data`）与计算联动**：
  - **存储隔离**：私有目录独立账号表（按可信宿主 `owner` 隔离，单主动档案绑定单 UID），与试算方案 `plans` 表物理分离；保留未知扩展字段；严守「已观测 ≠ 0 ≠ 未观测（`unobserved`）」；UID 默认打码且不入日志。
  - **导入导出**：复用[文档 32](32_QQ渠道与SnowLuma.md) 主人 QQ 私聊文件落地路径 `qq-inbox/<YYYY-MM-DD>/`（当前 `stageAttachment` 单文件上限 16 MiB，与 `yoyo-data` 20 MiB 协议上限的边界差在导入错误提示与文档中显式说明）；工具不接受任意主机路径。
  - **确认门槛**：首次导入与同一 UID 更新导入直接执行并返回前后差异摘要；切换不同 UID 或清空档案（`account_clear`）走 `@kurumi/confirmation-core` 自然语言二次确认。
  - **计算闭环**：`calculate` 支持显式引用账号实况（如 `useAccount` / `$account`），按需映射角色等级/临阶/配装/灵子、奇波个体、库存/货币/家园科技/配方/限购等；工具返回 `sources` 强制单列 `accountSnapshot`（UID 打码、导出时间、实况字段 vs 试算假设字段），不因试算改写账号事实。上述溯源与未观测边界仅作工具结构化契约与模型内部核对依据，面向主人的自然语言回复应按需自然表达，不机械罗列免责声明或未问及的限制。
  - **新增权限（owner-only）**：`promilia.account.read`（`account_summary`、`account_query`、`account_export`）、`promilia.account.manage`（`account_import_preview`、`account_import`、`account_clear`）、`promilia.media.send`（`media_send`）；`media_list` 与视频索引检索归 `promilia.read`。
- **多媒体与视频**：
  - **零自造 URL**：仅允许发送从已核验公开详情 JSON 或 `/videos` 索引解析出的 `mediaId`/`videoId`；仅限 `https://promilia.wiki` 固定路径 HTTPS GET，独立有界 LRU 缓存 `cacheRoot/media/`。
  - **图片**：`media_list` 递归列出条目全部公开图片；`media_send` 单轮软上限 **4 张**（受 `qq-delivery` `MAX_MEDIA_PER_PAYLOAD=8` 与单图 8 MiB 保护，带每日配额与幂等键）；`.webp` 超限或兼容兜底时按需转 PNG/JPEG。
  - **语音/音频**：`media_send` 支持 `deliveryMode: "auto" | "file" | "voice"`；`file` 模式用 `ffmpeg` 转 `.mp3` 发送，`voice` 模式传原 `.ogg` 给未来语音条通道。
  - **视频**：新增公开资源 `videos`（解析 `/videos` 元数据、分类、时长/分辨率/帧率、`audioNote` 及 `targets` 关联资料页）；站点原文件为 `/api/video/v1/<sha256>`（`video/webm`）；多分辨率候选默认优先 **720p/1080p 适中清晰度**（主人指定最高画质时例外）；单条下载/发送上限 **50 MiB**（超限返回元数据 + 封面图 + 站点直链）；发送前经本机 `ffmpeg` 轻量转为 `.mp4`（H.264/AAC）。
  - **运行环境前提**：本机当前尚未安装 `ffmpeg`，M2 启用音视频转码前须经主人授权安装（或测试期显式校验 `ffmpeg` 缺失错误路径）。

### 3. 验收标准与授权说明

- **模型与身份声明**：离线单测、合成 Schema 校验与隔离确定性场景不调用付费模型；M1/M2/M3 收尾的 `kurumi-sim` 真实模型验收会调用付费模型；**不需要**在生产登记临时验收身份。
- **逐条判据**：
  1. **账号导入/校验/隔离**：合标 `yoyo-data`（合成样本及后续真实样本）可预览、导入、查询、导出并保持未知字段无损；畸形/超限/非法路径被拒绝；切换 UID 与清空档案强制经 `@kurumi/confirmation-core` 确认；与 `plans` 互不干扰。（层级：离线单测 + 隔离宿主场景）
  2. **账号与计算闭环**：`hero_stats`、`pet_stats`、`battle`、`progression`、`ranch`/`production` 显式引用账号档案时准确带入已观测字段、未观测字段不补 0、输出明确区分账号实况与试算假设；一期 16 类同版数值回归无退化。（层级：离线单测 + 同版数值基准 + `kurumi-sim` 真实模型）
  3. **图片/语音/视频发现与缓存**：全站公开图片、角色语音台词/音频与 352 条视频元数据可准确检索定位（含按关联任务/资料页定位剧情视频）；任意模型自造 URL 被拒绝；单轮多图 ≤ 4、视频 ≤ 50 MiB、默认适中清晰度、`.mp3`/`.mp4` 转码与 `voice_channel_not_ready` 降级提示均符合契约。（层级：离线单测 + 隔离宿主场景 + `kurumi-sim` 真实模型）
  4. **QQ 真实投递闭环（M3，待外部依赖就绪）**：接线 `qq-delivery` 多图/文件发送与「Kurumi 语音条」后，通过 `kurumi-sim` 实收多图/音频/视频与 `--turn-audit`，再由主人真人 QQ 抽验。（层级：`kurumi-sim` + 真人 QQ）

### 4. 里程碑拆分与进展

1. **M1：个人账号档案子系统与计算闭环（已完成并生产启用）**：
   - 已实现 `account.js`、`account-grounding.js`、`AccountStore`（独立 `accounts.sqlite`）、`promilia_account` 自然语言确认后端、`promilia.account.read`/`manage` 权限映射，以及 `config/access-control.json` 和 `config/runtime.config.json`（`importRoot=/home/afrangry/kurumi-space/qq-inbox`）。
   - 验证：离线单测 108/108 通过，真实 6.01 MiB `data.json` 沙盒全链路 10/10 通过，已完成配置/人格同步与服务重启四项自检。
2. **M2 & M3：Wiki 全站媒体/视频索引、转码缓存与 QQ 投递接线（已完成代码、离线/真 FFmpeg/真实 Wiki 验真，待主人真人 QQ 抽验后收口）**：
   - 已安装本机 `ffmpeg 4.4.2`；实现 `media-content.js`、`media.js`、`/videos` Next.js Flight 元数据解析、固定源 HTTPS GET 有界缓存、`ffmpeg` `.ogg→.mp3`/`.webm→.mp4`/超限 `.webp→.png` 原子转码、`promilia.media.send` 权限映射，并在 `index.js` 直接接线主仓 `createQqDelivery`（`sendImages` / `sendFile` / `sendVoice` + `allowedRoots`）。
   - 验证：离线与真实 `ffmpeg` 单测 122/122 通过，真实联网 `promilia.wiki/videos` 检索、角色多图下载与语音转 `.mp3` 验真通过；待主人真人 QQ 实测多图/音频/语音条/视频投递与 `data.json` 私聊导入后按规范收口。
