// Document 29 deterministic organizer and snapshot CLI tests. Synthetic data,
// injected model responses only; no network, QQ, N3 or production access.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {emptyState, initializeContinuity, replaceNotice, digest} from '../../packages/memory-continuity/index.js';
import {SCHEMA_V3, NOTICE_V3} from '../../plugins/kurumi-memory/system/policy.js';
import {RecordApplication} from '../../plugins/kurumi-memory/system/application.js';
import {ORGANIZER_ALLOWED_KINDS, ORGANIZER_SYSTEM_PROMPT, runOrganizerPass, renderOrganizerReport} from '../../plugins/kurumi-memory/system/organizer.js';
import {memoryOrganizeMain} from '../../../scripts/fusion/memory-organize.mjs';

const owner = '100001', when = '2026-12-01T12:00:00.000Z', key = `agent:main:kurumi-qq:direct:${owner}`;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-organizer-test-')), workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, {mode: 0o700}); fs.mkdirSync(path.join(workspace, '.kurumi-memory'), {mode: 0o700});
  const file = path.join(workspace, '.kurumi-memory/state.sqlite');
  fs.writeFileSync(file, '', {mode: 0o600}); fs.writeFileSync(path.join(workspace, 'MEMORY.md'), NOTICE_V3, {mode: 0o600});
  const db = new DatabaseSync(file), {facts: ignored, ...aux} = emptyState(owner);
  try {db.exec(SCHEMA_V3); db.prepare('INSERT INTO memory_aux VALUES(1,?)').run(JSON.stringify(aux));} finally {db.close();}
  const store = new RecordApplication({workspace, ownerId: owner});
  t.after(() => {store.close(); fs.rmSync(root, {recursive: true, force: true});});
  let sequence = 0;
  const ingress = text => store.appendIngress({ownerId: owner, sessionKey: key, sessionId: 'synthetic-session',
    messageId: 'synthetic-' + ++sequence, runId: 'synthetic-' + sequence, at: Date.parse(when), raw: text});
  const add = (kind, rawId, patch = {}) => store.write({kind, about: kind === 'note' ? 'self' : 'owner',
    basis: kind === 'note' ? 'self' : kind === 'fact' ? 'stated' : 'inferred', text: '合成记录', sources: [{rawId}], ...patch}, {runId: 'fixture'});
  const mask = rawId => store.db.prepare('INSERT INTO memory_masks VALUES(?,?,?,?,?)').run(digest('mask-' + rawId), rawId, null, null, 'synthetic-mask');
  return {root, workspace, store, ingress, add, mask};
}
const note = (rawId, patch = {}) => ({kind: 'note', about: 'self', basis: 'self', text: '仅在此合成场景验证过的经验', sources: [{rawId}], ...patch});
const topic = (rawId, patch = {}) => ({kind: 'topic_impression', about: 'owner', basis: 'inferred', text: '这次谈到数分时有些吐槽，尚不足以认定长期偏好',
  sources: [{rawId}], attrs: {topic: '数值分析', aliases: ['数分'], tone: 'vent', importance: 3, lastOccurredAt: when}, ...patch});

test('organizer resumes the committed cursor across bounded multi-batch passes without duplicate writes', async t => {
  const f = fixture(t), ids = Array.from({length: 5}, (_, index) => f.ingress('合成经历 ' + index)), received = [];
  const summarizeBatch = async input => {
    assert.equal(input.systemPrompt, ORGANIZER_SYSTEM_PROMPT);
    assert.deepEqual(Object.keys(input).sort(), ['batchId', 'entries', 'existing', 'systemPrompt']);
    received.push(...input.entries.map(entry => entry.rawId));
    return {commands: input.entries.map(entry => note(entry.rawId))};
  };
  const first = await runOrganizerPass(f.store, {summarizeBatch, batchLimit: 2, maxBatches: 1, runId: 'first'});
  assert.deepEqual(first, {ok: true, done: false, batchesProcessed: 1, skippedEmptyBatches: 0, recordsWritten: 2, droppedCommands: 0, conflicts: 0});
  const second = await runOrganizerPass(f.store, {summarizeBatch, batchLimit: 2, runId: 'second'});
  assert.equal(second.done, true); assert.equal(second.batchesProcessed, 2); assert.equal(second.recordsWritten, 3);
  assert.deepEqual(received, ids); assert.equal(f.store.records().length, 5);
  assert(f.store.db.prepare('SELECT actor, run_id FROM memory_versions').all().every(row => row.actor === 'organizer' && ['first', 'second'].includes(row.run_id)));
  const resumed = await runOrganizerPass(f.store, {runId: 'already-done'});
  assert.equal(resumed.done, true); assert.equal(resumed.batchesProcessed, 0);
  const independent = await runOrganizerPass(f.store, {cursorName: 'review', summarizeBatch: async () => ({commands: []}), batchLimit: 100});
  assert.equal(independent.batchesProcessed, 1); assert.equal(independent.done, true);
  assert(Object.isFrozen(ORGANIZER_ALLOWED_KINDS));
});

