// Deterministic clocks, synthetic chat, temporary ledgers and an isolated dispatcher; no model or QQ I/O.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {withAccess} from '../../../tests/access-control/fixtures.mjs';
import {handleInbound} from '../src/inbound.js';
import {
  createTurnProgressController,
  DEFAULT_PROGRESS_MIN_INTERVAL_MS,
  DEFAULT_PROGRESS_MAX_COUNT,
  DEFAULT_SILENCE_FALLBACK_MS,
} from '../src/progress.js';

const idle = () => new Promise(resolve => setImmediate(resolve));
const counts = (deliveredTransitions, suppressed = {}, fallbackSent = false) => ({
  deliveredTransitions, fallbackSent, suppressed: {empty: 0, duplicate: 0, throttled: 0, capped: 0, ...suppressed},
});
function controllerFixture(t, options = {}) {
  const delivered = [], summaries = [];
  const controller = createTurnProgressController({
    silenceFallbackMs: 0,
    deliverTransition: async (text, info) => { delivered.push({text, info}); },
    onSummary: summary => summaries.push(summary),
    ...options,
  });
  t.after(() => controller.stop());
  return {controller, delivered, summaries};
}
function dispatcherFixture(t, settings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-qq-progress-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const owner = '700001', bot = '700002', deliveries = [], warnings = [];
  const cfg = withAccess({channels: {'kurumi-qq': {
    enabled: true, ownerId: owner, stateDir: dir, mediaRoot: dir,
    httpUrl: 'http://127.0.0.1:1', wsUrl: 'ws://127.0.0.1:2', ...settings,
  }}}, owner);
  const event = {post_type: 'message', message_type: 'private', self_id: Number(bot), user_id: Number(owner),
    message_id: 701, message: [{type: 'text', data: {text: 'PRIVATE_INBOUND_SENTINEL'}}]};
  const run = (dispatch, options = {}) => handleInbound({cfg, event, selfId: bot,
    runtime: {
      agent: {runEmbeddedAgent: () => assert.fail('progress must never start a nested model run'),
        session: {runWithWorkAdmission: () => assert.fail('progress must never acquire foreground work admission')}},
      channel: {
        routing: {resolveAgentRoute: () => ({agentId: 'main', sessionKey: `agent:main:kurumi-qq:direct:${owner}`})},
        session: {resolveStorePath: () => '/fixture', recordInboundSession: async () => {}},
        reply: {finalizeInboundContext: x => x, dispatchReplyWithBufferedBlockDispatcher: dispatch},
      },
    },
    deliverOverride: async payload => { deliveries.push(payload); },
    log: {warn: line => warnings.push(line)}, ...options,
  });
  const traces = () => fs.readFileSync(path.join(dir, 'trace-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const progress = () => traces().filter(row => row.kind === 'qq.progress_summary');
  return {cfg, dir, deliveries, warnings, run, traces, progress};
}

test('Progress defaults are 20 seconds, six natural transitions and 90 seconds of silence', () => {
  assert.equal(DEFAULT_PROGRESS_MIN_INTERVAL_MS, 20_000);
  assert.equal(DEFAULT_PROGRESS_MAX_COUNT, 6);
  assert.equal(DEFAULT_SILENCE_FALLBACK_MS, 90_000);
});

test('Preamble updates are buffered per item and the most recently updated item flushes once', async t => {
  const {controller: c, delivered} = controllerFixture(t, {minIntervalMs: 0});
  await c.onItemEvent({kind: 'reasoning', progressText: 'PRIVATE_REASONING_SENTINEL'});
  await c.onItemEvent({kind: 'preamble', phase: 'start', progressText: 'not a completed preamble'});
  await c.onItemEvent({kind: 'preamble', phase: 'update', itemId: 'a', progressText: 'first fragment'});
  await c.onItemEvent({kind: 'preamble', phase: 'update', itemId: 'b', progressText: 'second item'});
  await c.onItemEvent({kind: 'preamble', phase: 'update', itemId: 'a', progressText: 'latest complete text'});
  assert.deepEqual(delivered, []);
  await c.onToolStart({name: 'browser'});
  await c.onToolStart({name: 'exec'});
  assert.deepEqual(delivered, [{text: 'latest complete text', info: {source: 'tool_start'}}]);
  assert.deepEqual(c.summary(), counts(1, {empty: 1}));
});

test('Completed preambles clear their item, accept text without phase and dedupe later copies', async t => {
  const {controller: c, delivered} = controllerFixture(t, {minIntervalMs: 0});
  await c.onItemEvent({kind: 'preamble', phase: 'update', progressText: 'fragment'});
  await c.onItemEvent({kind: 'preamble', phase: 'end', progressText: ' complete '});
  await c.onToolStart();
  await c.onItemEvent({kind: 'preamble', text: 'text fallback'});
  await c.onItemEvent({kind: 'preamble', phase: null, progressText: 'complete'});
  await c.onItemEvent({kind: 'preamble', progressText: ' ', text: 'must not replace an explicit empty progressText'});
  assert.deepEqual(delivered.map(row => row.text), ['complete', 'text fallback']);
  assert.deepEqual(c.summary(), counts(2, {empty: 2, duplicate: 1}));
});

test('Partial replies preserve the false return contract and clear at each assistant message and tool flush', async t => {
  const {controller: c, delivered} = controllerFixture(t, {minIntervalMs: 0});
  c.onPartialReply({text: 'stale message'});
  c.onAssistantMessageStart();
  await c.onToolStart();
  c.onPartialReply({text: 'fragment'});
  assert.equal(c.onPartialReply({text: 'full partial'}), false);
  c.onPartialReply({text: 42});
  c.onPartialReply();
  await c.onItemEvent({kind: 'preamble', phase: 'update', progressText: 'full partial'});
  await c.onToolStart();
  await c.onToolStart();
  assert.deepEqual(delivered, [{text: 'full partial', info: {source: 'tool_start'}}]);
  assert.deepEqual(c.summary(), counts(1, {empty: 2}));
});

test('Whitespace partials use the pending preamble instead of suppressing a useful transition', async t => {
  const {controller: c, delivered} = controllerFixture(t);
  c.onPartialReply({text: ' \n '});
  await c.onItemEvent({kind: 'preamble', phase: 'update', progressText: '已准备开始核对'});
  await c.onToolStart();
  assert.equal(delivered[0].text, '已准备开始核对');
  assert.deepEqual(c.summary(), counts(1));
});

test('One gate enforces exact trimmed dedupe, the 20-second boundary and the six-transition cap, even at time zero', async t => {
  let now = 0;
  const {controller: c, delivered, summaries} = controllerFixture(t, {now: () => now});
  assert.deepEqual(c.tryConsumeCommentary(' '), {allowed: false, reason: 'empty'});
  await c.onItemEvent({kind: 'preamble', progressText: 'step 1'});
  assert.deepEqual(c.tryConsumeCommentary(' step 1 '), {allowed: false, reason: 'duplicate'});
  assert.deepEqual(c.tryConsumeCommentary('step 2'), {allowed: false, reason: 'throttled'});
  now = 19_999;
  await c.onItemEvent({kind: 'preamble', progressText: 'step 2'});
  now = 20_000;
  c.onPartialReply({text: 'step 2'});
  await c.onToolStart();
  for (let step = 3; step <= 6; step++) {
    now += 20_000;
    await c.onItemEvent({kind: 'preamble', progressText: `step ${step}`});
  }
  assert.deepEqual(c.tryConsumeCommentary('step 7'), {allowed: false, reason: 'capped'});
  assert.deepEqual(c.tryConsumeCommentary('step 1'), {allowed: false, reason: 'duplicate'});
  await c.onToolStart();
  assert.equal(delivered.length, 6);
  const expected = counts(6, {empty: 2, duplicate: 2, throttled: 2, capped: 1});
  assert.deepEqual(c.summary(), expected);
  assert.deepEqual(summaries.at(-1), expected);
  const snapshot = c.summary(); snapshot.suppressed.empty = 999;
  assert.deepEqual(c.summary(), expected);
});

test('Concurrent paths reserve once and failed sends retain their reservation without disabling the silence timer', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const held = Promise.withResolvers(), delivered = [];
  const {controller: c} = controllerFixture(t, {silenceFallbackMs: 90_000,
    deliverTransition: async (text, info) => {
      delivered.push({text, info});
      if (!info.isFallback) await held.promise;
    },
  });
  c.start();
  const sending = c.onItemEvent({kind: 'preamble', progressText: 'same text'});
  await c.onItemEvent({kind: 'preamble', progressText: 'same text'});
  held.reject(Error('synthetic send failure'));
  await assert.rejects(sending, /synthetic send failure/);
  await c.onItemEvent({kind: 'preamble', progressText: 'same text'});
  t.mock.timers.tick(90_000); await idle();
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered[1].info, {isFallback: true});
  assert.deepEqual(c.summary(), counts(1, {duplicate: 2}, true));
});

