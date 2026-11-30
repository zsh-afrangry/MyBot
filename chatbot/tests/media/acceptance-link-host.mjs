// Launches a temporary Gateway, deterministic model and loopback OneBot.
// Default mode is offline. --platform reads Bilibili with a dedicated session
// from KURUMI_BILIBILI_ACCEPTANCE_PROFILE. It previews a reply in isolated state.
// Neither mode posts to Bilibili, calls a paid model, or sends real QQ messages.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {compileAccessConfig} from '../../packages/access-control/config.js';
import {videoLink} from '../../plugins/kurumi-media/policy.js';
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
const out = process.argv[3], usePlatform = process.argv[4] === '--platform';
assert(process.argv.length === 4 + Number(usePlatform) && process.argv[2] === '--out' && path.isAbsolute(out)
  && path.resolve(out).startsWith(path.resolve(repo, 'test-output') + path.sep) && !fs.existsSync(out));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-media-dialogue-'));
const owner = '810101', bot = '810102', token = randomBytes(24).toString('hex');
const workspace = path.join(root, 'workspace'), channel = path.join(root, 'channel');
const report = {passed: false, cases: [], requests: 0, ...(usePlatform && {platform: 'real Bilibili, read only',
  scheduledModelRequests: 0})};
const initialTime = 1800000000000;
let active, gateway, model, peer, modelError, step = usePlatform ? 'platform-profile' : 'gateway-start';

function profile() {
  const path_ = process.env.KURUMI_BILIBILI_ACCEPTANCE_PROFILE;
  if (!path_ || !path.isAbsolute(path_)) throw Error('platform_profile_required');
  const {bilibili, samples} = JSON.parse(fs.readFileSync(path_, 'utf8'));
  assert([bilibili?.pythonPath, bilibili?.sessionPath].every(value => typeof value === 'string' && path.isAbsolute(value)),
    'platform_profile_invalid_paths');
  assert(/^[1-9][0-9]{0,19}$/u.test(bilibili.account), 'platform_profile_invalid_account');
  assert([samples?.caption, samples?.album, samples?.post].every(value => Boolean(videoLink(value).id))
    && samples.short && videoLink(samples.short).shortUrl
    && [samples.replyId, samples.replyAuthorId].every(id => typeof id === 'string' && /^[1-9][0-9]{0,19}$/u.test(id)),
  'platform_profile_invalid_samples');
  const {account, pythonPath, sessionPath, speechModelPath} = bilibili;
  return {bilibili: {account, pythonPath, sessionPath, speechModelPath,
    workerPath: path.join(repo, 'chatbot/plugins/kurumi-media/python/bilibili_worker.py')}, samples};
}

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
    const request = await readFixtureJson(req);
    assert(++report.requests <= (usePlatform ? 55 : 40), 'Unexpected model request');
    const system = request.messages.find(message => message.role === 'system')?.content;
    const schedule = usePlatform && typeof system === 'string' && system.includes('现在用自己的 B 站账号浏览');
    if (schedule) {
      report.scheduledModelRequests++;
      const data = JSON.parse(request.messages.findLast(message => message.role === 'user').content);
      assert(!request.tools?.length, 'Scheduled decisions must have no tools');
      if (system.includes('候选 BV 号')) {
        assert(data.source === 'recommendations' && data.items?.length > 0, 'Missing account recommendations');
        return complete(res, request, {role: 'assistant', content: JSON.stringify({id: data.items[0].id})});
      }
      assert(data.evidence?.length > 0, 'Missing scheduled evidence');
      return complete(res, request, {role: 'assistant', content: JSON.stringify({
        observation: data.evidence[0].text.slice(0, 400), evidenceId: data.evidence[0].id,
      })});
    }
    assert(active, 'Unexpected foreground model request');
    if (active.tools) {
      const prior = active.tools[active.calls - 1];
      if (prior) {
        const content = request.messages.findLast(message => message.role === 'tool')?.content;
        const result = JSON.parse(typeof content === 'string' ? content : content?.[0]?.text);
        prior.check(result);
      }
      const next = active.tools[active.calls++];
      if (!next) return complete(res, request, {role: 'assistant', content: active.reply()});
      return complete(res, request, {role: 'assistant', content: null, tool_calls: [{
        id: 'media_call_' + report.requests, type: 'function',
        function: {name: next.name, arguments: JSON.stringify(next.args())},
      }]});
    }
    if (active.calls++ === 0) return complete(res, request, {role: 'assistant', content: null, tool_calls: [{
      id: 'media_call_' + report.requests, type: 'function',
        function: {name: 'kurumi_media', arguments: JSON.stringify(active.args ?? {action: active.action ?? 'read', url: active.url})},
    }]});
    const toolResult = request.messages.findLast(message => message.role === 'tool')?.content;
    assert(toolResult && JSON.stringify(toolResult).includes(active.expected), 'Expected media tool result absent');
    if (active.fact) assert(JSON.stringify(toolResult).includes(active.fact), 'Missing content evidence');
    if (active.image) assert(JSON.stringify(request.messages).includes('data:image/jpeg;base64,'), 'Missing JPEG model input');
    if (active.check) {
      const text = typeof toolResult === 'string' ? toolResult : toolResult?.[0]?.text;
      active.check(JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)));
    }
    complete(res, request, {role: 'assistant', content: active.reply});
  } catch (error) {
    modelError = error.message;
    res.writeHead(400).end('{"error":{"message":"media_fixture_model_failed"}}');
  }
}

