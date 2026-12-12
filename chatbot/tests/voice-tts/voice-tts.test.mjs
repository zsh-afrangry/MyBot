import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createDefaultVoiceRegistry,
  createVoiceRegistry,
  createVoiceService,
  DEEPSEEK_DEFAULT_VOICE,
  EDGE_DEFAULT_VOICE,
  MAX_TEXT_CHARS,
  VOLC_ARK_DEFAULT_VOICE,
  VOLC_ARK_TTS_MODEL,
} from '../../packages/voice-tts/index.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-tts-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test('default registry exposes DeepSeek, Edge and Volcengine Ark voices and rejects duplicates', () => {
  const reg = createDefaultVoiceRegistry({resolveDeepseekKey: () => 'test-key'});
  const catalog = reg.list();
  assert.equal(catalog.providers.length, 3);
  assert.deepEqual(catalog.providers.map(p => p.id), ['deepseek', 'edge', 'volc-ark']);
  assert.ok(reg.resolve(DEEPSEEK_DEFAULT_VOICE));
  assert.ok(reg.resolve(EDGE_DEFAULT_VOICE));
  assert.ok(reg.resolve(VOLC_ARK_DEFAULT_VOICE));
  assert.equal(reg.resolve('unknown/voice'), undefined);

  assert.throws(() => reg.register({
    id: 'deepseek',
    name: 'Dup',
    voices: [{id: 'x', name: 'X'}],
    synthesize: async () => new Uint8Array([1]),
  }), /already registered/);
});

test('DeepSeek and Edge providers synthesize, cache atomically, and never log plaintext', async t => {
  const cacheRoot = path.join(tempDir(t), 'voice-cache');
  const fetchCalls = [];
  const logs = [];
  const fakeFetcher = async (url, init) => {
    fetchCalls.push({url, headers: init.headers, body: JSON.parse(init.body)});
    return new Response(Buffer.from('RIFF-fake-wav-audio'), {status: 200});
  };
  class FakeEdgeTTS {
    async generate(text, voice, opts) {
      return {audio: Buffer.from(`MP3:${voice}:${opts.rate}:${text.length}`)};
    }
  }
  const registry = createDefaultVoiceRegistry({
    resolveDeepseekKey: () => 'sk-fake-secret',
    fetcher: fakeFetcher,
    loadEdgeTts: async () => FakeEdgeTTS,
  });
  const service = createVoiceService({
    cacheRoot,
    registry,
    log: {
      info: msg => logs.push(msg),
      warn: msg => logs.push(msg),
    },
  });

  // 1. DeepSeek default voice (miss -> hit)
  const secretPhrase = '晚安主人明天见';
  const r1 = await service.synthesize({text: secretPhrase});
  assert.equal(r1.ok, true);
  assert.equal(r1.cached, false);
  assert.equal(r1.voice, DEEPSEEK_DEFAULT_VOICE);
  assert.equal(r1.contentType, 'audio/wav');
  assert.ok(fs.existsSync(r1.file));
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].body.voice_id, 'stella');
  assert.equal(fetchCalls[0].headers.authorization, 'Bearer sk-fake-secret');

  const r2 = await service.synthesize({text: secretPhrase});
  assert.equal(r2.ok, true);
  assert.equal(r2.cached, true);
  assert.equal(r2.file, r1.file);
  assert.equal(fetchCalls.length, 1);

  // 2. Edge voice with rate
  const r3 = await service.synthesize({text: '早上好呀', voice: EDGE_DEFAULT_VOICE, rate: '+10%'});
  assert.equal(r3.ok, true);
  assert.equal(r3.contentType, 'audio/mpeg');
  assert.ok(fs.readFileSync(r3.file, 'utf8').includes('zh-CN-XiaoyiNeural:+10%'));

  // Plaintext and API key must never appear in logs
  for (const line of logs) {
    assert.ok(!line.includes(secretPhrase));
    assert.ok(!line.includes('sk-fake-secret'));
  }
});

