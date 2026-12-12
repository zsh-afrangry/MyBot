// Layer 2 declarative model routing table validator and compiler.
// Compiles config/model-routing.json into config/runtime.config.json (models, agents, plugins, voice)
// and extracts required env keys / URL keys / paper credential mappings for sync-credentials.mjs.
// Contract: config/README.md
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,120}$/u;
const CHANNEL_ID = /^[a-z0-9][a-z0-9-]{0,60}$/u;
const SUPPORTED_APIS = new Set(['openai-responses', 'openai-completions', 'anthropic-messages']);

const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function splitRef(ref) {
  if (typeof ref !== 'string') return null;
  const idx = ref.indexOf('/');
  if (idx <= 0 || idx === ref.length - 1) return null;
  return {channelId: ref.slice(0, idx), modelId: ref.slice(idx + 1)};
}

export function validateModelRouting(routing) {
  if (!isRecord(routing)) throw Error('model-routing.json must be a JSON object');
  if (routing.version !== 1) throw Error(`Unsupported model-routing.json version: ${routing.version}`);
  if (!isRecord(routing.channels) || !Object.keys(routing.channels).length) {
    throw Error('model-routing.json requires a non-empty channels object');
  }
  if (!isRecord(routing.slots)) throw Error('model-routing.json requires a slots object');

  const knownModelRefs = new Set();

  for (const [id, ch] of Object.entries(routing.channels)) {
    if (!CHANNEL_ID.test(id)) throw Error(`Invalid channel id: ${id}`);
    if (!isRecord(ch)) throw Error(`Channel ${id} must be an object`);
    const enabled = ch.enabled !== false;
    const hasLiteralUrl = typeof ch.baseUrl === 'string' && ch.baseUrl.trim().length > 0;
    const hasEnvUrl = typeof ch.baseUrlEnv === 'string' && ch.baseUrlEnv.trim().length > 0;
    if (hasLiteralUrl === hasEnvUrl) {
      throw Error(`Channel ${id} must declare exactly one of baseUrl or baseUrlEnv`);
    }
    if (hasEnvUrl && !ENV_KEY.test(ch.baseUrlEnv)) {
      throw Error(`Channel ${id} has invalid baseUrlEnv: ${ch.baseUrlEnv}`);
    }
    if (hasLiteralUrl) {
      let parsed;
      try { parsed = new URL(ch.baseUrl); } catch { throw Error(`Channel ${id} has invalid baseUrl`); }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw Error(`Channel ${id} baseUrl must be http/https`);
    }
    if (enabled || ch.api !== undefined) {
      if (!SUPPORTED_APIS.has(ch.api)) {
        throw Error(`Channel ${id} has unsupported api protocol: ${ch.api}`);
      }
    }
    if (typeof ch.apiKeyEnv !== 'string' || !ENV_KEY.test(ch.apiKeyEnv)) {
      throw Error(`Channel ${id} requires a valid apiKeyEnv`);
    }
    if (ch.extraEnvKeys !== undefined) {
      if (!Array.isArray(ch.extraEnvKeys) || ch.extraEnvKeys.some(k => typeof k !== 'string' || !ENV_KEY.test(k))) {
        throw Error(`Channel ${id} has invalid extraEnvKeys`);
      }
    }
    if (!Array.isArray(ch.models) || (enabled && !ch.models.length)) {
      throw Error(`Channel ${id} requires a ${enabled ? 'non-empty ' : ''}models array`);
    }
    const seen = new Set();
    for (const m of ch.models) {
      if (!isRecord(m) || typeof m.id !== 'string' || !m.id.trim()) {
        throw Error(`Channel ${id} has invalid model entry`);
      }
      if (seen.has(m.id)) throw Error(`Channel ${id} has duplicate model id: ${m.id}`);
      seen.add(m.id);
      if (enabled) knownModelRefs.add(`${id}/${m.id}`);
    }
  }

  const assertKnownRef = (ref, label) => {
    const parts = splitRef(ref);
    if (!parts || !knownModelRefs.has(ref)) {
      throw Error(`Slot "${label}" references unknown model "${ref}"`);
    }
  };

  const {chat, subagents, proactive, memory, media, voice, papers} = routing.slots;
  if (!isRecord(chat) || typeof chat.primary !== 'string') {
    throw Error('slots.chat.primary is required');
  }
  assertKnownRef(chat.primary, 'chat.primary');
  if (chat.fallbacks !== undefined) {
    if (!Array.isArray(chat.fallbacks)) throw Error('slots.chat.fallbacks must be an array');
    chat.fallbacks.forEach((ref, i) => assertKnownRef(ref, `chat.fallbacks[${i}]`));
  }
  if (chat.modelParams !== undefined) {
    if (!isRecord(chat.modelParams)) throw Error('slots.chat.modelParams must be an object');
    for (const ref of Object.keys(chat.modelParams)) {
      assertKnownRef(ref, `chat.modelParams.${ref}`);
    }
  }
  if (subagents) {
    if (!isRecord(subagents) || typeof subagents.model !== 'string') throw Error('slots.subagents.model is required');
    assertKnownRef(subagents.model, 'subagents.model');
  }
  if (proactive) {
    if (!isRecord(proactive) || typeof proactive.model !== 'string') throw Error('slots.proactive.model is required');
    assertKnownRef(proactive.model, 'proactive.model');
    if (proactive.fallbacks !== undefined) {
      if (!Array.isArray(proactive.fallbacks)) throw Error('slots.proactive.fallbacks must be an array');
      proactive.fallbacks.forEach((ref, i) => assertKnownRef(ref, `proactive.fallbacks[${i}]`));
    }
  }
  if (memory?.organizerModel) assertKnownRef(memory.organizerModel, 'memory.organizerModel');
  if (media?.visionModel) assertKnownRef(media.visionModel, 'media.visionModel');
  if (voice !== undefined) {
    if (!isRecord(voice) || typeof voice.defaultVoice !== 'string' || !voice.defaultVoice.includes('/')) {
      throw Error('slots.voice.defaultVoice must be "provider/voiceId"');
    }
    if (voice.extraEnvKeys !== undefined) {
      if (!Array.isArray(voice.extraEnvKeys) || voice.extraEnvKeys.some(k => !ENV_KEY.test(k))) {
        throw Error('slots.voice.extraEnvKeys must be an array of valid env key names');
      }
    }
  }
  if (papers !== undefined) {
    if (!isRecord(papers)) throw Error('slots.papers must be an object');
    if (papers.credentialMap !== undefined) {
      if (!isRecord(papers.credentialMap)) throw Error('slots.papers.credentialMap must be an object');
      for (const [targetId, srcKey] of Object.entries(papers.credentialMap)) {
        if (!ENV_KEY.test(targetId) || typeof srcKey !== 'string' || !ENV_KEY.test(srcKey)) {
          throw Error(`Invalid slots.papers.credentialMap entry: ${targetId}`);
        }
      }
    }
  }

  return {knownModelRefs};
}

