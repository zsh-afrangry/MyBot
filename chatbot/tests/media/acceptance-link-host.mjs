// Launches a temporary Gateway, deterministic model and loopback OneBot.
// Every Bilibili result is synthetic. No internet or production state is used.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {compileAccessConfig} from '../../packages/access-control/config.js';
import {readLogEvents} from './log-evidence.mjs';
import {ownerPolicy} from '../access-control/fixtures.mjs';
import {withHostControl} from '../access-control/host-config.mjs';
import {captureDialogueEvidence} from '../acceptance/dialogue-evidence.mjs';
import {FIXTURE_CONTEXT_WINDOW, readFixtureJson} from '../acceptance/fixture-model.mjs';
import {startIsolatedGateway} from '../acceptance/isolated-gateway.mjs';
import {createOneBotPeer, textOfSend, waitForAcceptance, waitForOneBotTurn} from '../acceptance/onebot-peer.mjs';
import {scenarioProgress, scenarioSignal} from '../acceptance/scenario-lifecycle.mjs';
import {restrictedId, shortUrl, subtitleFact, videoId, visualFact, visualId} from './fixture.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const out = process.argv[3];
assert(process.argv.length === 4 && process.argv[2] === '--out' && path.isAbsolute(out)
  && path.resolve(out).startsWith(path.resolve(repo, 'test-output') + path.sep) && !fs.existsSync(out));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-media-dialogue-'));
const owner = '810101', bot = '810102', token = randomBytes(24).toString('hex');
const workspace = path.join(root, 'workspace'), channel = path.join(root, 'channel');
const report = {passed: false, cases: [], requests: 0};
let active, gateway, model, peer, modelError, step = 'gateway-start';

function complete(response, request, message) {
  const reason = message.tool_calls ? 'tool_calls' : 'stop';
  const base = {id: 'media-fixture', created: 1, model: 'fixture'};
  if (!request.stream) return response.setHeader('content-type', 'application/json').end(JSON.stringify({
    ...base, object: 'chat.completion', choices: [{index: 0, message, finish_reason: reason}],
  }));
  const delta = message.tool_calls ? {...message, tool_calls: message.tool_calls.map((call, index) => ({...call, index}))} : message;
  const chunk = (value, finish) => 'data: ' + JSON.stringify({...base, object: 'chat.completion.chunk',
    choices: [{index: 0, delta: value, finish_reason: finish}]}) + '\n\n';
  response.setHeader('content-type', 'text/event-stream').end(chunk(delta, null) + chunk({}, reason) + 'data: [DONE]\n\n');
}

async function respond(req, res) {
  try {
    assert(active && ++report.requests <= 30, 'Unexpected model request');
    const request = await readFixtureJson(req);
    if (active.calls++ === 0) return complete(res, request, {role: 'assistant', content: null, tool_calls: [{
      id: 'media_call_' + report.requests, type: 'function',
      function: {name: 'kurumi_media', arguments: JSON.stringify({action: 'read', url: active.url})},
    }]});
    const toolResult = request.messages.findLast(message => message.role === 'tool')?.content;
    assert(toolResult && JSON.stringify(toolResult).includes(active.expected), 'Expected media tool result absent');
    if (active.fact) assert(JSON.stringify(toolResult).includes(active.fact), 'Missing content evidence');
    complete(res, request, {role: 'assistant', content: active.reply});
  } catch (error) {
    modelError = error.message;
    res.writeHead(400).end('{"error":{"message":"media_fixture_model_failed"}}');
  }
}