for (const activeTools of [false, true]) test(`The 90-second fallback fires once and reflects tool activity (${activeTools})`, async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {controller: c, delivered} = controllerFixture(t, {silenceFallbackMs: DEFAULT_SILENCE_FALLBACK_MS});
  c.start(); c.start();
  if (activeTools) await c.onToolStart({name: 'browser'});
  t.mock.timers.tick(89_999); await idle();
  assert.deepEqual(delivered, []);
  t.mock.timers.tick(1); await idle();
  assert.deepEqual(delivered, [{
    text: activeTools ? '还在处理中，这一步稍微有点久，弄好了马上发你。' : '还在整理中，稍等一下，好了马上发你。',
    info: {isFallback: true},
  }]);
  t.mock.timers.tick(900_000); await idle(); c.start();
  assert.equal(delivered.length, 1);
  assert.deepEqual(c.summary(), counts(0, activeTools ? {empty: 1} : {}, true));
});

for (const mode of ['transition', 'final', 'stop', 'abort', 'already aborted']) test(`Fallback cannot fire after ${mode}`, async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const abort = new AbortController();
  if (mode === 'already aborted') abort.abort();
  const {controller: c, delivered} = controllerFixture(t, {silenceFallbackMs: 90_000, signal: abort.signal,
    formatSilenceFallback: () => assert.fail('fallback must not format after delivery or closure'),
  });
  c.start();
  if (mode === 'transition') await c.onItemEvent({kind: 'preamble', progressText: 'working'});
  if (mode === 'final') c.markVisibleDelivery();
  if (mode === 'stop') c.stop();
  if (mode === 'abort') abort.abort();
  t.mock.timers.tick(900_000); await idle();
  if (['stop', 'abort', 'already aborted'].includes(mode)) {
    c.onPartialReply({text: 'late text'});
    await c.onToolStart();
    await c.onItemEvent({kind: 'preamble', progressText: 'late text'});
    assert.equal(c.tryConsumeCommentary('late direct block').allowed, false);
  }
  assert.equal(delivered.length, mode === 'transition' ? 1 : 0);
  assert.equal(c.summary().fallbackSent, false);
});

