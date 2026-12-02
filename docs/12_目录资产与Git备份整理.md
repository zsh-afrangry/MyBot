状态：开发中（OpenClaw 兼容与恢复，待主人复核）

# 系统资产、备份与回退

本文规定哪些资产放在哪里、恢复点包含什么、怎样制作和验证恢复点。恢复点只含 Fusion 自身材料，KnowledgeMap 和 DSH 是独立项目，不在范围内。

## 功能

### 资产归属

| 资产 | 位置 | 边界 |
| --- | --- | --- |
| 日常源码与配置意图 | `/home/afrangry/kurumi-fusion` | 唯一的日常 Fusion 仓库；当前分支、未提交改动和远端差异用 Git 查询 |
| 私有运行状态 | `/home/afrangry/.openclaw-fusion` | 身份、凭据、人格投影、会话、记忆、SQLite、产物。不建运行根 Git |
| 私密备份 | `/home/afrangry/kurumi-backups` | 恢复点、共享工件、唯一源码历史。目录 700，文件 600 |
| 编码试点 | `/home/afrangry/.local/share/kurumi-coding-pilot-20261029` | 普通文件写入的窄边界，Fusion 拥有，纳入恢复范围，不是第二个开发仓库 |
| OpenClaw 安装 | `/home/afrangry/.npm-global/lib/node_modules/openclaw` | 固定版本的第三方内核，部署前校验仓库要求的补丁与工件 |
| 外部项目 | KnowledgeMap 业务 API、DeepSeek Harness（DSH） | 独立项目。Fusion 只保留自己的接口配置、专用凭据和控制状态，不采集它们的源码、数据库、安装或全局认证 |
| QQ 传输 | SnowLuma、QQ 及登录配置 | 实际运行依赖。隔离恢复用模拟 OneBot，不恢复真实 QQ 登录 |

内核批准版本和 Node 范围只在 `config/openclaw-release.json` 写一次，启动、依赖链接、依赖校验和备份都读它。执行写入围栏的原生包版本在 `config/exec-fence-release.json`，由 `scripts/fusion/install-exec-fence.mjs` 校验并导入 `.openclaw-fusion/tools/node-addon-system-linux-x64`。

### 恢复点包含什么

新恢复点用格式 v3，清单里标记 `scope: fusion-only`。必须包含：

- 源码历史（Git bundle）和未提交改动（补丁）。
- 受管配置和私有配置。
- 全部保留的 SQLite 的一致快照（不限目录层数，识别 `.sqlite`/`.db`，排除明确可重建的缓存）。
- 人格、身份、业务控制状态、编码试点。
- 指定版本的工件：OpenClaw 内核、论文 Python 环境、执行围栏原生包。按内容寻址存在共享的 `artifacts/` 里，每个点登记版本、源码树指纹和压缩包 SHA256，重复的点复用同一份工件。未验证的工件不算可恢复。
- 启用媒体/航班连接器时，额外收录生产专用 B 站会话、媒体 Python/语音模型和 FlyClaw 工件；不采集个人验收账号或整个媒体用户目录。

不包含：可重建依赖、诊断日志及其轮转文件、临时捕获、KnowledgeMap 源码和 MySQL、DSH 安装和全局认证、`dsh-web` 服务单元，以及用户额外登记的下载/文档目录。

没有 `scope` 标记的旧 v3 点保持原契约，恢复器仍接受其中的 DSH 工件。不改旧点来假装转换范围。

## 接口

在 `/home/afrangry/kurumi-fusion` 执行。制作和验证恢复点需要用户授权。

```bash
node scripts/fusion/backup-state.mjs --label <标签> --quiesce      # 停写快照
node scripts/fusion/restore-verify.mjs --backup /home/afrangry/kurumi-backups/<目录>
node scripts/fusion/backup-retention.mjs --record /tmp/<恢复目标>/verification.json  # 登记 VERIFIED，预览保留计划
node scripts/fusion/backup-retention.mjs --apply                                    # 按当前计划淘汰，另行授权
```

- `--quiesce` 只停止原本在运行的 Fusion，完成、出错或收到可捕获的中断后恢复；原本停着的保持停止。期间不能另起 Gateway，也不能手工改状态。
- `--record` 仅接受通过的 `isolated-gateway` 回执，按 `MANIFEST.sha256` 和 `EXPECTED.json` 的哈希绑定至恢复点，写入 `VERIFIED.json` 后打印淘汰预览。

## 原理

**采集。** 先写 `INCOMPLETE.json` 并持有 `.backup.lock`，全部收集成功且服务恢复后才移除标记。SIGKILL 或断电无法捕获：先确认锁里的 PID 已不存在，检查并按需恢复服务，再处理陈旧的锁。不能删除不完整标记来伪装成功。已跟踪的修改用 `git --binary --full-index` 生成补丁，未跟踪且未忽略的文件单独打 tar，不保留原暂存区分类。

