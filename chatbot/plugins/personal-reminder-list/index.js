import {createListApplication, stateRoot} from './application.js';
import {authorizedOwner as ownerAuthorized} from '../../packages/access-control/index.js';
import {createListIntake} from './intake.js';
import {createScheduler} from './scheduler.js';
import {registerDigestNotice} from './notification.js';
import {readFileSync} from 'node:fs';
import {registerRemoteList} from './remote.js';
import {toolPluginMetadataSymbol} from 'openclaw/plugin-sdk/tool-plugin';
const json = result => ({content: [{type: 'text', text: JSON.stringify(result)}]});
const optionalText = max => ({type: ['string', 'null'], maxLength: max});
export const getParameters = {type: 'object', additionalProperties: false, properties: {
  history: {type: 'boolean', description: '包含已完成、作废、过期历史；默认只列有效待办'},
  query: {type: 'string', maxLength: 200},
}};
export const manageParameters = {type: 'object', additionalProperties: false, required: ['action'], properties: {
  action: {type: 'string', enum: ['add', 'update', 'complete', 'void', 'reopen', 'schedule', 'pause', 'resume', 'format']},
  id: {type: 'string', pattern: '^(?:[a-f0-9]{12}|km:[1-9]\\d*)$'}, query: {type: 'string', minLength: 2, maxLength: 200},
  expectedVersion: {type: 'integer', minimum: 1, description: '维护已有项必需，取自 get 返回的 version'},
  title: {type: 'string', minLength: 1, maxLength: 120, description: '添加必需；取自本人原文'},
  content: {...optionalText(800), description: '可空；从本次原文连续摘录地点、作业格式、交付方式等资料，可保留原句，不自行改写或拼接不连续事实'},
  note: {...optionalText(400), description: '可空；连续摘录原文中的越快越好、选举后/活动结束后等条件，不编造具体日期'},
  ddl: {type: ['string', 'null'], description: '可空；无DDL/越快越好/活动结束后未给截止日期时必须null，条件保存在内容或备注。Asia/Shanghai YYYY-MM-DD（当日结束）或 YYYY-MM-DDTHH:mm；缺失日期先澄清'},
  times: {type: 'array', minItems: 1, maxItems: 24, items: {type: 'string'}, description: 'schedule 完整替换每日 HH:mm 集合；24:00等同00:00；次数等于时刻数'},
  format: {type: 'object', additionalProperties: false, minProperties: 1, description: 'format 局部更新持久播报格式；省略字段保持当前设置', properties: {
    numbering: {type: 'string', enum: ['none', 'dot', 'comma', 'alpha'], description: '无编号、1. 、1、或A. （Z后AA）'},
    fieldOrder: {type: 'array', minItems: 3, maxItems: 3, uniqueItems: true, items: {type: 'string', enum: ['ddl', 'content', 'note']}},
    showItemId: {type: 'boolean', description: '是否显示事项ID'},
    sortBy: {type: 'string', enum: ['api_default', 'ddl_asc'], description: '保留后端顺序或按DDL升序、无DDL置后'},
  }},
  tone: {type: 'string', enum: ['todo', 'meeting'], description: '网站共享模式的类型：待做todo、安排meeting；默认todo'},
}};
const toolDeclarations = [
  {name: 'personal_reminder_list_get', label: '查看提醒列表', parameters: getParameters,
    description: '查询本人持久提醒列表、历史及每日播报设置；包含后端当前时间。网站共享模式下逾期仍待做，只有完成/作废退出有效列表；无DDL保留为空。完成、作废、修改先查真实ID/version；序号根据此前实际展示确定。'},
  {name: 'personal_reminder_list_manage', label: '维护提醒列表', parameters: manageParameters,
    description: '本人明确提醒列表维护可直接保存，无需带码确认，一条消息一项。结合对话理解当前真实维护请求；查询能力、引用、假设、否定不执行维护。update/complete/void/reopen不要求当前原文重复列表名、完整标题或特定动词；删了/删掉等删除意图转void，保留历史。第几条依据此前向用户展示的列表确定真实id，再get核对该id与version；不能按最新列表顺序改选目标，没有明确的列表或多候选先澄清，不要求用户改用工具关键词。已开启的短时连续录入只授权add。标题/内容/备注取本次原文，越快越好和活动结束后等条件须保留；无DDL必须null。失败须澄清，不能转一次性提案或批量确认。schedule完整替换每日时刻；pause/resume暂停恢复播报；format局部更新编号、字段顺序、ID显示和排序并持久保存，不写人格记忆。现有一次性提醒仍走personal_reminder提案确认，不混用。'},
];
// Shared KnowledgeMap mode has no expired state and only km: IDs; the SQLite mode keeps the original schema.
const sharedParameters = {
  personal_reminder_list_get: {...getParameters, properties: {...getParameters.properties,
    history: {type: 'boolean', description: '包含已完成、作废历史；默认只列有效待办'}}},
  personal_reminder_list_manage: {...manageParameters, properties: {...manageParameters.properties,
    id: {type: 'string', pattern: '^km:[1-9]\\d*$'}}},
};
// Shared mode keys writes per message+target (remote.js), so one message may maintain several items.
const sharedManageLimit = '一条消息可维护最多8个不同事项，每项单独调用；同一消息内同一标题只新增一次、同一事项只改一次，按每项 feedback 报告结果，已成功项独立生效；结果未知只用相同参数重试。schedule/pause/resume/format一条消息一项。';
export const sharedToolDeclarations = toolDeclarations.map(d => ({...d, parameters: sharedParameters[d.name],
  ...(d.name === 'personal_reminder_list_manage' ? {description: d.description.replace('一条消息一项。', sharedManageLimit)} : {})}));
