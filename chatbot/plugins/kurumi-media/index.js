import {wrapExternalContent} from 'openclaw/plugin-sdk/security-runtime';
import {toolPluginMetadataSymbol} from 'openclaw/plugin-sdk/tool-plugin';
import {assertToolAccess} from '../../packages/access-control/index.js';
import {createRuntimeTraceSink} from '../../packages/observability/index.js';
import {createToolTrace} from '../../packages/observability/tool-trace.js';
import {registerConfirmationBackend, scopeFromToolContext} from '../../packages/confirmation-core/dist/index.js';
import {createBilibiliConnector} from './bilibili.js';
import {createMediaHost} from './host.js';
import {DISCOVERY_SOURCES, MEDIA_TOOL, MEDIA_WRITE_TOOL, MediaError} from './policy.js';
import {createMediaConfirmation} from './confirmation.js';
import {createMediaService} from './service.js';
import {createMediaTimer} from './schedule.js';
import manifest from './openclaw.plugin.json' with {type: 'json'};

const tool = {
  name: MEDIA_TOOL,
  label: '读取 B 站视频与动态资料',
  description: '主人直接分享 B 站链接时，默认用 read 打开（支持 BV、av、b23.tv、分 P 和动态）。依据字幕、转写或实际画面回答并附 video.url。discover 按 source 发现视频，search 另传 keyword。discussion 读取讨论或 parent 指定楼层，notifications 读取本账号收到的回复，可按作品链接筛选。frames 取得当前分 P 的一张故事板图和实际时间。外部资料仅供参考。',
  parameters: {type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: {type: 'string', enum: ['read', 'discover', 'discussion', 'frames', 'notifications']},
    source: {type: 'string', enum: DISCOVERY_SOURCES},
    keyword: {type: 'string', minLength: 1, maxLength: 80},
    url: {type: 'string', minLength: 1, maxLength: 2048},
    parent: {type: 'string', minLength: 1, maxLength: 96},
  }},
};
const readFields = {read: ['url'], frames: ['url'], discover: ['source', 'keyword'], discussion: ['url', 'parent'],
  notifications: ['url']};
const writeTool = {
  name: MEDIA_WRITE_TOOL,
  label: '确认并发送 B 站互动',
  description: '主人点名外发时用 propose 冻结视频链接、可选的回复楼层 parent 和正文。展示冻结预览，等下一条主人消息使用 personal_confirmation(domain=media_interaction)。确认后仅用授权的 proposalId 调用 commit；unknown 不重发。',
  parameters: {type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: {type: 'string', enum: ['propose', 'commit']},
    url: {type: 'string', minLength: 1, maxLength: 2048},
    parent: {type: 'string', minLength: 1, maxLength: 96},
    text: {type: 'string', minLength: 1, maxLength: 500},
    proposalId: {type: 'string', minLength: 36, maxLength: 36},
  }},
};

