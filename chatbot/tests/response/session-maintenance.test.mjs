// Offline only: synthetic session stores and injected Gateway; no model, production state or QQ.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {zstdCompressSync} from 'node:zlib';
import {DEFAULT_COMPACTION_POLICY, evaluateCompactionDecision, evaluateIdleOrganizeDecision, inspectRuntimeMainSession,
  runSilentCompaction} from '../../packages/session-maintenance/index.js';
import {sessionFor} from '../../packages/access-control/index.js';
import {ownerPolicy} from '../access-control/fixtures.mjs';
import {hasPendingMemoryRaw, runSessionCompactCli} from '../../../scripts/fusion/session-compact.mjs';
import {SCHEMA_V3} from '../../plugins/kurumi-memory/system/policy.js';

const minute = 60_000;
const daytime = Date.parse('2026-12-05T12:00:00+08:00');
const nightly = Date.parse('2026-12-05T04:00:00+08:00');
const sessionKey = 'agent:main:kurumi-qq:direct:100001';
const secret = 'synthetic-credential-not-for-output';
const chat = 'SYNTHETIC_PRIVATE_CHAT_NOT_FOR_OUTPUT';
const eligible = {sessionId: 'current-session', estimatedTokens: 100_001, lastUserMessageAtMs: daytime - 120 * minute, foregroundActive: false};
const persistedEligible = {...eligible, totalTokens: eligible.estimatedTokens};

test('the quantified default policy is immutable', () => {
  assert(Object.isFrozen(DEFAULT_COMPACTION_POLICY));
  assert.deepEqual(DEFAULT_COMPACTION_POLICY, {
    idleTokenThreshold: 100_000, idleMinMs: 120 * minute, nightlyTokenThreshold: 60_000,
    nightlyIdleMinMs: 15 * minute, nightlyHourStart: 4, nightlyHourEnd: 5, timeZone: 'Asia/Shanghai',
  });
});

test('strict token thresholds and inclusive idle thresholds govern daytime and 4am', () => {
  for (const [estimatedTokens, idleMinutes, nowMs, shouldCompact, reason] of [
    [59_999, 120, daytime, false, 'below_threshold'],
    [59_999, 120, nightly, false, 'below_threshold'],
    [60_000, 120, nightly, false, 'below_threshold'],
    [60_001, 15, nightly, true, 'nightly_threshold'],
    [65_000, 120, daytime, false, 'below_idle_threshold'],
    [65_000, 15, nightly, true, 'nightly_threshold'],
    [65_000, 15 - 1 / minute, nightly, false, 'not_idle_enough'],
    [100_000, 120, daytime, false, 'below_idle_threshold'],
    [100_001, 120 - 1 / minute, daytime, false, 'not_idle_enough'],
    [100_001, 120, daytime, true, 'idle_threshold'],
    [100_001, 15, nightly, true, 'nightly_threshold'],
  ]) {
    const decision = evaluateCompactionDecision({estimatedTokens, lastUserMessageAtMs: nowMs - idleMinutes * minute, nowMs});
    assert.equal(decision.shouldCompact, shouldCompact, JSON.stringify({estimatedTokens, idleMinutes, nowMs}));
    assert.equal(decision.reason, reason);
    assert.equal(decision.idleMs, idleMinutes * minute);
  }
});

test('auto uses Shanghai 04:00 inclusive through 05:00 exclusive, independent of process timezone', () => {
  for (const [at, expectedHour, shouldCompact] of [
    ['2026-12-04T19:59:59.999Z', 3, false], ['2026-12-04T20:00:00.000Z', 4, true],
    ['2026-12-04T20:59:59.999Z', 4, true], ['2026-12-04T21:00:00.000Z', 5, false],
    ['2026-12-04T16:00:00.000Z', 0, false],
  ]) {
    const nowMs = Date.parse(at);
    const decision = evaluateCompactionDecision({estimatedTokens: 65_000, lastUserMessageAtMs: nowMs - 15 * minute, nowMs});
    assert.equal(decision.shanghaiHour, expectedHour);
    assert.equal(decision.shouldCompact, shouldCompact);
  }
});

test('explicit modes, custom policy, absent timestamps and future timestamps follow the contract', () => {
  const evaluate = overrides => evaluateCompactionDecision({...eligible, nowMs: daytime, ...overrides});
  assert.equal(evaluate({estimatedTokens: 65_000, mode: 'nightly'}).reason, 'nightly_threshold');
  assert.equal(evaluate({estimatedTokens: 65_000, mode: 'idle', nowMs: nightly}).shouldCompact, false);
  assert.equal(evaluate({lastUserMessageAtMs: null}).idleMs, Infinity);
  assert.equal(evaluate({lastUserMessageAtMs: undefined}).shouldCompact, true);
  const future = evaluate({lastUserMessageAtMs: daytime + 1});
  assert.equal(future.idleMs, 0);
  assert.equal(future.shouldCompact, false);
  const custom = evaluate({estimatedTokens: 101, lastUserMessageAtMs: daytime - minute,
    policy: {...DEFAULT_COMPACTION_POLICY, idleTokenThreshold: 100, idleMinMs: minute}});
  assert.equal(custom.reason, 'idle_threshold');
  assert.throws(() => evaluate({mode: 'unknown'}), /invalid_mode/u);
});

test('foreground work takes precedence even over missing tokens; invalid token estimates never compact', () => {
  for (const estimatedTokens of [undefined, NaN, Infinity, -Infinity, 0, -1, '100001']) {
    const input = {estimatedTokens, lastUserMessageAtMs: null, nowMs: nightly};
    assert.equal(evaluateCompactionDecision(input).reason, 'no_tokens');
    assert.equal(evaluateCompactionDecision({...input, foregroundActive: true}).reason, 'foreground_active');
  }
  assert.equal(evaluateCompactionDecision({...eligible, nowMs: daytime, foregroundActive: true}).shouldCompact, false);
});

test('idle organization prioritizes foreground work and pending raw, with an inclusive 120 minute boundary', () => {
  for (const [foregroundActive, hasPendingRaw, idleMs, shouldOrganize, reason] of [
    [true, true, 120 * minute, false, 'foreground_active'],
    [true, false, 120 * minute, false, 'foreground_active'],
    [false, false, 120 * minute, false, 'no_pending_raw'],
    [false, true, 120 * minute - 1, false, 'not_idle_enough'],
    [false, true, 120 * minute, true, 'idle_organize'],
    [false, true, 150 * minute, true, 'idle_organize'],
  ]) {
    assert.deepEqual(evaluateIdleOrganizeDecision({foregroundActive, hasPendingRaw,
      lastUserMessageAtMs: daytime - idleMs, nowMs: daytime}), {shouldOrganize, reason, idleMs, hasPendingRaw});
  }
  assert.equal(evaluateIdleOrganizeDecision({nowMs: daytime}).reason, 'no_pending_raw');
  for (const lastUserMessageAtMs of [null, undefined]) {
    assert.deepEqual(evaluateIdleOrganizeDecision({lastUserMessageAtMs, hasPendingRaw: true, nowMs: daytime}),
      {shouldOrganize: true, reason: 'idle_organize', idleMs: Infinity, hasPendingRaw: true});
  }
  const future = evaluateIdleOrganizeDecision({lastUserMessageAtMs: daytime + 1, hasPendingRaw: true, nowMs: daytime});
  assert.equal(future.idleMs, 0); assert.equal(future.shouldOrganize, false);
  assert.equal(evaluateIdleOrganizeDecision({lastUserMessageAtMs: daytime - minute, hasPendingRaw: true,
    nowMs: daytime, policy: {...DEFAULT_COMPACTION_POLICY, idleMinMs: minute}}).shouldOrganize, true);
});