test('all-masked batches commit without summarization; masked raws and existing derivatives never enter context or reports', async t => {
  const f = fixture(t), hidden = f.ingress('MASKED_CHAT_SENTINEL'), alsoHidden = f.ingress('MASKED_SECOND_SENTINEL');
  f.add('topic_impression', hidden, {text: 'MASKED_TOPIC_SENTINEL', attrs: {topic: 'MASKED_ALIAS_SENTINEL'}});
  f.add('episode', hidden, {text: 'MASKED_EPISODE_SENTINEL'});
  f.mask(hidden); f.mask(alsoHidden);
  const visible = f.ingress('可见的合成经历'), visibleTopic = f.add('topic_impression', visible, {attrs: {topic: '数分'}});
  let calls = 0;
  const stats = await runOrganizerPass(f.store, {batchLimit: 2, summarizeBatch: async input => {
    calls++;
    assert.deepEqual(input.entries.map(entry => entry.rawId), [visible]);
    assert.deepEqual(input.existing.topics.map(record => record.id), [visibleTopic.id]);
    assert.deepEqual(input.existing.recentEpisodes, []);
    assert(!JSON.stringify(input).includes('MASKED_'));
    return {commands: [note(visible)]};
  }});
  assert.equal(calls, 1); assert.equal(stats.skippedEmptyBatches, 1); assert.equal(stats.batchesProcessed, 2); assert.equal(stats.done, true);
  const report = renderOrganizerReport(f.store, {stats});
  assert(!report.includes('MASKED_')); assert(!report.includes(hidden)); assert(!report.includes(alsoHidden));
  assert(report.includes(visible)); assert.match(report, /全遮罩空批次：1/u);
  const empty = fixture(t), masked = empty.ingress('纯遮罩批次'); empty.mask(masked);
  const noSummarizer = await runOrganizerPass(empty.store);
  assert.equal(noSummarizer.skippedEmptyBatches, 1); assert.equal(noSummarizer.done, true);
});

test('cursor conflict backs off before re-reading the cursor, then summarizes only the new batch', async t => {
  const f = fixture(t), first = f.ingress('并发前的合成原文'), second = f.ingress('并发后的合成原文'), received = [];
  const commit = f.store.commitBatch.bind(f.store); let collided = false;
  f.store.commitBatch = (...args) => {
    if (!collided) {
      collided = true;
      const parallel = f.store.nextBatch({limit: 1, runId: 'parallel'});
      commit(parallel.batchId, [], {runId: 'parallel'});
    }
    return commit(...args);
  };
  t.mock.timers.enable({apis: ['setTimeout']});
  const pass = runOrganizerPass(f.store, {batchLimit: 1, summarizeBatch: async ({entries}) => {
    received.push(entries[0].rawId); return {commands: [note(entries[0].rawId)]};
  }});
  await nextTurn(); assert.deepEqual(received, [first]);
  t.mock.timers.tick(24); await nextTurn(); assert.deepEqual(received, [first]);
  t.mock.timers.tick(1);
  const stats = await pass;
  assert.deepEqual(received, [first, second]); assert.equal(stats.conflicts, 1); assert.equal(stats.recordsWritten, 1); assert.equal(stats.done, true);
  assert.deepEqual(f.store.records()[0].sources, [{rawId: second}]);
});

test('forgetting an in-flight batch makes it stale; a fresh masked batch advances without resending its content', async t => {
  const f = fixture(t), raw = f.ingress('即将遗忘的合成经历'), existing = f.add('episode', raw);
  let calls = 0;
  const stats = await runOrganizerPass(f.store, {summarizeBatch: async () => {
    calls++; f.store.forget([existing.id], {runId: 'concurrent-forget'}); return {commands: [note(raw)]};
  }});
  assert.equal(calls, 1); assert.equal(stats.conflicts, 1); assert.equal(stats.skippedEmptyBatches, 1);
  assert.equal(stats.recordsWritten, 0); assert.equal(stats.droppedCommands, 1); assert.equal(stats.done, true);
  assert(!renderOrganizerReport(f.store).includes(raw));
});

