// Edge TTS provider (lazy-loaded @andresaya/edge-tts). Contract: docs/40.
export const EDGE_TTS_PROVIDER_ID = 'edge';
export const EDGE_VOICES = Object.freeze([
  Object.freeze({id: 'zh-CN-XiaoyiNeural', name: '晓伊', tag: '女 · 活泼'}),
  Object.freeze({id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', tag: '女 · 温柔通用'}),
  Object.freeze({id: 'zh-CN-YunxiNeural', name: '云希', tag: '男 · 年轻'}),
  Object.freeze({id: 'zh-CN-YunjianNeural', name: '云健', tag: '男 · 沉稳'}),
]);
export const EDGE_DEFAULT_VOICE = 'edge/zh-CN-XiaoyiNeural';

async function defaultLoadEdgeTts() {
  const mod = await import('@andresaya/edge-tts');
  return mod.EdgeTTS ?? mod.default?.EdgeTTS;
}

export function createEdgeTtsProvider({loadEdgeTts = defaultLoadEdgeTts} = {}) {
  return {
    id: EDGE_TTS_PROVIDER_ID,
    name: 'Edge',
    voices: EDGE_VOICES,
    format: 'mp3',
    timeoutMs: 28_000,
    async synthesize({text, voice, rate = 0, signal}) {
      const EdgeTTS = await loadEdgeTts();
      if (!EdgeTTS) {
        throw Object.assign(Error('EdgeTTS dependency unavailable'), {code: 'tts_dependency_missing'});
      }
      const tts = new EdgeTTS();
      const rateStr = `${rate >= 0 ? '+' : ''}${rate}%`;
      const result = await tts.generate(text, voice, {rate: rateStr, signal, timeout: 15_000});
      const audio = result?.audio;
      if (!audio || audio.length === 0) {
        throw Object.assign(Error('Edge TTS returned empty audio'), {code: 'tts_empty_audio'});
      }
      return audio instanceof Uint8Array ? audio : new Uint8Array(audio);
    },
  };
}