/**
 * Extract all runtime-required env keys, URL keys and paper credential mappings from model-routing.json.
 */
export function extractRoutingEnvRefs(routing) {
  validateModelRouting(routing);
  const runtimeRequiredKeys = new Set();
  const reservedKeys = new Set();
  const urlKeys = new Set();

  for (const ch of Object.values(routing.channels)) {
    const enabled = ch.enabled !== false;
    if (enabled) {
      runtimeRequiredKeys.add(ch.apiKeyEnv);
      if (ch.baseUrlEnv) {
        runtimeRequiredKeys.add(ch.baseUrlEnv);
        urlKeys.add(ch.baseUrlEnv);
      }
      for (const k of ch.extraEnvKeys ?? []) runtimeRequiredKeys.add(k);
    } else {
      reservedKeys.add(ch.apiKeyEnv);
      if (ch.baseUrlEnv) {
        reservedKeys.add(ch.baseUrlEnv);
        urlKeys.add(ch.baseUrlEnv);
      }
      for (const k of ch.extraEnvKeys ?? []) reservedKeys.add(k);
    }
  }

  const voice = routing.slots.voice;
  if (voice?.defaultVoice?.startsWith('deepseek/')) {
    runtimeRequiredKeys.add('DEEPSEEK_API_KEY');
  }
  for (const key of voice?.extraEnvKeys ?? []) {
    runtimeRequiredKeys.add(key);
  }
  for (const key of voice?.urlEnvKeys ?? []) {
    runtimeRequiredKeys.add(key);
    urlKeys.add(key);
  }

  const paperCredentialMap = {...(routing.slots.papers?.credentialMap ?? {})};

  return {
    runtimeRequiredKeys: [...runtimeRequiredKeys].sort(),
    reservedKeys: [...reservedKeys].sort(),
    urlKeys: [...urlKeys].sort(),
    paperCredentialMap,
  };
}

