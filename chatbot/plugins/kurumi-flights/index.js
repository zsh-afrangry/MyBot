import {AccessError, assertToolAccess} from '../../packages/access-control/index.js';
import {createRuntimeTraceSink} from '../../packages/observability/index.js';
import {createToolTrace} from '../../packages/observability/tool-trace.js';
import {createFlyClaw} from './flyclaw.js';
import {FlightError, TOOL} from './policy.js';
import {createFlightQuery} from './query.js';

const short = {type: 'string', minLength: 1, maxLength: 80};
const tool = {
  name: TOOL,
  label: '查中国大陆航班',
  description: '主人私聊的境内直达航段查询。query 使用日期 YYYY-MM-DD（北京时间）及航班号，或出发地和目的地。可按 fromTime/toTime（HH:mm）筛计划起飞时间。返回机场、计划时刻、来源和候选 ID。有多个候选时先请用户选定，运营航班号未知时照实说明。查询上限和不可用的机场组合须注明。reminder 用已选 candidateId 和 kind=leave（出门）或 checkin（值机），按用户给的 localTime（YYYY-MM-DDTHH:mm 北京时间）或 minutesBefore（二选一）准备一次性提醒。把返回的 reminder 原样传给 personal_reminder_propose，展示冻结预览，等下一轮本人确认，各走一次 personal_reminder_commit。两项均明确同意时用一次 personal_confirmation 批量授权，再分别提交。缺时间或有多条候选就先询问。',
  parameters: {type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: {type: 'string', enum: ['query', 'reminder']},
    date: {type: 'string', pattern: '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$'},
    flightNumber: short, origin: short, destination: short, fromTime: short, toTime: short,
    candidateId: {type: 'string', pattern: '^[a-f0-9]{32}$'},
    kind: {type: 'string', enum: ['leave', 'checkin']},
    localTime: short, minutesBefore: {type: 'integer', minimum: 0, maximum: 1440},
  }},
};
const json = result => ({content: [{type: 'text', text: JSON.stringify(result)}], details: result});

export function createFlightsPlugin({sourceFactory = cfg => cfg?.flyClawRoot ? createFlyClaw(cfg.flyClawRoot) : undefined} = {}) {
  return {id: 'kurumi-flights', name: 'Kurumi mainland flight information', register(api) {
    const full = api.registrationMode === undefined || api.registrationMode === 'full';
    const trace = createToolTrace([TOOL]);
    trace.attach(api);
    const emit = full ? createRuntimeTraceSink('flight-events.jsonl', {stateRoot: api.runtime.state.resolveStateDir()}).emit : () => {};
    let query;
    if (full) api.registerService({id: 'kurumi-flights', start() {
      query = createFlightQuery(sourceFactory(api.pluginConfig));
    }, stop() {query = undefined;}});
    api.registerTool({contextVersion: 2, create: ctx => ({...tool, async execute(callId, args, signal) {
      const cfg = () => ctx.getRuntimeConfig?.() ?? api.config;
      const correlation = {sessionId: ctx.sessionId,
        sessionKey: ctx.sessionKey, toolCallId: callId, runId: trace.resolve(ctx, callId, TOOL)};
      const check = () => {
        ctx.assertInvocationCurrent();
        signal?.throwIfAborted();
        return assertToolAccess(ctx, cfg(), TOOL, args);
      };
      try {
        const actor = check();
        if (!query) throw new FlightError('source_unconfigured');
        if (args.action === 'reminder') return json(query.reminder(args, actor.id));
        const result = await query.lookup(args, actor.id, signal, check);
        emit({source: 'flights', kind: 'flights.lookup', correlation, data: {status: result.status, count: result.items.length}});
        return json(result);
      } catch (error) {
        signal?.throwIfAborted();
        const code = error instanceof AccessError ? 'access_denied' : error instanceof FlightError ? error.code : 'flight_unavailable';
        emit({source: 'flights', kind: 'flights.lookup', correlation, data: {status: 'failed', code}});
        return json({ok: false, code});
      }
    }})}, {name: TOOL, optional: true});
  }};
}

export default createFlightsPlugin();
