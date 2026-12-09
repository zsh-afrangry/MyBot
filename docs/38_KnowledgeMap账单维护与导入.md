状态：已完成（2026-11-25，单文件真人 QQ 验收、多文件隔离验收）

# KnowledgeMap账单维护与导入

本文负责 QQ 助手侧的 KnowledgeMap 记账：单笔新增、查询、月汇总、修改、实际删除，以及 XLSX 批量导入。业务 API 桥接、运行边界、写入与查询契约、runId 关联、回退与配对备份归[文档23](23_KnowledgeMap共享业务.md)。

## 功能

### 账单维护

- 明确且唯一的单笔修改、删除直接执行；先查真实记录和 version，指代有歧义先澄清。删除沿用网站的实际删除规则，不是作废或回收站，保留请求回执和删除前快照供审计。
- 账单带共享 version，网站编辑/删除和助手维护都按 ID 与 version 提交；冲突时重新查询，不覆盖新事实。业务写入和幂等回执同事务。
- 每条消息一笔，不传槽位。后端处理结构化动作并校验字段，分类取自真实标签目录。账单提交反馈见[文档34](34_统一反馈模块.md#接口)。
- 不做：批量账单维护。批量写入只走下节的 XLSX 导入。

### XLSX 批量导入

- 从邮件附件、QQ 上传或本机受控目录批量导入 XLSX 账单到 KnowledgeMap。文件获取和读取见[邮件附件](20_邮件能力与横切扩展.md#接口)、[QQ 文件落地](32_QQ渠道与SnowLuma.md#主人私聊文件与图片落地工作区)及[结构化读取](37_编码委托扩展与受控电脑管理.md#office_read)。
- 主人确认前可核对原文件名、日期范围、金额、各文件新增与跳过、拟建分类及同日同额的手工账单提示。哈希和暂存路径留在内部。文件内容相同才提示对应文件序号。

## 接口

| 工具 | 权限点 | 说明 |
| --- | --- | --- |
| `knowledge_bills_get` | `bills.read` | 账单查询：`tags` 查真实分类，`list` 按日期/分类/备注分页，`get` 按 id 取单笔和 version，`monthly` 月汇总 |
| `knowledge_bill_add` | `bills.manage` | 新增一笔，必需 `amount`（十进制字符串）和 `expense_date`（YYYY-MM-DD） |
| `knowledge_bill_manage` | `bills.manage` | `action=update\|delete`，带 `id` 和 `expected_version` |
| `knowledge_bill_import` | `bills.read`（`preview\|status\|batches`）/ `bills.manage`（`commit`） | XLSX 导入，动作见下表 |

以上全部 owner-only，授权规则归[文档24](24_统一身份与权限管理.md)。四个工具由插件 `kurumi-knowledgemap` 提供，代码在 `chatbot/plugins/kurumi-knowledgemap/`（含确认提案库 `bill-imports.sqlite`），经[文档23](23_KnowledgeMap共享业务.md#接口)的业务桥接访问 KnowledgeMap。

| `knowledge_bill_import` 动作 | 用法 |
| --- | --- |
| `preview` | 单份传绝对路径 `path` 和可选 `sheet`。多份传按导入顺序排列的 `files:[{path,sheet?}]`，每组 2～8 份。单份或整组合计最多 5000 条有效记录，生成一份提案。 |
| `commit` | 取得 `bills_import` 域授权后传 `proposalId`，按预览顺序提交并逐份返回结果。[二次确认规则](6_二次确认.md) |
| `status` / `batches` | `status` 按原 `proposalId` 回查未知结果，`batches` 查询最近的导入批次。 |

[发件人白名单](24_统一身份与权限管理.md#主人代办白名单) · [链路日志](18_跨模块链路日志查询.md#接口)

## 原理

- 账单的唯一事实在 KnowledgeMap 业务端，Fusion 不建影子账本，分工见[文档23](23_KnowledgeMap共享业务.md#原理)。
- 导入预览按顺序计算文件间和账本已有的重复条目，冻结文件内容和导入计划。文件或计划变化时重新预览。KnowledgeMap 在同一事务内创建缺失的分类和小类、写入整组账单并保存回执。
- 导入行指纹由东八区秒级时间、收支类型、金额、分类、小类、备注及相同组合的出现序号生成，作为 `assistant_bill_origins` 的唯一来源键。

## 限制与已知问题

- 账单字段或分类选择错误时，后端拒绝执行，模型可以根据错误结果重新提出正确的操作。
- 生产按单份确认导入。多文件一次确认需加载 Fusion 和 KnowledgeMap 新版服务。
- 账单 XLSX 使用固定 6 列（`账单日期`、`分类筛选`、`记账分类`、`收支类型`、`备注`、`金额`）。

## 如何验证

按[文档36](36_通用场景验收.md#如何验证)准备隔离宿主和 KnowledgeMap 测试环境。离线用例不外发、不碰生产：

```bash
/usr/bin/node --test chatbot/tests/knowledgemap/bills.test.mjs chatbot/tests/knowledgemap/bill-import.test.mjs
/usr/bin/node chatbot/scripts/scenario-acceptance.mjs --target isolated --scenario bills-import
/usr/bin/node chatbot/scripts/scenario-acceptance.mjs --target isolated --scenario monthly-bill-e2e
```

单笔账单维护通过真实模型与隔离宿主验证，账单汇总连续查询通过本人 QQ 往返验证。单笔写入的真人 QQ 验收与长期稳定性待验证。OpenClaw 2026.11.1 上，单文件导入通过真人 QQ 验收，多文件导入和出站预览通过回环 OneBot 与隔离账本验收。

带副作用的验收脚本，运行前读头部注释：

| 脚本 | 副作用 |
| --- | --- |
| `chatbot/tests/knowledgemap/acceptance-bills-live.mjs` | `--live --out <新文件>`：真实模型/API/MySQL/网页/天气，不发 QQ，精确清理测试账单 |
| `chatbot/tests/knowledgemap/acceptance-host.mjs` | `--bills-round2` 跑账单用例；脚本整体副作用见[文档23](23_KnowledgeMap共享业务.md#如何验证) |

真实写入测试必须使用明确测试标记，记录精确 ID 并按 ID 清理，不对表做整体删除，不清空真实账单。
