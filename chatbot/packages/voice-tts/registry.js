// Pluggable VoiceProvider registry. Contract: docs/40.
export const VOICE_ID_SEPARATOR = '/';
export const VOICE_FORMATS = Object.freeze(['wav', 'mp3', 'ogg']);
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export function limitedVoiceId(providerId, voiceId) {
  return `${providerId}${VOICE_ID_SEPARATOR}${voiceId}`;
}

export function splitVoiceId(limitedId) {
  if (typeof limitedId !== 'string') return undefined;
  const idx = limitedId.indexOf(VOICE_ID_SEPARATOR);
  if (idx <= 0) return undefined;
  const providerId = limitedId.slice(0, idx);
  const voiceId = limitedId.slice(idx + 1);
  if (!voiceId || voiceId.includes(VOICE_ID_SEPARATOR)) return undefined;
  return {providerId, voiceId};
}

function isFilledString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateVoiceProvider(def) {
  if (!def || typeof def !== 'object') throw new TypeError('Voice provider definition must be an object');
  if (typeof def.id !== 'string' || !PROVIDER_ID_PATTERN.test(def.id)) {
    throw new TypeError(`Voice provider id must be kebab-case, got ${JSON.stringify(def.id)}`);
  }
  if (!isFilledString(def.name)) throw new TypeError(`Voice provider ${def.id} requires a non-empty name`);
  if (typeof def.synthesize !== 'function') throw new TypeError(`Voice provider ${def.id} requires synthesize()`);
  if (def.format !== undefined && !VOICE_FORMATS.includes(def.format)) {
    throw new TypeError(`Voice provider ${def.id} has unsupported format: ${JSON.stringify(def.format)}`);
  }
  if (def.timeoutMs !== undefined && (typeof def.timeoutMs !== 'number' || !Number.isFinite(def.timeoutMs) || def.timeoutMs <= 0)) {
    throw new TypeError(`Voice provider ${def.id} timeoutMs must be a positive finite number`);
  }
  if (!Array.isArray(def.voices) || def.voices.length === 0) {
    throw new TypeError(`Voice provider ${def.id} requires a non-empty voices array`);
  }
  const seen = new Set();
  for (const voice of def.voices) {
    if (!voice || typeof voice !== 'object') throw new TypeError(`Voice provider ${def.id} has invalid voice entry`);
    if (!isFilledString(voice.id) || voice.id.includes(VOICE_ID_SEPARATOR)) {
      throw new TypeError(`Voice provider ${def.id} has invalid voice id: ${JSON.stringify(voice.id)}`);
    }
    if (!isFilledString(voice.name)) throw new TypeError(`Voice ${voice.id} requires a non-empty name`);
    if (seen.has(voice.id)) throw new TypeError(`Duplicate voice id ${voice.id} in provider ${def.id}`);
    seen.add(voice.id);
  }
}

export function createVoiceRegistry() {
  const providers = new Map();
  return {
    register(def) {
      validateVoiceProvider(def);
      if (providers.has(def.id)) throw new TypeError(`Voice provider already registered: ${def.id}`);
      providers.set(def.id, def);
      return () => {
        if (providers.get(def.id) === def) providers.delete(def.id);
      };
    },
    resolve(limitedId) {
      const parts = splitVoiceId(limitedId);
      if (!parts) return undefined;
      const provider = providers.get(parts.providerId);
      if (!provider) return undefined;
      const voice = provider.voices.find(v => v.id === parts.voiceId);
      if (!voice) return undefined;
      return {provider, voice, limitedId};
    },
    list() {
      return {
        providers: [...providers.values()].map(provider => ({
          id: provider.id,
          name: provider.name,
          format: provider.format ?? 'mp3',
          voices: provider.voices.map(voice => ({
            id: limitedVoiceId(provider.id, voice.id),
            name: voice.name,
            ...(voice.tag ? {tag: voice.tag} : {}),
          })),
        })),
      };
    },
  };
}
