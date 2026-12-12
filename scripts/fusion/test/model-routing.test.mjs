// Offline tests for Layer 2 config/model-routing.json validator, compiler and sync-config guard.
// Contract: config/README.md
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {
  compileModelRouting,
  diffRoutingAgainstRuntime,
  extractRoutingEnvRefs,
  validateModelRouting,
} from '../lib/model-routing.mjs';
import {syncRouting} from '../sync-routing.mjs';
import {syncConfig} from '../sync-config.mjs';

const REPO = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function captureLog() {
  const lines = [];
  return {
    text: () => lines.join('\n'),
    log: (...a) => lines.push(a.join(' ')),
    error: (...a) => lines.push(a.join(' ')),
  };
}

test('repo config/model-routing.json is valid and 100% aligned with config/runtime.config.json', () => {
  const routing = JSON.parse(fs.readFileSync(path.join(REPO, 'config/model-routing.json'), 'utf8'));
  const runtimeCfg = JSON.parse(fs.readFileSync(path.join(REPO, 'config/runtime.config.json'), 'utf8'));
  validateModelRouting(routing);
  const {aligned, diffs} = diffRoutingAgainstRuntime(runtimeCfg, routing);
  assert.equal(aligned, true, `unexpected diffs: ${JSON.stringify(diffs)}`);
});

test('compileModelRouting supports baseUrlEnv (${BASEURL1}) and updates all bound slots', () => {
  const baseRuntime = JSON.parse(fs.readFileSync(path.join(REPO, 'config/runtime.config.json'), 'utf8'));
  const routing = {
    version: 1,
    channels: {
      relay1: {
        baseUrlEnv: 'BASEURL1',
        api: 'openai-responses',
        apiKeyEnv: 'BASEURL1_APIKEY1',
        models: [{id: 'model-a', name: 'Model A', reasoning: true, input: ['text', 'image'], contextWindow: 256000, maxTokens: 32000}],
      },
      relay2: {
        baseUrl: 'https://relay2.example.test/v3',
        api: 'openai-completions',
        apiKeyEnv: 'BASEURL2_APIKEY1',
        models: [{id: 'model-b', name: 'Model B', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384}],
      },
    },
    slots: {
      chat: {
        primary: 'relay1/model-a',
        fallbacks: ['relay2/model-b'],
        modelParams: {'relay1/model-a': {thinking: 'high'}, 'relay2/model-b': {}},
      },
      subagents: {model: 'relay1/model-a', thinking: 'max'},
      proactive: {model: 'relay1/model-a', fallbacks: ['relay2/model-b']},
      memory: {organizerModel: 'relay2/model-b'},
      media: {visionModel: 'relay2/model-b'},
      voice: {defaultVoice: 'edge/zh-CN-XiaoyiNeural', dailyLimit: 30, maxTextChars: 280},
      papers: {credentialMap: {OPENAI_API_KEY1_014: 'BASEURL1_APIKEY1'}},
    },
  };

  const compiled = compileModelRouting(baseRuntime, routing);
  assert.equal(compiled.models.providers.relay1.baseUrl, '${BASEURL1}');
  assert.deepEqual(compiled.models.providers.relay1.apiKey, {source: 'env', provider: 'default', id: 'BASEURL1_APIKEY1'});
  assert.equal(compiled.models.providers.relay2.baseUrl, 'https://relay2.example.test/v3');
  assert.equal(compiled.agents.defaults.model.primary, 'relay1/model-a');
  assert.deepEqual(compiled.agents.entries.main.model.fallbacks, ['relay2/model-b']);
  assert.equal(compiled.agents.entries.main.subagents.model, 'relay1/model-a');
  assert.equal(compiled.plugins.entries['kurumi-host-control'].config.proactive.model, 'relay1/model-a');
  assert.equal(compiled.plugins.entries['kurumi-memory'].config.system.organizerModel, 'relay2/model-b');
  assert.equal(compiled.plugins.entries['kurumi-media'].config.schedule.visionModel, 'relay2/model-b');
  assert.equal(compiled.channels['kurumi-qq'].voice.defaultVoice, 'edge/zh-CN-XiaoyiNeural');
  assert.equal(compiled.channels['kurumi-qq'].voice.dailyLimit, 30);

  // Unrelated runtime sections (tools, browser) stay intact
  assert.deepEqual(compiled.tools, baseRuntime.tools);
  assert.deepEqual(compiled.browser, baseRuntime.browser);

  const refs = extractRoutingEnvRefs(routing);
  assert.deepEqual(refs.urlKeys, ['BASEURL1']);
  assert.deepEqual(refs.runtimeRequiredKeys, ['BASEURL1', 'BASEURL1_APIKEY1', 'BASEURL2_APIKEY1']);
  assert.deepEqual(refs.paperCredentialMap, {OPENAI_API_KEY1_014: 'BASEURL1_APIKEY1'});
});

