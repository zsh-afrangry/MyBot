// Shared TTS synthesis package for Kurumi voice. Contract: docs/40.
import {createVoiceRegistry} from './registry.js';
import {createDeepseekTtsProvider} from './providers/deepseek.js';
import {createEdgeTtsProvider} from './providers/edge.js';
import {createVolcArkTtsProvider} from './providers/volc-ark.js';

export {
  createVoiceRegistry,
  limitedVoiceId,
  splitVoiceId,
  validateVoiceProvider,
  VOICE_FORMATS,
  VOICE_ID_SEPARATOR,
} from './registry.js';
export {cacheKey, cachePath, ensureCacheDir, FORMAT_INFO, pruneCache, writeAtomically} from './cache.js';
export {
  createDeepseekTtsProvider,
  DEEPSEEK_DEFAULT_VOICE,
  DEEPSEEK_TTS_ENDPOINT,
  DEEPSEEK_TTS_PROVIDER_ID,
  DEEPSEEK_VOICES,
} from './providers/deepseek.js';
export {
  createEdgeTtsProvider,
  EDGE_DEFAULT_VOICE,
  EDGE_TTS_PROVIDER_ID,
  EDGE_VOICES,
} from './providers/edge.js';
export {
  createVolcArkTtsProvider,
  VOLC_ARK_DEFAULT_BASE_URL,
  VOLC_ARK_DEFAULT_VOICE,
  VOLC_ARK_TTS_MODEL,
  VOLC_ARK_TTS_PROVIDER_ID,
  VOLC_ARK_VOICES,
} from './providers/volc-ark.js';
export {
  createVoiceService,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  DEFAULT_VOICE_ID,
  MAX_QUEUE,
  MAX_TEXT_CHARS,
  STALE_WAIT_MS,
} from './service.js';

export function createDefaultVoiceRegistry({
  resolveDeepseekKey,
  deepseekEndpoint,
  resolveVolcArkKey,
  resolveVolcArkBaseUrl,
  volcArkModel,
  fetcher,
  loadEdgeTts,
} = {}) {
  const registry = createVoiceRegistry();
  registry.register(createDeepseekTtsProvider({
    ...(resolveDeepseekKey ? {resolveKey: resolveDeepseekKey} : {}),
    ...(deepseekEndpoint ? {endpoint: deepseekEndpoint} : {}),
    ...(fetcher ? {fetcher} : {}),
  }));
  registry.register(createEdgeTtsProvider({
    ...(loadEdgeTts ? {loadEdgeTts} : {}),
  }));
  registry.register(createVolcArkTtsProvider({
    ...(resolveVolcArkKey ? {resolveKey: resolveVolcArkKey} : {}),
    ...(resolveVolcArkBaseUrl ? {resolveBaseUrl: resolveVolcArkBaseUrl} : {}),
    ...(volcArkModel ? {model: volcArkModel} : {}),
    ...(fetcher ? {fetcher} : {}),
  }));
  return registry;
}