for (const silenceFallbackMs of [0, -1]) test(`A nonpositive silence threshold disables the timer (${silenceFallbackMs})`, async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {controller: c, delivered} = controllerFixture(t, {silenceFallbackMs});
  c.start(); t.mock.timers.tick(900_000); await idle();
  assert.deepEqual(delivered, []);
  assert.equal(c.summary().fallbackSent, false);
});

test('An injected fallback formatter receives only stage facts, including the last known tool', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const facts = [];
  const {controller: c, delivered} = controllerFixture(t, {silenceFallbackMs: 90_000,
    formatSilenceFallback: stage => { facts.push(stage); return '这一步还在处理。'; },
  });
  c.start(); await c.onToolStart({name: 'browser'}); await c.onToolStart({name: 42});
  t.mock.timers.tick(90_000); await idle();
  assert.deepEqual(facts, [{activeTools: true, lastToolName: 'browser'}]);
  assert.equal(delivered[0].text, '这一步还在处理。');
});

for (const mode of ['stop', 'abort', 'visible delivery']) test(`A pending fallback formatter cannot send after ${mode}`, async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const held = Promise.withResolvers(), abort = new AbortController();
  const {controller: c, delivered} = controllerFixture(t, {silenceFallbackMs: 90_000, signal: abort.signal,
    formatSilenceFallback: () => held.promise,
  });
  c.start(); t.mock.timers.tick(90_000);
  if (mode === 'stop') c.stop();
  if (mode === 'abort') abort.abort();
  if (mode === 'visible delivery') c.markVisibleDelivery();
  held.resolve('late fallback'); await idle();
  assert.deepEqual(delivered, []);
});