**主动唤醒（N3）的库。** 配置启用 N3 时，`state/proactive/proactive.sqlite` 是必需资产，缺失则采集失败。禁用或回退代码不删除它，也不把 unknown 回执重建成可重试任务。隔离恢复器关闭副本的 N3 开关，不让恢复验证触发自主模型调用或外发。

**保留。** 滚动保留最近两个经过隔离恢复的点。新点完整通过并登记 VERIFIED 之后，才淘汰被替代的点，再删除不再被任何保留点或未完成点引用且元数据和 SHA256 均有效的托管工件。未知文件不自动删除，采集锁存在时拒绝清理。

**隔离恢复。** `restore-verify.mjs` 只接受新建的规范 `/tmp/` 目标，拒绝已有目录和链接，不碰生产。步骤：

1. 验 manifest、Git bundle、补丁、数据库完整性。
2. 按 EXPECTED 里的版本和 SHA256 还原内核、Python 环境和围栏原生包，从锁文件重装依赖，不借用全局安装。
3. 所有路径（workspace、token、日志、runner、项目根）都改写到目标目录内，写入假凭据，禁止真实 QQ、Cron 和共享业务 API。
4. 在 Bubblewrap 里（文件系统、网络、PID 隔离，生产 home 和服务总线不可见）启动 Gateway 和模拟 OneBot，执行探针。编码探针用真实的 Linux 辅助程序检查目录内可写、目录外拒绝。
5. 恢复副本移除原生 exec 的 `additionalRoots`，工作目录重置到恢复副本的试点，避免沿用真实资料目录的写入授权。
6. 连接器路径映射到副本；B站登录替换为无凭据占位，媒体浏览/互动及航班轮询关闭，即使误在沙箱外启动也没有相应生产入口。

`--skip-deps` 只做材料检查。默认通过只表示隔离 Gateway 加模拟传输可以运行。不要在主机上直接运行恢复副本的 `run-gateway.mjs`。