async function turn(input) {
  const start = Date.now(), before = peer.sends.length;
  const event = peer.message(owner, input);
  const inbound = await peer.send(event);
  await waitForOneBotTurn(channel, [inbound], {timeoutMs: 35000, check() {
    scenarioSignal.throwIfAborted(); peer.check(); assert(!modelError, modelError);
  }});
  const sends = peer.sends.slice(before);
  assert(sends.length && sends.every(send => send.accepted));
  const dialogue = captureDialogueEvidence({root, owner, startedAt: start, finishedAt: Date.now(), messageIds: [String(event.message_id)]});
  return {reply: sends.map(textOfSend).join(''), dialogue, rows: readLogEvents(repo, root, dialogue.runId)};
}

async function runPlatformCases({samples}, config) {
  let notice;
  const album = videoLink(samples.album).url;
  const caption = videoLink(samples.caption);
  const checkCaption = row => {
    assert(row.video?.id === caption.id && row.video?.part === caption.part, 'Wrong caption video or part');
    assert(row.evidence?.some(item => item.kind === 'subtitle' && item.toSeconds > item.fromSeconds
      && item.text && !row.video.description.includes(item.text)), 'No timed caption beyond the synopsis');
  };
  const cases = [
    ...['popular', 'recommendations', 'following', 'search'].map(source => ({
      label: 'discover-' + source, expected: 'listed', args: {action: 'discover', source,
        ...(source === 'search' && {keyword: '物理 科普'})}, check: row => {
        assert(row.source === source && Array.isArray(row.items), 'Incorrect discovery source');
        assert(source === 'following' || row.items.length > 0, 'Missing video candidates');
      },
    })),
    {label: 'caption-evidence', expected: 'subtitle', args: {action: 'read', url: samples.caption}, check: checkCaption},
    {label: 'short-link', expected: 'subtitle', args: {action: 'read', url: samples.short}, check: checkCaption},
    {label: 'no-subtitle-image', expected: 'frame_available', image: true, args: {action: 'read', url: album},
      check: row => assert(row.video?.part === 1 && row.atSeconds > 0 && !row.evidence?.length, 'Wrong image evidence')},
    {label: 'part-four', expected: 'metadata_only', args: {action: 'read', url: album + '?p=4'},
      check: row => assert(row.video?.part === 4 && !row.evidence?.length, 'Wrong part or evidence')},
    {label: 'verified-reply-notice', expected: 'listed', args: {action: 'notifications', url: samples.post}, check: row => {
      notice = row.items?.find(item => item.parent === samples.replyId);
      assert(notice?.authorId === samples.replyAuthorId && notice.author && notice.text && notice.root
        && notice.inReplyTo, 'Missing or mismatched reply notification');
    }},
    {label: 'verified-reply-floor', expected: 'listed', args: {action: 'discussion', url: samples.post, parent: samples.replyId},
      check: row => assert(row.items?.length === 1 && row.items[0].id === notice.parent
        && row.items[0].author === notice.author && row.items[0].text === notice.text, 'Reply floor disagrees with notice')},
  ];
  for (const sample of cases) {
    step = sample.label;
    scenarioProgress(step, 'started', 'check');
    active = {...sample, calls: 0, reply: '已核对本次 B 站读取。'};
    const {dialogue, rows} = await turn('请核对 B 站的' + sample.label + ' ' + (sample.args.url ?? ''));
    const row = rows.find(event => event.kind === 'media.read');
    assert(row, 'Missing correlated media read');
    report.cases.push({label: step, passed: true, dialogue, logEvent: row.eventRef, status: row.data.status,
      reason: row.data.code, itemCount: row.data.itemCount});
    scenarioProgress(step, 'passed', 'check');
  }

  step = 'preview-without-dispatch';
  scenarioProgress(step, 'started', 'check');
  let proposal;
  const args = {action: 'propose', url: samples.post, parent: samples.replyId, text: '这是隔离验收的预览正文。'};
  active = {calls: 0, reply: () => '已生成预览，等待确认。', tools: [
    {name: 'kurumi_media_interaction', args: () => args, check: row => {
      assert.equal(row.status, 'pending');
      proposal = row;
    }},
    {name: 'kurumi_media_interaction', args: () => ({action: 'commit', proposalId: proposal.proposalId}),
      check: row => assert.equal(row.code, 'approval_required')},
  ]};
  const preview = await turn('请预览在 B 站回复这条指定楼层的内容');
  assert(proposal.presentationFacts.every(fact => preview.reply.includes(fact)), 'Unverified public reply preview');
  assert(!preview.rows.some(row => row.kind === 'media.interaction'), 'Unexpected outward dispatch');
  report.cases.push({label: step, passed: true, dialogue: preview.dialogue});
  scenarioProgress(step, 'passed', 'check');

  step = 'configured-background-read';
  scenarioProgress(step, 'started', 'check');
  const window = await waitForAcceptance(() => readLogEvents(repo, root)
    .find(row => row.kind === 'media.window' && row.data.status === 'read_only'),
  'configured Bilibili window', {timeoutMs: 42000, pollMs: 1000});
  const rows = readLogEvents(repo, root, window.correlation.runId);
  const read = rows.find(row => row.kind === 'media.explore' && row.data.bvid && row.data.source === 'recommendations');
  assert(read && ['read', 'frame_available', 'metadata_only'].includes(read.data.status) && report.scheduledModelRequests > 0
    && !rows.some(row => row.kind === 'media.interaction'), 'Background account reading was not verified');
  report.cases.push({label: step, passed: true, runId: window.correlation.runId,
    logEvents: [window.eventRef, read.eventRef], status: read.data.status, evidence: read.data.evidenceKinds});
  scenarioProgress(step, 'passed', 'check');

  step = 'real-account-window-restart';
  scenarioProgress(step, 'started', 'check');
  const requests = report.scheduledModelRequests;
  assert.equal(await gateway.close(), true, 'First Gateway did not stop gracefully');
  for (const name of ['openclaw.json', 'gateway.log']) fs.renameSync(path.join(root, name), path.join(root, name + '.first'));
  gateway = await startIsolatedGateway({repo, root, token, configure: () => config});
  await gateway.ready();
  const restart = await waitForAcceptance(() => readLogEvents(repo, root).find(row => row.kind === 'media.window'
    && row.data.status === 'duplicate_window' && row.data.windowStart === window.data.windowStart),
  'real Bilibili window restart', {timeoutMs: 16000, pollMs: 800});
  assert.equal(report.scheduledModelRequests, requests, 'Restart repeated model requests within a claimed window');
  report.cases.push({label: step, passed: true, runId: restart.correlation.runId, logEvents: [restart.eventRef]});
  scenarioProgress(step, 'passed', 'check');
}