for (const failure of ['format', 'send', 'diagnostics']) test(`Fallback safely contains ${failure} failures and never retries`, async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let attempts = 0;
  const {controller: c} = controllerFixture(t, {silenceFallbackMs: 90_000,
    formatSilenceFallback: () => { if (failure === 'format') throw Error('synthetic format failure'); },
    deliverTransition: async () => { attempts++; if (failure === 'send') throw Error('synthetic send failure'); },
    onSummary: () => { if (failure === 'diagnostics') return Promise.reject(Error('synthetic observer failure')); },
  });
  c.start(); t.mock.timers.tick(90_000); await idle();
  t.mock.timers.tick(900_000); await idle();
  assert.equal(attempts, failure === 'format' ? 0 : 1);
  assert.equal(c.summary().fallbackSent, true);
});

for (const phase of ['end', undefined]) test(`An isolated buffered turn delivers a preamble without any partial callback (phase=${phase})`, async t => {
  const f = dispatcherFixture(t);
  await f.run(async ({replyOptions: opts, dispatcherOptions: dispatcher}) => {
    assert.equal(opts.disableBlockStreaming, true);
    assert.equal(opts.commentaryProgressEnabled, true);
    assert.equal(opts.commentaryPayloadsEnabled, true);
    assert.equal(opts.suppressDefaultToolProgressMessages, true);
    await opts.onItemEvent({kind: 'preamble', phase, progressText: 'PRIVATE_PROGRESS_SENTINEL', itemId: 'item'});
    await opts.onToolStart({name: 'browser'});
    await dispatcher.deliver({text: 'PRIVATE_FINAL_SENTINEL'}, {kind: 'final'});
  });
  assert.deepEqual(f.deliveries.map(row => row.text), ['PRIVATE_PROGRESS_SENTINEL', 'PRIVATE_FINAL_SENTINEL']);
  assert.deepEqual(f.progress().at(-1).data, counts(1, {empty: 1}));
  assert.deepEqual(f.warnings, []);
});

test('An isolated injected turn flushes the latest preamble update on tool start and dedupes its end event', async t => {
  const f = dispatcherFixture(t);
  await f.run(async ({replyOptions: opts, dispatcherOptions: dispatcher}) => {
    await opts.onItemEvent({kind: 'preamble', phase: 'update', progressText: 'fragment', itemId: 'item'});
    await opts.onItemEvent({kind: 'preamble', phase: 'update', progressText: '完整过渡语', itemId: 'item'});
    assert.deepEqual(f.deliveries, []);
    await opts.onToolStart({name: 'web_search'});
    await opts.onItemEvent({kind: 'preamble', phase: 'end', progressText: '完整过渡语', itemId: 'item'});
    await dispatcher.deliver({text: '最终回复'}, {kind: 'final'});
  });
  assert.deepEqual(f.deliveries.map(row => row.text), ['完整过渡语', '最终回复']);
  assert.deepEqual(f.progress().at(-1).data, counts(1, {duplicate: 1}));
});

for (const first of ['preamble', 'block']) test(`Direct commentary, preambles and partials share cross-path dedupe (${first} first)`, async t => {
  const f = dispatcherFixture(t);
  await f.run(async ({replyOptions: opts, dispatcherOptions: dispatcher}) => {
    const preamble = () => opts.onItemEvent({kind: 'preamble', phase: 'end', progressText: '同一条自然过渡'});
    const block = () => dispatcher.deliver({text: ' 同一条自然过渡 ', isCommentary: true}, {kind: 'block'});
    if (first === 'block') { assert.equal(await block(), undefined); await preamble(); }
    else { await preamble(); assert.deepEqual(await block(), {visibleReplySent: false}); }
    opts.onAssistantMessageStart(); opts.onPartialReply({text: '同一条自然过渡'});
    await opts.onToolStart({name: 'exec'});
    // Final replies retain their own visibility and delivery contract even if text matches a transition.
    assert.equal(await dispatcher.deliver({text: '同一条自然过渡'}, {kind: 'final'}), undefined);
  });
  assert.deepEqual(f.deliveries.map(row => row.text.trim()), ['同一条自然过渡', '同一条自然过渡']);
  assert.deepEqual(f.progress().at(-1).data, counts(1, {duplicate: 2}));
});

