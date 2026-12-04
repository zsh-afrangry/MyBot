状态：开发中（统一服务剥离 DSH，待主人复核）

# 运行维护

本文说明目录和服务怎么分工，日常怎么检查、同步、启停，开发时用哪些离线测试，以及升级依赖的做法。系统组成和分层见[文档1](1_总体架构与设计原则.md)。配置意图和运行事实的分工见[配置契约](../config/README.md)。

## 功能

目录资产、私有运行状态和恢复材料的边界见[文档12](12_目录资产与Git备份整理.md)。服务清单及其部署路径由下文和 `config/stack.json` 维护。

### 端口登记

唯一事实源是 [`config/stack.json`](../config/stack.json)，新增端口先改清单并通过唯一性校验，再改本文；`kurumi-stack status`/`doctor` 会检查实际监听与声明是否一致。

| 端口 | 组件 | 说明 |
| --- | --- | --- |
| 3082 / 3083 / 3084 | snowluma | WebUI / OneBot HTTP / OneBot WS（OneBot 是 SnowLuma 的接口，不是独立进程） |
| 3085 | admin-web | Fusion 管理台；旧文档写的 KnowledgeMap 开发后端也已停用，不再占用该端口 |
| 3086 | km-api | KnowledgeMap 助手业务 API |
| 8020 | km-web | KnowledgeMap 网站；Tailscale Serve 8443 转发 |
| 18890 | fusion | OpenClaw Gateway |
| 3306 / 27017 | mysql / mongodb | 外部 MySQL / KnowledgeMap MongoDB |
| 3081 | — | 旧 `qq-bridge` 控制台已停用，空置 |

## 接口

### 服务

统一管理清单是 [`config/stack.json`](../config/stack.json)：8 个组件，涵盖 Fusion、管理台、QQ/SnowLuma、KnowledgeMap 及其数据库；`kind` 区分系统单元与用户单元，`order` 决定启动顺序（停止反向）。清单同时登记端口、探针、启动超时、是否需要图形会话和外部依赖。`testIngress=false`：验收入口关闭。

- `kurumi-fusion.service`（18890）是默认助手；模板在 `scripts/fusion/systemd/`，`Wants=` SnowLuma 两单元，`Conflicts=` 旧消费者。
- `knowledgemap-assistant.service`（3086）与 `knowledgemap-web.service`（8020，Tailscale 8443，Mongo 由 `Wants=` 拉起）都从 `/home/afrangry/repository` 运行。
- `snowluma.service` + `snowluma-qq.service` 提供 QQ 传输（3082/3083/3084）；QQ 客户端需要图形会话 `:0`。
- `kurumi-admin-web.service`（3085）是管理台安装副本，仓库改动后用 `install-admin-web.mjs` 重装。
- `qq-bridge.service`、`openclaw-gateway.service` 是旧消费者，保持屏蔽。

DSH 是栈外独立项目：保留 `/opt/deepseek-harness` 的安装和数据，`dsh-web.service` 开机自启关闭。`/opt/deepseek-harness/Start-DSH.sh`、`Stop-DSH.sh` 分别只执行 `sudo systemctl start/stop dsh-web.service`，拒绝额外参数；对应源脚本保存在 `scripts/fusion/launchers/`。Kurumi 的启停、安装、状态、健康检查和管理台不管理 DSH，`doctor` 只检查 KnowledgeMap 的 Tailscale 8443 转发，443 由其独立服务维护。

开机策略是 `bootPolicy: auto`：所有受管用户单元（含 MongoDB、KnowledgeMap 网站）都在开机后自启，`kurumi-stack doctor` 检查实际状态。运行状态以 `kurumi-stack status` 为统一视图；QQ、Gateway、Cron、数据库的语义健康以 `health.mjs` 为准，`status` 会内嵌它的摘要。

### 日常操作

在 `/home/afrangry/kurumi-fusion` 执行，按当前任务选一组。跨模块链路还原见[文档18](18_跨模块链路日志查询.md)。

#### 只读检查（日常自检）

```bash
kurumi-stack status                       # 统一状态表（含 health.mjs 摘要）
kurumi-stack doctor                       # 单元、开机策略、部署漂移、转发、端口冲突
node scripts/fusion/health.mjs            # 运行连接、服务、数据库、Cron、旧消费者、testIngress
systemctl --user status kurumi-fusion.service snowluma.service snowluma-qq.service
journalctl --user -u kurumi-fusion.service -n 100 --no-pager
```

