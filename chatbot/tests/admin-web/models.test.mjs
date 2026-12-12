// Offline HTTP & CLI tests for /api/models and scripts/fusion/model-map.mjs.
// Uses synthetic fixtures and synthetic secret sentinels only. Contract: docs/33_Fusion后端Web界面.md
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {fixture} from './fixture.mjs';

const REPO = fileURLToPath(new URL('../../..', import.meta.url));

function writeJson(root, relative, data) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', {mode: 0o600});
}

function populateSyntheticConfig(f, {drift = false} = {}) {
  const sourceCfg = {
    agents: {
      defaults: {
        model: {
          primary: 'alpha/model-main',
          fallbacks: ['beta/model-fb1', 'alpha-max/model-main', 'gamma/model-fb3'],
        },
        models: {
          'alpha/model-main': {params: {thinking: 'high'}},
          'beta/model-fb1': {},
          'alpha-max/model-main': {params: {thinking: 'max'}},
          'gamma/model-fb3': {},
        },
        subagents: {model: 'alpha-max/model-main', thinking: 'max'},
      },
      entries: {
        main: {
          workspace: path.join(f.runtime, 'workspace'),
          model: {
            primary: 'alpha/model-main',
            fallbacks: ['beta/model-fb1', 'alpha-max/model-main', 'gamma/model-fb3'],
          },
          subagents: {model: 'alpha-max/model-main', thinking: 'max'},
          tools: {alsoAllow: ['fixture_tool']},
        },
      },
    },
    models: {
      providers: {
        alpha: {
          baseUrl: 'https://alpha.example.test/v1',
          api: 'openai-responses',
          apiKey: {source: 'env', provider: 'default', id: 'ALPHA_HIGH_API_KEY'},
          models: [{id: 'model-main', name: 'Alpha Main High', reasoning: true, input: ['text', 'image'], contextWindow: 272000, maxTokens: 32000}],
        },
        beta: {
          baseUrl: 'https://beta.example.test/v3',
          api: 'openai-completions',
          apiKey: {source: 'env', provider: 'default', id: 'BETA_API_KEY'},
          models: [{id: 'model-fb1', name: 'Beta Flash', reasoning: true, input: ['text', 'image'], contextWindow: 1048576, maxTokens: 32768}],
        },
        'alpha-max': {
          baseUrl: 'https://alpha.example.test/v1',
          api: 'openai-responses',
          apiKey: {source: 'env', provider: 'default', id: 'ALPHA_MAX_API_KEY'},
          models: [{id: 'model-main', name: 'Alpha Main Max', reasoning: true, input: ['text', 'image'], contextWindow: 272000, maxTokens: 32000, compat: {supportedReasoningEfforts: ['max']}}],
        },
        gamma: {
          baseUrl: 'https://gamma.example.test/v1',
          api: 'openai-completions',
          apiKey: {source: 'env', provider: 'default', id: 'GAMMA_MISSING_KEY'},
          models: [{id: 'model-fb3', name: 'Gamma Fast', reasoning: false, input: ['text'], contextWindow: 1000000, maxTokens: 32768}],
        },
        deepseek: {
          baseUrl: 'https://api.deepseek.com',
          api: 'openai-completions',
          apiKey: {source: 'env', provider: 'default', id: 'DEEPSEEK_API_KEY'},
          models: [{id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: true, input: ['text'], contextWindow: 1048576, maxTokens: 32768}],
        },
      },
    },
    gateway: {mode: 'local', bind: 'loopback', port: 18890, auth: {mode: 'token', token: '${OPENCLAW_GATEWAY_TOKEN}'}},
    channels: {
      'kurumi-qq': {
        enabled: true,
        voice: {defaultVoice: 'deepseek/stella', dailyLimit: 20, maxTextChars: 300},
      },
    },
    tools: {
      web: {
        search: {enabled: true, provider: 'tavily'},
        fetch: {enabled: true, useTrustedEnvProxy: true, maxChars: 15000},
      },
    },
    skills: {
      entries: {
        'openai-whisper-api': {enabled: false},
        'sherpa-onnx-tts': {enabled: false},
      },
    },
    plugins: {
      allow: ['kurumi-host-control', 'kurumi-memory', 'kurumi-media', 'kurumi-papers', 'personal-weather', 'kurumi-mail', 'kurumi-flights', 'tavily'],
      entries: {
        'kurumi-host-control': {
          enabled: true,
          config: {proactive: {enabled: true, notifyEnabled: true, model: 'alpha-max/model-main', fallbackModels: ['beta/model-fb1']}},
        },
        'kurumi-memory': {
          enabled: true,
          config: {continuityStoreAdapter: 'records-sqlite', system: {organizer: false, organizerModel: 'beta/model-fb1'}},
        },
        'kurumi-media': {
          enabled: true,
          config: {
            bilibili: {speechModelPath: '/synthetic/models/whisper-tiny'},
            schedule: {enabled: false, paused: true, visionModel: 'beta/model-fb1'},
          },
        },
        'kurumi-papers': {
          enabled: true,
          config: {liveTranslationEnabled: true, publicPdfFetchMode: 'trusted_env_proxy', credentialsFile: path.join(f.runtime, 'paper-credentials.json')},
        },
        'personal-weather': {
          enabled: true,
          config: {apiHost: '${QWEATHER_API_HOST}', apiKey: {source: 'env', provider: 'default', id: 'QWEATHER_API_KEY'}},
        },
        'kurumi-mail': {enabled: true, config: {}},
        'kurumi-flights': {enabled: true, config: {}},
        tavily: {enabled: true},
      },
    },
  };

  const runtimeCfg = structuredClone(sourceCfg);
  if (drift) {
    runtimeCfg.agents.entries.main.model.primary = 'beta/model-fb1';
  }

  writeJson(f.source, 'config/runtime.config.json', sourceCfg);
  writeJson(f.runtime, 'openclaw.json', runtimeCfg);
  writeJson(f.source, 'chatbot/plugins/kurumi-papers/python/profiles.json', {
    defaultProvider: 'deepseek',
    providers: [{
      provider: 'deepseek', channel: 'official', protocol: 'responses', baseUrl: 'https://api.deepseek.com',
      defaultModel: 'deepseek-flash', defaultEffort: 'high',
      models: {'deepseek-flash': ['low', 'high']}, credentialIds: ['DEEPSEEK_API_KEY'],
    }],
  });

  // Copy real voice-tts package into synthetic source so catalog listing is covered offline.
  fs.cpSync(path.join(REPO, 'chatbot/packages/voice-tts'), path.join(f.source, 'chatbot/packages/voice-tts'), {recursive: true});

  const secrets = {
    OPENCLAW_GATEWAY_TOKEN: 'sentinel-gw-token-998877',
    ALPHA_HIGH_API_KEY: 'sk-sentinel-alpha-high-11111',
    BETA_API_KEY: 'sk-sentinel-beta-22222',
    ALPHA_MAX_API_KEY: 'sk-sentinel-alpha-max-33333',
    DEEPSEEK_API_KEY: 'sk-sentinel-deepseek-44444',
    TAVILY_API_KEY: 'tvly-sentinel-55555',
    QWEATHER_API_KEY: 'qw-sentinel-66666',
    QWEATHER_API_HOST: 'weather.example.test',
    AI_VARIFLIGHT_KEY: 'vf-ai-sentinel-77777',
    CMCP_VARIFLIGHT_KEY: '   ',
    KURUMI_MAIL_USER: 'owner-secret-mail@example.test',
    KURUMI_MAIL_AUTH_CODE: 'mail-auth-sentinel-88888',
    HTTP_PROXY: 'http://proxyuser:proxypass999@127.0.0.1:7897',
    HTTPS_PROXY: 'http://127.0.0.1:7897',
    NO_PROXY: '127.0.0.1,localhost',
    http_proxy: 'http://127.0.0.1:7897',
    https_proxy: 'http://127.0.0.1:7897',
    no_proxy: '127.0.0.1,localhost',
    LEFTOVER_OLD_KEY: 'sk-sentinel-orphan-00000',
  };
  writeJson(f.runtime, 'runtime-env.json', secrets);
  writeJson(f.runtime, 'paper-credentials.json', {DEEPSEEK_API_KEY: 'sk-sentinel-paper-ds-66666'});

  return {
    forbiddenSubstrings: [
      'sentinel-gw-token-998877',
      'sk-sentinel-alpha-high-11111',
      'sk-sentinel-beta-22222',
      'sk-sentinel-alpha-max-33333',
      'sk-sentinel-deepseek-44444',
      'tvly-sentinel-55555',
      'qw-sentinel-66666',
      'vf-ai-sentinel-77777',
      'owner-secret-mail@example.test',
      'mail-auth-sentinel-88888',
      'proxyuser',
      'proxypass999',
      'sk-sentinel-orphan-00000',
      'sk-sentinel-paper-ds-66666',
    ],
  };
}

