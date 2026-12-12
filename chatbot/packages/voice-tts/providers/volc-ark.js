// Volcengine Ark audio generation TTS provider ({baseUrl}/contents/generations). Contract: docs/40.
export const VOLC_ARK_TTS_PROVIDER_ID = 'volc-ark';
export const VOLC_ARK_TTS_MODEL = 'doubao-seed-audio-1-5-261128';
export const VOLC_ARK_DEFAULT_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';

export const VOLC_ARK_VOICES = Object.freeze([
  Object.freeze({
    id: 'gentle',
    name: '豆包温柔女声',
    tag: '女 · 温柔自然',
    stylePrompt: '年轻温柔女声，语气自然亲切地朗读下面这句话：',
  }),
  Object.freeze({
    id: 'lively',
    name: '豆包活泼女声',
    tag: '女 · 轻快活泼',
    stylePrompt: '年轻活泼女声，语气轻快自然地朗读下面这句话：',
  }),
  Object.freeze({
    id: 'calm',
    name: '豆包沉稳男声',
    tag: '男 · 沉稳清晰',
    stylePrompt: '沉稳温和男声，语气自然清晰地朗读下面这句话：',
  }),
]);
export const VOLC_ARK_DEFAULT_VOICE = 'volc-ark/gentle';

function assertSafeDownloadUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch {
    throw Object.assign(Error('Volcengine Ark returned invalid audio URL'), {code: 'tts_upstream_error'});
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' || host === 'localhost' || host === '127.0.0.1' || host === '::1'
    || /^10\.|^192\.168\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\./u.test(host)) {
    throw Object.assign(Error('Volcengine Ark returned disallowed audio host'), {code: 'tts_upstream_error'});
  }
  return parsed.href;
}

export function createVolcArkTtsProvider({
  resolveKey = () => process.env.BASEURL1_APIKEY1 || process.env.VOLC_ARK_API_KEY,
  resolveBaseUrl = () => process.env.BASEURL1 || VOLC_ARK_DEFAULT_BASE_URL,
  model = VOLC_ARK_TTS_MODEL,
  fetcher = fetch,
} = {}) {
  return {
    id: VOLC_ARK_TTS_PROVIDER_ID,
    name: '火山方舟豆包',
    voices: VOLC_ARK_VOICES,
    format: 'wav',
    timeoutMs: 60_000,
    async synthesize({text, voice, rate = 0, signal}) {
      const key = String((await resolveKey()) ?? '').trim();
      if (!key) {
        throw Object.assign(Error('Volcengine Ark API key is not configured'), {code: 'tts_key_missing'});
      }
      const baseUrl = String((await resolveBaseUrl()) ?? VOLC_ARK_DEFAULT_BASE_URL).trim().replace(/\/+$/u, '');
      const voiceMeta = VOLC_ARK_VOICES.find(v => v.id === voice) ?? VOLC_ARK_VOICES[0];
      const prompt = `${voiceMeta.stylePrompt}“${text}”`;
      const res = await fetcher(`${baseUrl}/contents/generations`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model,
          content: [{type: 'text', text: prompt}],
          output_format: 'wav',
          audio_config: {
            sample_rate: 24000,
            speech_rate: rate,
          },
        }),
        signal,
      });
      if (!res.ok) {
        throw Object.assign(Error(`Volcengine Ark TTS HTTP ${res.status}`), {code: 'tts_upstream_error', status: res.status});
      }
      const payload = await res.json();
      const rawAudioUrl = payload?.content?.audios?.[0]?.url;
      if (typeof rawAudioUrl !== 'string' || !rawAudioUrl.trim()) {
        throw Object.assign(Error('Volcengine Ark TTS returned no audio URL'), {code: 'tts_empty_audio'});
      }
      const downloadUrl = assertSafeDownloadUrl(rawAudioUrl.trim());
      const audioRes = await fetcher(downloadUrl, {method: 'GET', redirect: 'error', signal});
      if (!audioRes.ok) {
        throw Object.assign(Error(`Volcengine Ark audio download HTTP ${audioRes.status}`), {code: 'tts_upstream_error', status: audioRes.status});
      }
      const bytes = new Uint8Array(await audioRes.arrayBuffer());
      if (bytes.length === 0) {
        throw Object.assign(Error('Volcengine Ark TTS returned empty audio'), {code: 'tts_empty_audio'});
      }
      const durationMs = Number.isFinite(payload?.usage?.duration_ms) ? payload.usage.duration_ms : null;
      const finalDurationMs = Number.isFinite(payload?.usage?.final_duration_ms) ? payload.usage.final_duration_ms : null;
      return {
        bytes,
        usage: {
          ...(durationMs !== null ? {durationMs} : {}),
          ...(finalDurationMs !== null ? {finalDurationMs} : {}),
        },
      };
    },
  };
}
