// DeepSeek official TTS provider (/v1/tools/tts). Contract: docs/40.
export const DEEPSEEK_TTS_PROVIDER_ID = 'deepseek';
export const DEEPSEEK_TTS_ENDPOINT = 'https://api.deepseek.com/v1/tools/tts';
export const DEEPSEEK_VOICES = Object.freeze([
  Object.freeze({id: 'stella', name: '海星', tag: '女声 · 默认'}),
  Object.freeze({id: 'tide', name: '暗潮', tag: '男声'}),
]);
export const DEEPSEEK_DEFAULT_VOICE = 'deepseek/stella';

export function createDeepseekTtsProvider({
  resolveKey = () => process.env.DEEPSEEK_API_KEY,
  endpoint = DEEPSEEK_TTS_ENDPOINT,
  fetcher = fetch,
} = {}) {
  return {
    id: DEEPSEEK_TTS_PROVIDER_ID,
    name: 'DeepSeek',
    voices: DEEPSEEK_VOICES,
    format: 'wav',
    timeoutMs: 60_000,
    async synthesize({text, voice, signal}) {
      const key = String((await resolveKey()) ?? '').trim();
      if (!key) {
        throw Object.assign(Error('DEEPSEEK_API_KEY is not configured'), {code: 'tts_key_missing'});
      }
      const res = await fetcher(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({text, voice_id: voice, format: 'wav'}),
        signal,
      });
      if (!res.ok) {
        throw Object.assign(Error(`DeepSeek TTS HTTP ${res.status}`), {code: 'tts_upstream_error', status: res.status});
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === 0) {
        throw Object.assign(Error('DeepSeek TTS returned empty audio'), {code: 'tts_empty_audio'});
      }
      return bytes;
    },
  };
}