**升级演练。** `restore-verify.mjs --adapt-source <本地 bundle> --adapt-sdk <工件 tar.gz>`（两项必须同时给）在隔离副本里替换代码和内核并迁移其数据库，结果标为 `upgrade-rehearsal`，不能登记成恢复点。演练按新源码生成隔离配置，保留已知的旧停用心跳供 [Doctor 迁移](https://docs.openclaw.ai/gateway/heartbeat)，按新锁文件安装外部插件，在无生产路径和网络的命名空间里运行官方 `doctor --fix`；启动前核对 agent schema、权限、插件意图和原有定时任务，新任务须保持停用。其他旧心跳配置需要单独审查。

**生产升级顺序。** 先验证旧版停写恢复点并暂存新内核和锁定的 provider；停 Fusion 后保留最后停写状态，用副本和旧配置运行官方迁移。核对停用心跳、原有定时任务及 agent schema 后，同步受管配置，启用已验证的内核、源码和迁移副本，再启动服务。升级若迁移了数据库，回退必须同时恢复对应旧版内核和旧状态，不能把旧二进制接到升级后的库上。官方 Doctor 产生的配置 bak、迁移原件、update-captures 只是本次升级的临时回退材料，确认迁移完成并有新的恢复点后才清理，不删除未完成迁移或来源不明的材料。配置同步覆盖备份根 `.working/config-sync/openclaw.before.json` 的待验证预像，确认生效后由操作者清理。宿主的 `openclaw.json.last-good` 有消费者，保留。

**Git。** 日常在 kurumi-fusion 里看 `git status --short`、`git log -1`、`git worktree list`。配置、人格、依赖和服务健康检查只证明部署对齐，不证明已提交或推送。远端写入需要用户明确授权。读取远端时不要输出带凭据的 URL。`git ls-remote` 只证明远端可读。

### OpenClaw 补丁工件

OpenClaw 的批准补丁、精确替换片段及输入/输出 SHA256 集中在 `scripts/fusion/lib/openclaw-release.mjs`。`sessions.reset` 补丁识别被重置的前台回合自身的取消信号，独立清理故障仍会上报。无工具回合跳过暖会话目录固定逻辑，防止已禁用工具的占位定义继续进入模型请求；不扩大任何执行能力。部署或重装须使用通过验证的补丁工件；制作工件时对停止使用的暂存安装运行 `node scripts/fusion/patch-openclaw.mjs --sdk <暂存 SDK 的绝对路径>`。启动、依赖校验、备份和恢复均核对补丁哈希。

### 旧系统回退

旧 A/B 整体恢复不再支持，当前只保证上面范围内的 Fusion 成套恢复。旧消费者（`qq-bridge.service`、`openclaw-gateway.service`）保持屏蔽，不与 Fusion 同时运行。恢复前先停掉当前写入方，隔离验证时禁止 QQ、邮件等真实外发。

## 限制与已知问题

- 恢复点不是跨系统同一时刻的快照。KnowledgeMap 的 MySQL 另由业务端备份，Fusion 脚本不备份它；共享业务的配对备份见[文档23](23_KnowledgeMap业务能力桥接.md)。
- 隔离恢复不证明真实模型、真实 QQ 登录或独立 DSH 能恢复。使用编码能力还需要 DSH 项目本身可用；恢复验证里 DSH 缺失时编码策略必须拒绝执行，其余策略用不执行的 `/usr/bin/false` 作可用性夹具检查。
- 普通文件管理登记的下载/文档目录不在恢复范围，对这些文件的改动无法靠恢复点或 Git 撤销。范围见[文档28](28_本机编码工具委托与实验任务.md)。
- 当前生产没有启用 N3。已有恢复点不含 N3 状态；启用前要制作并验证匹配的新恢复点。
- 旧时点（迁移前的 `kurumi-baselines`）已经删除，旧的忽略文件没有逐项证明被等价覆盖，无法补回。
- 备份根下五份 `knowledgemap-*` 目录是 KnowledgeMap 的独立备份，不计入 Fusion 恢复点，也不被自动保留清理选中。SnowLuma 目录下的旧备份属于 DSH 历史资料，不由 Fusion 处理。
- 清单里的符号链接以 `symlink:<链接目标>` 的 SHA256 记录，用 `restore-verify.mjs` 核验，普通 `sha256sum -c` 会跟随链接，不能代替。
- 整个备份根连同 `artifacts/` 一起搬移才具备完整的恢复输入，单独复制一个点目录不够。

## 如何验证

```bash
node scripts/fusion/backup-retention.mjs             # 只预览保留计划
/usr/bin/node --test scripts/fusion/test/recovery.test.mjs scripts/fusion/test/recovery-checks.test.mjs scripts/fusion/test/backup-layout.test.mjs scripts/fusion/test/backup-retention.test.mjs
node --test scripts/fusion/test/openclaw-patches.test.mjs
node scripts/fusion/test/sdk-contract.test.mjs
git status --short --branch
git log --oneline main..HEAD                         # 当前分支与 main 的差异，不代表已推送
```

保留计划会校验 VERIFIED 与清单哈希；文件存在不能代替完整隔离恢复。需要制作/复验新点时按上面的授权接口执行。

验收：OpenClaw 2026.11.1 停写快照隔离恢复 27/27；2026.11.8 隔离迁移 32/32、并发重置 15/15、权限场景 12/12；生产只读自检及主人 QQ 对话均通过。隔离恢复未验证真实 QQ 登录、真实模型或外部项目恢复。

## 进行中：OpenClaw 2026.11.13 兼容与恢复

- 2026-12-02 主人确认升级为有意操作，批准现状停写快照、隔离恢复/升级演练、必要官方迁移与部署重启，以及完成后的新恢复点验证。不含清空账本、删除业务数据库或旧备份覆盖当前生产。总任务见[文档36](36_通用场景验收.md#进行中三个工作树接管与自主交付)。
- 开工基线：全局 SDK 2026.11.13，仓库批准 2026.11.8，Fusion 因版本保护启动失败；QQ/SnowLuma、KnowledgeMap 在线。五个 agent 库 schema=38，中央状态库=36；不能据此认定无需迁移。配置和人格检查通过。
- M1：保护当前状态与工件，检查新版配置、插件/会话生命周期及数据库契约，隔离演练后更新批准版本和依赖，恢复服务。不以跳过校验代替兼容，不放宽执行/身份保护。
- 判据：恢复/升级探针、并发重置、确认与身份边界、真实模型代表对话、生产版本/插件及四项自检通过；保留原 Cron、停用心跳、会话和记忆。迁移后不得将旧内核直接接到新 schema。
- 决策记录：保持版本保护，适配有意升级的内核而非降级；迁移与两处窄补丁见下文。待确认：手机 QQ 显示与主观表达留主人复核；既有摘要Cron失败仍单列。
- 隔离并发 reset 在新版原始工件仍复现 `Session source cleanup failed`（13项后失败）；保留原始快照与工件，将同一操作取消信号过滤适配到新版 minified 文件，固定输入/输出 SHA256，独立重跑，不过滤独立清理错误。agent/state 正式目标分别为42/40，旧 schema 快照只能配相应内核恢复或执行隔离升级演练，不能伪称为新版可启动恢复点。
- 首次演练数据库与 Cron 通过，但 Doctor 将旧 `skills.workshop` 自动转成启用插件并加入 allowlist，被意图保护正确拒绝。选用显式禁用 `plugins.entries.skill-workshop` 且移除旧键，防止无关能力扩大；可通过单独审阅该插件配置改回，生产不启用。
- 第二轮同样被保护拒绝：官方按`meta.migrations.skillWorkshopPlugin`而非条目内容识别新策略；缺少标记时连`enabled=false`也会删除。按官方 schema 显式登记该策略标记，保留其他宿主元数据，第三轮继续核验完整受保护配置，未跳过数据库迁移或权限判据。
- 第三轮定位到恢复工具只复制受管顶层键，未合并配置里显式声明的宿主元数据叶子；改为复用配置同步的同一合并函数并补离线回归。确认夹具33项、真实模型确认9项、成员边界7项在稳定版本通过；生产迁移仍以完整隔离演练通过为前提。
- 完整隔离升级33/33通过。官方生产迁移达到五个agent42/state40，原会话条目数、五份工作区文件哈希、Cron及受保护配置保持；生产真实模型本机对话通过。证据`test-output/takeover/m1/`。Doctor登记的四个禁用skill已同步；两个既有提醒清单Cron失败/未投递仍单列，不能将基础服务在线写成四项全过。
- 航班到点场景保留两份原生投递，夹具按调度状态识别两次runner，并断言输入中保留通知指令、工具关闭。统一表达将完整受信指令同时保留为prompt/transcriptPrompt，避免记录只剩事实；隔离真实模型每日播报7项通过，生产历史开场校验失败仍单列，不把历史未投递抹成成功。
- 暖会话经工具执行后补充严格回归，复现SDK在disableTools回合保留不可执行的旧目录占位；每回合deny-all配置未能消除该目录。用单处条件限制目录固定逻辑，固定SDK文件输入/输出哈希，停Fusion后应用并重启；不复用内部finalization模式、不削弱身份或执行限制。补丁后通知9项、完整航班8项、相关通知/运维离线88项通过，两个原生提醒回执及7次绑定通知的零工具目录已核对；证据仍保留失败轮次。
- M5补齐生产专用会话的精确私密采集、三个连接器工件、路径重映射及恢复副本关闭入口；个人验收会话明确拒绝，不采集浏览器或整个媒体目录。
- 通知/任意PDF/连接器恢复补齐已快进main=`a0ea0f5`并从main同步重启；生产权限版本24、PDF工具注册和既有权限边界均核对。生产只读部署13/14，唯一失败为两个既有提醒清单Cron错误/未投递，不清空历史或跑空任务伪装恢复；相关真实模型每日播报7项通过仅属隔离层级。
- 最终部署/验收版本`cc09dbd`的停写点`2026-12-01-22-20-49-takeover-handover`收录26份一致库、六类工件及专用B站会话，完整隔离恢复30/30并登记VERIFIED；覆盖重建后的实际部署，无个人验收会话和数字轮转诊断日志。证据`test-output/takeover/m5/handover-verification.json`；较早点及失败材料保留，未执行备份淘汰。
- 主副本确认核心的忽略dist曾落后于已合入源码，导致多文件自然确认夹具失败；按文档9顺序重建确认核心/入口与领域runner并仅重启Fusion，确认核心70、入口29、领域171及账单导入4项复验通过。源码/配置未扩大；最终完整批量与生产自检见[文档36](36_通用场景验收.md#最终自主验收)。

## 进行中：OpenClaw 2026.12.1 SDK 适配

- 范围：更新批准版本、schema 和外部插件版本，固定两处补丁的原始/修复哈希；审查 SDK 接口并执行离线回归。保留版本、哈希及 schema 严格校验，不调整身份、工具权限或领域插件生命周期。
- 判据：补丁在 `/tmp` 公共代码副本中精确应用、重复执行不改文件、篡改输入拒绝写入；运维、验收基础设施和后端边界离线测试通过，所有 SDK 子路径可解析。
- 决策记录：精确替换片段与哈希放在同一补丁描述中，补丁器统一执行，测试复用描述且接受宿主的已批准原始或修复工件。回退须同时恢复匹配的版本契约及工件，不能让旧内核直接读取新版库。
- 待确认：网络可用的宿主负责重新生成插件锁文件、安装插件、应用 SDK 补丁及生产部署；本切片不执行安装、迁移、服务启停或运行态四项自检。阻塞：全局 SDK 未打补丁时，`sdk-contract.test.mjs` 的工件校验按设计失败，不能计为生产通过。
- 验证边界：完整 SDK 临时副本的两处补丁、幂等性、精确哈希及篡改输入拒绝写入已通过；源码 SDK 子路径和命名导出检查通过。沙箱的子进程输出捕获 `EPERM`、回环监听拒绝和恢复测试等待输出阻塞使指定离线批量未能全过；未跳过或弱化断言，须在宿主复跑。证据保存在忽略的 `test-output/openclaw-2026-12-1/`。