test('The dispatcher shares the default throttle and six-transition cap across every commentary path', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_800_000_000_000});
  const f = dispatcherFixture(t);
  await f.run(async ({replyOptions: opts, dispatcherOptions: dispatcher}) => {
    await opts.onItemEvent({kind: 'preamble', progressText: 'step 1'});
    opts.onPartialReply({text: 'step 1'}); await opts.onToolStart();
    assert.deepEqual(await dispatcher.deliver({text: 'step 2', isCommentary: true}, {kind: 'block'}), {visibleReplySent: false});
    t.mock.timers.tick(19_999);
    await opts.onItemEvent({kind: 'preamble', progressText: 'step 2'});
    t.mock.timers.tick(1);
    await dispatcher.deliver({text: 'step 2', isCommentary: true}, {kind: 'block'});
    for (let step = 3; step <= 6; step++) {
      t.mock.timers.tick(20_000);
      opts.onAssistantMessageStart(); opts.onPartialReply({text: `step ${step}`});
      await opts.onToolStart();
    }
    await opts.onItemEvent({kind: 'preamble', progressText: 'step 7'});
    await dispatcher.deliver({text: 'final survives progress cap'}, {kind: 'final'});
  });
  assert.equal(f.deliveries.length, 7);
  assert.deepEqual(f.progress().at(-1).data, counts(6, {duplicate: 1, throttled: 2, capped: 1}));
});

for (const via of ['config', 'options']) test(`Progress settings are injectable through ${via}`, async t => {
  const settings = {progressMinIntervalMs: 0, progressMaxCount: 2};
  const f = dispatcherFixture(t, via === 'config' ? settings : {progressMinIntervalMs: 100_000, progressMaxCount: 0});
  await f.run(async ({replyOptions: opts}) => {
    for (const progressText of ['first', 'second', 'third']) await opts.onItemEvent({kind: 'preamble', progressText});
  }, via === 'options' ? settings : {});
  assert.deepEqual(f.deliveries.map(row => row.text), ['first', 'second']);
  assert.deepEqual(f.progress().at(-1).data, counts(2, {capped: 1}));
});

test('The dispatcher emits metadata-only progress diagnostics even when the final reply succeeds', async t => {
  const f = dispatcherFixture(t);
  await f.run(async ({replyOptions: opts, dispatcherOptions: dispatcher}) => {
    await opts.onItemEvent({kind: 'preamble', progressText: 'PRIVATE_PROGRESS_SENTINEL'});
    await dispatcher.deliver({text: 'PRIVATE_PROGRESS_SENTINEL', isCommentary: true}, {kind: 'block'});
    await opts.onToolStart({name: 'PRIVATE_TOOL_SENTINEL'});
    await dispatcher.deliver({text: 'PRIVATE_FINAL_SENTINEL'}, {kind: 'final'});
  });
  assert.equal(f.progress().length, 3);
  assert.deepEqual(f.progress().map(row => row.data), [counts(1), counts(1, {duplicate: 1}), counts(1, {duplicate: 1, empty: 1})]);
  for (const row of f.progress()) {
    assert.equal(row.source, 'trace-events');
    assert.deepEqual(row.correlation, {qqMessageId: '701', sessionKey: 'agent:main:kurumi-qq:direct:700001', senderId: '700001'});
    assert.deepEqual(Object.keys(row.data).sort(), ['deliveredTransitions', 'fallbackSent', 'suppressed']);
  }
  assert(!JSON.stringify(f.traces()).includes('PRIVATE_'));
});

test('A successful final reply still records an empty tool-start suppression', async t => {
  const f = dispatcherFixture(t);
  await f.run(async ({replyOptions: opts, dispatcherOptions: dispatcher}) => {
    await opts.onToolStart();
    await dispatcher.deliver({text: 'final'}, {kind: 'final'});
  });
  assert.deepEqual(f.progress().at(-1).data, counts(0, {empty: 1}));
  assert(!f.traces().some(row => row.kind === 'qq.silent_drop_suspected'));
});

