// Read-only model, channel provider, voice TTS and sanitized runtime-env overview.
// Never returns plaintext secrets (API keys, tokens, passwords, auth codes or mail addresses).
// Contract: docs/33_Fusion后端Web界面.md
import fs from 'node:fs';
import path from 'node:path';
import {isRecord, jsonFile, loadModule, optional} from './common.mjs';

const PROXY_URL_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']);
const NO_PROXY_KEYS = new Set(['NO_PROXY', 'no_proxy']);
const SAFE_HOST_KEYS = new Set(['QWEATHER_API_HOST']);
const ENV_KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,120}$/u;
const SAFE_REF = /^[\w./:@-]{1,160}$/u;

const envRefFrom = value => {
  if (typeof value === 'string') {
    const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u.exec(value.trim());
    return match ? match[1] : null;
  }
  if (isRecord(value) && value.source === 'env' && typeof value.id === 'string' && ENV_KEY_NAME.test(value.id)) {
    return value.id;
  }
  return null;
};

const safeString = (value, max = 200) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\x00-\x1f\x7f]/u.test(trimmed)) return null;
  return trimmed;
};

const safeRef = value => (typeof value === 'string' && SAFE_REF.test(value.trim()) ? value.trim() : null);

function sanitizeUrl(raw) {
  if (typeof raw !== 'string') return {display: null, hasAuth: false};
  const trimmed = raw.trim();
  if (!trimmed) return {display: null, hasAuth: false};
  try {
    const u = new URL(trimmed);
    if (!['http:', 'https:', 'socks5:', 'socks5h:', 'socks4:'].includes(u.protocol)) {
      return {display: '(非标准代理协议)', hasAuth: false};
    }
    const hasAuth = Boolean(u.username || u.password);
    const hostPart = u.port ? `${u.hostname}:${u.port}` : u.hostname;
    const pathPart = u.pathname && u.pathname !== '/' ? u.pathname : '';
    return {display: `${u.protocol}//${hasAuth ? '***@' : ''}${hostPart}${pathPart}`, hasAuth};
  } catch {
    return {display: '(格式无法解析)', hasAuth: false};
  }
}

function sanitizeNoProxy(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[\x00-\x1f\x7f]/gu, '');
  if (!cleaned) return null;
  const parts = cleaned.split(',').map(part => part.trim()).filter(Boolean)
    .map(part => (part.includes('@') ? part.slice(part.lastIndexOf('@') + 1) : part));
  return parts.join(', ').slice(0, 500);
}

function sanitizeHost(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200 || /[\x00-\x1f\x7f\s@]/u.test(trimmed)) return null;
  if (/^https?:\/\//iu.test(trimmed)) return sanitizeUrl(trimmed).display;
  return /^[A-Za-z0-9.-]+(?::\d{1,5})?$/u.test(trimmed) ? trimmed : null;
}

function splitModelRef(ref) {
  if (typeof ref !== 'string') return {providerId: null, modelId: null};
  const idx = ref.indexOf('/');
  if (idx <= 0 || idx === ref.length - 1) return {providerId: null, modelId: safeRef(ref)};
  return {providerId: ref.slice(0, idx), modelId: ref.slice(idx + 1)};
}

function envKeyState(envObj, key) {
  if (!key) return 'unconfigured';
  if (!envObj) return 'unknown';
  if (!Object.hasOwn(envObj, key)) return 'missing';
  const raw = envObj[key];
  return typeof raw === 'string' && raw.trim().length > 0 ? 'set' : 'empty';
}

function aggregateEnvState(envObj, keys) {
  const unique = [...new Set(keys.filter(Boolean))];
  if (!unique.length) return 'unconfigured';
  if (!envObj) return 'unknown';
  const states = unique.map(k => envKeyState(envObj, k));
  if (states.every(s => s === 'set')) return 'set';
  if (states.some(s => s === 'set')) return 'partial';
  if (states.some(s => s === 'empty')) return 'empty';
  return 'missing';
}

function getMainModelBlock(config) {
  const main = config?.agents?.entries?.main?.model;
  const defaults = config?.agents?.defaults?.model;
  const block = main ?? defaults;
  if (typeof block === 'string') return {primary: safeRef(block), fallbacks: []};
  const primary = safeRef(block?.primary);
  const fallbacks = Array.isArray(block?.fallbacks) ? block.fallbacks.map(safeRef).filter(Boolean) : [];
  return {primary, fallbacks};
}

function resolveProviderBaseUrl(rawBaseUrl, envObj) {
  const envKey = envRefFrom(rawBaseUrl);
  if (envKey) {
    const raw = envObj && Object.hasOwn(envObj, envKey) ? envObj[envKey] : null;
    const sanitized = raw ? sanitizeUrl(raw).display : null;
    return {baseUrlEnv: envKey, display: sanitized ? `${sanitized} (\${${envKey}})` : `\${${envKey}}`};
  }
  return {baseUrlEnv: null, display: sanitizeUrl(rawBaseUrl).display};
}