test('dry-run and ineligible sessions never call the hook or compactor and emit only trace metadata', async () => {
  for (const [inspection, dryRun] of [[eligible, true], [{...eligible, foregroundActive: true}, false], [{...eligible, estimatedTokens: 0}, false]]) {
    const traces = [];
    const result = await runSilentCompaction({sessionKey, dryRun, now: () => daytime,
      inspectSession: async key => {assert.equal(key, sessionKey); return {...inspection, content: chat, token: secret};},
      beforeCompact: () => assert.fail('hook must not run'), compactSession: () => assert.fail('compact must not run'),
      onTrace: async trace => traces.push(trace),
    });
    assert.equal(result.compacted, false);
    assert.equal(result.dryRun, dryRun);
    assert.equal(traces.length, 1);
    assert.equal(traces[0].kind, 'session.silent_compact');
    assert(!JSON.stringify(traces).includes(chat));
    assert(!JSON.stringify(traces).includes(secret));
    assert(!JSON.stringify(traces).includes('estimatedTokens'));
  }
});

test('idle sessions below the compaction threshold await organization and emit only idle metadata', async () => {
  for (const [estimatedTokens, nowMs] of [[59_999, daytime], [100_000, daytime], [59_999, nightly]]) {
    const traces = [], order = [];
    const result = await runSilentCompaction({sessionKey, now: () => nowMs,
      inspectSession: () => ({...eligible, estimatedTokens, lastUserMessageAtMs: nowMs - 120 * minute, content: chat, token: secret}),
      hasPendingRaw: async () => {order.push('pending'); return true;},
      beforeCompact: () => assert.fail('idle organization must not run beforeCompact'),
      compactSession: () => assert.fail('idle organization must not compact'),
      onIdleOrganize: async input => {
        assert.equal(input.sessionKey, sessionKey); assert.equal(input.sessionId, eligible.sessionId);
        assert.equal(input.decision.shouldCompact, false); assert.equal(input.idleOrganizeDecision.reason, 'idle_organize');
        order.push('organize-start'); await Promise.resolve(); order.push('organize-end');
        return {summary: chat, token: secret};
      }, onTrace: trace => {order.push('trace'); traces.push(trace);},
    });
    assert.equal(result.compacted, false); assert.equal(result.organized, true); assert.equal(result.dryRun, false);
    assert.deepEqual(order, ['pending', 'organize-start', 'organize-end', 'trace']);
    assert.deepEqual(traces, [{source: 'session-maintenance', kind: 'session.idle_organize',
      correlation: {sessionKey, sessionId: eligible.sessionId},
      data: {organized: true, dryRun: false, reason: 'idle_organize', idleMs: 120 * minute}}]);
    assert(!JSON.stringify(result).includes(chat)); assert(!JSON.stringify(traces).includes(secret));
  }
});

test('idle organization fails open without leaking exception content, paths or credentials', async () => {
  const traces = [];
  const result = await runSilentCompaction({sessionKey, now: () => daytime,
    inspectSession: () => ({...eligible, sessionId: null, estimatedTokens: 30_000, lastUserMessageAtMs: null}), hasPendingRaw: true,
    compactSession: () => assert.fail('organizer failure must not trigger compaction'),
    onIdleOrganize: () => {throw Error(chat + secret + '/private/synthetic/path');}, onTrace: trace => traces.push(trace),
  });
  assert.equal(result.compacted, false); assert.equal(result.organized, false); assert.equal(result.dryRun, false);
  assert.equal(result.reason, result.decision.reason); assert.equal(result.idleOrganizeDecision.shouldOrganize, true);
  assert.deepEqual(traces, [{source: 'session-maintenance', kind: 'session.idle_organize', correlation: {sessionKey},
    data: {organized: false, dryRun: false, reason: 'organize_failed', error: 'memory_organizer_failed', idleMs: null}}]);
  for (const privateText of [chat, secret, '/private/synthetic/path']) {
    assert(!JSON.stringify(traces).includes(privateText)); assert(!JSON.stringify(result).includes(privateText));
  }
});

test('idle organization traces only fixed memory_* error codes and treats ok:false passes as failures', async () => {
  for (const [onIdleOrganize, code] of [
    [() => {throw Object.assign(Error('private detail'), {code: 'memory_organizer_model_http_failed'});}, 'memory_organizer_model_http_failed'],
    [() => {throw Object.assign(Error('private detail'), {code: 'ERR_SQLITE_ERROR'});}, 'memory_organizer_failed'],
    [() => {throw Object.assign(Error('private detail'), {code: 'memory_/private/path'});}, 'memory_organizer_failed'],
    [async () => ({ok: false, organizer: {reason: 'memory_cursor_conflict'}}), 'memory_cursor_conflict'],
    [async () => ({ok: false, reason: 'Private Reason With Spaces'}), 'memory_organizer_failed'],
  ]) {
    const traces = [];
    const result = await runSilentCompaction({sessionKey, now: () => daytime,
      inspectSession: () => ({...eligible, sessionId: null, estimatedTokens: 30_000, lastUserMessageAtMs: null}), hasPendingRaw: true,
      compactSession: () => assert.fail('organizer failure must not trigger compaction'), onIdleOrganize, onTrace: trace => traces.push(trace)});
    assert.equal(result.organized, false);
    assert.equal(traces.length, 1); assert.equal(traces[0].data.reason, 'organize_failed'); assert.equal(traces[0].data.error, code);
    assert(!/private/iu.test(JSON.stringify(traces)));
  }
});