test('Direct empty commentary and empty preambles increment the same suppression counter', async t => {
  const f = dispatcherFixture(t);
  await f.run(async ({replyOptions: opts, dispatcherOptions: dispatcher}) => {
    assert.deepEqual(await dispatcher.deliver({text: ' ', isCommentary: true}, {kind: 'block'}), {visibleReplySent: false});
    await opts.onItemEvent({kind: 'preamble', phase: 'end', progressText: ''});
    await dispatcher.deliver({text: 'final'}, {kind: 'final'});
  });
  assert.deepEqual(f.deliveries.map(row => row.text), ['final']);
  assert.deepEqual(f.progress().at(-1).data, counts(0, {empty: 2}));
});

test('A final-only partial remains a final reply without creating a progress transition', async t => {
  const f = dispatcherFixture(t);
  await f.run(async ({replyOptions: opts, dispatcherOptions: dispatcher}) => {
    opts.onAssistantMessageStart(); opts.onPartialReply({text: 'only the final answer'});
    await dispatcher.deliver({text: 'only the final answer'}, {kind: 'final'});
  });
  assert.deepEqual(f.deliveries.map(row => row.text), ['only the final answer']);
  assert.deepEqual(f.progress(), []);
});

test('Unavailable progress diagnostics cannot break transition or final delivery', async t => {
  const f = dispatcherFixture(t), unavailable = path.join(f.dir, 'not-a-directory');
  fs.writeFileSync(unavailable, 'fixture');
  const result = await f.run(async ({replyOptions: opts, dispatcherOptions: dispatcher}) => {
    f.cfg.channels['kurumi-qq'].stateDir = unavailable;
    await opts.onItemEvent({kind: 'preamble', progressText: 'a real transition'});
    await opts.onToolStart();
    await dispatcher.deliver({text: 'final'}, {kind: 'final'});
  });
  assert.equal(result.ok, true);
  assert.deepEqual(f.deliveries.map(row => row.text), ['a real transition', 'final']);
  assert.deepEqual(f.warnings, []);
});

test('The dispatcher sends one 90-second tool-stage fallback and a later final without reentering the model', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = dispatcherFixture(t);
  await f.run(async ({replyOptions: opts, dispatcherOptions: dispatcher}) => {
    await opts.onToolStart({name: 'PRIVATE_TOOL_SENTINEL'});
    t.mock.timers.tick(89_999); await idle(); assert.deepEqual(f.deliveries, []);
    t.mock.timers.tick(1); await idle();
    assert.deepEqual(f.deliveries.map(row => row.text), ['还在处理中，这一步稍微有点久，弄好了马上发你。']);
    assert.deepEqual(f.progress().at(-1).data, counts(0, {empty: 1}, true));
    t.mock.timers.tick(900_000); await idle(); assert.equal(f.deliveries.length, 1);
    await dispatcher.deliver({text: 'PRIVATE_FINAL_SENTINEL'}, {kind: 'final'});
  });
  assert.equal(f.deliveries.length, 2);
  assert.equal(new Set(f.deliveries.map(row => row.key)).size, 2);
  assert(!JSON.stringify(f.traces()).includes('PRIVATE_'));
  assert.deepEqual(f.warnings, []);
});

for (const mode of ['transition', 'block', 'final', 'dispatch failure', 'abort']) test(`The dispatcher cancels its fallback on ${mode}`, async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = dispatcherFixture(t), abort = new AbortController();
  const running = f.run(async ({replyOptions: opts, dispatcherOptions: dispatcher}) => {
    if (mode === 'transition') await opts.onItemEvent({kind: 'preamble', progressText: 'working'});
    if (mode === 'block') await dispatcher.deliver({text: 'working', isCommentary: true}, {kind: 'block'});
    if (mode === 'final') await dispatcher.deliver({text: 'done'}, {kind: 'final'});
    if (mode === 'dispatch failure') throw Error('synthetic dispatch failure');
    if (mode === 'abort') abort.abort();
    t.mock.timers.tick(90_000); await idle();
  }, {signal: abort.signal});
  if (mode === 'dispatch failure') await assert.rejects(running, /synthetic dispatch failure/);
  else await running;
  t.mock.timers.tick(900_000); await idle();
  assert.equal(f.deliveries.length, ['transition', 'block', 'final'].includes(mode) ? 1 : 0);
  assert.equal(f.progress().some(row => row.data.fallbackSent), false);
});