test('GET /api/models requires auth, maps 1+3 chain, reverse lookups, proxy redaction and leaks zero secrets', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const {forbiddenSubstrings} = populateSyntheticConfig(f, {drift: true});

  assert.equal((await f.call('/api/models')).status, 401);
  const api = await f.session();
  const res = await api('/models');
  assert.equal(res.status, 200);
  const body = res.body;
  const serialized = JSON.stringify(body);

  // Strict zero-secret assertion
  for (const secret of forbiddenSubstrings) {
    assert.equal(serialized.includes(secret), false, `secret leaked in /api/models: ${secret}`);
  }

  // Drift detection
  assert.equal(body.aligned, false);
  assert.ok(body.drift.some(d => d.label === '主力模型' && d.source === 'alpha/model-main' && d.runtime === 'beta/model-fb1'));

  // 1 primary + 3 fallbacks
  assert.equal(body.chatChain.length, 4);
  assert.equal(body.chatChain[0].slot, 'primary');
  assert.equal(body.chatChain[0].modelRef, 'alpha/model-main');
  assert.equal(body.chatChain[0].thinking, 'high');
  assert.equal(body.chatChain[0].envKey, 'ALPHA_HIGH_API_KEY');
  assert.equal(body.chatChain[0].envState, 'set');
  assert.equal(body.chatChain[3].envKey, 'GAMMA_MISSING_KEY');
  assert.equal(body.chatChain[3].envState, 'missing');

  // Reverse lookup on shared beta provider & key
  const betaProvider = body.providers.find(p => p.id === 'beta');
  assert.ok(betaProvider);
  assert.equal(betaProvider.usedBy.length, 4);
  const betaKey = body.env.keys.find(k => k.key === 'BETA_API_KEY');
  assert.equal(betaKey.state, 'set');
  assert.equal(betaKey.sensitive, true);
  assert.equal(betaKey.displayValue, null);
  assert.equal(betaKey.usedBy.length, 4);

  // Missing, empty and orphan key detection
  assert.equal(body.env.keys.find(k => k.key === 'GAMMA_MISSING_KEY').state, 'missing');
  assert.equal(body.env.keys.find(k => k.key === 'CMCP_VARIFLIGHT_KEY').state, 'empty');
  assert.equal(body.env.keys.find(k => k.key === 'LEFTOVER_OLD_KEY').orphan, true);
  assert.equal(body.summary.envMissingCount, 1);
  assert.equal(body.summary.envOrphanCount, 1);

  // Proxy sanitization and non-secret host display
  const httpProxy = body.env.keys.find(k => k.key === 'HTTP_PROXY');
  assert.equal(httpProxy.sensitive, false);
  assert.equal(httpProxy.hasAuth, true);
  assert.equal(httpProxy.displayValue, 'http://***@127.0.0.1:7897');
  const qHost = body.env.keys.find(k => k.key === 'QWEATHER_API_HOST');
  assert.equal(qHost.sensitive, false);
  assert.equal(qHost.displayValue, 'weather.example.test');

  // Mail user stays redacted
  const mailUser = body.env.keys.find(k => k.key === 'KURUMI_MAIL_USER');
  assert.equal(mailUser.sensitive, true);
  assert.equal(mailUser.displayValue, null);

  // Voice & papers
  assert.equal(body.voice.defaultVoice, 'deepseek/stella');
  assert.equal(body.voice.autoFallback, false);
  assert.deepEqual(body.voice.providers.map(v => v.id), ['deepseek', 'edge', 'volc-ark']);
  assert.equal(body.papers.available, true);
  assert.equal(body.papers.providers[0].credentialIds[0].state, 'set');
});