test('idle organization skips busy, recent and fully organized sessions and never writes in dry-run', async () => {
  for (const [fields, hasPendingRaw, dryRun, reason] of [
    [{foregroundActive: true}, true, false, 'foreground_active'],
    [{}, false, false, 'no_pending_raw'],
    [{lastUserMessageAtMs: daytime - 120 * minute + 1}, true, false, 'not_idle_enough'],
    [{}, true, true, 'idle_organize'],
  ]) {
    const traces = [];
    const result = await runSilentCompaction({sessionKey, now: () => daytime, dryRun, hasPendingRaw,
      inspectSession: () => ({...eligible, estimatedTokens: 30_000, ...fields}),
      beforeCompact: () => assert.fail('skip hook'), compactSession: () => assert.fail('skip compact'),
      onIdleOrganize: () => assert.fail('skip organizer'), onTrace: trace => traces.push(trace),
    });
    assert.equal(result.compacted, false); assert.equal(result.organized, false); assert.equal(result.dryRun, dryRun);
    assert.equal(result.idleOrganizeDecision.reason, reason);
    assert.equal(traces.length, 1); assert.equal(traces[0].kind, 'session.silent_compact');
  }
});

test('compaction handles organization only in beforeCompact and never even probes the idle backlog', async () => {
  for (const dryRun of [false, true]) {
    const order = [];
    const result = await runSilentCompaction({sessionKey, dryRun, now: () => daytime, inspectSession: () => eligible,
      beforeCompact: () => {order.push('beforeCompact');},
      compactSession: () => {order.push('compact'); return {compacted: true};},
      hasPendingRaw: () => assert.fail('compaction must not evaluate idle organization'),
      onIdleOrganize: () => assert.fail('compaction must not double-run organization'),
    });
    assert.equal(result.compacted, !dryRun); assert.equal(result.idleOrganizeDecision, undefined);
    assert.deepEqual(order, dryRun ? [] : ['beforeCompact', 'compact']);
  }
});

test('the asynchronous beforeCompact hook receives session metadata and completes before recheck and compaction', async () => {
  const order = [], traces = [];
  const result = await runSilentCompaction({sessionKey, now: () => daytime,
    inspectSession: async () => {order.push('inspect'); return eligible;},
    beforeCompact: async input => {
      assert.equal(input.sessionKey, sessionKey); assert.equal(input.sessionId, eligible.sessionId);
      assert.equal(input.decision.reason, 'idle_threshold');
      order.push('hook-start'); await Promise.resolve(); order.push('hook-end');
    },
    compactSession: async key => {assert.equal(key, sessionKey); order.push('compact'); return {compacted: true, summary: chat, token: secret};},
    onTrace: trace => traces.push(trace),
  });
  assert.deepEqual(order, ['inspect', 'hook-start', 'hook-end', 'inspect', 'compact']);
  assert.equal(result.compacted, true);
  assert.equal(result.result.summary, chat);
  assert.equal(traces.length, 1);
  assert.equal(traces[0].data.compacted, true);
  assert(!JSON.stringify(traces).includes(chat)); assert(!JSON.stringify(traces).includes(secret));
});

test('the hook is optional and a native no-op is not reported as a completed compaction', async () => {
  for (const nativeResult of [{ok: true, compacted: false}, {ok: false}, {ok: true, compacted: true}]) {
    const result = await runSilentCompaction({sessionKey, now: () => daytime, inspectSession: () => eligible,
      compactSession: async () => nativeResult});
    assert.equal(result.compacted, nativeResult.compacted === true);
    if (!result.compacted) assert.equal(result.reason, 'not_compacted');
  }
});

test('lifecycle and active foreground Gateway races yield without retry or error leakage', async () => {
  for (const error of [
    Object.assign(Error(chat), {code: 'SESSION_LIFECYCLE_CHANGED'}),
    Error('Session selected changed before compaction. Retry.'),
    Error('Session selected changed before compaction completed. Retry.'),
    Object.assign(Error(chat), {code: 'INVALID_REQUEST', details: {reason: 'session-changed'}}),
    Error('Session selected has an active run; retry after it finishes.'),
    Object.assign(Error(chat), {code: 'FOREGROUND_ACTIVE'}),
  ]) {
    let calls = 0;
    const traces = [];
    const result = await runSilentCompaction({sessionKey, now: () => daytime, inspectSession: () => eligible,
      compactSession: () => {calls++; throw error;}, onTrace: trace => traces.push(trace)});
    assert.equal(calls, 1);
    assert.equal(result.compacted, false); assert.equal(result.yielded, true); assert.equal(result.reason, 'session_changed');
    assert.equal(traces[0].data.reason, 'session_changed');
    assert(!JSON.stringify(result).includes(chat)); assert(!JSON.stringify(traces).includes(chat));
  }
});

test('new activity or a reset during beforeCompact yields before the Gateway call', async () => {
  for (const changed of [{foregroundActive: true}, {lastUserMessageAtMs: daytime},
    {sessionId: 'new-session'}, {lifecycleRevision: 2}]) {
    let current = {...eligible, lifecycleRevision: 1};
    const result = await runSilentCompaction({sessionKey, now: () => daytime, inspectSession: () => current,
      beforeCompact: async () => {current = {...current, ...changed};},
      compactSession: () => assert.fail('foreground/reset must win before compaction')});
    assert.equal(result.compacted, false); assert.equal(result.yielded, true);
  }
});

test('a retained writer guard changing during beforeCompact yields even when the session stays idle', async () => {
  for (const [initialWriter, currentWriter] of [['writer-a', 'writer-b'], [undefined, 'writer-b'], ['writer-a', undefined]]) {
    let current = {...eligible, lifecycleRevision: 1, activeWriterRunId: initialWriter};
    const traces = [];
    const result = await runSilentCompaction({sessionKey, now: () => daytime, inspectSession: () => current,
      beforeCompact: () => {current = {...current, activeWriterRunId: currentWriter};},
      compactSession: () => assert.fail('a new writer must win before compaction'), onTrace: trace => traces.push(trace),
    });
    assert.equal(result.compacted, false); assert.equal(result.yielded, true); assert.equal(result.reason, 'session_changed');
    assert.equal(traces[0].data.reason, 'session_changed');
    assert(!JSON.stringify(traces).includes('writer-'));
  }
});