function findModelMeta(config, modelRef, envObj) {
  const {providerId, modelId} = splitModelRef(modelRef);
  const provider = providerId ? config?.models?.providers?.[providerId] : null;
  const modelEntry = Array.isArray(provider?.models)
    ? provider.models.find(m => (typeof m === 'string' ? m === modelId : m?.id === modelId))
    : null;
  const modelObj = isRecord(modelEntry) ? modelEntry : null;
  const defaultParams = config?.agents?.defaults?.models?.[modelRef]?.params;
  const envKey = envRefFrom(provider?.apiKey);
  const resolvedUrl = resolveProviderBaseUrl(provider?.baseUrl, envObj);
  return {
    providerId,
    modelId,
    providerFound: Boolean(provider),
    providerName: safeString(modelObj?.name, 140),
    baseUrl: resolvedUrl.display,
    baseUrlEnv: resolvedUrl.baseUrlEnv,
    api: safeString(provider?.api, 60),
    thinking: safeString(defaultParams?.thinking, 30),
    reasoning: typeof modelObj?.reasoning === 'boolean' ? modelObj.reasoning : null,
    input: Array.isArray(modelObj?.input) ? modelObj.input.filter(x => typeof x === 'string').slice(0, 10) : [],
    contextWindow: Number.isFinite(modelObj?.contextWindow) ? modelObj.contextWindow : null,
    maxTokens: Number.isFinite(modelObj?.maxTokens) ? modelObj.maxTokens : null,
    supportedReasoningEfforts: Array.isArray(modelObj?.compat?.supportedReasoningEfforts)
      ? modelObj.compat.supportedReasoningEfforts.filter(x => typeof x === 'string').slice(0, 12)
      : null,
    envKey,
  };
}

function readSafeJson(root, relative, maxBytes = 512 * 1024) {
  return optional(() => {
    const parsed = jsonFile(root, relative, maxBytes);
    return isRecord(parsed) ? parsed : null;
  });
}

function checkPaperCredentials(runtimeRoot, configuredPath) {
  const target = typeof configuredPath === 'string' && configuredPath.trim()
    ? configuredPath.trim()
    : path.join(runtimeRoot, 'paper-credentials.json');
  // Only inspect files inside runtimeRoot to maintain root isolation.
  const resolved = optional(() => fs.realpathSync(target));
  if (!resolved || (resolved !== runtimeRoot && !resolved.startsWith(runtimeRoot + path.sep))) {
    return {exists: false, keys: null};
  }
  const relative = path.relative(runtimeRoot, resolved).split(path.sep).join('/');
  const parsed = readSafeJson(runtimeRoot, relative, 64 * 1024);
  if (!parsed) return {exists: fs.existsSync(resolved), keys: null};
  const states = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (!ENV_KEY_NAME.test(k)) continue;
    states[k] = typeof v === 'string' && v.trim().length > 0 ? 'set' : 'empty';
  }
  return {exists: true, keys: states};
}

async function readVoiceCatalog(sourceRoot) {
  try {
    const mod = await loadModule(sourceRoot, 'chatbot/packages/voice-tts/index.js');
    if (typeof mod?.createDefaultVoiceRegistry === 'function') {
      const list = mod.createDefaultVoiceRegistry().list();
      return {
        available: true,
        deepseekEndpoint: safeString(mod.DEEPSEEK_TTS_ENDPOINT, 200),
        providers: Array.isArray(list?.providers) ? list.providers : [],
      };
    }
  } catch {
    // Minimal fixtures or standalone installs without packages/voice-tts degrade cleanly.
  }
  return {available: false, deepseekEndpoint: null, providers: []};
}

function pluginEnabled(config, id) {
  if (!config) return null;
  const p = config.plugins;
  if (p?.enabled === false) return false;
  if (Array.isArray(p?.allow) && p.allow.length && !p.allow.includes(id)) return false;
  if (p?.deny?.includes(id)) return false;
  if (p?.entries?.[id]?.enabled === false) return false;
  return p?.entries?.[id]?.enabled === true;
}

function compareSection(drift, area, label, sourceVal, runtimeVal) {
  const s = sourceVal == null ? null : String(sourceVal);
  const r = runtimeVal == null ? null : String(runtimeVal);
  if (s !== r) drift.push({area, label, source: s, runtime: r});
}

