# 配置来源与同步契约

配置规则与同步操作手册：维护现行配置来源和部署契约。具体业务的实现范围见[文档索引](../docs/README.md)里对应的领域文档。

仓库保存配置意图，运行目录保存实际配置与私密状态。按[来源与目录](#目录分工) → [受管键与删除语义](#仓库全权管理-vs-宿主自行维护) → [同步命令](#同步契约) → [生效条件](#改配置的正确姿势)阅读。同步源码为 `sync-config.mjs` 和 `sync-persona.mjs`。

## 目录分工

| 位置 | 内容 | 是否进 Git |
|---|---|---|
| `config/runtime.config.json` | 运行配置的**权威副本**：模型、agent、插件、频道、工具策略、日志（模型/语音段由 `config/model-routing.json` 编译同步） | ✅ |
| `config/model-routing.json` | 第 2 层声明式模型与渠道路由总表：渠道定义（含 `enabled: false` 暂存渠道）、主对话 1+3 槽位、后台/语音/论文映射 | ✅ |
| `config/credentials.env.example` | 第 1 层私密总表 `credentials.env` 的无密钥注释模板 | ✅ 无凭据 |
| `config/stack.json` | 整套服务的统一管理清单：组件、端口、启动顺序、探针与开机策略；由 `kurumi-stack` 读取，不是运行配置 | ✅ |
| `config/access-control.json` | QQ 身份/显式功能权限/邮件目标的唯一编辑来源；同步时编译到运行配置 | ✅ 无凭据，含已授权 QQ 与目标邮箱 |
| `config/persona.json` | 当前角色声明（共享角色卡、按可信角色选择的关系素材、身份名、AGENTS 替换） | ✅ |
| `config/plugins.package.json` + `config/plugins.package-lock.json` | 第三方插件清单与锁文件 | ✅ |
| `roles/` | 角色卡（人格来源） | ✅ |
| `skills/kurumi-*/SKILL.md` | 主人按需领域操作技能；随人格同步投影 | ✅ |
| `scripts/fusion/` | 部署、配置同步、凭据/路由编译、备份与恢复 | ✅ |
| `docs/` | 当前需求与业务说明 | ✅ |
| `.openclaw-fusion/credentials.env` | **第 1 层私密总表（0600）**：支持 `#` 注释与纯数字标号单点存放 URL/API Key/代理；经 `sync-credentials.mjs` 编译 | ❌ 仅私有备份 |
| `.openclaw-fusion/runtime-env.json` | **运行态凭据平面（0600）**：由 `credentials.env` 编译生成的扁平 JSON，供 Gateway 与脚本读取 | ❌ 仅私有备份 |
| `.openclaw-fusion/{http,ws}-token` | SnowLuma 会话令牌 | ❌ 仅私有备份 |
| `.openclaw-fusion/workspace/` | 四份受管人格文件、`MEMORY.md` 说明文件与主人专用 `skills/kurumi-*`；其他技能由用户维护 | ❌ 仅私有备份 |
| `.openclaw-fusion/workspace/.kurumi-memory/state.sqlite` | 主人连续性记忆唯一事实：长期事实、7天（可配置1–30天）近期摘要、来源、版本与遗忘屏障 | ❌ 仅私有备份；由备份脚本做 SQLite 一致快照 |
| `.openclaw-fusion/users/<QQ>/workspace/` | 成员独立 Agent 的四份受管人格/规则文件及个人会话环境，不复制主人记忆/资料 | ❌ 仅私有备份 |
| `.openclaw-fusion/state/` | 一次性提醒、天气缓存、Profile/行程；共享列表的设置/投递账本及冻结旧事项（SQLite） | ❌ 仅私有备份 |
| `.openclaw-fusion/state/kurumi-e7/` | E7公开资料JSON缓存、哈希与条件请求元数据；不存聊天/身份/凭据 | ❌ 可从公开站点重建；随整目录私密备份保留 |
| `.openclaw-fusion/state/kurumi-promilia/` | 星原公开缓存与独立私有方案/试算SQLite；配置与能力见[文档39](../docs/39_星原Wiki领域系统与AI技能.md) | ❌ 私有方案须备份，公开缓存可重建 |
| `.openclaw-fusion/channel/` | 频道账本、贴纸目录、发送回执 | ❌ 仅私有备份 |
| `.openclaw-fusion/agents/` | 各 Agent 的原生会话 SQLite、保留的历史 JSONL 等资料；读取归属见文档25 | ❌ 仅私有备份 |
| `.openclaw-fusion/research-workspace/`、`research-cache/` | 后台研究的隔离工作区与可重建缓存（旧代码工作区/检查夹具已退役） | ❌ 仅私有备份 |
| `.openclaw-fusion/experimental-plugins.json` | 经确认的实验插件留存槽，与仓库插件意图合并，不能覆盖同名受管插件 | ❌ 私有运行状态 |
| `.openclaw-fusion/last-known-good.json` | 实验插件变更前的配置与留存槽回滚快照；机制见[文档37](../docs/37_受控电脑管理.md#实验插件与回滚) | ❌ 私有备份 |
| `.openclaw-fusion/plugins/` | 受控第三方插件安装（由仓库锁文件重建） | ❌ 可重建 |
| `.openclaw-fusion/paper-credentials.json` | 论文翻译窄注入凭据（0600）：由 `sync-credentials.mjs` 按 `model-routing.json` 的 `slots.papers.credentialMap` 抽取（当前仅 `VOLC_ARK_API_KEY`） | ❌ 仅私有备份 |
| `.openclaw-fusion/documents/` | 受管 PDF、任务/产物记录、论文链路事件及模型/字体/译文缓存 | ❌ 仅私有备份；缓存可重建 |
| `.openclaw-fusion/venvs/paper-translation/` | 按锁文件重建的 Python 3.12 翻译环境 | ❌ 可重建 |
| `.openclaw-fusion/paper-acceptance/` | 明确授权的真实 PDF 验收状态与缓存，归属文档 22 | ❌ 私有验收资料 |

> **业务记忆不在 `state/` 里。** 连续性模式下 `workspace/.kurumi-memory/state.sqlite` 是唯一事实，
> `workspace/MEMORY.md` 只保留迁移说明；当前连续性模式不允许旧写入接口把它当作第二事实源。
> `state/personal-weather/weather.sqlite` 存 Profile/行程，`state/personal-reminders/` 存提醒。
> 成套采集范围见[文档12](../docs/12_系统资产、备份与回退.md)。仅备份 `state/` 会遗漏人格和主人记忆。

`runtime.config.json` **不含任何真实凭据**。其凭据来源包含运行目录和业务服务的专用私密文件：

- `${OPENCLAW_GATEWAY_TOKEN}`、`${BASEURL1}`、`${BASEURL2}`、`${QWEATHER_API_HOST}` —— 由 `run-gateway.mjs` 从
  `runtime-env.json` 展开为子进程环境变量；
- `{"source":"env","provider":"default","id":"BASEURL2_APIKEY1"}` 这类 **SecretRef** —— 由 OpenClaw 在运行时按名字解析。
- `plugins.entries.kurumi-papers.config.credentialsFile` —— 翻译进程启动时读取 0600 私密 JSON，只选择该厂商的 Key，经 stdin 传入；不能在配置、命令行或工具参数中写密钥。默认由 `sync-credentials.mjs --apply` 按 `model-routing.json` 从 `credentials.env` 窄注入生成（也可用 `chatbot/scripts/import-paper-credentials.mjs` 手动导入），具体命令见文档 22。

- KnowledgeMap专用Bearer仅从 `/home/afrangry/.config/knowledgemap/assistant-token` 读取（600），两端共享此凭据文件，不共享MySQL密码；属于私密备份范围。

因此改配置时的规则很简单：**要改行为改仓库，要改密钥只改登记的私密位置，两者都不要互相复制。**

## 主模型与人格切换

- 模型与渠道采用两层管理：第 1 层 `.openclaw-fusion/credentials.env` 单点存放带 `#` 注释的渠道地址与密钥（如 `BASEURL1` / `BASEURL1_APIKEY1`、`BASEURL2` / `BASEURL2_APIKEY1..2`、`BASEURL3` 暂存），经 `sync-credentials.mjs --apply` 原子编译为 `runtime-env.json` 与窄注入的 `paper-credentials.json`；第 2 层仓库 `config/model-routing.json` 声明渠道协议、模型规格与槽位分工，经 `sync-routing.mjs --apply` 投影至 `config/runtime.config.json` 后走 `sync-config.mjs --apply`。`sync-config.mjs` 会校验 `model-routing.json` 与 `runtime.config.json` 对齐。
- 当前主对话主力为 `naiccc-1/gpt-6.1-sol`（`BASEURL2` + `BASEURL2_APIKEY1`，Responses API，`thinking: "high"`），备用链依次为 `naiccc-2/gpt-6.1-sol`（`BASEURL2` + `BASEURL2_APIKEY2`，`thinking: "high"`）→ `volc-ark/deepseek-v4-1-flash-economy-261017`（`BASEURL1` + `BASEURL1_APIKEY1`，Chat Completions）；Fallback 3 留空，`cortex`（`BASEURL3`）以 `enabled: false` 暂存。`naiccc-1`/`naiccc-2` 同时登记 `gpt-6.3-astra`。Subagents、主动唤醒主模型与记忆整理器均绑定 `naiccc-1/gpt-6.1-sol`（主动唤醒回退与媒体巡航视觉绑定 `volc-ark/deepseek-v4-1-flash-economy-261017`）；QQ 语音首选 `edge/zh-CN-XiaoxiaoNeural`，自动回退 `volc-ark/gentle`（`doubao-seed-audio-1-5-261128`）。会话用 `/model` 固定模型时不走默认回退链；`401/402/404` 或长 `Retry-After` 立即切下一个备选，临时 `503`/短 `429` 先退避重试最多约 90 秒后再切。
- 换模型或加备用模型不改变任何工具权限。改完先验证普通 QQ 文本，再验证受影响的业务工具；异常时改回上一个可用模型，不删业务数据库、不放宽工具权限。验证故障回退时用可回滚的临时 provider 或临时错误 Key，不拿生产密钥制造故障。
- 人格与主人技能从 `persona.json`、`roles/`、受管模板和 `skills/kurumi-*` 投影，使用 `sync-persona.mjs --diff` → `--apply`。当前角色及本人/成员关系、记忆与 `/new` 的业务规则由[文档25](../docs/25_人格、记忆与会话连续性.md)维护；不将角色名当作权限依据。

## 仓库全权管理 vs 宿主自行维护

`runtime.config.json` 顶部的 `_managed` 列出**仓库全权拥有**的顶层键
（当前：`agents`、`bindings`、`channels`、`commands`、`discovery`、`gateway`、`logging`、
`models`、`plugins`、`secrets`、`session`、`skills`、`tools`、`browser`）。语义是：

- **`_managed` 里的键：整棵子树由仓库替换**。所以从仓库删掉一个插件条目、一个模型 provider
  或一段工具策略，`--apply` 会**真的删掉**它；`--check` 也会把"运行态里还有、仓库里已删"
  报成漂移并以非零码退出。
- **不在 `_managed` 里的键：宿主自行维护，原样保留**，并在 `--diff` 里列为
  `RUNTIME-ONLY` 提示。

## 同步契约

`tools.codeMode=false`显式维持现有业务工具调用模式。Code Mode 可能把业务工具包装为JavaScript `exec/wait`，与本项目将`exec`绑定宿主命令权限/目录约束的策略冲突。启用前须独立验证宿主权威`toolKind/toolInputKind`、内层工具授权与执行器边界。配置依据见[官方说明](https://docs.openclaw.ai/tools/code-mode/configuration)。

`sync-config.mjs` 是运行配置同步入口；确认后的实验插件变更由文档37的受控通道调用同一意图合并逻辑。它先校验 `access-control.json`，编译 `channels.kurumi-qq.accessControl`、ownerId、主人命令名单、天气 scheduledOwnerId、邮件 allowedRecipients 以及成员 Agent/binding，再按受管键同步；这几项不在 `runtime.config.json` 重复编辑。配置原子替换，错误策略不写入；更换既有 owner QQ 要显式迁移个人数据，不能直接改表。完整权限、资源归属与登记步骤见[文档24](../docs/24_统一身份与权限管理.md)。

`sync-config.mjs` 将运行根 `experimental-plugins.json` 的已确认条目合并到插件 allow/load/entries，仅向 main 增加声明的工具准入；同名受管插件碰撞或非法留存槽拒绝同步。普通主机操作配置为 `kurumi-host-control.config.exec` 的 `mode=host-guard`、`workdir` 与 `timeoutSeconds`，路径策略使用同插件 `hostPaths`；边界与回滚见[文档37](../docs/37_受控电脑管理.md)。人格同步从相同配置向主人 AGENTS 投影目录与超时，成员不接收。

### 只读核对

```bash
node scripts/fusion/sync-credentials.mjs
node scripts/fusion/sync-routing.mjs
node scripts/fusion/sync-config.mjs
node scripts/fusion/sync-config.mjs --diff
node scripts/fusion/sync-persona.mjs --diff
```

配置默认`--check`只报告漂移；`--diff`列差异、删除项和运行态独有键。人格预览只比较投影，不写记忆或会话。

### 应用与生效

```bash
node scripts/fusion/sync-config.mjs --apply
node scripts/fusion/sync-persona.mjs --apply
```

以上写入命令按本次已授权变更选择。运行配置需重启生效；人格文件与主人 Workspace Skills 由宿主按需加载。成员登记/撤权还需遵循文档24的工作区顺序；不手改运行副本。

<a id="保证"></a>

### 写入保证

1. **配置同步只写 `openclaw.json`**。`sync-config.mjs` 不会打开、移动或删除 `state/`、`channel/`、`agents/`、
   `workspace/`、`media/` 或任何数据库与 JSONL，因此不可能覆盖记忆、提醒或聊天历史。
2. **写入前先备份**至统一根 `/home/afrangry/kurumi-backups/.working/config-sync/openclaw.before.json`（mode 600；仅保留最近待验证回退副本）。
3. **`--check` 在漂移时以非零码退出**，可直接接进启停脚本或自检。

### 分阶段部署

并行开发需要按插件分阶段部署时，可显式使用 `--diff --defer-plugin=<插件ID>`，审阅后用同一参数配合 `--apply`。该参数保留该插件**完整的当前运行条目**，输出 `DEFERRED`；只允许仓库与运行态均启用、在 `plugins.allow` 中且加载路径一致的既有插件，不能延缓新增、禁用或路径变更。它不保留其它键，也不跳过构建或加载验收。**普通 `--check` 仍比较全部仓库意图**，不接受延期参数，延期期间可能正常报漂移；不能将部分部署写成全量对齐。完成延期模块后由对应任务同步并重新检查。

## 改配置的正确姿势

| 想改什么 | 改哪里 | 之后做什么 |
|---|---|---|
| 人格 / 语气 / 关系背景 / 主人技能 | `config/persona.json`、`roles/`、主人/成员模板及 `skills/kurumi-*` | `sync-persona.mjs --diff` → `--apply`；当前宿主下一回合加载，不复制记忆 |
| QQ 身份/功能权限/邮件目标 | `config/access-control.json`，递增 revision | 校验/矩阵/漂移审阅，先准备成员人格，再同步配置、重启；按文档24验收 |
| 模型 / 渠道 / 槽位映射 | `config/model-routing.json` | `sync-routing.mjs --apply` → `sync-config.mjs --apply` → 重启服务 |
| 轮换 API Key / 中转 URL | **只改** `.openclaw-fusion/credentials.env` | `sync-credentials.mjs --diff` → `--apply` → 重启服务 |
| 工具白名单 | `config/runtime.config.json` 的 `agents.entries.main.tools.alsoAllow` | `sync-config.mjs --apply` |
| 禁用某类工具 | 同上，`tools.deny` / `tools.fs` | `sync-config.mjs --apply` |
| 插件开关或参数 | 同上，`plugins.entries.<id>` | `sync-config.mjs --apply` |
| E7 主人查询与发图 | `plugins.entries.kurumi-e7`、main 的 `e7_data` / `e7_image` 与身份表的 `e7.read` / `e7.image` | 差异审阅后同步并重启；权限、缓存与验收见[文档27](../docs/27_E7数据插件设计.md) |
| 主人原生主机工具 | main 的工具策略、`kurumi-host-control.config.exec/hostPaths` 及身份表显式主机权限 | `sync-config --diff/--apply`、同步人格并重启；L1/L2/L3 见[文档37](../docs/37_受控电脑管理.md)，不得仅设 workdir 代替宿主检查 |
| 发送限额 / 分段 / 默认引用 | 同上，`channels.kurumi-qq`；replyToMode=off保留SDK显式引用，普通消息不自动引用 | `sync-config.mjs --apply`；策略见文档9，重启Fusion |
| 搜索 provider | 同上，`tools.web` | `sync-config.mjs --apply` |
| 升级第三方插件 | `scripts/fusion/lib/plugins.mjs`、`config/plugins.package.json` 和锁文件 | `install-plugins.mjs` 后跑验收 |

### 人格投影契约

`config/persona.json` 的 `roleFile` 指向共享角色卡，`identityName` 指定角色名；SOUL/IDENTITY对每个已启用聊天身份相同。`relationshipFiles` 可省略以兼容旧配置；一旦配置，必须且只能包含 `owner`、`member` 两项，指向 `roles/` 下的非空 Markdown。现行人格与关系素材见[文档25](../docs/25_人格、记忆与会话连续性.md)。

投影依据 `access-control.json` 校验后的可信角色选关系：本人 USER 为 `userFile` 加本人关系，成员 USER 为独立用户说明加成员关系；不把本人 USER、MEMORY或会话复制给成员。本人 AGENTS 模板以 `{{PERSONA_INTRO}}` 占位，`agentsIntro` 提供非空替换文本，模板须恰好包含一次占位符；成员使用专用模板。关系不改变权限或成员工具上限。

角色/关系素材只接受 `roles/` 下的普通 `.md` 文件，拒绝路径穿越、符号链接、空内容和未替换的 `{{...}}` 占位符；身份名须为非空单行。 主人技能只读取 `skills/kurumi-*/SKILL.md`，frontmatter 使用 `name`（与目录同名）和 `description` 两个非空单行 YAML 字符串（可加引号），拒绝符号链接与正文中的未替换占位符。同步前完整计算并校验来源、目标及失效技能，错误配置不写文件；每个目标文件分别原子替换且权限0600，多个文件不是一个事务。同步失败后重新检查漂移再处理，不宣称整组自动回滚。

`sync-persona.mjs --diff` 区分人格文件、主人技能更新与 `STALE` 失效技能；`--apply` 仅清理主人 `workspace/skills/kurumi-*/SKILL.md`，目录为空才移除目录，不递归删除其他文件。`workspace/skills/<非kurumi名称>` 由用户维护；成员 `users/<QQ>/workspace/` 不接收任何技能，也不清理其中的用户文件。

OpenClaw 每回合重新核对 bootstrap 文件，Workspace Skills 按需发现和读取；仅修改人格与技能来源无需重启服务。新增身份/路由、工具或运行配置变更仍按各自契约同步并重启。旧聊天不重置，既有历史可能影响表达；人格同步不等于新增长期记忆或情绪持久化。

## 领域配置查询

参数以各插件schema、执行代码及`runtime.config.json`为依据；本节提供键与归属，详细业务解释只维护在领域文档。

| 领域 / 来源键 | 配置与同步边界 | 详细规则 |
| --- | --- | --- |
| 列表：`dataSource/bridgeBaseUrl/bridgeTokenFile/backendRoot/defaultTimes` | 共享工具及固定runner共同读取；`backendRoot`指持久`/home/afrangry/kurumi-fusion/chatbot`。`defaultTimes`只用于首次建库，个人设置不被同步覆盖 | [每日播报](../docs/23_KnowledgeMap共享业务.md#每日播报)、[存储与切换](../docs/23_KnowledgeMap共享业务.md#原理) |
| 四领域：`plugins.entries.personal-{weather,profile,planning,reminders}` | 独立allow/load/开关；天气持天气参数，Profile持地理解析和可选地点目录，一次性提醒的`reminderRunnerRoot`指持久reminders插件 | [2天气与资料](../docs/2_天气模块.md#接口)、[21插件生命周期](../docs/21_后端职责分层与可插拔实现.md#插件生命周期) |
| 共享城市：`personal-profile.config.shareDefaultCity` | 当前为 true；只读接口与网站鉴权边界见业务文档 | [23共享城市](../docs/23_KnowledgeMap共享业务.md#原理) |
| 阅读：`kurumi-research.config.cacheRoot` | 显式缓存位置，不从QQ频道目录推导 | [21共享边界](../docs/21_后端职责分层与可插拔实现.md#共享代码的唯一实现) |
| 记忆：`continuity.enabled/summaryTtlDays/maxContextChars` | 仓库为true/7/6000；TTL范围1–30天、缺省7；资料预算2000–12000字符、缺省6000 | [29配置与运维入口](../docs/29_记忆系统.md#配置与运维入口) |
| 连续性适配器：`continuityPolicyAdapter/continuityStoreAdapter` | 当前`current-owner/sqlite`，不与旧`policyAdapter/storeAdapter`混用；配置选择不自动迁移数据 | [25](../docs/25_人格、记忆与会话连续性.md)、[21适配器](../docs/21_后端职责分层与可插拔实现.md#适配器注册表) |
| 旧本地列表/显式记忆：`policyAdapter/storeAdapter` | 缺省分别`default/sqlite`、`explicit/memory-file`；未知ID失败，连续性启用后旧记忆写入拒绝 | [21适配器](../docs/21_后端职责分层与可插拔实现.md#适配器注册表) |
| 论文：`root/python/credentialsFile/liveTranslationEnabled` | 路径与付费开关属于受管配置；成员目录/任务绑定不靠模型参数选择，凭据不写入配置 | [22文件与路径](../docs/22_论文PDF翻译与文件投递.md#文件与路径)、[24隔离](../docs/24_统一身份与权限管理.md#资源与投递隔离) |
| 论文：`maxPages/maxRequests/maxReportedTokens/apiConcurrency/apiQps` | 源码缺省、仓库生产配置与可配置范围统一查参数表，模型不能改预算/并发 | [22配置键](../docs/22_论文PDF翻译与文件投递.md#配置键) |
| 论文：`batchValidationRetries/channelRecoveryRetries/requestIdleTimeoutSeconds/timeoutSeconds` | 参数表包含缺省与范围；两类重试独立计数，共同受任务预算约束 | [22重试与时限](../docs/22_论文PDF翻译与文件投递.md#重试与渠道切换) |

四领域保留历史共库与旧Cron转发地址；列表切换标记、连续性SQLite、文档/任务归属属于运行状态，不由配置同步迁移。详情见21/23/25。论文队列、冷却、正文空闲与未知计费处理归22，本页不重复展开。

## 首次记忆迁移

连续性配置不自动导入旧事实，首次迁移先预览、私密备份再应用：

```bash
node chatbot/scripts/memory-migrate.mjs  # 只读预览
node chatbot/scripts/memory-migrate.mjs --apply \
  --backup-root /home/afrangry/kurumi-backups/.working/memory-migration
```

迁移会把原 `MEMORY.md` 保存到私密备份、建立 `.kurumi-memory/state.sqlite` 并把 `MEMORY.md` 替换为说明文本；已有连续性数据库若与导入事实不一致会拒绝覆盖。当前记忆规则与生命周期见[文档29](../docs/29_记忆系统.md#原理)，恢复范围和核验入口见[文档12](../docs/12_系统资产、备份与回退.md)。备份需核验 `state/runtime/home/afrangry/.openclaw-fusion/workspace/.kurumi-memory/state.sqlite` 条目，不把首次迁移的版本号当成当前库版本。

## 自检

```bash
node scripts/fusion/verify-dependencies.mjs   # 依赖自持、无归档树逃逸、版本与锁文件一致
node scripts/fusion/sync-config.mjs           # 运行配置是否与仓库一致（含删除项）
node scripts/fusion/sync-persona.mjs          # 角色卡是否与运行工作区一致
node scripts/fusion/health.mjs                # 服务、QQ、频道、数据库
```

四项自检分别核对配置、人格、依赖和服务状态。`health.mjs` 的 Cron 判定缺口见[文档9](../docs/9_运行维护.md#限制与已知问题)。版本收录单独检查。

| 概念 | 由什么证明 | 不证明什么 |
| --- | --- | --- |
| 配置对齐 | `sync-config.mjs`（漂移时非零退出）与 `sync-persona.mjs` | 代码已提交、已推送；模型风格符合主观预期 |
| 依赖自持 | `verify-dependencies.mjs` | 领域功能正确、隔离恢复可运行 |
| 服务健康 | `health.mjs` | 真实模型理解、真实 QQ 往返、提醒一定送达 |
| 版本收录 | `git status` / `git log` / 远端实查 SHA（见[文档12](../docs/12_系统资产、备份与回退.md)） | 运行配置与仓库一致 |

**四项自检全过不等于改动已提交或已推送。** 提交范围与远端同步状态必须单独用 Git 命令核对，
远端要看实查 SHA（`git ls-remote`），不能只看缓存的 `origin/main`。

## 恢复副本

生产配置包含本机路径，不能原样用于隔离启动。恢复工具会重映射配置和符号链接，换成测试凭据，并只在Bubblewrap中执行构建与Gateway探针。详见[文档12](../docs/12_系统资产、备份与回退.md)；不要直接运行恢复仓库中的生产启动脚本。

返回[文档入口](../docs/README.md)。

内核批准版本、Node范围、连接库和agent/state schema版本见`openclaw-release.json`。受控外部插件清单同时固定Tavily和独立DeepSeek provider；模型与工具授权仍由runtime.config/access-control维护，安装provider不授予新业务工具权限。`meta`由宿主管理，仓库只合并`meta.migrations.skillWorkshopPlugin=true`这一显式策略标记，使新版按`plugins.entries.skill-workshop.enabled=false`执行，而非将其当作旧内建插件的无效配置；其他迁移标记及版本元数据原样保留。

### 新版记忆的待授权切换

文档29阶段1–3源码与独立验收已具备，生产继续P2。`records-sqlite`须先停写、预览/备份并显式迁移，不能热切换或静默回退。`system.enabled/records/raw/l0`缺省关闭；原文工具另需`memory.raw.read`和main白名单具体同意。N3可信用途凭据已有独立实现，但不授权N2整理；`system.organizer`继续只能false，不注册后台整理工具。操作、回退及证据见[文档29](../docs/29_记忆系统.md)。

QQ 与 `kurumi-host-control` 作为一组随受管配置同步。宿主控制服务缺失时 QQ 工具关口拒绝调用，健康检查通过 `kurumi-host-control.status` 核对就绪。

### N3自主行动的可选配置（生产未启用）

N3由`kurumi-host-control`内的`proactive/`组件装配。禁用示例见`config/proactive.example.json`，配置位置为`plugins.entries.kurumi-host-control.config.proactive`。仓库将该组件设为`enabled=false`，main没有`kurumi_proactive`，身份未授予四项proactive权限。原生心跳停用状态按[文档12](../docs/12_系统资产、备份与回退.md#原理)核对；Code Mode、main禁用项及既有Cron保持。

启用候选须一起审阅：intervalMs/timeoutMs、night明确时段/时区/真实主人活动新鲜度、reads四类只读用途、publicSearch及notifyEnabled；仅主人显式`proactive.use/notify/read/manage`和main新增窄工具`kurumi_proactive`，不扩大原生主机工具或消息权限。参数修改使活跃凭据失效，重新装配后生效；暂停跨重启保留。示例的30分钟/60秒、23–08点/15分钟是待审核参数，不是已批准生产取值。具体功能/权限契约见文档25/24。

启用后唯一新增状态为运行根`state/proactive/proactive.sqlite`（执行/逐条回执/来源证明/独立自身记录）与轮换技术日志`trace.jsonl(.1)`，无第二份用户任务事实。统一备份的SQLite发现会收录该库；上线前后分别制作并验证成套恢复点，不将仅Git提交视作私密记录备份。停机中止并收束后台/在途投递；未知回执留账、不自动补发。回退先暂停/撤销用途，再按同步契约关闭组件，保留账本和记录；不删库。N2 organizer继续关闭。

## 主人只读日志工具

`kurumi-logs` 只装配主人只读 `kurumi_logs`，配置固定运行根、SnowLuma 与查询脚本的 `backendRoot`，不接受模型传入路径或命令。查询、输出、分页与证据规则统一见[文档18](../docs/18_跨模块链路日志查询.md)，运行助手按需加载 `kurumi-diagnostics`。
