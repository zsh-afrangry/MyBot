状态：已完成（2026-12-04，16 模块查询/计算与私有方案生产启用及隔离真模验收；二期暂缓）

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