export async function modelsOverview({sourceRoot, runtimeRoot}) {
  const source = readSafeJson(sourceRoot, 'config/runtime.config.json', 4 * 1024 * 1024);
  const routing = readSafeJson(sourceRoot, 'config/model-routing.json', 512 * 1024);
  const runtime = readSafeJson(runtimeRoot, 'openclaw.json', 4 * 1024 * 1024);
  const envObj = readSafeJson(runtimeRoot, 'runtime-env.json', 512 * 1024);
  const credentialsEnvExists = fs.existsSync(path.join(runtimeRoot, 'credentials.env'));
  const config = source ?? runtime;

  const sourceChain = source ? getMainModelBlock(source) : null;
  const runtimeChain = runtime ? getMainModelBlock(runtime) : null;
  const activeChain = sourceChain ?? runtimeChain ?? {primary: null, fallbacks: []};

  const drift = [];
  if (source && runtime) {
    compareSection(drift, 'chat', '主力模型', sourceChain.primary, runtimeChain.primary);
    const maxFb = Math.max(sourceChain.fallbacks.length, runtimeChain.fallbacks.length);
    for (let i = 0; i < maxFb; i++) {
      compareSection(drift, 'chat', `Fallback ${i + 1}`, sourceChain.fallbacks[i] ?? null, runtimeChain.fallbacks[i] ?? null);
    }
    compareSection(drift, 'subagents', 'Subagents 模型',
      safeRef(source.agents?.entries?.main?.subagents?.model ?? source.agents?.defaults?.subagents?.model),
      safeRef(runtime.agents?.entries?.main?.subagents?.model ?? runtime.agents?.defaults?.subagents?.model));
    compareSection(drift, 'proactive', '主动唤醒主模型',
      safeRef(source.plugins?.entries?.['kurumi-host-control']?.config?.proactive?.model),
      safeRef(runtime.plugins?.entries?.['kurumi-host-control']?.config?.proactive?.model));
    compareSection(drift, 'proactive', '主动唤醒 Fallback',
      (source.plugins?.entries?.['kurumi-host-control']?.config?.proactive?.fallbackModels ?? []).join(', ') || null,
      (runtime.plugins?.entries?.['kurumi-host-control']?.config?.proactive?.fallbackModels ?? []).join(', ') || null);
    compareSection(drift, 'memory', '记忆整理器模型',
      safeRef(source.plugins?.entries?.['kurumi-memory']?.config?.system?.organizerModel),
      safeRef(runtime.plugins?.entries?.['kurumi-memory']?.config?.system?.organizerModel));
    compareSection(drift, 'media', '媒体巡航视觉模型',
      safeRef(source.plugins?.entries?.['kurumi-media']?.config?.schedule?.visionModel),
      safeRef(runtime.plugins?.entries?.['kurumi-media']?.config?.schedule?.visionModel));
    compareSection(drift, 'voice', '默认语音音色',
      safeRef(source.channels?.['kurumi-qq']?.voice?.defaultVoice),
      safeRef(runtime.channels?.['kurumi-qq']?.voice?.defaultVoice));
    const allProviderIds = [...new Set([
      ...Object.keys(source.models?.providers ?? {}),
      ...Object.keys(runtime.models?.providers ?? {}),
    ])].sort();
    for (const id of allProviderIds) {
      const sp = source.models?.providers?.[id];
      const rp = runtime.models?.providers?.[id];
      const sig = p => (p ? `${p.baseUrl ?? ''}|${p.api ?? ''}|${envRefFrom(p.apiKey) ?? ''}` : null);
      compareSection(drift, 'provider', `渠道 ${id}`, sig(sp), sig(rp));
    }
  }

  // Track provider -> consumers and envKey -> consumers
  const providerUses = new Map();
  const envUses = new Map();
  const addProviderUse = (providerId, use) => {
    if (!providerId) return;
    const list = providerUses.get(providerId) ?? [];
    if (!list.some(item => item.id === use.id)) list.push(use);
    providerUses.set(providerId, list);
  };
  const addEnvUse = (key, use) => {
    if (!key || !ENV_KEY_NAME.test(key)) return;
    const list = envUses.get(key) ?? [];
    if (!list.some(item => item.id === use.id)) list.push(use);
    envUses.set(key, list);
  };

  // 1. Build 1 Primary + N Fallbacks chat chain
  const chatChain = [];
  const chainEntries = [
    ...(activeChain.primary ? [{slot: 'primary', rank: 0, label: '主力模型', ref: activeChain.primary}] : []),
    ...activeChain.fallbacks.map((ref, idx) => ({slot: 'fallback', rank: idx + 1, label: `Fallback ${idx + 1}`, ref})),
  ];
  for (const entry of chainEntries) {
    const meta = findModelMeta(config, entry.ref, envObj);
    const runtimeRef = entry.slot === 'primary'
      ? (runtimeChain?.primary ?? null)
      : (runtimeChain?.fallbacks?.[entry.rank - 1] ?? null);
    const aligned = source && runtime ? runtimeRef === entry.ref : null;
    const envState = envKeyState(envObj, meta.envKey);
    const useId = entry.slot === 'primary' ? 'chat-primary' : `chat-fallback-${entry.rank}`;
    addProviderUse(meta.providerId, {id: useId, label: `主对话 · ${entry.label}`, role: entry.slot, enabled: true});
    addEnvUse(meta.envKey, {id: useId, label: `主对话 · ${entry.label} (${entry.ref})`, enabled: true});
    chatChain.push({
      slot: entry.slot,
      rank: entry.rank,
      label: entry.label,
      modelRef: entry.ref,
      providerId: meta.providerId,
      modelId: meta.modelId,
      providerName: meta.providerName,
      baseUrl: meta.baseUrl,
      api: meta.api,
      thinking: meta.thinking,
      reasoning: meta.reasoning,
      input: meta.input,
      contextWindow: meta.contextWindow,
      maxTokens: meta.maxTokens,
      supportedReasoningEfforts: meta.supportedReasoningEfforts,
      envKey: meta.envKey,
      envState,
      runtimeRef,
      aligned,
    });
  }

  // 2. Build business module bindings
  const bindings = [];
  const pushModelBinding = ({id, category, label, enabled, enabledNote, modelRef, runtimeRef, detail, configPath}) => {
    const meta = modelRef ? findModelMeta(config, modelRef, envObj) : null;
    const envKeys = meta?.envKey ? [meta.envKey] : [];
    const aligned = source && runtime ? (runtimeRef ?? null) === (modelRef ?? null) : null;
    if (meta?.providerId) addProviderUse(meta.providerId, {id, label, role: category, enabled});
    for (const k of envKeys) addEnvUse(k, {id, label: modelRef ? `${label} (${modelRef})` : label, enabled});
    bindings.push({
      id, category, label, enabled, enabledNote: enabledNote ?? null,
      modelRef: modelRef ?? null,
      providerId: meta?.providerId ?? null,
      baseUrl: meta?.baseUrl ?? null,
      api: meta?.api ?? null,
      detail: detail ?? null,
      envKeys,
      envState: aggregateEnvState(envObj, envKeys),
      configPath,
      aligned,
    });
  };

  // Subagents
  const subCfg = config?.agents?.entries?.main?.subagents ?? config?.agents?.defaults?.subagents;
  const subModel = safeRef(subCfg?.model);
  const subRuntimeModel = safeRef(runtime?.agents?.entries?.main?.subagents?.model ?? runtime?.agents?.defaults?.subagents?.model);
  if (subModel) {
    const thinking = safeString(subCfg?.thinking, 30);
    pushModelBinding({
      id: 'subagents', category: 'agent', label: 'Subagents（子代理）',
      enabled: true, enabledNote: '已启用', modelRef: subModel, runtimeRef: subRuntimeModel,
      detail: thinking ? `thinking: ${thinking}` : null,
      configPath: 'agents.entries.main.subagents',
    });
  }

  // Proactive N3
  const proactiveCfg = config?.plugins?.entries?.['kurumi-host-control']?.config?.proactive;
  const proactiveRuntime = runtime?.plugins?.entries?.['kurumi-host-control']?.config?.proactive;
  const proactiveEnabled = proactiveCfg ? proactiveCfg.enabled === true : null;
  if (proactiveCfg?.model) {
    pushModelBinding({
      id: 'proactive-primary', category: 'background', label: '主动唤醒（N3 · 主模型）',
      enabled: proactiveEnabled, enabledNote: proactiveEnabled ? '已启用' : '未启用',
      modelRef: safeRef(proactiveCfg.model), runtimeRef: safeRef(proactiveRuntime?.model),
      detail: proactiveCfg.notifyEnabled ? '允许主动通知' : '仅静默唤醒',
      configPath: 'plugins.entries.kurumi-host-control.config.proactive.model',
    });
  }
  const proactiveFallbacks = Array.isArray(proactiveCfg?.fallbackModels) ? proactiveCfg.fallbackModels.map(safeRef).filter(Boolean) : [];
  proactiveFallbacks.forEach((ref, idx) => {
    const rtRef = Array.isArray(proactiveRuntime?.fallbackModels) ? safeRef(proactiveRuntime.fallbackModels[idx]) : null;
    pushModelBinding({
      id: `proactive-fallback-${idx + 1}`, category: 'background', label: `主动唤醒（N3 · Fallback ${idx + 1}）`,
      enabled: proactiveEnabled, enabledNote: proactiveEnabled ? '已启用' : '未启用',
      modelRef: ref, runtimeRef: rtRef, detail: null,
      configPath: 'plugins.entries.kurumi-host-control.config.proactive.fallbackModels',
    });
  });

  // Memory organizer
  const memSys = config?.plugins?.entries?.['kurumi-memory']?.config?.system;
  const memRtSys = runtime?.plugins?.entries?.['kurumi-memory']?.config?.system;
  if (memSys?.organizerModel) {
    const on = memSys.organizer === true;
    pushModelBinding({
      id: 'memory-organizer', category: 'background', label: '记忆整理器（Organizer）',
      enabled: on, enabledNote: on ? '已启用' : '未启用 (organizer=false)',
      modelRef: safeRef(memSys.organizerModel), runtimeRef: safeRef(memRtSys?.organizerModel),
      detail: `存储适配器: ${safeString(config?.plugins?.entries?.['kurumi-memory']?.config?.continuityStoreAdapter, 40) ?? '默认'}`,
      configPath: 'plugins.entries.kurumi-memory.config.system.organizerModel',
    });
  }

  // Media schedule vision model
  const mediaSchedule = config?.plugins?.entries?.['kurumi-media']?.config?.schedule;
  const mediaRtSchedule = runtime?.plugins?.entries?.['kurumi-media']?.config?.schedule;
  if (mediaSchedule?.visionModel) {
    const on = mediaSchedule.enabled === true && mediaSchedule.paused !== true;
    pushModelBinding({
      id: 'media-vision', category: 'background', label: '媒体巡航视觉模型',
      enabled: on, enabledNote: mediaSchedule.enabled ? (mediaSchedule.paused ? '已暂停' : '已启用') : '已关闭',
      modelRef: safeRef(mediaSchedule.visionModel), runtimeRef: safeRef(mediaRtSchedule?.visionModel),
      detail: 'B 站后台巡航识图',
      configPath: 'plugins.entries.kurumi-media.config.schedule.visionModel',
    });
  }

  // 3. Voice TTS & local ASR
  const voiceCfg = config?.channels?.['kurumi-qq']?.voice;
  const voiceRtCfg = runtime?.channels?.['kurumi-qq']?.voice;
  const defaultVoice = safeRef(voiceCfg?.defaultVoice);
  const runtimeDefaultVoice = safeRef(voiceRtCfg?.defaultVoice);
  const voiceAligned = source && runtime ? defaultVoice === runtimeDefaultVoice : null;
  const voiceCatalog = await readVoiceCatalog(sourceRoot);
  const voiceFallbacks = Array.isArray(voiceCfg?.fallbacks) ? voiceCfg.fallbacks.map(safeRef).filter(Boolean) : [];
  const activeVoiceList = [defaultVoice, ...voiceFallbacks].filter(Boolean);
  const voiceProviders = voiceCatalog.providers.map(vp => {
    const isDeepseek = vp.id === 'deepseek';
    const isEdge = vp.id === 'edge';
    const isVolcArk = vp.id === 'volc-ark';
    const envKey = isDeepseek ? 'DEEPSEEK_API_KEY' : isVolcArk ? 'BASEURL1_APIKEY1' : null;
    const isUsedInVoice = activeVoiceList.some(v => v.startsWith(`${vp.id}/`));
    if (envKey && isUsedInVoice) {
      addEnvUse(envKey, {
        id: `voice-tts-${vp.id}`,
        label: isVolcArk ? '火山方舟豆包 TTS (doubao-seed-audio-1-5-261128)' : 'DeepSeek 官方 TTS (kurumi_voice)',
        enabled: true,
      });
    }
    const endpoint = isDeepseek
      ? (voiceCatalog.deepseekEndpoint ?? 'https://api.deepseek.com/v1/tools/tts')
      : isVolcArk
        ? '火山方舟 /contents/generations (doubao-seed-audio-1-5-261128)'
        : '微软 Edge TTS 服务 (@andresaya/edge-tts)';
    return {
      id: safeString(vp.id, 40) ?? 'unknown',
      name: safeString(vp.name, 60) ?? vp.id,
      format: safeString(vp.format, 16) ?? 'mp3',
      supportsRate: isEdge || isVolcArk,
      envKey,
      envState: envKey ? envKeyState(envObj, envKey) : 'none',
      endpoint,
      voices: Array.isArray(vp.voices) ? vp.voices.map(v => ({
        id: safeRef(v.id) ?? v.id,
        name: safeString(v.name, 40) ?? v.id,
        tag: safeString(v.tag, 60),
        isDefault: v.id === defaultVoice,
      })) : [],
    };
  });

  if (defaultVoice) {
    const defaultVoiceProvider = splitModelRef(defaultVoice).providerId;
    const voiceEnvKeys = defaultVoiceProvider === 'deepseek' ? ['DEEPSEEK_API_KEY']
      : defaultVoiceProvider === 'volc-ark' ? ['BASEURL1_APIKEY1'] : [];
    const voiceDetails = [];
    if (Number.isFinite(voiceCfg?.dailyLimit)) voiceDetails.push(`每日上限 ${voiceCfg.dailyLimit} 条`);
    if (Number.isFinite(voiceCfg?.maxTextChars)) voiceDetails.push(`单条 ≤ ${voiceCfg.maxTextChars} 字`);
    voiceDetails.push(voiceFallbacks.length ? `Fallback: ${voiceFallbacks.join(' → ')}` : '无自动回退');
    bindings.push({
      id: 'voice-default', category: 'voice', label: 'QQ 语音合成（默认音色）',
      enabled: config?.channels?.['kurumi-qq']?.enabled === true,
      enabledNote: 'owner-only (kurumi_voice)',
      modelRef: defaultVoice,
      providerId: defaultVoiceProvider,
      baseUrl: defaultVoiceProvider === 'deepseek'
        ? (voiceCatalog.deepseekEndpoint ?? 'https://api.deepseek.com/v1/tools/tts')
        : defaultVoiceProvider === 'volc-ark' ? '火山方舟 /contents/generations' : '微软 Edge TTS',
      api: defaultVoiceProvider === 'deepseek' ? 'tts-http-wav' : defaultVoiceProvider === 'volc-ark' ? 'ark-contents-wav' : 'edge-tts-mp3',
      detail: voiceDetails.join(' · '),
      envKeys: voiceEnvKeys,
      envState: voiceEnvKeys.length ? aggregateEnvState(envObj, voiceEnvKeys) : 'none',
      configPath: 'channels.kurumi-qq.voice.defaultVoice',
      aligned: voiceAligned,
    });
  }

  const asrModelPath = safeString(config?.plugins?.entries?.['kurumi-media']?.config?.bilibili?.speechModelPath, 260);
  if (asrModelPath) {
    bindings.push({
      id: 'media-asr', category: 'voice', label: 'B 站本地语音转写（ASR）',
      enabled: pluginEnabled(config, 'kurumi-media'),
      enabledNote: '本地模型（无外部 API Key）',
      modelRef: path.basename(asrModelPath),
      providerId: 'local-whisper',
      baseUrl: asrModelPath,
      api: 'local-whisper',
      detail: '本机离线推理',
      envKeys: [],
      envState: 'none',
      configPath: 'plugins.entries.kurumi-media.config.bilibili.speechModelPath',
      aligned: source && runtime
        ? asrModelPath === safeString(runtime?.plugins?.entries?.['kurumi-media']?.config?.bilibili?.speechModelPath, 260)
        : null,
    });
  }

  const disabledSkills = Object.entries(config?.skills?.entries ?? {})
    .filter(([name, cfg]) => cfg?.enabled === false && /tts|whisper|speech|voice/iu.test(name))
    .map(([name]) => name);

  // 4. Paper translation profiles
  const paperProfilesRaw = readSafeJson(sourceRoot, 'chatbot/plugins/kurumi-papers/python/profiles.json', 64 * 1024);
  const paperPluginCfg = config?.plugins?.entries?.['kurumi-papers']?.config;
  const paperCreds = checkPaperCredentials(runtimeRoot, paperPluginCfg?.credentialsFile);
  const paperProviders = Array.isArray(paperProfilesRaw?.providers) ? paperProfilesRaw.providers.map(p => ({
    provider: safeString(p.provider, 40) ?? 'unknown',
    channel: safeString(p.channel, 40) ?? '',
    protocol: safeString(p.protocol, 40) ?? '',
    baseUrl: sanitizeUrl(p.baseUrl).display,
    defaultModel: safeString(p.defaultModel, 80) ?? '',
    defaultEffort: safeString(p.defaultEffort, 30) ?? '',
    models: isRecord(p.models)
      ? Object.entries(p.models).map(([id, efforts]) => ({
        id,
        efforts: Array.isArray(efforts) ? efforts.filter(e => typeof e === 'string') : [],
      }))
      : [],
    credentialIds: Array.isArray(p.credentialIds) ? p.credentialIds.filter(id => ENV_KEY_NAME.test(id)).map(id => ({
      id,
      state: paperCreds.keys ? (paperCreds.keys[id] ?? 'missing') : (paperCreds.exists ? 'unknown' : 'missing'),
    })) : [],
  })) : [];

  const defaultPaperProvider = paperProviders.find(p => p.provider === paperProfilesRaw?.defaultProvider) ?? paperProviders[0] ?? null;
  if (defaultPaperProvider) {
    bindings.push({
      id: 'papers-default', category: 'translation', label: '论文 PDF 翻译（默认厂商）',
      enabled: paperPluginCfg?.liveTranslationEnabled === true,
      enabledNote: paperPluginCfg?.liveTranslationEnabled ? '付费翻译已开启' : '未开启',
      modelRef: `${defaultPaperProvider.provider}/${defaultPaperProvider.defaultModel}`,
      providerId: defaultPaperProvider.provider,
      baseUrl: defaultPaperProvider.baseUrl,
      api: defaultPaperProvider.protocol,
      detail: `默认强度: ${defaultPaperProvider.defaultEffort} · 独立凭据文件 paper-credentials.json`,
      envKeys: defaultPaperProvider.credentialIds.map(c => c.id),
      envState: defaultPaperProvider.credentialIds.every(c => c.state === 'set')
        ? 'set'
        : defaultPaperProvider.credentialIds.some(c => c.state === 'set') ? 'partial' : 'missing',
      configPath: 'chatbot/plugins/kurumi-papers/python/profiles.json',
      aligned: source && runtime
        ? paperPluginCfg?.liveTranslationEnabled === runtime?.plugins?.entries?.['kurumi-papers']?.config?.liveTranslationEnabled
        : null,
    });
  }

  // 5. Register well-known non-model env usages so reverse-lookup is complete
  const gwTokenKey = envRefFrom(config?.gateway?.auth?.token);
  if (gwTokenKey) addEnvUse(gwTokenKey, {id: 'gateway-auth', label: 'OpenClaw Gateway 本地鉴权', enabled: true});

  const searchProvider = safeString(config?.tools?.web?.search?.provider, 40);
  const tavilyOn = pluginEnabled(config, 'tavily') || (config?.tools?.web?.search?.enabled === true && searchProvider === 'tavily');
  if (tavilyOn) addEnvUse('TAVILY_API_KEY', {id: 'plugin-tavily', label: 'Tavily 联网搜索', enabled: true});

  for (const [pluginId, label] of [['personal-weather', '和风天气（personal-weather）'], ['personal-profile', '地理解析（personal-profile）']]) {
    const pCfg = config?.plugins?.entries?.[pluginId]?.config;
    const on = pluginEnabled(config, pluginId);
    const kKey = envRefFrom(pCfg?.apiKey);
    const hKey = envRefFrom(pCfg?.apiHost);
    if (kKey) addEnvUse(kKey, {id: `${pluginId}-key`, label, enabled: on});
    if (hKey) addEnvUse(hKey, {id: `${pluginId}-host`, label, enabled: on});
  }

  const flightsOn = pluginEnabled(config, 'kurumi-flights');
  if (flightsOn) {
    addEnvUse('AI_VARIFLIGHT_KEY', {id: 'flights-ai', label: '航班查询（kurumi-flights / FlyClaw）', enabled: true});
    addEnvUse('CMCP_VARIFLIGHT_KEY', {id: 'flights-cmcp', label: '航班实时跟踪（kurumi-flights / VariFlight）', enabled: true});
  }

  const mailOn = pluginEnabled(config, 'kurumi-mail');
  if (mailOn) {
    addEnvUse('KURUMI_MAIL_USER', {id: 'mail-user', label: 'QQ 邮箱发信/收信账号（kurumi-mail）', enabled: true});
    addEnvUse('KURUMI_MAIL_AUTH_CODE', {id: 'mail-auth', label: 'QQ 邮箱 SMTP/IMAP 授权码（kurumi-mail）', enabled: true});
  }

  // 6. Build providers list (active providers + reserved/disabled channels from model-routing.json)
  const sourceProviders = source?.models?.providers ?? {};
  const runtimeProviders = runtime?.models?.providers ?? {};
  const routingChannels = isRecord(routing?.channels) ? routing.channels : {};
  const providerIds = [...new Set([
    ...Object.keys(sourceProviders),
    ...Object.keys(runtimeProviders),
    ...Object.keys(routingChannels),
  ])].sort();
  const chatProviderSet = new Set(chatChain.map(item => item.providerId).filter(Boolean));
  const providers = providerIds.map(id => {
    const rc = isRecord(routingChannels[id]) ? routingChannels[id] : null;
    const isDisabledChannel = rc?.enabled === false && !Object.hasOwn(sourceProviders, id) && !Object.hasOwn(runtimeProviders, id);
    const p = sourceProviders[id] ?? runtimeProviders[id] ?? rc;
    const envKey = isDisabledChannel ? (safeString(rc.apiKeyEnv, 120) ?? null) : envRefFrom(p?.apiKey);
    const rawBaseUrl = isDisabledChannel ? (rc.baseUrlEnv ? `\${${rc.baseUrlEnv}}` : rc.baseUrl) : p?.baseUrl;
    const resolvedUrl = resolveProviderBaseUrl(rawBaseUrl, envObj);
    const extraEnvKeys = isDisabledChannel && Array.isArray(rc.extraEnvKeys)
      ? rc.extraEnvKeys.filter(k => typeof k === 'string' && ENV_KEY_NAME.test(k))
      : [];
    const uses = providerUses.get(id) ?? [];
    if (isDisabledChannel) {
      if (envKey) addEnvUse(envKey, {id: `reserved-${id}-key`, label: `暂存渠道 ${id}（未启用）`, enabled: false});
      for (const ek of extraEnvKeys) {
        addEnvUse(ek, {id: `reserved-${id}-${ek}`, label: `暂存渠道 ${id}（未启用 · 备用接口）`, enabled: false});
      }
      if (resolvedUrl.baseUrlEnv) {
        addEnvUse(resolvedUrl.baseUrlEnv, {id: `reserved-${id}-url`, label: `暂存渠道 ${id} 接口地址（未启用）`, enabled: false});
      }
    } else {
      if (envKey && !uses.length) {
        addEnvUse(envKey, {id: `provider-${id}`, label: `已声明渠道 ${id}（未入主对话链）`, enabled: false});
      }
      if (resolvedUrl.baseUrlEnv) {
        addEnvUse(resolvedUrl.baseUrlEnv, {id: `provider-url-${id}`, label: `渠道 ${id} 接口地址`, enabled: uses.length > 0});
      }
    }
    const models = Array.isArray(p?.models) ? p.models.map(m => {
      const obj = isRecord(m) ? m : {id: String(m)};
      const ref = `${id}/${obj.id}`;
      const thinking = safeString(config?.agents?.defaults?.models?.[ref]?.params?.thinking, 30);
      return {
        id: safeString(obj.id, 120) ?? '',
        ref,
        name: safeString(obj.name, 140),
        reasoning: typeof obj.reasoning === 'boolean' ? obj.reasoning : null,
        input: Array.isArray(obj.input) ? obj.input.filter(x => typeof x === 'string').slice(0, 10) : [],
        contextWindow: Number.isFinite(obj.contextWindow) ? obj.contextWindow : null,
        maxTokens: Number.isFinite(obj.maxTokens) ? obj.maxTokens : null,
        thinking,
        supportedReasoningEfforts: Array.isArray(obj.compat?.supportedReasoningEfforts)
          ? obj.compat.supportedReasoningEfforts.filter(x => typeof x === 'string').slice(0, 12)
          : null,
      };
    }) : [];
    return {
      id,
      enabled: !isDisabledChannel,
      comment: safeString(rc?.comment, 200),
      baseUrl: resolvedUrl.display,
      baseUrlEnv: resolvedUrl.baseUrlEnv,
      api: safeString(p?.api, 60),
      envKey,
      extraEnvKeys,
      envState: envKeyState(envObj, envKey),
      inChatChain: chatProviderSet.has(id),
      models,
      usedBy: uses,
      sourceDeclared: Object.hasOwn(sourceProviders, id),
      runtimeDeclared: Object.hasOwn(runtimeProviders, id),
    };
  });

  // Register paper credentialMap references from model-routing.json so shared keys show paper usage
  const paperCredMap = isRecord(routing?.slots?.papers?.credentialMap) ? routing.slots.papers.credentialMap : {};
  for (const [targetId, srcKey] of Object.entries(paperCredMap)) {
    if (ENV_KEY_NAME.test(targetId) && typeof srcKey === 'string' && ENV_KEY_NAME.test(srcKey)) {
      addEnvUse(srcKey, {
        id: `paper-map-${targetId}`,
        label: `论文 PDF 翻译（窄注入 → ${targetId}）`,
        enabled: paperPluginCfg?.liveTranslationEnabled === true,
      });
    }
  }

  // 7. Build runtime-env.json key matrix (union of present keys and referenced keys)
  const providerUrlEnvSet = new Set(providers.map(p => p.baseUrlEnv).filter(Boolean));
  const modelEnvKeySet = new Set([
    ...providers.map(p => p.envKey).filter(Boolean),
    ...providers.flatMap(p => p.extraEnvKeys ?? []),
    ...providerUrlEnvSet,
    ...voiceProviders.map(v => v.envKey).filter(Boolean),
  ]);
  const allEnvKeys = [...new Set([
    ...Object.keys(envObj ?? {}).filter(k => ENV_KEY_NAME.test(k)),
    ...envUses.keys(),
  ])];

  const groupMeta = {
    model: ['model', '模型与语音'],
    business: ['business', '网关与业务插件'],
    proxy: ['proxy', '网络代理'],
    other: ['other', '其他环境变量'],
  };
  const groupRank = {model: 0, business: 1, proxy: 2, other: 3};

  const proxyUseNote = [];
  if (config?.tools?.web?.fetch?.useTrustedEnvProxy) proxyUseNote.push('web_fetch 受信任环境代理');
  if (paperPluginCfg?.publicPdfFetchMode === 'trusted_env_proxy') proxyUseNote.push('论文公开 PDF 代理获取');
  proxyUseNote.push('Gateway 进程网络环境');

  const envKeys = allEnvKeys.map(key => {
    const isProxyUrl = PROXY_URL_KEYS.has(key);
    const isNoProxy = NO_PROXY_KEYS.has(key);
    const isSafeHost = SAFE_HOST_KEYS.has(key);
    const isProxy = isProxyUrl || isNoProxy;
    const state = envKeyState(envObj, key);
    const rawVal = envObj && Object.hasOwn(envObj, key) ? envObj[key] : undefined;

    let sensitive = true;
    let displayValue = null;
    let valueNote = '凭据已隐藏（绝不下发明文）';
    let hasAuth = false;

    if (isProxyUrl) {
      sensitive = false;
      if (state === 'set') {
        const sanitized = sanitizeUrl(rawVal);
        displayValue = sanitized.display;
        hasAuth = sanitized.hasAuth;
        valueNote = hasAuth ? '代理 URL 含认证段，已脱敏' : '代理地址';
      } else {
        valueNote = state === 'empty' ? '空值' : '未配置';
      }
    } else if (isNoProxy) {
      sensitive = false;
      displayValue = state === 'set' ? sanitizeNoProxy(rawVal) : null;
      valueNote = state === 'set' ? '直连豁免列表' : '未配置';
    } else if (isSafeHost) {
      sensitive = false;
      displayValue = state === 'set' ? sanitizeHost(rawVal) : null;
      valueNote = state === 'set' ? '接口域名（非密钥）' : '未配置';
    } else if (providerUrlEnvSet.has(key)) {
      sensitive = false;
      if (state === 'set') {
        const sanitized = sanitizeUrl(rawVal);
        displayValue = sanitized.display;
        hasAuth = sanitized.hasAuth;
        valueNote = hasAuth ? '渠道接口地址（含认证已脱敏）' : '渠道接口地址';
      } else {
        valueNote = state === 'empty' ? '空值' : '未配置';
      }
    }

    const uses = isProxy
      ? proxyUseNote.map((label, idx) => ({id: `proxy-${idx}`, label, enabled: true}))
      : (envUses.get(key) ?? []);

    const [group, groupLabel] = isProxy
      ? groupMeta.proxy
      : modelEnvKeySet.has(key)
        ? groupMeta.model
        : uses.length > 0
          ? groupMeta.business
          : groupMeta.other;

    return {
      key,
      group,
      groupLabel,
      sensitive,
      state,
      displayValue,
      valueNote,
      hasAuth,
      usedBy: uses,
      orphan: state !== 'missing' && uses.length === 0,
    };
  }).sort((a, b) => (groupRank[a.group] - groupRank[b.group]) || a.key.localeCompare(b.key));

  const proxies = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']
    .map(key => {
      const row = envKeys.find(item => item.key === key);
      return {
        key,
        state: row?.state ?? 'missing',
        displayValue: row?.displayValue ?? null,
        hasAuth: row?.hasAuth ?? false,
      };
    });

  return {
    generatedAt: new Date().toISOString(),
    sourceAvailable: source !== null,
    routingAvailable: routing !== null,
    runtimeAvailable: runtime !== null,
    envAvailable: envObj !== null,
    credentialsEnvExists,
    aligned: source && runtime ? drift.length === 0 : null,
    drift,
    summary: {
      primaryModel: activeChain.primary,
      fallbackCount: activeChain.fallbacks.length,
      providerCount: providers.filter(p => p.enabled).length,
      reservedProviderCount: providers.filter(p => !p.enabled).length,
      usedProviderCount: providers.filter(p => p.enabled && p.usedBy.length > 0).length,
      envTotal: envKeys.filter(k => k.state !== 'missing').length,
      envMissingCount: envKeys.filter(k => k.state === 'missing').length,
      envOrphanCount: envKeys.filter(k => k.orphan).length,
      defaultVoice,
    },
    chatChain,
    bindings,
    providers,
    voice: {
      defaultVoice,
      runtimeDefaultVoice,
      aligned: voiceAligned,
      dailyLimit: Number.isFinite(voiceCfg?.dailyLimit) ? voiceCfg.dailyLimit : null,
      maxTextChars: Number.isFinite(voiceCfg?.maxTextChars) ? voiceCfg.maxTextChars : null,
      fallbacks: voiceFallbacks,
      autoFallback: voiceFallbacks.length > 0,
      asrModelPath,
      disabledSkills,
      providers: voiceProviders,
    },
    papers: {
      available: paperProfilesRaw !== null,
      liveTranslationEnabled: typeof paperPluginCfg?.liveTranslationEnabled === 'boolean' ? paperPluginCfg.liveTranslationEnabled : null,
      defaultProvider: safeString(paperProfilesRaw?.defaultProvider, 40),
      credentialsFile: safeString(paperPluginCfg?.credentialsFile, 260),
      credentialsFileExists: paperCreds.exists,
      providers: paperProviders,
    },
    env: {
      available: envObj !== null,
      file: 'runtime-env.json',
      keys: envKeys,
    },
    network: {
      proxies,
      webSearch: {
        enabled: typeof config?.tools?.web?.search?.enabled === 'boolean' ? config.tools.web.search.enabled : null,
        provider: searchProvider,
        envKey: searchProvider === 'tavily' ? 'TAVILY_API_KEY' : null,
        envState: searchProvider === 'tavily' ? envKeyState(envObj, 'TAVILY_API_KEY') : 'unconfigured',
      },
      webFetch: {
        enabled: typeof config?.tools?.web?.fetch?.enabled === 'boolean' ? config.tools.web.fetch.enabled : null,
        useTrustedEnvProxy: typeof config?.tools?.web?.fetch?.useTrustedEnvProxy === 'boolean' ? config.tools.web.fetch.useTrustedEnvProxy : null,
        maxChars: Number.isFinite(config?.tools?.web?.fetch?.maxChars) ? config.tools.web.fetch.maxChars : null,
      },
      papersPublicPdfFetchMode: safeString(paperPluginCfg?.publicPdfFetchMode, 60),
      gateway: {
        mode: safeString(config?.gateway?.mode, 30),
        bind: safeString(config?.gateway?.bind, 30),
        port: Number.isInteger(config?.gateway?.port) ? config.gateway.port : null,
        authMode: safeString(config?.gateway?.auth?.mode, 30),
      },
    },
  };
}