export function createReminderListPlugin({registry} = {}) {
  const plugin = {id: 'personal-reminder-list', name: 'Personal reminder list', register(api) {
    if (api.pluginConfig?.dataSource === 'knowledgemap') return registerRemoteList(api, sharedToolDeclarations);
    const application = createListApplication({registry, policyAdapter: api.pluginConfig?.policyAdapter, storeAdapter: api.pluginConfig?.storeAdapter});
    const ownerId = api.config.channels?.['kurumi-qq']?.ownerId;
    const options = {root: stateRoot(), ownerId, repo: api.pluginConfig?.backendRoot, defaultTimes: api.pluginConfig?.defaultTimes, port: api.config.gateway?.port ?? 18890, logger: api.logger,
      storeAdapter: application.storeId, openStore: application.openStore};
    const scheduler = createScheduler(options), intake = createListIntake(ownerId, Date.now, application.policy);
    if (api.registrationMode === 'full' || api.registrationMode === undefined) {
      api.on('reply_dispatch', event => {intake.receive(event);});
      api.on('before_tool_call', (event, ctx) => {
        if (intake.blocksTool(event, ctx)) return {block: true, blockReason: '当前请求是提醒列表；失败须说明原因或澄清，不能改建一次性提醒或自动化任务'};
      }, {matcher: ['personal_reminder_propose', 'personal_reminder_commit', 'personal_reminder_change_propose', 'personal_reminder_change_commit', 'personal_reminder_cancel_propose', 'personal_reminder_cancel_commit', 'automations']});
      api.on('before_reset', (event, ctx) => intake.end(event, ctx));
      api.on('session_end', (event, ctx) => intake.end(event, ctx));
      registerDigestNotice(api,options);
      api.registerService({id: 'personal-reminder-list-scheduler', apiVersion: 2,
        start: ctx => scheduler.start(ctx.scheduler), stop: () => scheduler.stop()});
    }
    for (const declaration of toolDeclarations) {
      const {name} = declaration;
      api.registerTool({contextVersion: 2, create: ctx => {
        const request = intake.current();
        return {...declaration,
          async execute(_callId, args, signal) {
            const cfg = ctx.getRuntimeConfig?.() ?? api.config;
            if (!ownerAuthorized(ctx, cfg, name==='personal_reminder_list_get'?'reminder-list.read':['schedule','pause','resume','format'].includes(args.action)?'reminder-list.schedule':'reminder-list.manage')) return json({ok: false, error: {code: 'forbidden_context', message: '只支持本人 QQ 私聊'}});
            ctx.assertInvocationCurrent(); signal?.throwIfAborted();
            let store;
            try {
              const permit = intake.bind(request, ctx, {structured: name === 'personal_reminder_list_manage'});
              store = application.openStore(options);
              if (name === 'personal_reminder_list_get') return json({...store.get(args), scheduleSync: scheduler.status()});
              if (intake.current() !== request) throw Error('本次请求已被后续消息替代');
              if (permit) intake.targeted(request);
              const result = application.manageList(store, args, permit, {runId: ctx.runId});
              store.close(); store = undefined;
              if (result.ok && args.action === 'add') intake.added(request, ctx, permit);
              if (result.ok && ['schedule', 'pause', 'resume'].includes(args.action)) result.scheduleSync = await scheduler.sync();
              return json(result);
            } catch (error) {
              api.logger?.warn?.('Reminder-list operation rejected or unavailable');
              return json({ok: false, error: {code: 'list_operation_rejected', message: String(error.message).slice(0, 240)}});
            } finally { store?.close(); }
          },
        };
      }}, {name, optional: true});
    }
  }};
  // Public authoring metadata shares the exact runtime declarations. We register
  // v2 factories directly because defineToolPlugin currently wraps v1 factories.
  Object.defineProperty(plugin, toolPluginMetadataSymbol, {value: {
    id: plugin.id, name: plugin.name, description: 'Owner reminder-list domain and deterministic native daily digest',
    activation: {onStartup: true},
    configSchema: JSON.parse(readFileSync(new URL('./openclaw.plugin.json', import.meta.url), 'utf8')).configSchema,
    tools: toolDeclarations.map(t => ({...t, optional: true})),
  }});
  return plugin;
}
export default createReminderListPlugin();