test('An immediately completed dispatcher leaves no fallback timer or late commentary delivery', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = dispatcherFixture(t); let callbacks, dispatcher;
  await f.run(async params => { callbacks = params.replyOptions; dispatcher = params.dispatcherOptions; });
  t.mock.timers.tick(90_000); await idle();
  await callbacks.onItemEvent({kind: 'preamble', progressText: 'late text'});
  await dispatcher.deliver({text: 'late text', isCommentary: true}, {kind: 'block'});
  assert.deepEqual(f.deliveries, []);
  assert.deepEqual(f.progress(), []);
});

for (const via of ['config', 'options']) test(`Silence settings and an optional formatter are injectable through ${via}`, async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = dispatcherFixture(t, {silenceFallbackMs: via === 'config' ? 20 : 0});
  await f.run(async () => {
    t.mock.timers.tick(19); await idle(); assert.deepEqual(f.deliveries, []);
    t.mock.timers.tick(1); await idle();
    assert.deepEqual(f.deliveries.map(row => row.text), ['PRIVATE_FORMATTED_FALLBACK']);
  }, {formatSilenceFallback: ({activeTools, lastToolName}) => {
    assert.equal(activeTools, false); assert.equal(lastToolName, undefined); return 'PRIVATE_FORMATTED_FALLBACK';
  }, ...(via === 'options' ? {silenceFallbackMs: 20} : {})});
  assert.deepEqual(f.progress().at(-1).data, counts(0, {}, true));
  assert(!JSON.stringify(f.traces()).includes('PRIVATE_'));
});

for (const via of ['config', 'options']) test(`Nonpositive ${via} silence settings disable fallback in the dispatcher`, async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = dispatcherFixture(t, {silenceFallbackMs: via === 'config' ? -1 : 1});
  await f.run(async () => {
    t.mock.timers.tick(900_000); await idle();
  }, via === 'options' ? {silenceFallbackMs: 0} : {});
  assert.deepEqual(f.deliveries, []);
  assert.deepEqual(f.progress(), []);
});

test('Real OpenClaw buffered dispatch preserves preambles without partials and dedupes its commentary block', async t => {
  const f = dispatcherFixture(t);
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = f.dir;
  t.after(() => {
    if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  });
  const {finalizeInboundContext, dispatchReplyWithBufferedBlockDispatcher} = await import('openclaw/plugin-sdk/reply-dispatch-runtime');
  await f.run(params => dispatchReplyWithBufferedBlockDispatcher({...params, ctx: finalizeInboundContext(params.ctx),
    replyResolver: async (_ctx, opts) => {
      await opts.onItemEvent({kind: 'preamble', phase: 'end', progressText: '正在核对页面'});
      assert.deepEqual(f.deliveries.map(row => row.text), ['正在核对页面']);
      // Some SDK paths filter onBlockReply before channel delivery when streaming is
      // disabled. Exercise the standalone channel block path explicitly as well.
      await params.dispatcherOptions.deliver({text: '正在核对页面', isCommentary: true}, {kind: 'block'});
      return {text: '已完成核对'};
    },
  }));
  assert.deepEqual(f.deliveries.map(row => row.text), ['正在核对页面', '已完成核对']);
  assert.deepEqual(f.progress().at(-1).data, counts(1, {duplicate: 1}));
});

test('The channel manifest accepts the configurable progress and silence settings', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../openclaw.plugin.json', import.meta.url)));
  const fields = manifest.channelConfigs['kurumi-qq'].schema.properties;
  assert.equal(fields.progressMinIntervalMs.default, DEFAULT_PROGRESS_MIN_INTERVAL_MS);
  assert.equal(fields.progressMaxCount.default, DEFAULT_PROGRESS_MAX_COUNT);
  assert.equal(fields.silenceFallbackMs.default, DEFAULT_SILENCE_FALLBACK_MS);
  assert.equal(fields.silenceFallbackMs.minimum, undefined); // All nonpositive values disable fallback.
});