test('unexpected inspection, hook and compaction failures propagate and never invoke a retry', async () => {
  const failure = Error('synthetic maintenance failure');
  for (const stage of ['inspectSession', 'beforeCompact', 'compactSession']) {
    let calls = 0;
    const options = {sessionKey, now: () => daytime, inspectSession: () => eligible, compactSession: () => ({compacted: true})};
    options[stage] = () => {calls++; throw failure;};
    await assert.rejects(runSilentCompaction(options), error => error === failure);
    assert.equal(calls, 1);
  }
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-session-maintenance-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify(value));
}
function writeSessions(root, entries) {
  writeJson(path.join(root, 'agents/main/sessions/sessions.json'), entries);
}
function snapshot(root) {
  const files = {};
  function visit(dir) {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name), stat = fs.statSync(file);
      files[path.relative(root, file)] = {mtime: stat.mtimeMs, mode: stat.mode,
        bytes: stat.isDirectory() ? null : fs.readFileSync(file).toString('base64')};
      if (stat.isDirectory()) visit(file);
    }
  }
  visit(root); return files;
}
function nativeDatabase(root, entry = eligible, {canonical = true} = {}) {
  const file = path.join(root, 'agents/main/agent/openclaw-agent.sqlite');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE session_windows(session_id TEXT, session_key TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE transcript_events(session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB,
      event_utf8_bytes INTEGER, message_role TEXT, created_at INTEGER);
    CREATE TABLE session_pending_inputs(session_key TEXT, session_id TEXT, state TEXT, accepted_at INTEGER);`);
  if (canonical) {
    db.exec('CREATE TABLE session_nodes(session_key TEXT PRIMARY KEY, current_session_id TEXT, entry_json TEXT)');
    db.prepare('INSERT INTO session_nodes VALUES(?,?,?)').run(sessionKey, entry.sessionId, JSON.stringify(entry));
  }
  db.prepare('INSERT INTO session_windows VALUES(?,?,?,?)').run(entry.sessionId, sessionKey, daytime - 200 * minute, daytime);
  return {db, file};
}
function insertMessage(db, sessionId, seq, role, at, {compressed = false, cold = false} = {}) {
  const raw = JSON.stringify({type: 'message', timestamp: new Date(at).toISOString(), message: {role, content: chat}});
  const bytes = Buffer.byteLength(raw);
  db.prepare('INSERT INTO transcript_events VALUES(?,?,?,?,?,?,?)').run(sessionId, seq, compressed || cold ? null : raw,
    compressed ? zstdCompressSync(raw) : null, bytes, cold ? role : null, at);
  return bytes;
}

test('sessions.json and JSONL inspection is read-only and reports only the selected session metadata', t => {
  const root = fixture(t);
  const transcript = path.join(root, 'agents/main/sessions/current-session.jsonl');
  writeSessions(root, {[sessionKey]: {sessionId: eligible.sessionId, totalTokens: 123_456, contextTokens: 272_000},
    other: {...eligible, lastUserMessageAtMs: daytime}});
  fs.writeFileSync(transcript, [
    {type: 'message', timestamp: new Date(daytime - 120 * minute).toISOString(), message: {role: 'user', content: chat}},
    {type: 'message', timestamp: new Date(daytime).toISOString(), message: {role: 'assistant', content: chat}},
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.chmodSync(transcript, 0o400);
  const before = snapshot(root);
  assert.deepEqual(inspectRuntimeMainSession(root, {sessionKey}), {...eligible, estimatedTokens: 123_456});
  assert.deepEqual(snapshot(root), before);
});

test('legacy metadata supports contextTokens, explicit zero, transcript byte estimates and lastInteractionAt', t => {
  const root = fixture(t);
  for (const [entry, estimatedTokens] of [
    [{contextTokens: 72_000}, 72_000], [{totalTokens: 0, contextTokens: 272_000}, 0],
    [{totalTokens: -1, contextTokens: 65_000}, 65_000],
  ]) {
    writeSessions(root, {[sessionKey]: {sessionId: eligible.sessionId, lastInteractionAt: daytime, ...entry}});
    const info = inspectRuntimeMainSession(root, {sessionKey});
    assert.equal(info.estimatedTokens, estimatedTokens); assert.equal(info.lastUserMessageAtMs, daytime);
  }
  writeSessions(root, {[sessionKey]: {sessionId: eligible.sessionId}});
  const raw = JSON.stringify({timestamp: new Date(daytime).toISOString(), message: {role: 'user', content: chat + '合成'}}) + '\n';
  fs.writeFileSync(path.join(root, 'agents/main/sessions/current-session.jsonl'), raw);
  const before = snapshot(root), info = inspectRuntimeMainSession(root, {sessionKey});
  assert.equal(info.estimatedTokens, Math.ceil(Buffer.byteLength(raw) / 4));
  assert.equal(info.lastUserMessageAtMs, daytime);
  assert(!JSON.stringify(info).includes(chat)); assert.deepEqual(snapshot(root), before);
});

test('canonical SQLite overrides stale JSON, isolates current session and reads compressed transcript metadata without writes', t => {
  const root = fixture(t), {db, file} = nativeDatabase(root, {...eligible, totalTokens: 135_000, contextTokens: 272_000, lifecycleRevision: 3});
  insertMessage(db, eligible.sessionId, 1, 'user', eligible.lastUserMessageAtMs, {compressed: true});
  insertMessage(db, eligible.sessionId, 2, 'assistant', daytime);
  insertMessage(db, 'other-session', 1, 'user', daytime);
  db.close();
  writeSessions(root, {[sessionKey]: {sessionId: 'stale-session', estimatedTokens: 1, lastInteractionAt: daytime}});
  fs.chmodSync(file, 0o400);
  const before = snapshot(root);
  const info = inspectRuntimeMainSession(root, {sessionKey});
  assert.deepEqual(info, {...eligible, estimatedTokens: 135_000, lifecycleRevision: 3});
  assert(!JSON.stringify(info).includes(chat)); assert.deepEqual(snapshot(root), before);
});

test('SQLite-only transcript size fallback covers compressed and cold rows, and ignores other sessions', t => {
  const root = fixture(t), {db} = nativeDatabase(root, {sessionId: eligible.sessionId});
  let bytes = insertMessage(db, eligible.sessionId, 1, 'user', daytime - minute, {cold: true});
  bytes += insertMessage(db, eligible.sessionId, 2, 'assistant', daytime, {compressed: true});
  insertMessage(db, 'unrelated', 1, 'user', daytime + minute);
  db.close();
  const before = snapshot(root), info = inspectRuntimeMainSession(root, {sessionKey});
  assert.equal(info.estimatedTokens, Math.ceil(bytes / 4));
  assert.equal(info.lastUserMessageAtMs, daytime - minute);
  assert.deepEqual(snapshot(root), before);
});

test('legacy SQLite windows/JSON rows also provide a read-only transcript estimate and user timestamp', t => {
  const root = fixture(t), {db} = nativeDatabase(root, {sessionId: eligible.sessionId}, {canonical: false});
  const bytes = insertMessage(db, eligible.sessionId, 1, 'user', daytime);
  db.close();
  const before = snapshot(root), info = inspectRuntimeMainSession(root, {sessionKey});
  assert.equal(info.sessionId, eligible.sessionId); assert.equal(info.lastUserMessageAtMs, daytime);
  assert.equal(info.estimatedTokens, Math.ceil(bytes / 4)); assert.deepEqual(snapshot(root), before);
});

test('persisted foreground writers, lifecycle runs and queued inputs block compaction', t => {
  for (const fields of [{foregroundActive: true}, {activeWriterRunId: 'writer'}, {lifecycleRunId: 'run'}, {status: 'running'}, {status: 'queued'}]) {
    const root = fixture(t); writeSessions(root, {[sessionKey]: {...eligible, ...fields}});
    assert.equal(inspectRuntimeMainSession(root, {sessionKey}).foregroundActive, true);
  }
  const root = fixture(t), {db} = nativeDatabase(root);
  db.prepare('INSERT INTO session_pending_inputs VALUES(?,?,?,?)').run(sessionKey, eligible.sessionId, 'queued', daytime);
  db.close();
  const before = snapshot(root), info = inspectRuntimeMainSession(root, {sessionKey});
  assert.equal(info.foregroundActive, true); assert.equal(info.lastUserMessageAtMs, daytime);
  assert.deepEqual(snapshot(root), before);
});

test('terminal writer guards stay visible for concurrency checks without reporting foreground activity', t => {
  for (const storage of ['legacy', 'sqlite']) {
    for (const [status, foregroundActive] of [
      ['done', false], ['idle', false], ['completed', false], ['error', false], ['aborted', false],
      [undefined, true], ['running', true], ['queued', true], ['unknown', true],
    ]) {
      const root = fixture(t), entry = {...persistedEligible, status, activeWriterRunId: 'retained-writer'};
      if (storage === 'sqlite') nativeDatabase(root, entry).db.close();
      else writeSessions(root, {[sessionKey]: entry});
      const before = snapshot(root), info = inspectRuntimeMainSession(root, {sessionKey});
      assert.equal(info.foregroundActive, foregroundActive, storage + ':' + status);
      assert.equal(info.activeWriterRunId, 'retained-writer'); assert.deepEqual(snapshot(root), before);
    }
  }
  for (const fields of [{foregroundActive: true}, {lifecycleRunId: 'active-lifecycle'}]) {
    const root = fixture(t);
    nativeDatabase(root, {...persistedEligible, status: 'done', activeWriterRunId: 'retained-writer', ...fields}).db.close();
    assert.equal(inspectRuntimeMainSession(root, {sessionKey}).foregroundActive, true);
  }
  const root = fixture(t), {db} = nativeDatabase(root, {...persistedEligible, status: 'done', activeWriterRunId: 'retained-writer'});
  db.prepare('INSERT INTO session_pending_inputs VALUES(?,?,?,?)').run(sessionKey, eligible.sessionId, 'queued', daytime);
  db.close(); assert.equal(inspectRuntimeMainSession(root, {sessionKey}).foregroundActive, true);
});

test('missing/deleted sessions stay empty, and a malformed stale JSON cannot shadow canonical SQLite', t => {
  const missingRoot = path.join(fixture(t), 'missing');
  assert.deepEqual(inspectRuntimeMainSession(missingRoot, {sessionKey}), {
    sessionId: null, estimatedTokens: 0, lastUserMessageAtMs: null, foregroundActive: false,
  });
  assert.equal(fs.existsSync(missingRoot), false);
  const root = fixture(t), {db} = nativeDatabase(root);
  db.close(); writeSessions(root, {});
  fs.writeFileSync(path.join(root, 'agents/main/sessions/sessions.json'), 'invalid retained store');
  assert.equal(inspectRuntimeMainSession(root, {sessionKey}).sessionId, eligible.sessionId);
  const edit = new DatabaseSync(path.join(root, 'agents/main/agent/openclaw-agent.sqlite'));
  edit.prepare('DELETE FROM session_nodes WHERE session_key=?').run(sessionKey); edit.close();
  assert.equal(inspectRuntimeMainSession(root, {sessionKey}).estimatedTokens, 0);
});

test('inspection rejects paths outside the chosen agent and returns no malformed private content in errors', t => {
  const root = fixture(t);
  assert.throws(() => inspectRuntimeMainSession(root, {agentId: '../other', sessionKey}), /invalid_target/u);
  writeSessions(root, {[sessionKey]: {sessionId: eligible.sessionId, sessionFile: '../../private.jsonl'}});
  assert.throws(() => inspectRuntimeMainSession(root, {sessionKey}), /invalid_transcript_path/u);
  writeSessions(root, {});
  fs.writeFileSync(path.join(root, 'agents/main/sessions/sessions.json'), chat);
  assert.throws(() => inspectRuntimeMainSession(root, {sessionKey}), error => !error.message.includes(chat));
});

function cliFixture(t) {
  const root = fixture(t), repoRoot = path.join(root, 'source'), runtimeRoot = path.join(root, 'runtime');
  const policy = ownerPolicy('100001');
  const config = {gateway: {port: 19400}, channels: {'kurumi-qq': {ownerId: '100001', accessControl: policy}}};
  writeJson(path.join(repoRoot, 'config/access-control.json'), policy);
  writeJson(path.join(repoRoot, 'config/runtime.config.json'), config);
  writeJson(path.join(runtimeRoot, 'openclaw.json'), config);
  writeSessions(runtimeRoot, {[sessionFor(policy.subjects[0])]: persistedEligible});
  return {root, repoRoot, runtimeRoot, config};
}

function memoryDatabase(root, workspace = path.join(root, 'workspace')) {
  const file = path.join(workspace, '.kurumi-memory/state.sqlite');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const db = new DatabaseSync(file); db.exec(SCHEMA_V3);
  return {db, file};
}
function insertMemoryRaw(db, seq, eventSeq = null, sessionId = eligible.sessionId) {
  db.prepare(`INSERT INTO memory_raw(seq,id,session_id,event_seq,origin,text,body_json,at)
    VALUES(?,?,?,?,?,?,?,?)`).run(seq, 'raw-' + seq, sessionId, eventSeq, 'external', chat, '{}', new Date(daytime).toISOString());
}
function assertPendingReadOnly(root, cfg, expected) {
  const before = snapshot(root);
  assert.equal(hasPendingMemoryRaw(root, cfg), expected);
  assert.deepEqual(snapshot(root), before);
}

test('pending raw probing uses the main organizer cursor, defaults to zero and never changes the memory database', t => {
  const root = fixture(t), {db, file} = memoryDatabase(root);
  assertPendingReadOnly(root, {}, false);
  insertMemoryRaw(db, 10);
  db.prepare('INSERT INTO memory_cursors VALUES(?,?,?)').run('other', 10, 1);
  assertPendingReadOnly(root, {}, true);
  db.prepare('INSERT INTO memory_cursors VALUES(?,?,?)').run('main', 10, 1);
  assertPendingReadOnly(root, {}, false);
  insertMemoryRaw(db, 11);
  db.close(); fs.chmodSync(file, 0o400);
  assertPendingReadOnly(root, {}, true);
});

test('pending host probing compares event_seq within the canonical current session and ignores tools and other sessions', t => {
  const f = cliFixture(t), memory = memoryDatabase(f.runtimeRoot);
  const host = nativeDatabase(f.runtimeRoot, {...persistedEligible, status: 'done', activeWriterRunId: 'retained-writer'});
  insertMemoryRaw(memory.db, 500, 5);
  insertMemoryRaw(memory.db, 501, 9_999, 'other-session');
  insertMemoryRaw(memory.db, 502); // Trusted ingress rows have no host sequence.
  memory.db.prepare('INSERT INTO memory_cursors VALUES(?,?,?)').run('main', 502, 1);
  memory.db.close(); fs.chmodSync(memory.file, 0o400);
  writeSessions(f.runtimeRoot, {[sessionKey]: {sessionId: 'stale-session'}});
  insertMessage(host.db, eligible.sessionId, 5, 'user', eligible.lastUserMessageAtMs, {cold: true});
  insertMessage(host.db, eligible.sessionId, 600, 'tool', daytime, {cold: true});
  insertMessage(host.db, 'other-session', 10_000, 'assistant', daytime, {cold: true});
  assertPendingReadOnly(f.runtimeRoot, f.config, false);
  insertMessage(host.db, eligible.sessionId, 6, 'assistant', daytime, {cold: true});
  assertPendingReadOnly(f.runtimeRoot, f.config, true);
  host.db.prepare('UPDATE session_nodes SET current_session_id=? WHERE session_key=?').run('new-session', sessionKey);
  insertMessage(host.db, 'new-session', 1, 'user', eligible.lastUserMessageAtMs, {cold: true});
  host.db.close(); fs.chmodSync(host.file, 0o400);
  assertPendingReadOnly(f.runtimeRoot, f.config, true);
});

test('pending raw probing respects configured workspace and host database paths', t => {
  const f = cliFixture(t), workspace = path.join(f.root, 'configured-workspace');
  memoryDatabase(f.runtimeRoot, workspace).db.close();
  const host = nativeDatabase(f.runtimeRoot);
  insertMessage(host.db, eligible.sessionId, 1, 'assistant', daytime, {cold: true}); host.db.close();
  const hostDatabase = path.join(f.root, 'configured-host.sqlite');
  fs.renameSync(host.file, hostDatabase);
  const cfg = {...f.config, agents: {entries: {main: {workspace}}},
    plugins: {entries: {'kurumi-memory': {config: {system: {hostDatabase}}}}}};
  const before = snapshot(f.root);
  assert.equal(hasPendingMemoryRaw(f.runtimeRoot, cfg), true);
  assert.deepEqual(snapshot(f.root), before);
});

test('pending host probing supports a legacy current session without canonical session_nodes', t => {
  const f = cliFixture(t), host = nativeDatabase(f.runtimeRoot, persistedEligible, {canonical: false});
  memoryDatabase(f.runtimeRoot).db.close();
  insertMessage(host.db, eligible.sessionId, 1, 'user', eligible.lastUserMessageAtMs, {cold: true}); host.db.close();
  assertPendingReadOnly(f.runtimeRoot, f.config, true);
});

test('missing, unmigrated, malformed and unreadable-schema pending databases fail closed without creating or changing files', t => {
  for (const kind of ['missing', 'corrupt-memory', 'p2', 'memory-schema', 'corrupt-host', 'host-schema', 'deleted-session']) {
    const f = cliFixture(t), memoryFile = path.join(f.runtimeRoot, 'workspace/.kurumi-memory/state.sqlite');
    if (kind === 'corrupt-memory' || kind === 'memory-schema') {
      fs.mkdirSync(path.dirname(memoryFile), {recursive: true});
      if (kind === 'corrupt-memory') fs.writeFileSync(memoryFile, chat);
      else {const db = new DatabaseSync(memoryFile); db.exec('PRAGMA user_version=3'); db.close();}
    } else if (kind !== 'missing') {
      const memory = memoryDatabase(f.runtimeRoot);
      if (kind === 'p2') {insertMemoryRaw(memory.db, 1); memory.db.exec('PRAGMA user_version=2');}
      memory.db.close();
      if (kind === 'deleted-session') {
        const host = nativeDatabase(f.runtimeRoot);
        insertMessage(host.db, eligible.sessionId, 1, 'user', daytime, {cold: true});
        host.db.prepare('DELETE FROM session_nodes').run(); host.db.close();
      } else if (kind === 'corrupt-host' || kind === 'host-schema') {
        const hostFile = path.join(f.runtimeRoot, 'agents/main/agent/openclaw-agent.sqlite');
        fs.mkdirSync(path.dirname(hostFile), {recursive: true});
        if (kind === 'corrupt-host') fs.writeFileSync(hostFile, secret);
        else {const db = new DatabaseSync(hostFile); db.exec('CREATE TABLE unrelated(id INTEGER)'); db.close();}
      }
    }
    assertPendingReadOnly(f.runtimeRoot, f.config, false);
  }
});

test('CLI defaults to dry-run and explicit dry-run reads no credentials, calls no Gateway and writes no trace', async t => {
  const f = cliFixture(t);
  fs.writeFileSync(path.join(f.runtimeRoot, 'runtime-env.json'), 'invalid credentials must not be read');
  for (const flags of [[], ['--dry-run']]) {
    const before = snapshot(f.root), output = [];
    const result = await runSessionCompactCli([...flags, '--runtime-root', f.runtimeRoot, '--json'], {
      repoRoot: f.repoRoot, now: () => daytime, stdout: text => output.push(text), request: () => assert.fail('no Gateway in dry-run'),
    });
    assert.equal(result.dryRun, true); assert.equal(result.compacted, false);
    assert.equal(result.decision.shouldCompact, true); assert.deepEqual(JSON.parse(output.join('')), result);
    assert.deepEqual(snapshot(f.root), before);
  }
});

test('CLI apply uses the selected Gateway/session and writes a private metadata-only trace', async t => {
  const f = cliFixture(t), output = [];
  writeJson(path.join(f.runtimeRoot, 'runtime-env.json'), {OPENCLAW_GATEWAY_TOKEN: secret});
  let calls = 0;
  const before = snapshot(f.root);
  const result = await runSessionCompactCli(['--apply', '--mode', 'idle', '--runtime-root', f.runtimeRoot, '--json'], {
    repoRoot: f.repoRoot, now: () => daytime, env: {OPENCLAW_GATEWAY_TOKEN: 'wrong-environment-token'}, stdout: text => output.push(text),
    request: async (method, options, params, sharedState) => {
      calls++; assert.equal(method, 'sessions.compact'); assert.deepEqual(params, {key: sessionKey});
      assert.equal(options.url, 'ws://127.0.0.1:19400'); assert.equal(options.token, secret); assert.equal(options.json, true);
      assert.deepEqual(options.config, f.config); assert.deepEqual(sharedState, {deviceIdentity: null, sharedStateMode: 'read-only'});
      return {ok: true, compacted: true, result: {summary: chat, token: secret}};
    },
  });
  assert.equal(calls, 1); assert.equal(result.compacted, true); assert.equal(result.dryRun, false);
  const file = path.join(f.runtimeRoot, 'channel/trace-events.jsonl'), raw = fs.readFileSync(file, 'utf8');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const trace = JSON.parse(raw); assert.equal(trace.kind, 'session.silent_compact'); assert.equal(trace.data.compacted, true);
  assert(!raw.includes(chat)); assert(!raw.includes(secret)); assert(!raw.includes('estimatedTokens'));
  assert(!output.join('').includes(chat)); assert(!output.join('').includes(secret));
  const after = snapshot(f.root);
  for (const [name, data] of Object.entries(before)) {
    // Creating the explicitly allowed channel directory changes its parent's mtime.
    assert.deepEqual(after[name], name === 'runtime' ? {...data, mtime: after[name].mtime} : data, name);
  }
});

test('CLI apply logs foreground skips and lifecycle yields without compacting twice', async t => {
  const f = cliFixture(t);
  writeSessions(f.runtimeRoot, {[sessionKey]: {...persistedEligible, foregroundActive: true}});
  const skipped = await runSessionCompactCli(['--apply', '--runtime-root', f.runtimeRoot], {
    repoRoot: f.repoRoot, now: () => daytime, stdout: () => {}, request: () => assert.fail('foreground must yield'),
  });
  assert.equal(skipped.reason, 'foreground_active');
  writeSessions(f.runtimeRoot, {[sessionKey]: persistedEligible});
  writeJson(path.join(f.runtimeRoot, 'runtime-env.json'), {OPENCLAW_GATEWAY_TOKEN: secret});
  let calls = 0;
  const yielded = await runSessionCompactCli(['--apply', '--runtime-root', f.runtimeRoot, '--json'], {
    repoRoot: f.repoRoot, now: () => daytime, stdout: () => {}, request: () => {
      calls++; throw Object.assign(Error(chat), {code: 'SESSION_LIFECYCLE_CHANGED'});
    },
  });
  assert.equal(calls, 1); assert.equal(yielded.yielded, true); assert.equal(yielded.reason, 'session_changed');
  const traces = fs.readFileSync(path.join(f.runtimeRoot, 'channel/trace-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(traces.map(trace => trace.data.reason), ['foreground_active', 'session_changed']);
  assert(!JSON.stringify(traces).includes(chat));
});

test('CLI falls back to validated runtime owner policy and rejects bad flags/owner mismatch without writes', async t => {
  const f = cliFixture(t);
  fs.unlinkSync(path.join(f.repoRoot, 'config/access-control.json'));
  const result = await runSessionCompactCli(['--runtime-root', f.runtimeRoot, '--mode', 'nightly'], {
    repoRoot: f.repoRoot, now: () => daytime, stdout: () => {},
  });
  assert.equal(result.sessionKey, sessionKey); assert.equal(result.decision.reason, 'nightly_threshold');
  const before = snapshot(f.root);
  for (const flags of [['--mode', 'bad'], ['--apply', '--dry-run'], ['--unknown'], ['--runtime-root']]) {
    await assert.rejects(runSessionCompactCli(flags, {repoRoot: f.repoRoot, stdout: () => {}}));
  }
  assert.deepEqual(snapshot(f.root), before);
  writeJson(path.join(f.repoRoot, 'config/access-control.json'), ownerPolicy('100009'));
  const mismatchBefore = snapshot(f.root);
  await assert.rejects(runSessionCompactCli(['--apply', '--runtime-root', f.runtimeRoot], {repoRoot: f.repoRoot}), /owner_mismatch/u);
  assert.deepEqual(snapshot(f.root), mismatchBefore);
});

test('repository config preserves a 24k verbatim tail, disabled memory flush and every GPT 6.1 Sol 272k window', () => {
  const config = JSON.parse(fs.readFileSync(new URL('../../../config/runtime.config.json', import.meta.url), 'utf8'));
  assert.equal(config.agents.defaults.compaction.keepRecentTokens, 24_000);
  assert.equal(config.agents.defaults.compaction.memoryFlush.enabled, false);
  const models = Object.values(config.models.providers).flatMap(provider => provider.models).filter(model => model.id === 'gpt-6.1-sol');
  assert(models.length > 0);
  for (const model of models) assert.equal(model.contextWindow, 272_000);
});

test('CLI runs pre-compaction organizer when v3 memory is enabled and fails open on organizer error', async t => {
  const f = cliFixture(t), order = [];
  writeJson(path.join(f.runtimeRoot, 'runtime-env.json'), {OPENCLAW_GATEWAY_TOKEN: secret});
  const cfgPath = path.join(f.runtimeRoot, 'openclaw.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.plugins = {entries: {'kurumi-memory': {config: {system: {enabled: true}}}}};
  writeJson(cfgPath, cfg);
  const okRes = await runSessionCompactCli(['--apply', '--runtime-root', f.runtimeRoot, '--json'], {
    repoRoot: f.repoRoot, now: () => daytime, stdout: () => {},
    checkPendingRaw: () => assert.fail('pre-compaction organizer must not probe the idle backlog'),
    organize: async input => {order.push('organize:' + input.runtimeRoot); return {ok: true};},
    request: async () => {order.push('compact'); return {ok: true, compacted: true};},
  });
  assert.equal(okRes.compacted, true);
  assert.deepEqual(order, ['organize:' + f.runtimeRoot, 'compact']);

  const failRes = await runSessionCompactCli(['--apply', '--runtime-root', f.runtimeRoot, '--json'], {
    repoRoot: f.repoRoot, now: () => daytime, stdout: () => {},
    organize: async () => {throw Error(chat);},
    request: async () => ({ok: true, compacted: true}),
  });
  assert.equal(failRes.compacted, true);
  const traces = fs.readFileSync(path.join(f.runtimeRoot, 'channel/trace-events.jsonl'), 'utf8');
  assert(traces.includes('memory.organizer_before_compact_failed'));
  assert(!traces.includes(chat));
});

test('CLI idle organization supports an injected async pending probe and needs no Gateway credentials', async t => {
  const f = cliFixture(t), order = [], output = [];
  f.config.plugins = {entries: {'kurumi-memory': {config: {system: {enabled: true}}}}};
  writeJson(path.join(f.runtimeRoot, 'openclaw.json'), f.config);
  writeSessions(f.runtimeRoot, {[sessionKey]: {...persistedEligible, totalTokens: 30_000, status: 'done', activeWriterRunId: 'retained-writer'}});
  fs.writeFileSync(path.join(f.runtimeRoot, 'runtime-env.json'), 'credentials must not be read');
  const result = await runSessionCompactCli(['--apply', '--runtime-root', f.runtimeRoot, '--json'], {
    repoRoot: f.repoRoot, now: () => daytime, stdout: text => output.push(text),
    checkPendingRaw: async (root, cfg) => {
      assert.equal(root, f.runtimeRoot); assert.deepEqual(cfg, f.config); order.push('probe'); return true;
    },
    organize: async input => {
      assert.deepEqual(input, {runtimeRoot: f.runtimeRoot, apply: true, batchLimit: 50, maxBatches: 10});
      order.push('organize'); return {summary: chat, token: secret};
    },
  });
  assert.deepEqual(order, ['probe', 'organize']); assert.deepEqual(JSON.parse(output.join('')), result);
  assert.equal(result.organized, true); assert.equal(result.compacted, false); assert.equal(result.dryRun, false);
  assert.equal(result.yielded, false); assert.equal(result.reason, result.decision.reason);
  assert.equal(result.idleOrganize.reason, 'idle_organize');
  const raw = fs.readFileSync(path.join(f.runtimeRoot, 'channel/trace-events.jsonl'), 'utf8');
  assert.equal(JSON.parse(raw).kind, 'session.idle_organize');
  for (const privateText of [chat, secret, 'retained-writer', f.runtimeRoot]) {
    assert(!raw.includes(privateText)); assert(!output.join('').includes(privateText));
  }
});

test('CLI v3 SQLite idle path detects uningested host messages, organizes once and then skips a caught-up cursor', async t => {
  const f = cliFixture(t), memory = memoryDatabase(f.runtimeRoot), host = nativeDatabase(f.runtimeRoot,
    {...persistedEligible, totalTokens: 30_000, status: 'done', activeWriterRunId: 'retained-writer'});
  f.config.plugins = {entries: {'kurumi-memory': {config: {system: {enabled: true}}}}};
  writeJson(path.join(f.runtimeRoot, 'openclaw.json'), f.config);
  insertMemoryRaw(memory.db, 500, 2);
  memory.db.prepare('INSERT INTO memory_cursors VALUES(?,?,?)').run('main', 500, 1);
  insertMessage(host.db, eligible.sessionId, 1, 'user', eligible.lastUserMessageAtMs, {cold: true});
  insertMessage(host.db, eligible.sessionId, 2, 'assistant', eligible.lastUserMessageAtMs, {cold: true});
  insertMessage(host.db, eligible.sessionId, 3, 'assistant', eligible.lastUserMessageAtMs, {cold: true}); host.db.close();
  let organizeCalls = 0;
  const options = {repoRoot: f.repoRoot, now: () => daytime, stdout: () => {},
    request: () => assert.fail('idle organizer must not call Gateway'), organize: async () => {
      organizeCalls++; insertMemoryRaw(memory.db, 501, 3);
      memory.db.prepare("UPDATE memory_cursors SET after_seq=501,version=2 WHERE name='main'").run();
    }};
  const first = await runSessionCompactCli(['--apply', '--runtime-root', f.runtimeRoot, '--json'], options);
  const second = await runSessionCompactCli(['--apply', '--runtime-root', f.runtimeRoot, '--json'], options);
  memory.db.close();
  assert.equal(first.compacted, false); assert.equal(first.organized, true); assert.equal(first.idleOrganize.reason, 'idle_organize');
  assert.equal(second.compacted, false); assert.equal(second.organized, false); assert.equal(second.idleOrganize.reason, 'no_pending_raw');
  assert.equal(organizeCalls, 1);
  const traces = fs.readFileSync(path.join(f.runtimeRoot, 'channel/trace-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(traces.map(trace => trace.kind), ['session.idle_organize', 'session.silent_compact']);
});

test('CLI idle dry-run reports pending organization but never calls the organizer or writes files', async t => {
  const f = cliFixture(t);
  f.config.plugins = {entries: {'kurumi-memory': {config: {system: {enabled: true}}}}};
  writeJson(path.join(f.runtimeRoot, 'openclaw.json'), f.config);
  writeSessions(f.runtimeRoot, {[sessionKey]: {...persistedEligible, totalTokens: 30_000}});
  const before = snapshot(f.root);
  const result = await runSessionCompactCli(['--dry-run', '--runtime-root', f.runtimeRoot, '--json'], {
    repoRoot: f.repoRoot, now: () => daytime, stdout: () => {}, checkPendingRaw: async () => true,
    organize: () => assert.fail('dry-run must not organize'), request: () => assert.fail('dry-run must not compact'),
  });
  assert.equal(result.compacted, false); assert.equal(result.organized, false); assert.equal(result.dryRun, true);
  assert.equal(result.idleOrganize.shouldOrganize, true); assert.deepEqual(snapshot(f.root), before);
});

test('CLI idle organizer errors fail open with metadata only', async t => {
  const f = cliFixture(t), output = [];
  f.config.plugins = {entries: {'kurumi-memory': {config: {system: {enabled: true}}}}};
  writeJson(path.join(f.runtimeRoot, 'openclaw.json'), f.config);
  writeSessions(f.runtimeRoot, {[sessionKey]: {...persistedEligible, totalTokens: 30_000}});
  const result = await runSessionCompactCli(['--apply', '--runtime-root', f.runtimeRoot, '--json'], {
    repoRoot: f.repoRoot, now: () => daytime, stdout: text => output.push(text), checkPendingRaw: () => true,
    organize: () => {throw Error(chat + secret + f.root);}, request: () => assert.fail('organizer failure must not compact'),
  });
  assert.equal(result.organized, false); assert.equal(result.reason, result.decision.reason);
  const raw = fs.readFileSync(path.join(f.runtimeRoot, 'channel/trace-events.jsonl'), 'utf8');
  assert.equal(JSON.parse(raw).data.reason, 'organize_failed');
  assert.equal(JSON.parse(raw).data.error, 'memory_organizer_failed');
  for (const privateText of [chat, secret, f.root]) {
    assert(!raw.includes(privateText)); assert(!output.join('').includes(privateText));
  }
});

test('CLI gates idle organization on v3, skip-organize and the organizer callback', async t => {
  for (const kind of ['disabled', 'skip', 'no-organizer']) {
    const f = cliFixture(t);
    f.config.plugins = {entries: {'kurumi-memory': {config: {system: {enabled: kind !== 'disabled'}}}}};
    writeJson(path.join(f.runtimeRoot, 'openclaw.json'), f.config);
    writeSessions(f.runtimeRoot, {[sessionKey]: {...persistedEligible, totalTokens: 30_000}});
    const result = await runSessionCompactCli(['--apply', '--runtime-root', f.runtimeRoot, '--json', ...(kind === 'skip' ? ['--skip-organize'] : [])], {
      repoRoot: f.repoRoot, now: () => daytime, stdout: () => {},
      checkPendingRaw: () => assert.fail('disabled organizer must not probe'),
      organize: kind === 'no-organizer' ? null : () => assert.fail('disabled organizer must not run'),
      request: () => assert.fail('below threshold must not compact'),
    });
    assert.equal(result.compacted, false); assert.equal(result.organized, false); assert.equal(result.idleOrganize, null);
  }
});
