// Serial queued TTS synthesis service with atomic disk cache. Contract: docs/40.
import {stat} from 'node:fs/promises';
import {FORMAT_INFO, cacheKey, cachePath, ensureCacheDir, pruneCache, writeAtomically} from './cache.js';
import {DEEPSEEK_DEFAULT_VOICE} from './providers/deepseek.js';

export const MAX_TEXT_CHARS = 300;
export const MAX_QUEUE = 3;
export const STALE_WAIT_MS = 28_000;
export const DEFAULT_PROVIDER_TIMEOUT_MS = 20_000;
export const DEFAULT_VOICE_ID = DEEPSEEK_DEFAULT_VOICE;

const RATE_PATTERN = /^[+-]\d{1,3}%$/;
const RATE_MIN_PERCENT = -50;
const RATE_MAX_PERCENT = 100;

function parseRate(raw) {
  const value = raw === undefined ? '+0%' : raw;
  if (typeof value !== 'string' || !RATE_PATTERN.test(value)) {
    return {ok: false, message: 'rate 须为 +0% 或 -10% 格式'};
  }
  const percent = Number(value.slice(0, -1));
  if (!Number.isFinite(percent) || percent < RATE_MIN_PERCENT || percent > RATE_MAX_PERCENT) {
    return {ok: false, message: `rate 超出范围（${RATE_MIN_PERCENT}%..+${RATE_MAX_PERCENT}%）`};
  }
  return {ok: true, value: percent === 0 ? 0 : percent};
}

function withTimeout(task, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(Error('Voice provider timed out'), {code: 'tts_timeout'})), timeoutMs);
    timer.unref?.();
    task.then(
      val => { clearTimeout(timer); resolve(val); },
      err => { clearTimeout(timer); reject(err); },
    );
  });
}

async function findCached(target) {
  try {
    const st = await stat(target);
    return st.isFile() && st.size > 0 ? target : undefined;
  } catch {
    return undefined;
  }
}