这些检查只证明检查时的运行与对齐状态，不证明 Git 已提交推送，也不证明人格体验或业务端到端成功。`health.mjs` 不发 QQ、不创建任务；已启用 Cron 的 `lastRunStatus=error` 以及 `not-delivered`/`unknown` 送达会计入 `issues`，`skipped` 和 `not-requested` 视为有意行为。QQ 断线先看 SnowLuma/QQ 服务和在线状态，不重启旧 bridge。当前配置的滚动 24 小时 500 条额度按发送预留计数，含失败和未知回执，不能靠清空历史绕过。

配置、人格同步与四项收尾自检命令见[配置契约](../config/README.md)；身份登记的工作区准备顺序见[文档24](24_统一身份与权限管理.md)。

#### 统一启停（kurumi-stack）

入口：`~/.local/bin/kurumi-stack`（仓库源 `scripts/fusion/stack.mjs`），桌面「Kurumi 栈」图标等价于 `kurumi-stack start`。调试单个单元仍可用 `systemctl --user restart kurumi-fusion.service`；`run-gateway.mjs` 是前台入口，日常不与 systemd 并开；`install-service.mjs` 只用于明确的旧助手切换。安装（每台机器一次）：

```bash
kurumi-stack install            # 安装命令/桌面快捷方式、启用用户单元自启
kurumi-stack install --dry-run  # 只预览安装步骤
```

`install` 只有用户级步骤，无需 sudo；兼容旧参数 `--no-sudo`。

日常命令：

```bash
kurumi-stack status          # 服务、端口、自启、QQ 在线一张表
kurumi-stack start           # 收敛：健康组件只检查，异常退出/未运行的才拉起
kurumi-stack start --repair  # 允许重启“运行中但探针异常”的组件
kurumi-stack start --only=fusion,admin-web # 只检查和拉起指定组件
kurumi-stack stop            # 默认停管理台、Fusion；保留 QQ/SnowLuma/KnowledgeMap
kurumi-stack stop --all      # 停整套（保留 MySQL 外部依赖；KM 网站停后 8443 暂时指向关闭端口）
kurumi-stack stop --dry-run  # 预览停止顺序与各组件状态，不执行
kurumi-stack start --dry-run # 预览本次会拉起哪些组件
kurumi-stack restart <组件>   # 显式重启单个组件
kurumi-stack logs <组件> [-f] # journalctl；同时提示 SnowLuma/Fusion 的文件日志位置
kurumi-stack doctor          # 只读诊断：单元、开机策略、部署漂移、转发、端口冲突
```

退出码：`0` = 所有组件健康且语义自检通过；`1` = 有失败、降级或语义自检未通过；`2` = 用法/清单错误。默认 `stop` 后 QQ 通道和 KnowledgeMap 网站仍在线；`--all` 停整套，保留外部 MySQL。

`snowluma-qq` 重启后须等客户端更新、登录和协议会话恢复，期间 3083/3084 可能不监听；重启 Fusion 不会重启 QQ。

本机入口（`start` 在终端结束时打印本机/Tailscale 入口和 KnowledgeMap 口令，不写日志）：

| 服务 | 入口 |
| --- | --- |
| KnowledgeMap | `http://127.0.0.1:8020/`（口令在 `~/.local/state/knowledgemap-launcher/web.json`） |
| SnowLuma WebUI | `http://127.0.0.1:3082/` |
| Fusion 管理台 | `http://127.0.0.1:3085/`（口令：`cat ~/.local/state/kurumi-admin-web/access-key`） |