test('service enforces max text length, rate validation, missing key, queue bounds, and cache pruning', async t => {
  const cacheRoot = path.join(tempDir(t), 'voice-cache');
  const reg = createVoiceRegistry();
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let callCount = 0;

  reg.register({
    id: 'mock',
    name: 'Mock',
    format: 'wav',
    voices: [{id: 'v1', name: 'V1'}],
    async synthesize({text}) {
      callCount++;
      if (callCount === 1) await firstGate;
      return Buffer.from(`WAV-${text}`);
    },
  });

  const service = createVoiceService({
    cacheRoot,
    registry: reg,
    defaultVoice: 'mock/v1',
    maxQueue: 2,
    maxCacheFiles: 2,
  });

  assert.equal((await service.synthesize({text: '   '})).code, 'bad_request');
  assert.equal((await service.synthesize({text: '啊'.repeat(MAX_TEXT_CHARS + 1)})).code, 'text_too_long');
  assert.equal((await service.synthesize({text: 'ok', rate: 'fast'})).code, 'bad_request');
  assert.equal((await service.synthesize({text: 'ok', voice: 'mock/nope'})).code, 'voice_not_found');

  // Queue limit = 2: start 2 concurrent, 3rd must get voice_busy
  const p1 = service.synthesize({text: 'one'});
  const p2 = service.synthesize({text: 'two'});
  const r3 = await service.synthesize({text: 'three'});
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'voice_busy');

  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);

  // 3rd file triggers cache pruning to maxCacheFiles = 2
  const r4 = await service.synthesize({text: 'four'});
  assert.equal(r4.ok, true);
  const files = fs.readdirSync(cacheRoot).filter(f => !f.endsWith('.part'));
  assert.equal(files.length, 2);

  // Missing DeepSeek key surfaces tts_key_missing cleanly
  const noKeyReg = createDefaultVoiceRegistry({resolveDeepseekKey: () => ''});
  const noKeyService = createVoiceService({cacheRoot, registry: noKeyReg});
  const missingKeyRes = await noKeyService.synthesize({text: 'hello'});
  assert.equal(missingKeyRes.ok, false);
  assert.equal(missingKeyRes.code, 'tts_key_missing');
});

test('Volcengine Ark TTS logs usage.duration_ms and serves as automatic fallback when primary fails', async t => {
  const cacheRoot = path.join(tempDir(t), 'voice-cache-ark');
  const calls = [];
  const logs = [];
  const fakeFetcher = async (url, init) => {
    calls.push({url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : null});
    if (url.endsWith('/contents/generations')) {
      return new Response(JSON.stringify({
        id: 'cg-test-1',
        model: VOLC_ARK_TTS_MODEL,
        content: {audios: [{url: 'https://ark-acg.example.test/audio/sample.wav'}]},
        usage: {duration_ms: 2760, final_duration_ms: 2725},
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    return new Response(Buffer.from('RIFF-ark-wav-bytes'), {status: 200});
  };
  class FailingEdgeTTS {
    async generate() { throw Object.assign(Error('edge unavailable'), {code: 'tts_upstream_error'}); }
  }
  const registry = createDefaultVoiceRegistry({
    resolveVolcArkKey: () => 'sk-ark-sentinel',
    resolveVolcArkBaseUrl: () => 'https://ark.example.test/api/v3',
    fetcher: fakeFetcher,
    loadEdgeTts: async () => FailingEdgeTTS,
  });
  const service = createVoiceService({
    cacheRoot,
    registry,
    defaultVoice: 'edge/zh-CN-XiaoxiaoNeural',
    fallbackVoices: [VOLC_ARK_DEFAULT_VOICE],
    log: {info: msg => logs.push(msg), warn: msg => logs.push(msg)},
  });

  const res = await service.synthesize({text: '你好呀测试语音', rate: '+5%'});
  assert.equal(res.ok, true);
  assert.equal(res.voice, VOLC_ARK_DEFAULT_VOICE);
  assert.equal(res.fallbackFrom, 'edge/zh-CN-XiaoxiaoNeural');
  assert.equal(res.durationMs, 2760);
  assert.equal(res.usage.finalDurationMs, 2725);
  assert.equal(res.contentType, 'audio/wav');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://ark.example.test/api/v3/contents/generations');
  assert.equal(calls[0].body.model, VOLC_ARK_TTS_MODEL);
  assert.equal(calls[0].body.audio_config.speech_rate, 5);
  assert.ok(logs.some(line => line.includes('durationMs=2760')));
  assert.ok(logs.every(line => !line.includes('sk-ark-sentinel') && !line.includes('你好呀测试语音')));
});
