import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {compileAccessConfig} from '../../packages/access-control/config.js';
import {withHostControl} from '../access-control/host-config.mjs';
import {createOneBotPeer, waitForAcceptance, waitForOneBotTurn} from './onebot-peer.mjs';
import {startIsolatedGateway} from './isolated-gateway.mjs';
import {readFixtureJson} from './fixture-model.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const privateDir = dir => {fs.mkdirSync(dir, {recursive: true, mode: 0o700}); fs.chmodSync(dir, 0o700); return dir;};

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'kurumi-fallback-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

async function startStubServer(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {server.closeAllConnections?.(); server.close(resolve);}));
  return 'http://127.0.0.1:' + server.address().port + '/v1';
}

function sendCompletion(req, res, body, model, text) {
  const base = {id: 'fallback-fix-' + model, created: 1, model};
  const message = {role: 'assistant', content: text};
  if (!body.stream) {
    res.setHeader('content-type', 'application/json').end(JSON.stringify({
      ...base, object: 'chat.completion', choices: [{index: 0, message, finish_reason: 'stop'}],
    }));
    return;
  }
  const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({
    ...base, object: 'chat.completion.chunk', choices: [{index: 0, delta, finish_reason}],
  }) + '\n\n';
  res.setHeader('content-type', 'text/event-stream').end(chunk(message, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
}

async function gatewayFixture(t, root, providers, modelSpec, modelsAllowlist) {
  const owner = '810001';
  const token = randomBytes(16).toString('hex');
  const peer = await createOneBotPeer({token, botId: '1794511189', subjects: [owner]});
  t.after(() => peer.close());
  const workspace = privateDir(path.join(root, 'workspace'));
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'Synthetic fallback fixture.');
  for (const name of ['http-token', 'ws-token']) fs.writeFileSync(path.join(root, name), token, {mode: 0o600});
  return {peer, owner, token, ready: async () => {
    const gw = await startIsolatedGateway({repo: REPO, root, token, configure: () => withHostControl(compileAccessConfig({
      agents: {
        ownership: 'explicit',
        defaults: {workspace, model: modelSpec, models: modelsAllowlist, systemAgent: {agentId: 'main'}, compaction: {memoryFlush: {enabled: false}}},
        entries: {main: {workspace, model: modelSpec, tools: {allow: [], deny: ['read', 'write', 'edit', 'exec', 'process', 'message', 'sessions_spawn']}}},
      },
      models: {providers},
      channels: {'kurumi-qq': {
        enabled: true, httpUrl: peer.httpUrl, wsUrl: peer.wsUrl,
        httpTokenFile: path.join(root, 'http-token'), wsTokenFile: path.join(root, 'ws-token'),
        stateDir: path.join(root, 'channel'), mediaRoot: path.join(root, 'media'),
        inboundDebounceMs: 100, inboundDebounceMaxWaitMs: 300, testIngress: false, naturalSegments: false, dailySendLimit: 20,
      }},
      bindings: [{agentId: 'main', match: {channel: 'kurumi-qq', accountId: 'default'}}],
      plugins: {allow: ['kurumi-qq'], load: {paths: [path.join(REPO, 'chatbot/plugins/kurumi-qq')]}, entries: {'kurumi-qq': {enabled: true}}, slots: {memory: 'none'}},
      tools: {codeMode: false, web: {search: {enabled: false}, fetch: {enabled: false}}},
      session: {dmScope: 'per-channel-peer'},
      logging: {file: path.join(root, 'runtime.log')},
    }, {version: 1, revision: 1, subjects: [{qq: owner, kind: 'user', role: 'owner', enabled: true, permissions: {'chat.use': true, 'qq.reply': true}, mailRecipients: []}]}), REPO)});
    t.after(() => gw.close());
    await gw.ready();
    await waitForAcceptance(() => {peer.check(); return peer.connected();}, 'OneBot WebSocket connection', {timeoutMs: 20000});
  }};
}

test('runtime config separates high primary from max fallback, preserves ordered fallbacks and member inheritance', () => {
  const cfg = readJson(path.join(REPO, 'config/runtime.config.json'));
  const access = readJson(path.join(REPO, 'config/access-control.json'));
  const primary = 'cortex-high/gpt-6.1-sol';
  const expectedChain = ['deepseek/deepseek-flash', 'cortex/gpt-6.1-sol', 'cortex-gemini/gemini-4-neon'];
  assert.equal(cfg.agents.defaults.model.primary, primary);
  assert.deepEqual(cfg.agents.defaults.model.fallbacks, expectedChain);
  assert.deepEqual(cfg.agents.entries.main.model, cfg.agents.defaults.model);
  assert.equal(cfg.agents.defaults.models[primary]?.params?.thinking, 'high');
  assert.equal(cfg.agents.defaults.models['cortex/gpt-6.1-sol']?.params?.thinking, 'max');
  for (const key of ['baseUrl', 'api']) {
    assert.deepEqual(cfg.models.providers['cortex-high'][key], cfg.models.providers.cortex[key]);
  }
  assert.deepEqual(cfg.models.providers['cortex-high'].apiKey, {source: 'env', provider: 'default', id: 'CORTEX_API_KEY_2'});
  assert.deepEqual(cfg.models.providers.cortex.apiKey, {source: 'env', provider: 'default', id: 'CORTEX_API_KEY'});
  assert.equal(cfg.models.providers['cortex-high'].models[0].id, 'gpt-6.1-sol');
  assert(cfg.models.providers['cortex-high'].models[0].compat.supportedReasoningEfforts.includes('high'));
  assert.deepEqual(cfg.models.providers.cortex.models[0].compat.supportedReasoningEfforts, ['max']);
  for (const agent of [cfg.agents.defaults, cfg.agents.entries.main]) {
    assert.equal(agent.subagents.model, 'cortex/gpt-6.1-sol');
    assert.equal(agent.subagents.thinking, 'max');
  }
  for (const key of [primary, ...expectedChain]) {
    assert(Object.hasOwn(cfg.agents.defaults.models, key), `missing allowlist entry: ${key}`);
  }
  const gemini = cfg.models.providers['cortex-gemini'];
  assert.equal(gemini.baseUrl, 'https://cortexlane.net/v1');
  assert.equal(gemini.api, 'openai-completions');
  assert.deepEqual(gemini.apiKey, {source: 'env', provider: 'default', id: 'CORTEX_GEMINI_API_KEY'});
  assert.deepEqual(gemini.models.map(m => [m.id, m.reasoning]), [['gemini-4-neon', false]]);

  const compiled = compileAccessConfig(cfg, access);
  const memberEntry = Object.entries(compiled.agents.entries).find(([id]) => /^qq-user-\d+$/.test(id));
  assert(memberEntry, 'expected at least one compiled member agent');
  assert.deepEqual(memberEntry[1].model, compiled.agents.entries.main.model);
});

test('isolated gateway fails over from non-retryable primary error (402) to fallback 1 and delivers QQ reply', {timeout: 120000}, async t => {
  const root = tempRoot(t);
  let primaryHits = 0, fallbackHits = 0;
  const pUrl = await startStubServer(t, async (req, res) => {
    await readFixtureJson(req);
    primaryHits++;
    res.writeHead(402, {'content-type': 'application/json'}).end(JSON.stringify({error: {message: 'synthetic insufficient balance', type: 'insufficient_quota'}}));
  });
  const f1Url = await startStubServer(t, async (req, res) => {
    const body = await readFixtureJson(req);
    fallbackHits++;
    sendCompletion(req, res, body, 'fb1-chat', 'Synthetic reply from fallback 1');
  });
  const fix = await gatewayFixture(t, root, {
    p: {baseUrl: pUrl, apiKey: 'sk-p', api: 'openai-completions', models: [{id: 'p-chat', name: 'P', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 1024}]},
    fb1: {baseUrl: f1Url, apiKey: 'sk-f1', api: 'openai-completions', models: [{id: 'fb1-chat', name: 'FB1', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 1024}]},
  }, {primary: 'p/p-chat', fallbacks: ['fb1/fb1-chat']}, {'p/p-chat': {}, 'fb1/fb1-chat': {}});
  await fix.ready();
  const key = await fix.peer.send(fix.peer.message(fix.owner, 'Synthetic ping'));
  const receipts = await waitForOneBotTurn(path.join(root, 'channel'), [key], {timeoutMs: 45000, status: ['completed', 'failed'], check: fix.peer.check});
  assert.equal(receipts[0].status, 'completed');
  assert(primaryHits >= 1, 'primary should be attempted first');
  assert.equal(fallbackHits, 1, 'fallback 1 should serve once');
  const sentTexts = fix.peer.sends.flatMap(entry => entry.message.filter(seg => seg.type === 'text').map(seg => seg.data.text));
  assert(sentTexts.some(text => text.includes('Synthetic reply from fallback 1')));
});

test('isolated gateway keeps distinct high/max routes for the same model and cascades across 402 -> long 429 -> completions fallback', {timeout: 120000}, async t => {
  const root = tempRoot(t);
  let pHits = 0, fb1Hits = 0, fb2Hits = 0;
  const attempts = [];
  const pUrl = await startStubServer(t, async (req, res) => {
    const body = await readFixtureJson(req);
    attempts.push({provider: 'p', model: body.model, effort: body.reasoning?.effort});
    pHits++;
    res.writeHead(402, {'content-type': 'application/json'}).end(JSON.stringify({error: {message: 'primary billing exhausted', type: 'insufficient_quota'}}));
  });
  const fb1Url = await startStubServer(t, async (req, res) => {
    const body = await readFixtureJson(req);
    attempts.push({provider: 'fb1', model: body.model, effort: body.reasoning?.effort});
    fb1Hits++;
    res.writeHead(429, {'content-type': 'application/json', 'retry-after': '120'}).end(JSON.stringify({error: {message: 'rate limit on responses', type: 'rate_limit_error'}}));
  });
  const fb2Url = await startStubServer(t, async (req, res) => {
    const body = await readFixtureJson(req);
    fb2Hits++;
    sendCompletion(req, res, body, 'fb2-chat', 'Synthetic reply from fallback 2');
  });
  const fix = await gatewayFixture(t, root, {
    p: {baseUrl: pUrl, apiKey: 'sk-p', api: 'openai-responses', models: [{id: 'gpt-6.1-sol', name: 'P', reasoning: true, input: ['text'], contextWindow: 64000, maxTokens: 1024, compat: {supportsReasoningEffort: true, supportedReasoningEfforts: ['high', 'max']}}]},
    fb1: {baseUrl: fb1Url, apiKey: 'sk-f1', api: 'openai-responses', models: [{id: 'gpt-6.1-sol', name: 'FB1', reasoning: true, input: ['text'], contextWindow: 64000, maxTokens: 1024, compat: {supportsReasoningEffort: true, supportedReasoningEfforts: ['max']}}]},
    fb2: {baseUrl: fb2Url, apiKey: 'sk-f2', api: 'openai-completions', models: [{id: 'fb2-chat', name: 'FB2', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 1024}]},
  }, {primary: 'p/gpt-6.1-sol', fallbacks: ['fb1/gpt-6.1-sol', 'fb2/fb2-chat']}, {
    'p/gpt-6.1-sol': {params: {thinking: 'high'}},
    'fb1/gpt-6.1-sol': {params: {thinking: 'max'}},
    'fb2/fb2-chat': {},
  });
  await fix.ready();
  const key = await fix.peer.send(fix.peer.message(fix.owner, 'Synthetic cascade ping'));
  const receipts = await waitForOneBotTurn(path.join(root, 'channel'), [key], {timeoutMs: 45000, status: ['completed', 'failed'], check: fix.peer.check});
  assert.equal(receipts[0].status, 'completed');
  assert(pHits >= 1 && fb1Hits >= 1, `expected attempts on p and fb1, got p=${pHits}, fb1=${fb1Hits}`);
  assert.equal(fb2Hits, 1);
  assert.deepEqual(attempts, [
    {provider: 'p', model: 'gpt-6.1-sol', effort: 'high'},
    {provider: 'fb1', model: 'gpt-6.1-sol', effort: 'max'},
  ]);
  const sentTexts = fix.peer.sends.flatMap(entry => entry.message.filter(seg => seg.type === 'text').map(seg => seg.data.text));
  assert(sentTexts.some(text => text.includes('Synthetic reply from fallback 2')));
});