test('both conflict codes stop after the configured retry budget without advancing the cursor', async t => {
  for (const code of ['memory_cursor_conflict', 'memory_batch_stale']) {
    const f = fixture(t); f.ingress('持续冲突的合成内容'); let attempts = 0;
    f.store.commitBatch = () => {attempts++; throw Object.assign(Error('synthetic conflict'), {code});};
    const stats = await runOrganizerPass(f.store, {maxConflictRetries: 2, summarizeBatch: async () => ({commands: []})});
    assert.equal(attempts, 3); assert.equal(stats.conflicts, 3); assert.equal(stats.reason, code);
    assert.equal(stats.ok, false); assert.equal(stats.done, false); assert.equal(stats.batchesProcessed, 0);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM memory_cursors').get().n, 0);
  }
});

test('command filtering rejects disallowed kinds, foreign/masked sources, stale or identity-changing updates and malformed attributes', async t => {
  const f = fixture(t), raw = f.ingress('合成事实来源'), foreign = f.ingress('其他批次合成原文'), masked = f.ingress('被遮罩的合成原文');
  const prior = f.add('note', foreign), hidden = f.add('episode', masked), fact = f.add('fact', raw, {text: '合成事实来源'});
  f.mask(masked);
  const commands = [
    note(raw, {state: 'forgotten', external: false, actor: 'owner'}),
    note(raw, {sources: [{recordId: prior.id}]}),
    note(raw, {id: prior.id, expectedVersion: prior.version, text: '更新一条合成经验'}),
    note(raw, {kind: 'fact'}), note(raw, {kind: 'rhythm'}), note(raw, {kind: 'thread'}),
    note(foreign), note(masked), note(raw, {sources: []}), note(raw, {sources: [{recordId: hidden.id}]}),
    note(raw, {sources: [{recordId: digest('nonexistent')}]}), note(raw, {sources: [{rawId: raw, recordId: prior.id}]}),
    note(raw, {id: prior.id, expectedVersion: 0}), note(raw, {id: fact.id, expectedVersion: fact.version}),
    note(raw, {id: prior.id, expectedVersion: prior.version}), note(raw, {id: '', expectedVersion: 0}),
    note(raw, {expectedVersion: 2}), note(raw, {text: ''}), note(raw, {attrs: []}), topic(raw, {attrs: {topic: '数分', tone: 'permanent'}}),
    note(raw, {kind: 'inference', about: 'owner', basis: 'stated'}), null,
  ];
  let committed;
  const commit = f.store.commitBatch.bind(f.store);
  f.store.commitBatch = (batchId, values, context) => {committed = values; return commit(batchId, values, context);};
  const stats = await runOrganizerPass(f.store, {batchLimit: 1, maxBatches: 1, summarizeBatch: async () => ({commands})});
  assert.equal(stats.recordsWritten, 3); assert.equal(stats.droppedCommands, commands.length - 3);
  assert(committed.every(command => !('actor' in command) && !('state' in command) && !('external' in command)));
  assert.equal(f.store.record(prior.id).version, 2); assert.equal(f.store.record(fact.id).version, 1);
  assert.equal(f.store.records().some(record => record.kind === 'rhythm'), false);
  assert.equal(f.store.records().filter(record => record.kind === 'fact').length, 1);
});

test('invalid envelopes and summarizer failures leave the batch uncommitted; source cycles are dropped individually', async t => {
  const f = fixture(t), raw = f.ingress('合成来源'), first = f.add('note', raw), second = f.add('note', raw);
  for (const summarizeBatch of [async () => ({commands: 'not-an-array'}), async () => {throw Error('synthetic model failure');}]) {
    await assert.rejects(runOrganizerPass(f.store, {summarizeBatch}));
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM memory_cursors').get().n, 0);
  }
  const stats = await runOrganizerPass(f.store, {summarizeBatch: async () => ({commands: [
    note(raw, {id: first.id, expectedVersion: 1, sources: [{recordId: second.id}]}),
    note(raw, {id: second.id, expectedVersion: 1, sources: [{recordId: first.id}]}),
  ]})});
  assert.equal(stats.recordsWritten, 1); assert.equal(stats.droppedCommands, 1);
  assert(f.store.records().every(record => f.store.visible(record)));
});