test('model-map CLI outputs bidirectional summary without leaking any secrets', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const {forbiddenSubstrings} = populateSyntheticConfig(f, {drift: false});

  const textOut = execFileSync(process.execPath, [
    path.join(REPO, 'scripts/fusion/model-map.mjs'),
    '--source', f.source,
    '--runtime', f.runtime,
  ], {encoding: 'utf8', timeout: 8000});

  assert.match(textOut, /主对话模型链 \(1 主力 \+ 3 Fallback\)/u);
  assert.match(textOut, /BETA_API_KEY/u);
  assert.match(textOut, /http:\/\/\*\*\*@127\.0\.0\.1:7897/u);
  for (const secret of forbiddenSubstrings) {
    assert.equal(textOut.includes(secret), false, `secret leaked in CLI text output: ${secret}`);
  }

  const jsonOut = execFileSync(process.execPath, [
    path.join(REPO, 'scripts/fusion/model-map.mjs'),
    '--source', f.source,
    '--runtime', f.runtime,
    '--json',
  ], {encoding: 'utf8', timeout: 8000});
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.aligned, true);
  for (const secret of forbiddenSubstrings) {
    assert.equal(jsonOut.includes(secret), false, `secret leaked in CLI json output: ${secret}`);
  }
});

test('install-admin-web.mjs and stack.mjs keep identical release file lists including models.mjs', () => {
  const installer = fs.readFileSync(path.join(REPO, 'scripts/fusion/install-admin-web.mjs'), 'utf8');
  const stack = fs.readFileSync(path.join(REPO, 'scripts/fusion/stack.mjs'), 'utf8');
  const extract = src => {
    const match = /const files = \[([\s\S]*?)\]\.map/u.exec(src);
    assert.ok(match, 'files list not found');
    return [...match[1].matchAll(/'([^']+)'/gu)].map(m => m[1]);
  };
  const a = extract(installer);
  const b = extract(stack);
  assert.deepEqual(a, b);
  assert.ok(a.includes('chatbot/admin-web/models.mjs'));
});

