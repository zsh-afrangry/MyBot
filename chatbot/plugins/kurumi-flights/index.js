import {join} from 'node:path';
import {createRuntimeConfigReader} from 'openclaw/plugin-sdk/runtime-config-snapshot';
import {toolPluginMetadataSymbol} from 'openclaw/plugin-sdk/tool-plugin';
import {registerConfirmationBackend, scopeFromToolContext} from '../../packages/confirmation-core/dist/index.js';
import {AccessError, assertToolAccess} from '../../packages/access-control/index.js';
import {createRuntimeTraceSink} from '../../packages/observability/index.js';
import {createToolTrace} from '../../packages/observability/tool-trace.js';
import {createFlyClaw} from './flyclaw.js';
import {FlightError, TOOL} from './policy.js';
import {createFlightQuery} from './query.js';
import manifest from './openclaw.plugin.json' with {type: 'json'};
import {FlightStore} from './store.js';
import {createFlightTracking} from './tracking.js';
import {createVariflightConsumer} from './variflight-consumer.js';

const short = {type: 'string', minLength: 1, maxLength: 80};
const tool = {
  name: TOOL,
  label: '查中国大陆航班',
  description: '主人私聊的境内直达航段查询。query 使用日期 YYYY-MM-DD（北京时间）及航班号，或出发地和目的地。可按 fromTime/toTime（HH:mm）筛计划起飞时间。返回机场、计划时刻、来源和候选 ID。有多个候选时先请用户选定，运营航班号未知时照实说明。查询上限和不可用的机场组合须注明。reminder 用已选 candidateId 和 kind=leave（出门）或 checkin（值机），按用户给的 localTime（YYYY-MM-DDTHH:mm 北京时间）或 minutesBefore（二选一）准备一次性提醒。把返回的 reminder 原样传给 personal_reminder_propose，展示冻结预览，等下一轮本人确认，各走一次 personal_reminder_commit。两项均明确同意时用一次 personal_confirmation 批量授权，再分别提交。缺时间或有多条候选就先询问。接机跟踪用 track_propose（已选 candidateId）、展示冻结预览、等下一轮通过 personal_confirmation(domain=flights) 后调用 track_commit（proposalId）。track_list 列历史，track_status 和 track_cancel 用 subscriptionId。生产动态来源未验证可用时会返回 dynamic_source_unqualified。',
  parameters: {type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: {type: 'string', enum: ['query', 'reminder', 'track_propose', 'track_commit', 'track_list', 'track_status', 'track_cancel']},
    date: {type: 'string', pattern: '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$'},
    flightNumber: short, origin: short, destination: short, fromTime: short, toTime: short,
    candidateId: {type: 'string', pattern: '^[a-f0-9]{32}$'},
    kind: {type: 'string', enum: ['leave', 'checkin']},
    proposalId: {type: 'string', pattern: '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$'},
    subscriptionId: {type: 'string', pattern: '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$'},
    localTime: short, minutesBefore: {type: 'integer', minimum: 0, maximum: 1440},
  }},
};
const json = result => ({content: [{type: 'text', text: JSON.stringify(result)}], details: result});