test('portraits update the existing singleton by CAS, allow only one per about, and preserve invisible singleton safety', async t => {
  const f = fixture(t), one = f.ingress('第一批合成画像依据'), two = f.ingress('第二批合成画像依据');
  const ownerPortrait = f.add('portrait', one, {text: '旧的合成画像'});
  let calls = 0;
  const portrait = (rawId, patch = {}) => ({kind: 'portrait', about: 'owner', basis: 'inferred', text: '基于这次材料的暂时理解', sources: [{rawId}], ...patch});
  const stats = await runOrganizerPass(f.store, {batchLimit: 1, summarizeBatch: async ({entries, existing}) => {
    calls++; assert.equal(existing.portraits.filter(record => record.about === 'owner').length, 1);
    return {commands: calls === 1 ? [portrait(entries[0].rawId), portrait(entries[0].rawId), portrait(entries[0].rawId, {about: 'self', basis: 'self'})]
      : [portrait(entries[0].rawId, {id: ownerPortrait.id, expectedVersion: 2})]};
  }});
  assert.equal(stats.recordsWritten, 3); assert.equal(stats.droppedCommands, 1);
  assert.equal(f.store.record(ownerPortrait.id).version, 3); assert.equal(f.store.history(ownerPortrait.id).length, 3);
  assert.equal(f.store.records().filter(record => record.kind === 'portrait').length, 2);
  assert.deepEqual(f.store.record(ownerPortrait.id).sources, [{rawId: two}]);
  const hidden = fixture(t), hiddenRaw = hidden.ingress('遮罩画像来源'); hidden.add('portrait', hiddenRaw); hidden.mask(hiddenRaw);
  const visibleRaw = hidden.ingress('新批次的可见来源');
  const safe = await runOrganizerPass(hidden.store, {summarizeBatch: async ({existing}) => {
    assert.deepEqual(existing.portraits, []); return {commands: [portrait(visibleRaw)]};
  }});
  assert.equal(safe.recordsWritten, 0); assert.equal(safe.droppedCommands, 1); assert.equal(safe.done, true);
});

test('report has all three review sections and real transitive rawId provenance without raw bodies or masked records', async t => {
  const f = fixture(t), raw = f.ingress('RAW_BODY_SHOULD_NOT_APPEAR_IN_REPORT');
  const stats = await runOrganizerPass(f.store, {summarizeBatch: async () => ({commands: [topic(raw),
    {kind: 'episode', about: 'owner', basis: 'observed', text: '一起聊了数值分析', sources: [{rawId: raw}], attrs: {topics: ['数值分析'], tone: 'casual'}},
    {kind: 'inference', about: 'owner', basis: 'inferred', text: '可能在意推导过程，尚待后续观察', sources: [{rawId: raw}]}, note(raw)]})});
  const episode = f.store.records().find(record => record.kind === 'episode');
  f.store.write({kind: 'portrait', about: 'owner', basis: 'inferred', text: '暂时的画像', sources: [{recordId: episode.id}]}, {runId: 'derived-portrait'});
  const report = renderOrganizerReport(f.store, {stats});
  for (const heading of ['## 一、话题模糊印象表（topic_impression）', '## 二、经历概要列表（episode）', '## 三、主人画像与推断草稿（portrait / inference / note）']) assert(report.includes(heading));
  assert.match(report, /原始行总数：1/u); assert.match(report, /已处理批次：1/u); assert.match(report, /topic_impression: 1/u);
  assert.equal(report.split('来源 rawId：`' + raw + '`').length - 1, 5);
  assert(report.includes('数分')); assert(report.includes('vent')); assert(!report.includes('RAW_BODY_SHOULD_NOT_APPEAR'));
});

