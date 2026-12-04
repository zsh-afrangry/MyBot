# 星原 Wiki 领域插件

公开资料来自 <https://promilia.wiki/>。`kurumi_promilia` 由可信宿主取得当前请求者，仅向已获 `promilia.*` 权限的主人开放。档案导入只接受部署者配置的收件目录中的 JSON 文件。生产启用与验收状态见[文档39](../../../docs/39_星原Wiki领域系统与AI技能.md)。

## 给 AI 的使用手册

1. `discover` 看模块和计算目录；`discover topic=usage|query|plans|account` 按需学规则，`discover operation=<名称>` 看该计算输入结构、单位、默认值与限制。
2. `search query=<关键词>` 查跨模块索引，已知模块可加 `module` 查目录，解析真实 ID，歧义读候选再澄清。`schema target={module,id}` 查看结构，`read` 用同一 target 与 JSON Pointer 的 `path/fields` 只取必要数据。
3. 形成目标、约束、假设和少量有理由的候选；先排除不合法状态，再试算、比较并据收益调整。不穷举全配装，不把启发式候选称为全局最优。
4. `calculate` 的 `input` 与 `batch` 二选一。普通 batch 最多20个同类候选；battle最多5、progression最多10。模型与来源哈希、规范化输入及完整输出保存在私有结果中。回答或保存前逐项核对规范化输入是否符合原请求，不符先纠正重算；布尔true是该字段所命名功能开启，false是关闭，字段含否定语义时也不倒置。
5. 结果太大时返回 `needs_projection` 和 `resultId`；用 `schema resultId=...` 查结构、`result resultId=... path=... fields=[...]` 续读，不能把未返回字段当0。数组续页保持原参数及 `nextCursor`；资料变化重新第一页。
6. 答案区分来源事实、计算、推断与未知，保留日期、模型版本、数据来源和关键假设；数值按两位小数四舍五入，时间可换算秒/分/时但换算后也保留两位，不截成整秒。不把试算库存、增益开启或推荐配装当成已观测账号状态。

### 计算目录

| operation | 用途 |
| --- | --- |
| `hero_stats` / `equipment_stats` | 角色黑绿字、配装／词条／套装；单件装备等级、品质与职业匹配 |
| `pet_stats` | 奇波战斗／竞技场面板、潜能、源脉、因子及牵绊继承 |
| `enemy_stats` | 敌人等级、已联接副本预设及多人修正 |
| `skills` | 有效技能等级、完整施放／原生单段／普攻分段预设与印记行为 |
| `battle` | 主输出与辅助、增益目录、行动／印记／时效序列和收益比较 |
| `break` / `counter` | 普通破韧与专属反制扣槽预览 |
| `capture` / `connection_force` | 星结概率、卡片对比、次数分布及连结力 |
| `training` | 多个体固定同档陪练的精确概率与材料期望 |
| `production` | 家园工种、解锁／条件、孵化时间与效率 |
| `progression` | 多目标养成成本、假设库存、来源展开与时间预算 |
| `ranch` / `collection` | 联合材料需求的牧场排程／家园采集 |
| `reset` | 指定带时区时刻的国服日／周／月重置日历 |

参数和动态可选项不在这里重复维护：操作契约看 `discover operation`，对象／科技／天赋／材料／预设等真实 ID 看契约列出的 source 资源 `schema/read`。

### 试算与复用

```json
{"action":"calculate","operation":"hero_stats","batch":[{"heroId":"101003","config":{"level":20}},{"heroId":"101003","config":{"level":40}}],"fields":["/items/0/output/rows","/items/1/output/rows","/modelVersion","/sources"]}
```

`ratio` 属性原始值通常100代表1%；操作契约另外说明的百分数（如技能倍率、血量比例）100代表100%。时间以秒为主，概率明确区分0–1与0–100%。不要跨口径比较。

输入的任意子值可用 `{"$result":"自己的结果ID","path":"/input/config"}` 复用旧值；batch结果的路径为 `/items/0/input/...`。只接受本身份结果，按 `sourceKey` 区分同一脚本的不同数据分区，拒绝模型版本或重叠来源哈希变化；缺分区标识的歧义旧引用须重算。历史结果仍可只读查询；没有重算的旧结果不能称为当前数据。

### 战斗试算