test('validateModelRouting rejects dangling refs and malformed channels', () => {
  const valid = {
    version: 1,
    channels: {
      c1: {baseUrlEnv: 'BASEURL1', api: 'openai-completions', apiKeyEnv: 'BASEURL1_APIKEY1', models: [{id: 'm1'}]},
    },
    slots: {chat: {primary: 'c1/m1', fallbacks: []}},
  };
  validateModelRouting(valid);

  // Both baseUrl and baseUrlEnv
  const bothUrls = structuredClone(valid);
  bothUrls.channels.c1.baseUrl = 'https://a.invalid/v1';
  assert.throws(() => validateModelRouting(bothUrls), /exactly one of baseUrl or baseUrlEnv/u);

  // Dangling fallback ref
  const badFallback = structuredClone(valid);
  badFallback.slots.chat.fallbacks = ['c1/nonexistent'];
  assert.throws(() => validateModelRouting(badFallback), /unknown model/u);

  // Unsupported API
  const badApi = structuredClone(valid);
  badApi.channels.c1.api = 'legacy-unknown';
  assert.throws(() => validateModelRouting(badApi), /unsupported api/u);
});

test('syncRouting --apply updates runtime.config.json and syncConfig blocks when routing drifted', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-routing-sync-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const repoRoot = path.join(root, 'repo');
  const stateRoot = path.join(root, 'runtime');
  fs.mkdirSync(path.join(repoRoot, 'config'), {recursive: true});
  fs.mkdirSync(stateRoot, {recursive: true, mode: 0o700});

  const baseRuntime = JSON.parse(fs.readFileSync(path.join(REPO, 'config/runtime.config.json'), 'utf8'));
  const access = JSON.parse(fs.readFileSync(path.join(REPO, 'config/access-control.json'), 'utf8'));
  const routing = JSON.parse(fs.readFileSync(path.join(REPO, 'config/model-routing.json'), 'utf8'));

  fs.writeFileSync(path.join(repoRoot, 'config/runtime.config.json'), JSON.stringify(baseRuntime, null, 2));
  fs.writeFileSync(path.join(repoRoot, 'config/access-control.json'), JSON.stringify(access, null, 2));
  fs.writeFileSync(path.join(stateRoot, 'openclaw.json'), JSON.stringify(baseRuntime, null, 2));

  // Edit routing table (switch voice default) without compiling runtime.config.json yet
  routing.slots.voice.defaultVoice = 'edge/zh-CN-XiaoyiNeural';
  fs.writeFileSync(path.join(repoRoot, 'config/model-routing.json'), JSON.stringify(routing, null, 2));

  // syncConfig must refuse while model-routing.json differs from runtime.config.json
  const logGuard = captureLog();
  assert.equal(syncConfig({repoRoot, stateRoot, rollbackRoot: path.join(root, 'rb'), args: [], log: logGuard}), 1);
  assert.match(logGuard.text(), /model-routing\.json differs from config\/runtime\.config\.json/u);

  // syncRouting --apply updates runtime.config.json
  const logApply = captureLog();
  assert.equal(syncRouting({repoRoot, args: ['--apply'], log: logApply}), 0);
  const updated = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/runtime.config.json'), 'utf8'));
  assert.equal(updated.channels['kurumi-qq'].voice.defaultVoice, 'edge/zh-CN-XiaoyiNeural');

  // Now syncRouting --check passes
  const logCheck = captureLog();
  assert.equal(syncRouting({repoRoot, args: [], log: logCheck}), 0);
  assert.match(logCheck.text(), /model-routing in sync/u);
});

test('disabled channels keep route and extraEnvKeys reserved without entering active providers', () => {
  const routing = JSON.parse(fs.readFileSync(path.join(REPO, 'config/model-routing.json'), 'utf8'));
  const baseRuntime = JSON.parse(fs.readFileSync(path.join(REPO, 'config/runtime.config.json'), 'utf8'));
  const compiled = compileModelRouting(baseRuntime, routing);

  assert.equal(Object.hasOwn(compiled.models.providers, 'cortex'), false);
  assert.ok(Object.hasOwn(compiled.models.providers, 'volc-ark'));
  assert.ok(Object.hasOwn(compiled.models.providers, 'naiccc-1'));
  assert.ok(Object.hasOwn(compiled.models.providers, 'naiccc-2'));

  const refs = extractRoutingEnvRefs(routing);
  assert.equal(refs.runtimeRequiredKeys.includes('BASEURL3_APIKEY1'), false);
  assert.equal(refs.runtimeRequiredKeys.includes('BASEURL3_APIKEY2'), false);
  assert.deepEqual(refs.reservedKeys, ['BASEURL3', 'BASEURL3_APIKEY1', 'BASEURL3_APIKEY2']);
  assert.deepEqual(refs.urlKeys, ['BASEURL1', 'BASEURL2', 'BASEURL3']);
});