export function createVoiceService({
  cacheRoot,
  registry,
  defaultVoice = DEFAULT_VOICE_ID,
  fallbackVoices = [],
  maxTextChars = MAX_TEXT_CHARS,
  maxQueue = MAX_QUEUE,
  staleWaitMs = STALE_WAIT_MS,
  maxCacheFiles = 200,
  maxCacheBytes = 64 * 1024 * 1024,
  log,
}) {
  if (typeof cacheRoot !== 'string' || !cacheRoot.trim()) throw Error('Voice service requires cacheRoot');
  if (!registry) throw Error('Voice service requires registry');

  const normalizedFallbacks = Array.isArray(fallbackVoices)
    ? fallbackVoices.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim())
    : [];

  let queueUsed = 0;
  let chain = Promise.resolve();

  function enqueue(task) {
    queueUsed += 1;
    const run = chain.then(task, task);
    chain = run.then(() => undefined, () => undefined);
    return run.finally(() => { queueUsed -= 1; });
  }

  async function synthesizeSingle({text, limitedId, parsedRate, signal}) {
    const resolved = registry.resolve(limitedId);
    if (!resolved) {
      return {ok: false, code: 'voice_not_found', message: `未找到音色：${limitedId}`};
    }
    const format = resolved.provider.format ?? 'mp3';
    const key = cacheKey(limitedId, parsedRate.value, text);
    const target = cachePath(cacheRoot, key, format);
    const contentType = FORMAT_INFO[format].mime;

    const cached = await findCached(target);
    if (cached) {
      log?.info?.(`voice-tts cache=hit chars=${Array.from(text).length} voice=${limitedId}`);
      return {ok: true, file: cached, contentType, voice: limitedId, cached: true};
    }

    if (queueUsed >= maxQueue) {
      log?.warn?.(`voice-tts queue=full max=${maxQueue} chars=${Array.from(text).length} voice=${limitedId}`);
      return {ok: false, code: 'voice_busy', message: '语音合成队列已满，请稍后再试'};
    }

    const queuedMs = Date.now();
    let dropped = false;
    let usage = null;
    try {
      await enqueue(async () => {
        signal?.throwIfAborted();
        if (Date.now() - queuedMs > staleWaitMs) {
          dropped = true;
          return;
        }
        // Recheck cache in case an earlier queued request synthesized the same text
        if (await findCached(target)) return;
        await ensureCacheDir(cacheRoot);
        const timeoutMs = resolved.provider.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        const rawResult = await withTimeout(
          resolved.provider.synthesize({
            text,
            voice: resolved.voice.id,
            rate: parsedRate.value,
            signal: combinedSignal,
          }),
          timeoutMs,
        );
        const bytes = rawResult instanceof Uint8Array || Buffer.isBuffer(rawResult) ? rawResult : rawResult?.bytes;
        if (rawResult && !(rawResult instanceof Uint8Array) && !Buffer.isBuffer(rawResult) && rawResult.usage) {
          usage = rawResult.usage;
        }
        if (!bytes || bytes.length === 0) {
          throw Object.assign(Error('Voice provider returned empty audio'), {code: 'tts_empty_audio'});
        }
        await writeAtomically(target, bytes);
        await pruneCache(cacheRoot, {maxFiles: maxCacheFiles, maxBytes: maxCacheBytes});
      });
    } catch (error) {
      signal?.throwIfAborted();
      log?.warn?.(`voice-tts failed chars=${Array.from(text).length} voice=${limitedId} ms=${Date.now() - queuedMs} code=${error?.code ?? 'generate_error'}`);
      return {ok: false, code: error?.code ?? 'generate_error', message: '语音合成失败'};
    }

    if (dropped) {
      log?.warn?.(`voice-tts dropped chars=${Array.from(text).length} voice=${limitedId} queuedMs=${Date.now() - queuedMs}`);
      return {ok: false, code: 'voice_busy', message: '语音合成排队超时，已取消'};
    }

    const durationPart = Number.isFinite(usage?.durationMs) ? ` durationMs=${usage.durationMs}` : '';
    log?.info?.(`voice-tts cache=miss chars=${Array.from(text).length} voice=${limitedId} ms=${Date.now() - queuedMs}${durationPart}`);
    return {
      ok: true,
      file: target,
      contentType,
      voice: limitedId,
      cached: false,
      ...(Number.isFinite(usage?.durationMs) ? {durationMs: usage.durationMs} : {}),
      ...(usage ? {usage} : {}),
    };
  }

  return {
    list() {
      return {defaultVoice, fallbackVoices: [...normalizedFallbacks], ...registry.list()};
    },
    async synthesize({text: rawText, voice: rawVoice, rate: rawRate, signal} = {}) {
      signal?.throwIfAborted();
      const text = typeof rawText === 'string' ? rawText.trim() : '';
      if (!text) return {ok: false, code: 'bad_request', message: '合成文本不能为空'};
      if (Array.from(text).length > maxTextChars) {
        return {ok: false, code: 'text_too_long', message: `单条语音文本上限 ${maxTextChars} 字`};
      }
      const parsedRate = parseRate(rawRate);
      if (!parsedRate.ok) return {ok: false, code: 'bad_request', message: parsedRate.message};
      if (rawVoice !== undefined && typeof rawVoice !== 'string') {
        return {ok: false, code: 'bad_request', message: 'voice 须为字符串'};
      }
      const explicit = rawVoice && rawVoice.trim();
      const candidates = explicit
        ? [explicit]
        : [...new Set([defaultVoice, ...normalizedFallbacks])];
      let lastResult = null;
      for (let i = 0; i < candidates.length; i++) {
        const result = await synthesizeSingle({text, limitedId: candidates[i], parsedRate, signal});
        if (result.ok) {
          return i > 0 ? {...result, fallbackFrom: candidates[0]} : result;
        }
        lastResult = result;
        if (result.code === 'voice_busy' || result.code === 'bad_request' || result.code === 'text_too_long') {
          break;
        }
        if (i + 1 < candidates.length) {
          log?.warn?.(`voice-tts fallback from=${candidates[i]} to=${candidates[i + 1]} code=${result.code}`);
        }
      }
      return lastResult;
    },
  };
}