try {
  scenarioProgress(step, 'started', 'environment');
  const fixturePlugin = path.join(root, 'media-plugin');
  for (const dir of [workspace, channel, path.join(root, 'media'), fixturePlugin]) fs.mkdirSync(dir, {mode: 0o700});
  const plugin = path.join(repo, 'chatbot/plugins/kurumi-media');
  for (const file of ['package.json', 'openclaw.plugin.json']) fs.copyFileSync(path.join(plugin, file), path.join(fixturePlugin, file));
  const pluginUrl = pathToFileURL(path.join(plugin, 'index.js')).href;
  const fixtureUrl = new URL('./fixture.mjs', import.meta.url).href;
  const runId = randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(fixturePlugin, 'index.js'), 'import {createMediaPlugin} from ' + JSON.stringify(pluginUrl)
    + '; import {mediaFixture} from ' + JSON.stringify(fixtureUrl) + '; export default createMediaPlugin({connector:mediaFixture(),'
    + 'scheduleFactory:({media,emit})=>({getControl:()=>({enabled:true,intervalMs:60000}),'
    + 'async runWindow({signal}){const result=await media.discover({signal});emit({source:"media",kind:"media.timer",'
    + 'correlation:{runId:' + JSON.stringify(runId) + '},data:{status:result.status,candidateCount:result.items?.length}});}})});');
  fs.writeFileSync(path.join(root, 'token'), token, {mode: 0o600});
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'Use kurumi_media for Bilibili URLs. Cite only actual evidence.');
  peer = await createOneBotPeer({token, botId: bot, subjects: [owner]});
  model = http.createServer(respond).listen(0, '127.0.0.1');
  await once(model, 'listening');
  const policy = ownerPolicy(owner);
  const names = ['kurumi-qq', 'kurumi-media'];
  const config = withHostControl(compileAccessConfig({
    models: {catalogRefresh: {enabled: false}, providers: {fixture: {
      baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', api: 'openai-completions', apiKey: 'synthetic',
      models: [{id: 'fixture', name: 'fixture', reasoning: false, input: ['text'], contextWindow: FIXTURE_CONTEXT_WINDOW, maxTokens: 1200}],
    }}},
    agents: {ownership: 'explicit', defaults: {workspace, systemAgent: {agentId: 'main'}, model: {primary: 'fixture/fixture'},
    }, entries: {main: {workspace, tools: {profile: 'full', allow: ['kurumi_media']}}}},
    channels: {'kurumi-qq': {enabled: true, httpUrl: peer.httpUrl, wsUrl: peer.wsUrl,
      httpTokenFile: path.join(root, 'token'), wsTokenFile: path.join(root, 'token'), stateDir: channel,
      mediaRoot: path.join(root, 'media'), testIngress: false, inboundDebounceMs: 200,
      inboundDebounceMaxWaitMs: 1000, dailySendLimit: 50, segmentDelayMs: 0}},
    plugins: {allow: names, load: {paths: [path.join(repo, 'chatbot/plugins/kurumi-qq'), fixturePlugin]},
      entries: {'kurumi-qq': {enabled: true}, 'kurumi-media': {enabled: true}}, slots: {memory: 'none'}},
    session: {dmScope: 'per-channel-peer'}, cron: {enabled: false}, update: {checkOnStart: false},
    tools: {toolSearch: false, codeMode: false, deny: ['read', 'write', 'edit', 'exec', 'process', 'message', 'sessions_spawn']},
    logging: {file: path.join(root, 'runtime.log')},
  }, policy), repo);
  gateway = await startIsolatedGateway({repo, root, token, configure: () => config});
  await gateway.ready();
  await waitForAcceptance(peer.connected, 'Bilibili dialogue OneBot socket');
  await assert.rejects(gateway.call('kurumi-qq.testInbound', {}, 3000), /unknown method|not found/iu);
  scenarioProgress(step, 'passed', 'environment');
  step = 'background-timer';
  scenarioProgress(step, 'started', 'check');
  const timer = await waitForAcceptance(() => readLogEvents(repo, root, runId)
    .find(event => event.kind === 'media.timer'), 'Bilibili host timer');
  assert.equal(timer.data.status, 'listed');
  assert.equal(timer.data.candidateCount, 2);
  report.cases.push({label: step, passed: true, runId, logEvent: timer.eventRef});
  scenarioProgress(step, 'passed', 'check');

  const url = id => 'https://www.bilibili.com/video/' + id + '/';
  const cases = [
    {id: 'long-link', url: url(visualId), expected: 'visual', fact: visualFact, reply: visualFact + '。' + url(visualId), bvid: visualId, part: 1},
    {id: 'short-p4', url: shortUrl, expected: 'subtitle', fact: subtitleFact, reply: subtitleFact + '。' + url(videoId) + '?p=4', bvid: videoId, part: 4},
    {id: 'login-required', url: url(restrictedId), expected: 'login_required', reply: '目前只有简介，字幕需要登录。' + url(restrictedId), bvid: restrictedId, part: 1},
    {id: 'challenge', url: url('BV0000000000'), expected: 'challenge', reply: '站点要求验证，暂时读不到视频。', bvid: 'BV0000000000', part: 1},
    {id: 'invalid', url: 'https://b23.tv/outside', expected: 'invalid_link', reply: '这个链接没有指向有效的 B 站视频。'},
  ];
  for (const sample of cases) {
    step = sample.id;
    scenarioProgress(step, 'started', 'check');
    active = {...sample, calls: 0};
    const start = Date.now(), before = peer.sends.length;
    const event = peer.message(owner, '帮我看看 ' + sample.url);
    const inbound = await peer.send(event);
    await waitForOneBotTurn(channel, [inbound], {timeoutMs: 35000, check() {
      scenarioSignal.throwIfAborted(); peer.check(); assert(!modelError, modelError);
    }});
    const sends = peer.sends.slice(before);
    assert(sends.length && sends.every(send => send.accepted));
    assert.equal(sends.map(textOfSend).join(''), sample.reply);
    const dialogue = captureDialogueEvidence({root, owner, startedAt: start, finishedAt: Date.now(), messageIds: [String(event.message_id)]});
    const rows = readLogEvents(repo, root, dialogue.runId);
    const media = rows.find(row => row.kind === 'media.read');
    assert(media && media.data.bvid === sample.bvid && media.data.part === sample.part, 'Missing correlated media evidence');
    report.cases.push({label: sample.id, passed: true, dialogue, logEvent: media.eventRef,
      status: media.data.status, reason: media.data.code});
    scenarioProgress(step, 'passed', 'check');
  }
  report.passed = true;
} catch (error) {
  report.error = modelError ?? String(error.message);
  report.blocked = step === 'gateway-start';
  scenarioProgress(step, 'failed', report.blocked ? 'environment' : 'check');
} finally {
  scenarioProgress('fixture-cleanup', 'started', 'cleanup');
  const clean = async (value, fn) => {try {return !value || (await fn()) !== false;} catch {return false;}};
  report.gracefulStop = await clean(gateway, () => gateway.close());
  report.peerStopped = await clean(peer, () => peer.close());
  report.modelStopped = await clean(model, () => new Promise(resolve => {
    model.closeAllConnections(); model.close(error => resolve(!error));
  }));
  report.passed &&= report.gracefulStop && report.peerStopped && report.modelStopped;
  if (report.passed) fs.rmSync(root, {recursive: true, force: true});
  else report.diagnosticsRoot = root;
  report.fixtureRemoved = !fs.existsSync(root);
  scenarioProgress('fixture-cleanup', report.fixtureRemoved ? 'passed' : 'failed', 'cleanup');
  fs.mkdirSync(path.dirname(out), {recursive: true});
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  if (!report.passed) process.exitCode = 1;
}