async function runFixtureCases({runId, clock, dbPath, config}) {
  step = 'background-timer';
  scenarioProgress(step, 'started', 'check');
  const timerEvent = (windowStart, status, timeoutMs) => waitForAcceptance(() => readLogEvents(repo, root, runId)
    .find(event => event.kind === 'media.timer' && event.data.windowStart === windowStart && event.data.status === status),
  'Bilibili host window ' + status, {timeoutMs, pollMs: 1000});
  const firstWindow = await timerEvent(initialTime, 'interaction', 15000);
  const visible = event => readLogEvents(repo, root, event.data.executionId)
    .some(row => row.kind === 'media.interaction' && row.data.status === 'visible');
  assert(visible(firstWindow), 'The host timer did not produce an interaction receipt');
  fs.writeFileSync(clock + '.next', String(initialTime + 60000), {mode: 0o600});
  fs.renameSync(clock + '.next', clock);
  report.cases.push({label: step, passed: true, runId: firstWindow.data.executionId, logEvent: firstWindow.eventRef});
  scenarioProgress(step, 'passed', 'check');

  const url = id => 'https://www.bilibili.com/video/' + id + '/';
  const cases = [
    {id: 'long-link', url: url(visualId), expected: 'visual', fact: visualFact, reply: visualFact + '。' + url(visualId), bvid: visualId, part: 1},
    {id: 'short-p4', url: shortUrl, expected: 'subtitle', fact: subtitleFact, reply: subtitleFact + '。' + url(videoId) + '?p=4', bvid: videoId, part: 4},
    {id: 'storyboard-image', url: url(visualId), action: 'frames', expected: 'frame_available', image: true,
      reply: '已取得故事板。', bvid: visualId, part: 1, atSeconds: 12},
    {id: 'storyboard-missing-part', url: url(visualId) + '?p=4', action: 'frames', expected: 'no_storyboard',
      reply: '第 4 P 未取得故事板。', bvid: visualId, part: 4},
    {id: 'login-required', url: url(restrictedId), expected: 'login_required', reply: '目前只有简介，字幕需要登录。' + url(restrictedId), bvid: restrictedId, part: 1},
    {id: 'challenge', url: url('BV0000000000'), expected: 'challenge', reply: '站点要求验证，暂时读不到视频。', bvid: 'BV0000000000', part: 1},
    {id: 'invalid', url: 'https://b23.tv/outside', expected: 'invalid_link', reply: '这个链接没有指向有效的 B 站视频。'},
  ];
  for (const sample of cases) {
    step = sample.id;
    scenarioProgress(step, 'started', 'check');
    active = {...sample, calls: 0};
    const {reply, dialogue, rows} = await turn('帮我看看 ' + sample.url);
    assert.equal(reply, sample.reply);
    const media = rows.find(row => row.kind === 'media.read');
    assert(media && media.data.bvid === sample.bvid && media.data.part === sample.part, 'Missing correlated media evidence');
    assert.equal(media.data.frameAtSeconds, sample.atSeconds);
    report.cases.push({label: sample.id, passed: true, dialogue, logEvent: media.eventRef,
      status: media.data.status, reason: media.data.code});
    scenarioProgress(step, 'passed', 'check');
  }
  for (const action of ['comment', 'reply']) {
    step = 'owner-confirmed-' + action;
    scenarioProgress(step, 'started', 'check');
    const review = [], parent = action === 'reply' ? 'floor-original' : undefined;
    const body = action === 'reply' ? '渡轮在六点二十分出发。' : '喜欢这段里的港口记录。';
    let proposal;
    const interaction = (args, check) => ({name: 'kurumi_media_interaction', args, check});
    const commit = (status, check = () => {}) => interaction(() => ({action: 'commit', proposalId: proposal.proposalId}), result => {
      assert.equal(result.status ?? result.code, status);
      check(result);
    });
    active = {calls: 0, reply: () => '请确认以下外发内容。', tools: [
      interaction(() => ({action: 'propose', url: url(videoId), parent, text: body}), row => {
        assert.equal(row.status, 'pending');
        proposal = row;
      }),
      commit('approval_required'),
    ]};
    const preview = await turn('请在 B 站' + (parent ? '回复楼层 ' + parent : '发表评论') + ' ' + url(videoId) + ' 正文 ' + body);
    for (const fact of proposal.presentationFacts) assert(preview.reply.includes(fact), 'Preview fact was not delivered');
    review.push(preview.dialogue);
    const selection = {domain: 'media_interaction', proposalId: proposal.proposalId, payloadHash: proposal.payloadHash};
    const confirmation = (action, check) => ({name: 'personal_confirmation', args: () => ({action, ...selection}), check});
    active = {calls: 0, reply: () => '已收到 B 站回读。', tools: [
      confirmation('confirm', result => assert.equal(result.ok, true, result.code)),
      commit('visible', result => assert.match(result.receipt.commentId, /^comment-\d+$/u)),
      commit('duplicate', result => assert.equal(result.receipt.status, 'visible')),
    ]};
    const sent = await turn('确认发送刚才展示的这条 B 站' + (parent ? '回复' : '评论'));
    const receipts = sent.rows.filter(row => row.kind === 'media.interaction');
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].data.parentId, parent);
    assert.equal(receipts[0].data.status, 'visible');
    const db = new DatabaseSync(dbPath, {readOnly: true});
    try {
      const row = db.prepare('SELECT receipt FROM media_proposal WHERE id=?').get(proposal.proposalId);
      assert.equal(JSON.parse(row.receipt).commentId, receipts[0].data.commentId);
    } finally { db.close(); }
    review.push(sent.dialogue);
    report.cases.push({label: step, passed: true, dialogue: review, logEvent: receipts[0].eventRef});
    scenarioProgress(step, 'passed', 'check');
  }
  step = 'gateway-restart-retains-window';
  scenarioProgress(step, 'started', 'check');
  const nextWindow = await timerEvent(initialTime + 60000, 'interaction', 75000);
  assert(visible(nextWindow), 'The second host window did not produce an interaction receipt');
  assert.equal(await gateway.close(), true, 'First Gateway did not stop gracefully');
  for (const name of ['openclaw.json', 'gateway.log']) fs.renameSync(path.join(root, name), path.join(root, name + '.first'));
  gateway = await startIsolatedGateway({repo, root, token, configure: () => config});
  await gateway.ready();
  const restart = await timerEvent(initialTime + 60000, 'duplicate_window', 15000);
  const ledger = new DatabaseSync(dbPath, {readOnly: true});
  try {
    const rows = ledger.prepare('SELECT window_start, state FROM media_interaction ORDER BY window_start').all();
    assert.deepEqual(rows.map(row => [row.window_start, row.state]), [[initialTime, 'visible'], [initialTime + 60000, 'visible']]);
  } finally {ledger.close();}
  report.cases.push({label: step, passed: true, runId, logEvents: [nextWindow.eventRef, restart.eventRef]});
  scenarioProgress(step, 'passed', 'check');
}

