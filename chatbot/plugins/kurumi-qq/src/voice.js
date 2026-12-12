// Owner-only QQ voice synthesis and record delivery tool. Contract: docs/40.
import path from 'node:path';
import {account, ownerAuthorized, sendVoice} from '../../../packages/qq-delivery/index.js';
import {
  createDefaultVoiceRegistry,
  createVoiceService,
  DEFAULT_VOICE_ID,
  MAX_TEXT_CHARS,
} from '../../../packages/voice-tts/index.js';

export function createVoiceToolHandler({
  registry = createDefaultVoiceRegistry(),
  deliverVoice = sendVoice,
  log,
} = {}) {
  const services = new Map();

  function serviceFor(a) {
    const cacheRoot = path.join(a.stateDir, 'voice-cache');
    const defaultVoice = a.voice?.defaultVoice ?? DEFAULT_VOICE_ID;
    const fallbackVoices = Array.isArray(a.voice?.fallbacks) ? a.voice.fallbacks : [];
    const maxTextChars = a.voice?.maxTextChars ?? MAX_TEXT_CHARS;
    const cacheKey = `${cacheRoot}|${defaultVoice}|${fallbackVoices.join(',')}|${maxTextChars}`;
    let service = services.get(cacheKey);
    if (!service) {
      service = createVoiceService({cacheRoot, registry, defaultVoice, fallbackVoices, maxTextChars, log});
      services.set(cacheKey, service);
    }
    return {service, cacheRoot};
  }

  return async function executeVoiceTool(ctx, cfg, callId, args, signal) {
    if (!ownerAuthorized(ctx, cfg, 'voice.speak')) {
      throw Object.assign(Error('Voice requires owner private context'), {code: 'capability_not_allowed'});
    }
    ctx.assertInvocationCurrent();
    signal?.throwIfAborted();
    const a = account(cfg);
    const {service, cacheRoot} = serviceFor(a);

    if (args.action === 'list') {
      return {ok: true, ...service.list()};
    }
    if (args.action === 'speak') {
      const synth = await service.synthesize({
        text: args.text,
        voice: args.voice,
        rate: args.rate,
        signal,
      });
      if (!synth.ok) {
        return {ok: false, code: synth.code, userMessage: synth.message};
      }
      ctx.assertInvocationCurrent();
      signal?.throwIfAborted();
      const receipt = await deliverVoice({
        cfg,
        to: 'user:' + a.ownerId,
        filePath: synth.file,
        contentType: synth.contentType,
        key: `tts:${ctx.sessionId}:${callId}`,
        signal,
        dailyLimit: a.voice?.dailyLimit ?? 20,
        assertDirectAdapterHandoff: ctx.assertInvocationCurrent,
        allowedRoots: [cacheRoot],
      });
      return {
        ok: true,
        voice: synth.voice,
        cached: synth.cached,
        ...(Number.isFinite(synth.durationMs) ? {durationMs: synth.durationMs} : {}),
        ...(synth.fallbackFrom ? {fallbackFrom: synth.fallbackFrom} : {}),
        ...receipt,
      };
    }
    throw Error('Invalid voice action');
  };
}

export function registerVoiceTool(api, options = {}) {
  const executeVoiceTool = createVoiceToolHandler({...options, log: options.log ?? api.logger});
  api.registerTool({
    contextVersion: 2,
    create: ctx => ({
      name: 'kurumi_voice',
      label: 'QQ personal voice',
      description: '仅主人私聊可用。list 查看可用音色，speak 将简短自然中文合成为 QQ 语音条直接发送（单条上限 300 字）。发送成功即已送出语音条，最终回复不要再用文字逐字重复同一句话；主人要求发语音时调用，日常闲聊、问候或提醒祝福等短句场景可自然轻量使用，严肃任务、长回复或含代码/链接/数据表时只发文字。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {type: 'string', enum: ['list', 'speak']},
          text: {type: 'string', maxLength: 300},
          voice: {type: 'string', maxLength: 100},
          rate: {type: 'string', maxLength: 10},
        },
      },
      async execute(callId, args, signal) {
        const cfg = ctx.getRuntimeConfig?.() ?? api.config;
        const result = await executeVoiceTool(ctx, cfg, callId, args, signal);
        return {content: [{type: 'text', text: JSON.stringify(result)}]};
      },
    }),
  }, {name: 'kurumi_voice', optional: true});
}