function productionFixture(t, {memory = 'p2', host = true} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-memory-snapshot-test-')), prodRoot = path.join(root, 'production');
  const workspace = path.join(prodRoot, 'workspace'), tempParent = path.join(root, 'temporary');
  fs.mkdirSync(workspace, {recursive: true, mode: 0o700}); fs.mkdirSync(tempParent, {mode: 0o700});
  const config = {channels: {'kurumi-qq': {ownerId: owner}}, models: {providers: {
    expensive: {baseUrl: 'https://expensive.invalid/v1', api: 'openai-completions', apiKey: '${EXPENSIVE_KEY}', models: [{id: 'large-model'}]},
    deepseek: {baseUrl: 'https://deepseek.invalid', api: 'openai-completions', apiKey: {source: 'env', id: 'SYNTHETIC_KEY'}, models: [{id: 'deepseek-flash'}]},
  }}, agents: {defaults: {model: {primary: 'expensive/large-model'}}}};
  fs.writeFileSync(path.join(prodRoot, 'openclaw.json'), JSON.stringify(config), {mode: 0o600});
  fs.writeFileSync(path.join(prodRoot, '.env'), 'SYNTHETIC_KEY="PRIVATE_SYNTHETIC_API_KEY"\nEXPENSIVE_KEY=PRIVATE_EXPENSIVE_KEY\n', {mode: 0o600});
  const open = [];
  if (memory !== 'none') {
    const state = emptyState(owner);
    state.facts = [{id: '123456abcdef', text: '合成的旧记忆', kind: 'fact', createdAt: when, updatedAt: when,
      source: {origin: 'current_owner', messageId: 'seed', sessionKey: key, sessionId: 'seed-session', runId: 'seed-run', at: when, rawHash: digest('合成的旧记忆'), evidence: '合成的旧记忆'}}];
    initializeContinuity(workspace, state); replaceNotice(workspace);
    const db = new DatabaseSync(path.join(workspace, '.kurumi-memory/state.sqlite'));
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    // A valid P2 update remains in the WAL, not just in the main file.
    state.revision = 1;
    db.prepare('UPDATE memory_state SET revision=1,state_json=?').run(JSON.stringify(state));
    open.push(db);
  }
  if (host) {
    const file = path.join(prodRoot, 'agents/main/agent/openclaw-agent.sqlite');
    fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    const db = new DatabaseSync(file); open.push(db);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
      CREATE TABLE session_windows(session_id TEXT,session_key TEXT,created_at INTEGER,updated_at INTEGER,channel TEXT,account_id TEXT,chat_type TEXT,primary_conversation_id TEXT);
      CREATE TABLE transcript_events(session_id TEXT,seq INTEGER,event_json TEXT,event_zstd BLOB,created_at INTEGER);`);
    for (const [sessionId, sessionKey] of [['owner', key], ['member', 'agent:qq-user-100002:kurumi-qq:direct:100002']]) {
      db.prepare('INSERT INTO session_windows VALUES(?,?,?,?,?,?,?,?)').run(sessionId, sessionKey, 1, Number.MAX_SAFE_INTEGER, 'kurumi-qq', 'default', 'direct', sessionId);
    }
    const append = (seq, content, role, patch = {}, session = 'owner') => db.prepare('INSERT INTO transcript_events VALUES(?,?,?,?,?)')
      .run(session, seq, JSON.stringify({type: 'message', timestamp: when, message: {role, content}, ...patch}), null, Date.parse(when));
    append(1, 'PRIVATE_RAW_CHAT_SENTINEL', 'user'); append(2, '合成的普通回复', 'assistant');
    append(3, '周期通知不要进入记忆', 'assistant', {inputProvenance: {kind: 'periodic_broadcast'}});
    append(4, '以下是绑定当前用户的业务结果：合成机械提示', 'user');
    append(5, 'x'.repeat(4500) + 'PRIVATE_TOOL_TAIL_SENTINEL', 'toolResult', {message: {role: 'toolResult', toolName: 'web_fetch', content: 'x'.repeat(4500) + 'PRIVATE_TOOL_TAIL_SENTINEL'}});
    append(6, 'PRIVATE_MEMBER_SENTINEL', 'user', {}, 'member');
  }
  t.after(() => {for (const db of open) db.close(); fs.rmSync(root, {recursive: true, force: true});});
  return {root, prodRoot, workspace, tempParent, config};
}

function treeFingerprint(root) {
  const result = {};
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const file = path.join(dir, entry.name), stat = fs.lstatSync(file, {bigint: true});
      if (entry.isDirectory()) walk(file);
      else result[path.relative(root, file)] = [stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs,
        createHash('sha256').update(fs.readFileSync(file)).digest('hex')].join(':');
    }
  };
  walk(root); return result;
}
async function cli(args, options) {
  let stdout = '', stderr = '';
  const status = await memoryOrganizeMain(args, {stdout: {write: text => {stdout += text;}}, stderr: {write: text => {stderr += text;}}, ...options});
  assert(!stdout.includes('PRIVATE_')); assert(!stderr.includes('PRIVATE_'));
  return {status, stdout, stderr};
}

test('snapshot dry-run migrates a WAL-backed P2 clone and denoises the WAL-backed host, with zero source mutations or model calls', async t => {
  const f = productionFixture(t), before = treeFingerprint(f.prodRoot);
  const result = await cli(['--snapshot-prod', '--dry-run', '--prod-root', f.prodRoot, '--batch-limit', '2'], {
    tempParent: f.tempParent, fetchImpl: async () => assert.fail('dry-run must never call a model'),
  });
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '');
  const stats = JSON.parse(result.stdout);
  assert.equal(stats.totalRawRows, 4); assert.equal(stats.visibleRawRows, 4); assert.equal(stats.batchCount, 2);
  assert.deepEqual(stats.originBreakdown, {owner_said: 1, she_said: 1, tool_result: 0, external: 2});
  assert.deepEqual(stats.ingest, {seen: 5, retained: 4});
  assert.deepEqual(treeFingerprint(f.prodRoot), before); assert.deepEqual(fs.readdirSync(f.tempParent), []);
  // Exercise the same CLI entry boundary directly: restricted test runners may
  // suppress child-process stdout even when the child exits successfully.
  const repeated = await cli(['--snapshot-prod', '--dry-run', '--prod-root', f.prodRoot], {
    tempParent: f.tempParent, fetchImpl: async () => assert.fail('dry-run must never call a model'),
  });
  assert.equal(repeated.status, 0, repeated.stderr); assert.equal(repeated.stderr, '');
  const executable = repeated.stdout;
  assert.equal(JSON.parse(executable).totalRawRows, 4); assert(!executable.includes('PRIVATE_'));
  assert.deepEqual(treeFingerprint(f.prodRoot), before); assert.deepEqual(fs.readdirSync(f.tempParent), []);
});

test('snapshot apply uses structured JSON through the preferred provider, keeps the sandbox private and writes a 0600 provenance report', async t => {
  const f = productionFixture(t), before = treeFingerprint(f.prodRoot), out = path.join(f.root, 'reports/review.md');
  let calls = 0;
  const result = await cli(['--snapshot-prod', '--apply', '--prod-root', f.prodRoot, '--out', out, '--batch-limit', '2'], {
    tempParent: f.tempParent, fetchImpl: async (url, request) => {
      calls++; assert.equal(url, 'https://deepseek.invalid/chat/completions');
      assert.equal(request.headers.Authorization, 'Bearer PRIVATE_SYNTHETIC_API_KEY'); assert.equal(request.redirect, 'error');
      const body = JSON.parse(request.body); assert.equal(body.model, 'deepseek-flash'); assert.deepEqual(body.response_format, {type: 'json_object'});
      assert(!('tools' in body)); assert.equal(body.messages[0].content, ORGANIZER_SYSTEM_PROMPT);
      const input = JSON.parse(body.messages[1].content);
      assert(!JSON.stringify(input).includes('PRIVATE_TOOL_TAIL_SENTINEL')); assert(!JSON.stringify(input).includes('PRIVATE_MEMBER_SENTINEL'));
      const sandbox = path.join(f.tempParent, fs.readdirSync(f.tempParent)[0]);
      assert.equal(fs.statSync(sandbox).mode & 0o777, 0o700);
      const dbFile = path.join(sandbox, 'workspace/.kurumi-memory/state.sqlite');
      assert.equal(fs.statSync(dbFile).mode & 0o777, 0o600);
      const db = new DatabaseSync(dbFile, {readOnly: true});
      try {
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
        assert.equal(JSON.parse(db.prepare('SELECT state_json FROM memory_aux').get().state_json).revision >= 1, true);
        assert.equal(db.prepare("SELECT count(*) n FROM memory_records WHERE kind='fact'").get().n, 1);
      } finally {db.close();}
      return {ok: true, json: async () => ({choices: [{message: {content: JSON.stringify({commands: [topic(input.entries[0].rawId)]})}}]})};
    },
  });
  assert.equal(result.status, 0, result.stderr); assert.equal(calls, 2);
  const stats = JSON.parse(result.stdout); assert.equal(stats.organizer.done, true); assert.equal(stats.organizer.recordsWritten, 2);
  assert.equal(fs.statSync(out).mode & 0o777, 0o600); assert.match(fs.readFileSync(out, 'utf8'), /来源 rawId：`[a-f0-9]{64}`/u);
  assert.deepEqual(treeFingerprint(f.prodRoot), before); assert.deepEqual(fs.readdirSync(f.tempParent), []);
});

test('empty memory initializes v3 on the copy; explicit provider/model selection is respected and source state stays unchanged', async t => {
  const f = productionFixture(t, {memory: 'none'}), before = treeFingerprint(f.prodRoot);
  const result = await cli(['--snapshot-prod', '--apply', '--prod-root', f.prodRoot, '--provider', 'expensive', '--model', 'large-model', '--out', path.join(f.root, 'report.md')], {
    tempParent: f.tempParent, fetchImpl: async (url, request) => {
      assert.equal(url, 'https://expensive.invalid/v1/chat/completions'); assert.equal(JSON.parse(request.body).model, 'large-model');
      assert.equal(request.headers.Authorization, 'Bearer PRIVATE_EXPENSIVE_KEY');
      return {ok: true, json: async () => ({choices: [{message: {content: '{"commands":[]}'}}]})};
    },
  });
  assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).totalRawRows, 3);
  assert.deepEqual(treeFingerprint(f.prodRoot), before); assert.deepEqual(fs.readdirSync(f.tempParent), []);
});

test('snapshot failures and invalid model replies are redacted, preserve production and clean the sandbox', async t => {
  const f = productionFixture(t), before = treeFingerprint(f.prodRoot), out = path.join(f.root, 'report.md');
  for (const fetchImpl of [
    async () => {throw Error('PRIVATE_TRANSPORT_KEY PRIVATE_RAW_CHAT_SENTINEL');},
    async () => {throw Object.assign(Error('PRIVATE_TRANSPORT_KEY'), {code: 'memory_organizer_private_transport_key'});},
    async () => ({ok: false, text: async () => 'PRIVATE_HTTP_BODY'}),
    async () => ({ok: true, json: async () => ({choices: [{message: {content: 'PRIVATE_INVALID_JSON'}}]})}),
    async () => ({ok: true, json: async () => ({choices: [{finish_reason: 'length', message: {content: '{"commands":[]}'}}]})}),
    async () => ({ok: true, json: async () => ({choices: [{message: {content: '{"commands":[]}', tool_calls: [{id: 'forbidden'}]}}]})}),
  ]) {
    const result = await cli(['--snapshot-prod', '--apply', '--prod-root', f.prodRoot, '--out', out], {tempParent: f.tempParent, fetchImpl});
    assert.equal(result.status, 1); assert.equal(result.stdout, ''); assert.equal(JSON.parse(result.stderr).ok, false);
    assert(!result.stderr.includes('private_transport_key'));
    assert(!fs.existsSync(out)); assert.deepEqual(fs.readdirSync(f.tempParent), []); assert.deepEqual(treeFingerprint(f.prodRoot), before);
  }
});

test('CLI refuses production report paths, symlink escapes and invalid modes/limits before any model call', async t => {
  const f = productionFixture(t), before = treeFingerprint(f.prodRoot), linked = path.join(f.root, 'linked');
  fs.symlinkSync(f.prodRoot, linked);
  const base = ['--snapshot-prod', '--prod-root', f.prodRoot], rejected = [
    [...base, '--apply', '--out', path.join(f.prodRoot, 'forbidden.md')],
    [...base, '--apply', '--out', path.join(linked, 'forbidden.md')],
    ['--snapshot-prod', '--prod-root', linked],
    [...base, '--apply', '--dry-run'], [...base, '--batch-limit', '0'], [...base, '--batch-limit', '101'],
    [...base, '--max-batches', 'NaN'], [...base, '--out'], ['--dry-run'], [...base, '--unknown-flag'],
    [...base, '--apply', '--provider', 'expensive', '--model', 'deepseek/deepseek-flash', '--out', path.join(f.root, 'report.md')],
  ];
  for (const args of rejected) {
    const result = await cli(args, {tempParent: f.tempParent, fetchImpl: async () => assert.fail('invalid input must not reach the model')});
    assert.equal(result.status, 1); assert.equal(result.stdout, ''); assert.equal(JSON.parse(result.stderr).ok, false);
    assert.deepEqual(fs.readdirSync(f.tempParent), []); assert.deepEqual(treeFingerprint(f.prodRoot), before);
  }
  const overlap = await cli(base, {tempParent: f.prodRoot});
  assert.equal(overlap.status, 1); assert.equal(JSON.parse(overlap.stderr).error, 'memory_snapshot_roots_overlap');
  assert.deepEqual(treeFingerprint(f.prodRoot), before);
});

test('CLI --live refuses unmigrated P2 stores and organizes migrated v3 stores with metadata-only trace', async t => {
  const f = productionFixture(t);
  const rejected = await cli(['--live', '--dry-run', '--prod-root', f.prodRoot]);
  assert.equal(rejected.status, 1);
  assert.equal(JSON.parse(rejected.stderr).error, 'memory_organizer_v3_required');

  const v3Root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-organizer-live-')), workspace = path.join(v3Root, 'workspace');
  t.after(() => fs.rmSync(v3Root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(workspace, '.kurumi-memory'), {recursive: true, mode: 0o700});
  const dbFile = path.join(workspace, '.kurumi-memory/state.sqlite');
  fs.writeFileSync(dbFile, '', {mode: 0o600}); fs.writeFileSync(path.join(workspace, 'MEMORY.md'), NOTICE_V3, {mode: 0o600});
  const db = new DatabaseSync(dbFile), {facts: ignored, ...aux} = emptyState(owner);
  try {db.exec(SCHEMA_V3); db.prepare('INSERT INTO memory_aux VALUES(1,?)').run(JSON.stringify(aux));} finally {db.close();}
  const store = new RecordApplication({workspace, ownerId: owner});
  const rawId = store.appendIngress({ownerId: owner, sessionKey: key, sessionId: 'live-session', messageId: 'live-1', runId: 'live-1', at: Date.parse(when), raw: '最近准备数分考试'});
  store.close();
  fs.writeFileSync(path.join(v3Root, 'openclaw.json'), JSON.stringify({
    channels: {'kurumi-qq': {ownerId: owner}},
    agents: {entries: {main: {workspace}}},
    models: {providers: {deepseek: {baseUrl: 'https://api.example.test/v1', api: 'openai-completions', apiKey: {source: 'env', id: 'DEEPSEEK_API_KEY'}, models: [{id: 'deepseek-flash'}]}}},
  }));
  fs.writeFileSync(path.join(v3Root, 'runtime-env.json'), JSON.stringify({DEEPSEEK_API_KEY: 'synthetic-live-key'}));
  const applied = await cli(['--live', '--apply', '--prod-root', v3Root], {
    fetchImpl: async () => ({ok: true, json: async () => ({choices: [{message: {content: JSON.stringify({commands: [topic(rawId)]})}}]})}),
  });
  assert.equal(applied.status, 0);
  const parsed = JSON.parse(applied.stdout);
  assert.equal(parsed.target, 'live'); assert.equal(parsed.organizer.recordsWritten, 1); assert.equal(parsed.reportWritten, false);
  const traceLine = fs.readFileSync(path.join(v3Root, 'channel/memory-events.jsonl'), 'utf8').trim();
  const trace = JSON.parse(traceLine);
  assert.equal(trace.kind, 'memory.organizer_pass'); assert.equal(trace.data.recordsWritten, 1);
  assert(!traceLine.includes('最近准备数分考试')); assert(!traceLine.includes('synthetic-live-key'));
});

test('system.organizerModel selects the organizer model, explicit CLI flags still win, and bad values fail before any model call', async t => {
  const f = productionFixture(t);
  const configFile = path.join(f.prodRoot, 'openclaw.json');
  const withModel = organizerModel => {
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    config.plugins = {entries: {'kurumi-memory': {config: {system: {organizerModel}}}}};
    fs.writeFileSync(configFile, JSON.stringify(config), {mode: 0o600});
  };
  const reply = () => ({ok: true, json: async () => ({choices: [{message: {content: JSON.stringify({commands: []})}}]})});
  const run = (extra, fetchImpl) => cli(['--snapshot-prod', '--prod-root', f.prodRoot, '--apply', ...extra, '--out', path.join(f.root, 'report.md')],
    {tempParent: f.tempParent, fetchImpl});
  let urls = [], models = [];
  const record = async (url, request) => {urls.push(url); models.push(JSON.parse(request.body).model); return reply();};

  withModel('expensive/large-model');
  const configured = await run([], record);
  assert.equal(configured.status, 0, configured.stderr);
  assert(urls.length > 0);
  assert(urls.every(url => url === 'https://expensive.invalid/v1/chat/completions'));
  assert(models.every(model => model === 'large-model'));

  urls = []; models = [];
  const override = await run(['--provider', 'deepseek'], record);
  assert.equal(override.status, 0, override.stderr);
  assert(urls.length > 0);
  assert(urls.every(url => url === 'https://deepseek.invalid/chat/completions'));
  assert(models.every(model => model === 'deepseek-flash'));

  for (const [value, code] of [
    ['expensive/missing-model', 'memory_organizer_model_unavailable'],
    ['absent/large-model', 'memory_organizer_chat_provider_required'],
    ['no-slash', 'memory_organizer_invalid_model_config'],
    [42, 'memory_organizer_invalid_model_config'],
  ]) {
    withModel(value);
    const result = await run([], async () => assert.fail('invalid organizerModel must not reach the model'));
    assert.equal(result.status, 1); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error, code);
    assert.deepEqual(fs.readdirSync(f.tempParent), []);
  }
});