try {
  scenarioProgress(step, 'started', 'environment');
  const platform = usePlatform ? profile() : undefined;
  if (platform) scenarioProgress(step, 'passed', 'environment');
  step = 'gateway-start';
  for (const dir of [workspace, channel, path.join(root, 'media')]) fs.mkdirSync(dir, {mode: 0o700});
  const plugin = path.join(repo, 'chatbot/plugins/kurumi-media');
  const fixturePlugin = platform ? plugin : path.join(root, 'media-plugin');
  const runId = randomBytes(16).toString('hex');
  const dbPath = path.join(root, 'media.sqlite');
  const clock = path.join(root, 'fixture-clock');
  if (!platform) {
    fs.mkdirSync(fixturePlugin, {mode: 0o700});
    for (const file of ['package.json', 'openclaw.plugin.json']) fs.copyFileSync(path.join(plugin, file), path.join(fixturePlugin, file));
    const pluginUrl = pathToFileURL(path.join(plugin, 'index.js')).href;
    const fixtureUrl = new URL('./fixture.mjs', import.meta.url).href;
    fs.writeFileSync(clock, String(initialTime), {mode: 0o600});
    fs.writeFileSync(path.join(fixturePlugin, 'index.js'), 'import {createMediaPlugin} from ' + JSON.stringify(pluginUrl)
      + '; import {mediaFixture,interactionFixture,scheduleFixture} from ' + JSON.stringify(fixtureUrl)
      + '; export default createMediaPlugin({connector:{...mediaFixture(),...interactionFixture().connector},'
      + 'ownerInteraction:{dbPath:' + JSON.stringify(dbPath) + ',getPolicy:()=>({enabled:true,account:"kurumi-test",revision:"v1"})},'
      + 'scheduleFactory:scheduleFixture(' + JSON.stringify({dbPath, clock, initialTime, probeId: runId}) + ')});');
  }
  fs.writeFileSync(path.join(root, 'token'), token, {mode: 0o600});
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'Use kurumi_media for Bilibili URLs. Cite only actual evidence.');
  peer = await createOneBotPeer({token, botId: bot, subjects: [owner]});
  model = http.createServer(respond).listen(0, '127.0.0.1');
  await once(model, 'listening');
  const policy = ownerPolicy(owner);
  const names = ['kurumi-qq', 'kurumi-media', 'personal-confirmation'];
  const config = withHostControl(compileAccessConfig({
    models: {catalogRefresh: {enabled: false}, providers: {fixture: {
      baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', api: 'openai-completions', apiKey: 'synthetic',
      models: [{id: 'fixture', name: 'fixture', reasoning: false, input: ['text', 'image'], contextWindow: FIXTURE_CONTEXT_WINDOW, maxTokens: 1200}],
    }}},
    agents: {ownership: 'explicit', defaults: {workspace, systemAgent: {agentId: 'main'}, model: {primary: 'fixture/fixture'},
    }, entries: {main: {workspace, tools: {profile: 'full', allow: ['kurumi_media', 'kurumi_media_interaction', 'personal_confirmation']}}}},
    channels: {'kurumi-qq': {enabled: true, httpUrl: peer.httpUrl, wsUrl: peer.wsUrl,
      httpTokenFile: path.join(root, 'token'), wsTokenFile: path.join(root, 'token'), stateDir: channel,
      mediaRoot: path.join(root, 'media'), testIngress: false, inboundDebounceMs: 200,
      inboundDebounceMaxWaitMs: 1000, dailySendLimit: 50, segmentDelayMs: 0}},
    plugins: {allow: names, load: {paths: [path.join(repo, 'chatbot/plugins/kurumi-qq'), fixturePlugin,
      path.join(repo, 'chatbot/plugins/personal-confirmation')]}, entries: {'kurumi-qq': {enabled: true},
      'kurumi-media': {enabled: true, ...(platform && {config: {
        bilibili: platform.bilibili,
        interaction: {enabled: true, revision: 'isolated-preview'},
        schedule: {enabled: true, intervalMs: 604800000},
      }})}, 'personal-confirmation': {enabled: true, hooks: {allowConversationAccess: true}}},
    slots: {memory: 'none'}},
    session: {dmScope: 'per-channel-peer'}, cron: {enabled: false}, update: {checkOnStart: false},
    tools: {toolSearch: false, codeMode: false, deny: ['read', 'write', 'edit', 'exec', 'process', 'message', 'sessions_spawn']},
    logging: {file: path.join(root, 'runtime.log')},
  }, policy), repo);
  gateway = await startIsolatedGateway({repo, root, token, configure: () => config});
  await gateway.ready();
  await waitForAcceptance(peer.connected, 'Bilibili dialogue OneBot socket');
  await assert.rejects(gateway.call('kurumi-qq.testInbound', {}, 3000), /unknown method|not found/iu);
  scenarioProgress(step, 'passed', 'environment');
  if (platform) await runPlatformCases(platform, config);
  else await runFixtureCases({runId, clock, dbPath, config});
  report.passed = true;
} catch (error) {
  report.error = modelError ?? String(error.message);
  report.blocked = step === 'gateway-start' || step === 'platform-profile';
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