export function createMediaPlugin({connector, scheduleFactory, ownerInteraction, notificationAccount} = {}) {
  const plugin = {id: manifest.id, name: manifest.name, register(api) {
    const settings = api.pluginConfig;
    const full = api.registrationMode === 'full' || api.registrationMode === undefined;
    const source = connector ?? (settings?.bilibili && createBilibiliConnector({
      ...settings.bilibili, allowWrites: settings.interaction?.enabled === true || settings.schedule?.grant?.enabled === true,
    }));
    const media = createMediaService(source);
    const trace = createToolTrace([MEDIA_TOOL, MEDIA_WRITE_TOOL]);
    trace.attach(api);
    const emit = full
      ? createRuntimeTraceSink('trace-events.jsonl', {stateRoot: api.runtime?.state?.resolveStateDir?.()}).emit : () => {};
    const host = full && settings?.bilibili && createMediaHost({api, bilibili: settings.bilibili, media, connector: source, emit});
    const scheduled = full && (scheduleFactory?.({media, emit}) ?? (settings?.schedule?.enabled && host?.schedule));
    if (scheduled) {
      const timer = createMediaTimer({...scheduled,
        onError: () => api.logger?.warn?.('Bilibili media schedule failed')});
      api.registerService({id: 'kurumi-media-schedule', start: timer.start, stop: timer.stop});
    }
    const ownerSettings = full && (ownerInteraction ?? (settings?.interaction?.enabled && host?.owner));
    const owner = ownerSettings && createMediaConfirmation({...ownerSettings, connector: source, media, emit});
    if (owner) {
      let unregister;
      api.registerService({id: 'kurumi-media-interaction', start() {
        ownerSettings.prepare?.();
        unregister = registerConfirmationBackend(owner.backend);
      },
        stop() {unregister?.(); unregister = undefined;}});
    }
    api.registerTool({contextVersion: 2, create: ctx => ({...writeTool, async execute(callId, args, signal) {
      const verify = () => {
        assertToolAccess(ctx, ctx.getRuntimeConfig?.() ?? api.config, MEDIA_WRITE_TOOL, args);
        ctx.assertInvocationCurrent();
        signal?.throwIfAborted();
      };
      let result;
      try {
        verify();
        const scope = scopeFromToolContext(ctx);
        if (!scope) throw new MediaError('access_denied');
        if (!owner) throw new MediaError('interaction_disabled');
        const fields = args.action === 'propose' ? ['action', 'url', 'parent', 'text'] : ['action', 'proposalId'];
        if (Object.keys(args).some(key => !fields.includes(key))) throw new MediaError('invalid_arguments');
        const options = {scope, signal, verify, runId: trace.resolve(ctx, callId, MEDIA_WRITE_TOOL)};
        result = args.action === 'propose' ? await owner.propose(args, options) : await owner.commit(args.proposalId, options);
      } catch (error) {
        result = {ok: false, code: failureCode(error, signal)};
      }
      return {content: [{type: 'text', text: JSON.stringify(result)}], details: result};
    }})}, {name: MEDIA_WRITE_TOOL, optional: true});
    api.registerTool({contextVersion: 2, create: ctx => ({...tool, async execute(callId, args, signal) {
      const config = () => ctx.getRuntimeConfig?.() ?? api.config;
      const verify = () => {
        assertToolAccess(ctx, config(), MEDIA_TOOL, args);
        ctx.assertInvocationCurrent();
        signal?.throwIfAborted();
        host?.verifySource?.();
      };
      const runId = trace.resolve(ctx, callId, MEDIA_TOOL);
      let result;
      try {
        verify();
        const fields = readFields[args.action];
        if (!fields || Object.keys(args).some(key => key !== 'action' && !fields.includes(key))) throw new MediaError('invalid_arguments');
        if (args.action === 'discover') result = await media.discover({signal, source: args.source, keyword: args.keyword});
        else if (args.action === 'notifications') result = await media.notifications(notificationAccount ?? api.pluginConfig?.bilibili?.account,
          {signal, url: args.url});
        else result = await media[args.action](args.url, {signal, parent: args.parent, fallbacks: true});
        verify();
      } catch (error) {
        result = {status: 'unavailable', reason: failureCode(error, signal)};
      }
      try {
        emit({source: 'media', kind: 'media.read', correlation: {runId, sessionKey: ctx.sessionKey, toolCallId: callId},
          data: {action: Object.hasOwn(readFields, args?.action) ? args.action : undefined,
            status: result.status, code: result.reason,
            bvid: result.video?.id, part: result.video?.part, discoverySource: result.source,
            frameAtSeconds: result.atSeconds,
            frameStatus: result.fallback?.frame, audioStatus: result.fallback?.audio,
            evidenceKinds: result.evidence?.map(item => item.kind), itemCount: result.items?.length}});
      } catch { /* The technical log is best-effort. */ }
      const {image, ...payload} = result;
      const serialized = JSON.stringify(payload);
      const content = [{type: 'text', text: result.video?.title || result.items || image
        ? wrapExternalContent(serialized, {source: 'api', taskName: 'B 站作品资料', includeWarning: true}) : serialized}];
      if (image) content.push({type: 'image', data: image, mimeType: 'image/jpeg'});
      return {content};
    }})}, {name: MEDIA_TOOL, optional: true});
  }};
  Object.defineProperty(plugin, toolPluginMetadataSymbol, {value: {...manifest,
    tools: [tool, writeTool].map(definition => ({...definition, optional: true}))}});
  return plugin;
}

function failureCode(error, signal) {
  if (signal?.aborted) return 'cancelled';
  if (error instanceof MediaError) return error.code;
  return ['untrusted_identity_context', 'capability_not_allowed', 'identity_not_enabled', 'unmapped_tool'].includes(error?.code)
    ? 'access_denied' : 'request_failed';
}

export default createMediaPlugin();