test('GET /api/models resolves ${BASEURL1} env-referenced baseUrl with auth redaction and no orphan flag', async t => {
  const f = await fixture();
  t.after(() => f.close());
  populateSyntheticConfig(f, {drift: false});
  const cfgPath = path.join(f.source, 'config/runtime.config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.models.providers.alpha.baseUrl = '${BASEURL1}';
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  fs.writeFileSync(path.join(f.runtime, 'openclaw.json'), JSON.stringify(cfg, null, 2));
  const envPath = path.join(f.runtime, 'runtime-env.json');
  const env = JSON.parse(fs.readFileSync(envPath, 'utf8'));
  env.BASEURL1 = 'https://relayuser:relaypass@relay1.example.test/v1';
  fs.writeFileSync(envPath, JSON.stringify(env, null, 2), {mode: 0o600});

  const api = await f.session();
  const res = await api('/models');
  assert.equal(res.status, 200);
  const raw = JSON.stringify(res.body);
  assert.equal(raw.includes('relayuser'), false);
  assert.equal(raw.includes('relaypass'), false);
  const alpha = res.body.providers.find(p => p.id === 'alpha');
  assert.equal(alpha.baseUrlEnv, 'BASEURL1');
  assert.equal(alpha.baseUrl, 'https://***@relay1.example.test/v1 (${BASEURL1})');
  const urlRow = res.body.env.keys.find(k => k.key === 'BASEURL1');
  assert.equal(urlRow.group, 'model');
  assert.equal(urlRow.orphan, false);
  assert.equal(urlRow.sensitive, false);
  assert.equal(urlRow.displayValue, 'https://***@relay1.example.test/v1');
});