只读命令（`status`、`doctor`、`logs`、`--dry-run`）可直接运行；`start`、`stop`、`restart`、`install` 会改变服务或系统状态，助手代跑前需要主人授权，见 [AGENTS.md](../AGENTS.md#需要单独授权的操作)。

## 原理

### 统一管理（清单 + 收敛式启停）

systemd 仍是唯一 supervisor，不引入 Docker 或 pm2。`config/stack.json` 是组件、端口、探针、启动顺序和开机策略的唯一声明；`scripts/fusion/stack.mjs` 只做编排，不复制服务逻辑。判断组件状态时组合四种事实：`systemctl show` 的 ActiveState/UnitFileState、`ss` 的实际监听端口、回环 HTTP/TCP 探针、`health.mjs` 的语义检查。

`start` 只检查健康组件，failed 的 `reset-failed` 后拉起，inactive 的拉起，activating/deactivating 等待到稳定状态；运行中探针异常先等宽限时间，仍异常则报告，`--repair` 才重启。它等待各组件探针就绪后运行 `health.mjs`，重复执行不改变健康组件启动时间。无图形会话时不启动 QQ/SnowLuma；端口被未知进程占用时拒绝启动；只通过 systemd 操作进程；外部 MySQL 只检查。

`doctor` 对照清单中的 `boot.enabled` 与实际 UnitFileState；`install` 安装命令、桌面快捷方式并启用受管用户单元。

KnowledgeMap 只保留 `/home/afrangry/repository` 为事实源；启动器改为写持久用户单元（不再 `systemd-run` 临时单元），已存在的 8443 转发在指向本服务时保留，避免每次启动都请求 sudo。迁移用一次 `--adopt`。管理台是独立安装副本，`doctor` 对比安装版本与 main 的哈希；不一致时提示重新安装，不自动降级。

### 诊断日志与保留

宿主日志单文件按 10MiB 轮转；诊断清理在启动时和运行中每 6 小时执行，清理对象是 `logs/` 下的普通文件及 `runtime.1.log`、`runtime.2.log`。默认清理超过 7 天或超出 60 MiB 总预算的副本，预算计入活动 `runtime.log`，会话和业务库不参与。插件捕获是运行代码的临时副本，Gateway 退出后清理，不作为恢复数据。配置同步的待验证回退副本见[文档12](12_目录资产与Git备份整理.md#原理)。

### 固定依赖与升级

| 项目 | 约束与入口 |
| --- | --- |
| 宿主和连接库 | 版本由 `config/openclaw-release.json` 指定，用 `verify-dependencies.mjs` 检查。仓库的 `node_modules/openclaw` 链接到全局安装，全局升级会同时替换它 |
| 全局升级 | 不直接运行 `openclaw update`。先更新版本契约和锁文件并验证。`run-gateway.mjs` 把非自身请求的子进程退出（含 0）视为失败，systemd 重试到上限后停在 failed，用 `systemctl --user --failed` 检查 |
| 交互保护 | `scripts/fusion/openclaw-update-guard.sh` 可由 `~/.bashrc` 加载，拦截普通 `openclaw update`，放行 `update status`、`--dry-run`、`--help`。显式升级用 `KURUMI_ALLOW_OPENCLAW_UPDATE=1`。它拦不住 `npm i -g`、绝对路径或 `command openclaw update` |
| 服务模板 | 源码模板和已安装单元分别维护，同步后执行 `systemctl --user daemon-reload` |
| 依赖安装 | 领域包按各自 lockfile `npm ci`；第三方 Tavily 由 `install-plugins.mjs` 和 `config/plugins.package-lock.json` 管理 |
| 主机工具 | Git、Bubblewrap、Poppler、prlimit |

升级顺序：先更新版本契约和锁文件，通过依赖检查、构建、领域回归和隔离恢复验证，再部署。恢复、旧心跳迁移和升级演练见[文档12](12_目录资产与Git备份整理.md)。DeepSeek 由独立官方插件 `@openclaw/deepseek-provider` 提供，版本锁在受管插件清单里，显式列入 allow/load/entries；数据库迁移必须停写后运行官方 doctor，只替换 npm 包完成不了。

仅当当前数据库与批准版本匹配而全局宿主被意外替换时，才重装批准版本。若版本需要本地补丁，使用[文档12](12_目录资产与Git备份整理.md#openclaw-补丁工件)记录的已验证工件。其余版本可用下列命令重装。替换全局安装需要授权。

```bash
PATH=/usr/bin:/bin /usr/bin/npm i -g --prefix /home/afrangry/.npm-global "openclaw@$(/usr/bin/node -p "require('./config/openclaw-release.json').version")"
```

### QQ 图片与引用

**图片入站。** `chatbot/plugins/kurumi-qq/src/media.js` 的 `stageImage` 只接受 QQ CDN 白名单里的精确主机（含 `multimedia.nt.qq.com.cn` 和 `multimedia.nt.qq.com`）或已暂存的本地图片，要求 HTTPS、无 URL 凭据、无非默认端口、禁重定向、不超过 8MiB、类型为图片。远程图片和表情共用它，下载走宿主 `fetchWithSsrFGuard` 的 `trusted_env_proxy` 模式，对本次白名单主机使用受信代理策略，15 秒超时。响应由 `saveResponseMedia` 做媒体大小检查并暂存。

图片加载失败时，先查频道暂存和附件状态，再查模型实际收到的媒体，不能只凭回复归因于视觉模型。识图细节和建议可能出错。

**私聊引用。** 配置 `replyToMode: off`（`config/runtime.config.json`）：普通回复不引用当前入站，只有模型为了回复较早的消息或区分话题而主动输出 SDK 显式引用标签时才保留引用。多段回复只有第一段带引用，状态和进度消息不自动引用。不从正文里的 CQ 字样或外部资料推断可信目标。

限制：未覆盖 WebP/GIF 入站、通用发图和 E7 图片。完整会话归档的保留、导出、恢复策略尚未确定，原生 `/new` 不等同于这个能力。`/new` 和记忆连续性见[文档25](25_人格、记忆与会话连续性.md)。

已有本人 QQ 的 JPG 入站与 PNG 表情外发验收；默认不引用与按需显式引用有隔离宿主证据，客户端视觉仍待真人观察。

### 代码项目与后台任务

- 当前没有通过项目注册表开放的编码项目。`projects.json` 保留空结构供插件兼容读取；日常编码使用本地开发环境，QQ 中的主机操作与强模型子代理由[文档37](37_编码委托扩展与受控电脑管理.md)维护，原 `dsh-pilot` 试点入口已退役（见[文档28](28_本机编码工具委托与实验任务.md)）。`register-project.mjs` 是操作员显式登记/移除的工具，不能绕过 `codeEnabled=false`。
- `kurumi_task` 只保留研究任务和历史任务的查询、取消。长篇论文用 `kind=research` 进入后台，来源 PDF 在 `research-cache`，报告在 `research-workspace/reports`，按 URL、哈希、下载时间区分版本。未提取、未看图、未复现实验的部分，报告里必须说明。
- 论文翻译的安装入口是 `chatbot/scripts/setup-paper-translation.sh`，凭据导入是 `chatbot/scripts/import-paper-credentials.mjs`，都由操作者执行。细节见[文档22](22_论文PDF翻译与文件投递.md)。
- 提醒列表用 `chatbot/scripts/reminder-list.mjs`，规则见[文档23](23_KnowledgeMap业务能力桥接.md)。一次性提醒由固定 runner 到点触发，投递说明依赖模型生成。每日天气播报以主人登记的周期任务为准。

## 限制与已知问题

- 旧 `project-fusion` 后台副本已结束使用，源码只在 kurumi-fusion 单线维护。恢复旧代码任务模式要另行确认需求和授权。
- 共享业务的 MySQL 不在 Fusion 备份里，见[文档12](12_目录资产与Git备份整理.md)和[文档23](23_KnowledgeMap业务能力桥接.md)。
- **QQ 客户端异常退出后，协议会话长时间不恢复（低优先级，未立项修复）。** QQ 客户端崩溃后，systemd 拉起进程到 OneBot 恢复监听曾相隔约两小时二十五分。Fusion 在端口不可用期间退避重连，重连间隙的入站可能丢失，Cron 投递可能失败。崩溃与会话延迟的根因均待查，进程状态需要结合 OneBot 在线状态和真实往返判断。复查用 SnowLuma 和 Fusion 的日志。
- KnowledgeMap 桌面旧副本已退役（移入回收站）；网站与助手 API 都跑 `/home/afrangry/repository` 同一份代码和同一个 MySQL 库，数据没有迁移动作。
- **SnowLuma 群申请扫描反复超时（低优先级，根因未定）。** 轮询器等 QQ 协议应答的默认超时为 15 秒。一次扫描结束后再等 15 秒，因此持续超时时约每 30 秒记录一次失败。部分群申请依赖轮询补齐，影响私聊的程度待评估，Fusion 群聊关闭。

## 如何验证

### 统一启停核验

```bash
node --test scripts/fusion/test/stack.test.mjs scripts/fusion/test/health-cron.test.mjs
kurumi-stack install --dry-run
kurumi-stack start --dry-run
kurumi-stack stop --all --dry-run
kurumi-stack status
kurumi-stack doctor
systemctl show dsh-web.service -p ActiveState -p UnitFileState
```

离线核验覆盖启停目标、安装预览、Tailscale 转发边界和独立 DSH 脚本；真实整套停启与 QQ 往返需单独验收。

### 开发与验证

先 `node scripts/fusion/link-dependencies.mjs` 准备开发依赖。下表是按领域选择的离线入口，不是全项目回归。测试使用满足 `config/openclaw-release.json` 约束的系统 Node（`/usr/bin/node`），与服务解释器一致。确认消费方的测试前，先依次构建确认核心、确认入口和共享领域库。

| 领域 | 命令 |
| --- | --- |
| 确认核心 | `npm --prefix chatbot/packages/confirmation-core run build`；`npm --prefix chatbot/packages/confirmation-core test` |
| 确认入口 | `npm --prefix chatbot/plugins/personal-confirmation run build` |
| 四领域共享实现 | `npm --prefix chatbot/packages/personal-domains test` |
| QQ、记忆、后台任务、研究 | `node --test chatbot/plugins/kurumi-qq/test/*.test.js chatbot/plugins/kurumi-memory/test/*.test.js chatbot/plugins/kurumi-tasks/test/*.test.js chatbot/plugins/kurumi-research/test/*.test.js` |
| 提醒列表 | `node --test chatbot/tests/reminder-list/*.test.mjs` |
| 后端边界 | `node --test chatbot/tests/backend-boundaries/*.test.mjs` |
| 适配器 | `node --test chatbot/tests/domain-adapters/*.test.mjs` |
| 权限 | `node --test chatbot/tests/access-control/*.test.mjs` |
| 编码委托 | `node --test chatbot/tests/coding/*.test.mjs` |
| E7 | `npm --prefix chatbot/plugins/kurumi-e7 run build`；`node --test chatbot/tests/e7/*.test.mjs` |
| 人格与记忆 | `node --test chatbot/tests/persona/*.test.mjs chatbot/tests/memory/*.test.mjs` |
| KnowledgeMap 桥接 | `node --test chatbot/tests/knowledgemap/*.test.mjs` |
| 邮件与论文 Node 层 | `node --test chatbot/plugins/kurumi-mail/test/*.test.js chatbot/tests/papers/*.test.mjs` |
| 论文 Python 层 | `python3 chatbot/tests/papers/responses_test.py`；`/home/afrangry/.openclaw-fusion/venvs/paper-translation/bin/python chatbot/tests/papers/engine_test.py` |
| 恢复工具 | `node --test scripts/fusion/test/recovery.test.mjs` |
| 统一启停 | `node --test scripts/fusion/test/stack.test.mjs`；`kurumi-stack status` / `doctor` |
| 运行健康判定 | `node --test scripts/fusion/test/health-cron.test.mjs` |

哪些脚本可以直接运行，见 [AGENTS.md](../AGENTS.md#需要单独授权的操作)。`scripts/fusion/test-*.mjs` 会真实发 QQ、创建任务或重启服务，不能当离线测试批量运行。

构建注意：`build-personal-plugins.mjs` 会先删后建 `personal-weather/dist`，服务运行时不要执行。不要删除旧的 `personal-weather/dist/reminder-cli.js`：恢复的旧 Cron 可能仍用它作执行地址，新提醒由 `personal-reminders` 处理。

## 进行中：统一服务剥离 DSH

- 需求与范围：保留 Fusion、管理台、QQ/SnowLuma、KnowledgeMap 及必要数据库；解除 DSH 管理与开机自启，保留 DSH 安装和数据，旧脚本只控制 DSH。
- 方案与授权：主人已批准直接修改；只部署管理台和独立 DSH 脚本，不重启其余服务，不调用业务付费模型、不登记身份、不真实外发、不远端写入。
- 验收标准：离线测试确认启停/安装/转发边界及管理台 API 不含 DSH；本机核对 DSH inactive/disabled、两脚本部署一致、3080/49374 无监听、其余服务状态及四项自检。
- 里程碑：源码与离线测试 → 管理台和旧脚本部署、自启关闭 → 本机只读核验和自审。
- 决策记录：兼容安装参数 `--no-sudo`；保留独立 DSH 的既有 443 转发，栈只核对 KnowledgeMap 8443。需回退时恢复本任务提交及独立脚本，并显式恢复 DSH 自启。
- 验收结果：30 项离线测试通过；管理台 API、实际 `start`、停止/安装预览和四项自检通过，`status` 健康、`doctor` 15 项通过且无告警；DSH inactive/disabled、3080 无监听，两份独立脚本已部署。证据在 `test-output/stack-without-dsh/`。
- 待确认：主人复核后收口；49374 无监听这一条未通过，端口由新启动的终端独立 OpenCode 占用，未操作该进程。并行模型配置提交更新了非本任务文件，Fusion 启动时间发生变化；本任务的实际 `start` 全部只检查，QQ/SnowLuma/KnowledgeMap 的 PID 与启动时间保持。
- 阻塞：无。