function buildProviderBlock(ch) {
  const baseUrl = ch.baseUrlEnv ? `\${${ch.baseUrlEnv}}` : ch.baseUrl;
  const apiKey = {source: 'env', provider: 'default', id: ch.apiKeyEnv};
  const models = ch.models.map(m => structuredClone(m));
  // Match canonical property order cleanly (baseUrl, api/apiKey, models)
  const block = {baseUrl};
  if (ch.apiKeyFirst) {
    block.apiKey = apiKey;
    block.api = ch.api;
  } else {
    block.api = ch.api;
    block.apiKey = apiKey;
  }
  block.models = models;
  return block;
}

/**
 * Compile model-routing.json into a clone of runtime.config.json, replacing only routing-owned sections.
 */
export function compileModelRouting(runtimeConfig, routing) {
  validateModelRouting(routing);
  const out = structuredClone(runtimeConfig);

  // 1. models.providers (only enabled channels are emitted to OpenClaw runtime)
  out.models ??= {};
  out.models.providers = {};
  for (const [id, ch] of Object.entries(routing.channels)) {
    if (ch.enabled === false) continue;
    out.models.providers[id] = buildProviderBlock(ch);
  }

  // 2. agents.defaults.model, agents.defaults.models, agents.entries.main.model
  const {chat, subagents, proactive, memory, media, voice} = routing.slots;
  const chatModel = {
    primary: chat.primary,
    fallbacks: [...(chat.fallbacks ?? [])],
  };
  out.agents ??= {};
  out.agents.defaults ??= {};
  out.agents.defaults.model = structuredClone(chatModel);

  const defaultModels = {};
  const chainRefs = [chat.primary, ...(chat.fallbacks ?? [])];
  const paramMap = chat.modelParams ?? {};
  for (const ref of chainRefs) {
    const p = paramMap[ref];
    defaultModels[ref] = p && Object.keys(p).length ? {params: structuredClone(p)} : {};
  }
  for (const [ref, p] of Object.entries(paramMap)) {
    if (!Object.hasOwn(defaultModels, ref)) {
      defaultModels[ref] = p && Object.keys(p).length ? {params: structuredClone(p)} : {};
    }
  }
  out.agents.defaults.models = defaultModels;

  if (out.agents.entries?.main) {
    out.agents.entries.main.model = structuredClone(chatModel);
  }

  // 3. subagents
  if (subagents) {
    out.agents.defaults.subagents = {
      ...(out.agents.defaults.subagents ?? {}),
      model: subagents.model,
      ...(subagents.thinking !== undefined ? {thinking: subagents.thinking} : {}),
    };
    if (out.agents.entries?.main) {
      out.agents.entries.main.subagents = {
        ...(out.agents.entries.main.subagents ?? {}),
        model: subagents.model,
        ...(subagents.thinking !== undefined ? {thinking: subagents.thinking} : {}),
      };
    }
  }

  // 4. proactive
  if (proactive && out.plugins?.entries?.['kurumi-host-control']?.config?.proactive) {
    const p = out.plugins.entries['kurumi-host-control'].config.proactive;
    p.model = proactive.model;
    p.fallbackModels = [...(proactive.fallbacks ?? [])];
  }

  // 5. memory organizer
  if (memory?.organizerModel && out.plugins?.entries?.['kurumi-memory']?.config?.system) {
    out.plugins.entries['kurumi-memory'].config.system.organizerModel = memory.organizerModel;
  }

  // 6. media vision
  if (media?.visionModel && out.plugins?.entries?.['kurumi-media']?.config?.schedule) {
    out.plugins.entries['kurumi-media'].config.schedule.visionModel = media.visionModel;
  }

  // 7. voice
  if (voice && out.channels?.['kurumi-qq']) {
    const nextVoice = {
      ...(out.channels['kurumi-qq'].voice ?? {}),
      defaultVoice: voice.defaultVoice,
    };
    if (Array.isArray(voice.fallbacks)) {
      if (voice.fallbacks.length) nextVoice.fallbacks = [...voice.fallbacks];
      else delete nextVoice.fallbacks;
    }
    if (voice.dailyLimit !== undefined) nextVoice.dailyLimit = voice.dailyLimit;
    if (voice.maxTextChars !== undefined) nextVoice.maxTextChars = voice.maxTextChars;
    out.channels['kurumi-qq'].voice = nextVoice;
  }

  return out;
}