export function createFlightsPlugin({sourceFactory = cfg => cfg?.flyClawRoot ? createFlyClaw(cfg.flyClawRoot) : undefined, dynamicSource, trackingOptions} = {}) {
  const plugin = {id: 'kurumi-flights', name: 'Kurumi mainland flight information', register(api) {
    const full = api.registrationMode === undefined || api.registrationMode === 'full';
    const trace = createToolTrace([TOOL]);
    trace.attach(api);
    const config = createRuntimeConfigReader(api.config);
    const stateRoot = full ? api.runtime.state.resolveStateDir() : undefined;
    const sink = full ? createRuntimeTraceSink('flight-events.jsonl', {stateRoot}) : undefined;
    const emit = event => {
      try { sink?.emit(event); } catch { api.logger?.warn?.('Flight trace unavailable'); }
    };
    let query, store, tracking, unregister;
    if (full) api.registerService({
      id: 'kurumi-flights',
      start() {
        let source;
        const consumerConfig = api.pluginConfig?.variflightConsumer;
        try { source = sourceFactory(api.pluginConfig); }
        catch { api.logger.warn('Flight query source unavailable'); }
        if (!consumerConfig && !dynamicSource) {
          query = createFlightQuery(source);
          return;
        }
        try {
          store = new FlightStore(join(stateRoot, 'state', 'flights'));
          let observer = dynamicSource;
          let options = trackingOptions;
          if (consumerConfig && !dynamicSource) {
            const {dailyCallLimit, trackingIntervalMinutes} = consumerConfig;
            let consumer;
            if (source?.catalog && Number.isInteger(dailyCallLimit) && dailyCallLimit > 0) {
              try {
                consumer = createVariflightConsumer(source.catalog, {key: process.env.VARIFLIGHT_CONSUMER_MCP_KEY});
              } catch { api.logger.warn('Variflight consumer source unavailable'); }
            }
            source = consumer && {catalog: consumer.catalog, async lookup(args, signal) {
              signal?.throwIfAborted();
              if (!store.reserveQuery(dailyCallLimit)) throw new FlightError('consumer_budget_exhausted');
              return consumer.lookup(args, signal);
            }};
            if (consumer && Number.isInteger(trackingIntervalMinutes) && trackingIntervalMinutes > 0) {
              observer = consumer;
              options = {dailyBudget: dailyCallLimit, interval: trackingIntervalMinutes * 60000};
            }
          }
          query = createFlightQuery(source);
          if (!observer) return;
          const natural = store.natural();
          unregister = registerConfirmationBackend({id: 'kurumi-flights', open: () => ({
            natural, listInboundConfirmationCandidates: () => [],
            recordInboundConfirmation: () => false, close() {},
          })});
          tracking = createFlightTracking({store, source: observer, config, emit, ...options});
          tracking.start();
        } catch (error) {
          unregister?.();
          store?.close();
          store = undefined;
          throw error;
        }
      },
      async stop() {
        query = undefined;
        unregister?.();
        await tracking?.stop();
        tracking = undefined;
        store?.close();
        store = undefined;
      },
    });
    api.registerTool({contextVersion: 2, create: ctx => ({...tool, async execute(callId, args, signal) {
      const cfg = () => ctx.getRuntimeConfig?.() ?? config();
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
        if (args.action !== 'query') {
          if (!tracking) throw new FlightError('dynamic_source_unqualified');
          const scope = scopeFromToolContext(ctx);
          if (!scope) throw new FlightError('tracking_requires_owner_chat');
          switch (args.action) {
            case 'track_propose': return json(tracking.propose(query.find(args.candidateId, actor.id), actor.id, scope, correlation));
            case 'track_commit': return json(await tracking.commit(args.proposalId, actor.id, scope, correlation, signal, check));
            case 'track_list': return json(tracking.list(actor.id));
            case 'track_status': return json(tracking.status(args.subscriptionId, actor.id));
            case 'track_cancel': return json(tracking.cancel(args.subscriptionId, actor.id));
          }
        }
        const result = await query.lookup(args, actor.id, signal, check);
        emit({source: 'flights', kind: 'flights.lookup', correlation, data: {status: result.status, count: result.items.length}});
        return json(result);
      } catch (error) {
        signal?.throwIfAborted();
        const code = error instanceof AccessError ? 'access_denied' : error instanceof FlightError ? error.code : 'flight_unavailable';
        emit({source: 'flights', kind: 'flights.tool', correlation, data: {status: 'failed', code}});
        return json({ok: false, code});
      }
    }})}, {name: TOOL, optional: true});
  }};
  Object.defineProperty(plugin, toolPluginMetadataSymbol, {value: {...manifest, tools: [{...tool, optional: true, replaySafe: false}]}});
  return plugin;
}

export default createFlightsPlugin();