- 先 `skills` 按角色／基础技能等级／养成状态取预设；只有 `usable=true` 的预设可进入 battle。完整施放与原生单段是不同口径，不能累加成同一招。未知分段可显式给 `stageRatios`，保留人工假设。
- 先用 `battle` 只传 `members`，读取 `effects.series` 和 `effects.buffs`；`members[0]` 是主输出，其余是辅助。主输出基础技能默认1并加已开星赐等级；辅助省略 `skillLevels` 的技能取资料最高级且不叠加星赐，低练度须显式指定。输入补齐各成员实际基础技能级，输出 `memberSkillLevels` 区分基础、有效及省略项，先核对是否符合请求再比较。辅助普通装备不纳入模型，通过 `setId/setPieces/secondSetId` 选辅助套装。
- 再用 `actions:[{skillId,presetId,...}]` 添加真实预设；显式自定义动作用 `manual:{basis,type,ratio,hits,element,category,...}`。定弦跨分支、派生前置、入离场重复及未核原生叶不会伪造为有效伤害。
- `enabledSeries` 明确本轮假设开启的效果；省略会启用非 `defaultOff` 效果，是乐观条件试算，不保证所有条件可同时触发。`effectStacks` 的键来自 buff 的 `group`；时效按入场、消耗印记、超限后的原站规则结算。
- 伤害是同版 Wiki 的无盾／盾前参考，按 float32 顺序与逐命中 round-to-even；比较、保存及续接使用 `sequence.totals`，展示保留两位小数。`parts[].unrounded` 仅用于舍入诊断，不替代汇总或混比。未知敌人、无架势条与未联接模板保持不同口径。`target.enemyId` 只选择架势证据；防御／等级须另给，或先由 `enemy_stats` 获取。
- 牧场最优工量和可执行整数栏位排程不同；来源随机期望、周期刷新及未闭合需求不能称为保证集齐。公开行情未同步时不提供虚构价格。

### 私有方案续接

`plan_save` 的 `plan` 必填 `name/kind/payload/requestKey`。payload建议保存目标、假设、规范化input、sources、modelVersion与resultId，而不是整包Wiki。

- 新建省略id；修改先 `plan_get` 取得真实id/version，完整替换payload，携带 `id/expectedVersion`。
- 同一意图重试使用相同requestKey及相同参数；新意图新key。冲突重读，不猜版本。
- 新会话先 `plan_list`，再get；ID逐字使用返回值，未找到先重新列表核对，不反复重试错ID或重建仍在列表的方案。`plan_compare` 必填fields，按JSON Pointer对比2–8份不同方案。保存回执失败不声称已保存。
- 方案摘要是模型填写的领域状态；核对或续算时按结果引用读取原始input/output，不能只信名字或摘要中的数值。`plan_get`的`continuation.results`给出本身份已存结果的`readInput`和`inspectOutput`请求参数，可直接调用后再按字段读取输出；最多展示8个，不自动核对或替模型重算。
- 私有方案和普通试算结果存于 `plans.sqlite`，支持重启续接。账号档案和引用账号实况的试算结果存于 `accounts.sqlite`。通过 `discover topic=account` 查看档案操作与实况试算契约。

## 适配与维护手册

- 组合入口 `index.js` 负责宿主身份／权限／日志；`service.js` 负责来源、条件缓存、投影及私有存储；`calculator.js` 装配数据和纯计算模块。共享包不反向导入此插件。
- `policy.js` 固定HTTPS GET来源、公开资源、schema和已审原始脚本SHA256。生产只提取静态JSON，绝不执行下载脚本。站点换脚本／schema拒绝并需开发核对，不以旧缓存掩盖结构变化。
- `calculation-contracts.js` 的结构同时驱动按需说明和输入校验；未知键、隐式类型转换、无效范围和过量批次被拒绝。增加计算时同时登记契约、执行器和独立基准；内部操作不新增宿主权限action。
- 每次改变数值口径须更新 `MODEL_VERSION`，防止旧私有结果作为新模型输入。来源的 `sha256` 是解析／提取后的数据哈希，`rawSha256` 是HTTP响应解压后字节哈希（注入夹具可为null）；后者保留已审脚本原始版本，不用格式化脚本的哈希替代。
- 公式独立表达，不提交无许可证的站点源码整包。开发验收的 `oracle.mjs` 用已审哈希、AST提取和无网络VM调用原始函数；它和acorn都是开发用途，不进入运行期插件依赖。
- 公开缓存可重建。私有档案、方案和结果按仓库备份契约保留。部署配置支持 `cacheRoot/planRoot/timeoutMs/ttlMinutes/liveTtlMinutes/maxOutputBytes`，以及可选的 `importRoot` 与 `exportRoot`。导出目录默认是 `planRoot/exports`。

## 验证

```bash
npm --prefix chatbot/plugins/kurumi-promilia ci --ignore-scripts
npm --prefix chatbot/plugins/kurumi-promilia run build
node --test chatbot/tests/promilia/*.test.mjs chatbot/tests/access-control/*.test.mjs
node chatbot/tests/promilia/acceptance-numeric.mjs --data "$PWD/test-output/promilia/research" --out "$PWD/test-output/promilia/numeric-new.json" --live-wiki
```

最后一条会下载公开资料和已审脚本，写隔离SQLite和新证据，不调用付费模型／真实QQ或写生产。省略 `--live-wiki` 仅复跑已缓存资料，不证明实时性。输入／来源／输出哈希与误差判据写进报告；报告必须用新路径。正式宿主与真实模型的场景、授权和验收结论只维护在文档39及其链接的文档36。