/**
 * Compare routing-compiled runtime config vs actual runtime.config.json on routing-managed paths.
 */
export function diffRoutingAgainstRuntime(runtimeConfig, routing) {
  const compiled = compileModelRouting(runtimeConfig, routing);
  const paths = [
    ['models.providers', runtimeConfig?.models?.providers, compiled?.models?.providers],
    ['agents.defaults.model', runtimeConfig?.agents?.defaults?.model, compiled?.agents?.defaults?.model],
    ['agents.defaults.models', runtimeConfig?.agents?.defaults?.models, compiled?.agents?.defaults?.models],
    ['agents.defaults.subagents', runtimeConfig?.agents?.defaults?.subagents, compiled?.agents?.defaults?.subagents],
    ['agents.entries.main.model', runtimeConfig?.agents?.entries?.main?.model, compiled?.agents?.entries?.main?.model],
    ['agents.entries.main.subagents', runtimeConfig?.agents?.entries?.main?.subagents, compiled?.agents?.entries?.main?.subagents],
    ['plugins.entries.kurumi-host-control.config.proactive.model',
      runtimeConfig?.plugins?.entries?.['kurumi-host-control']?.config?.proactive?.model,
      compiled?.plugins?.entries?.['kurumi-host-control']?.config?.proactive?.model],
    ['plugins.entries.kurumi-host-control.config.proactive.fallbackModels',
      runtimeConfig?.plugins?.entries?.['kurumi-host-control']?.config?.proactive?.fallbackModels,
      compiled?.plugins?.entries?.['kurumi-host-control']?.config?.proactive?.fallbackModels],
    ['plugins.entries.kurumi-memory.config.system.organizerModel',
      runtimeConfig?.plugins?.entries?.['kurumi-memory']?.config?.system?.organizerModel,
      compiled?.plugins?.entries?.['kurumi-memory']?.config?.system?.organizerModel],
    ['plugins.entries.kurumi-media.config.schedule.visionModel',
      runtimeConfig?.plugins?.entries?.['kurumi-media']?.config?.schedule?.visionModel,
      compiled?.plugins?.entries?.['kurumi-media']?.config?.schedule?.visionModel],
    ['channels.kurumi-qq.voice', runtimeConfig?.channels?.['kurumi-qq']?.voice, compiled?.channels?.['kurumi-qq']?.voice],
  ];
  const diffs = [];
  for (const [label, current, desired] of paths) {
    if (JSON.stringify(current) !== JSON.stringify(desired)) {
      diffs.push({path: label, current, desired});
    }
  }
  return {aligned: diffs.length === 0, diffs, compiled};
}
