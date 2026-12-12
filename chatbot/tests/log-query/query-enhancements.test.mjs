// Offline contract tests for query filters, time shortcuts/buckets, openclaw-trajectory,
// kurumi_logs policy forwarding, and admin-web metadata filtering. Contract: docs/18.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {brotliCompressSync, zstdCompressSync} from 'node:zlib';
import {readHostRecords} from '../../packages/session-records/index.js';
import {
  buildTurnAudit,
  collectEvents,
  eventSeverity,
  filterEvents,
  matchesSearch,
  parseSearchQuery,
  renderQuery,
} from '../../packages/log-query/index.js';
import {queryOptions} from '../../plugins/kurumi-logs/policy.js';
import {cliArguments} from '../../plugins/kurumi-logs/query.js';
import {parseLogQuery} from '../../admin-web/logs.mjs';

const CLI = path.resolve('chatbot/scripts/log-query.mjs');

test('cold archived empty transcript payloads are skipped; incremental watermarks and row issues are preserved', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kurumi-session-empty-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'agents/main/agent');fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,'openclaw-agent.sqlite'),db=new DatabaseSync(file);
  const t0=Date.parse('2026-12-12T02:00:00Z'),key='agent:main:kurumi-qq:direct:100000001';
  db.exec(`CREATE TABLE session_windows(session_id TEXT,session_key TEXT,created_at INTEGER,updated_at INTEGER,channel TEXT,account_id TEXT,chat_type TEXT,primary_conversation_id TEXT);
    CREATE TABLE transcript_events(session_id TEXT,seq INTEGER,event_json TEXT,event_zstd BLOB,created_at INTEGER);
    CREATE TABLE session_transcript_archives(archive_name TEXT,session_id TEXT,session_key TEXT,archive_blob BLOB,archive_sha256 TEXT,encoding TEXT,created_at INTEGER);
    CREATE TABLE trajectory_runtime_events(session_id TEXT,seq INTEGER,run_id TEXT,event_json TEXT,created_at INTEGER,event_payload BLOB,event_codec TEXT);`);
  db.prepare('INSERT INTO session_windows VALUES(?,?,?,?,?,?,?,?)').run('sess',key,t0,t0+1000,'kurumi-qq','default','direct','owner');
  const ins=db.prepare('INSERT INTO transcript_events VALUES(?,?,?,?,?)');
  ins.run('sess',0,JSON.stringify({type:'model_change',provider:'test',modelId:'m0',timestamp:new Date(t0-1).toISOString()}),null,t0-1);
  ins.run('sess',1,null,null,t0);ins.run('sess',2,'',null,t0+1);
  ins.run('sess',3,JSON.stringify({type:'message',timestamp:new Date(t0+2).toISOString(),__openclaw:{runId:'run-empty-test'},message:{role:'user',content:'empty payload regression'}}),null,t0+2);
  ins.run('sess',4,null,zstdCompressSync(Buffer.from(JSON.stringify({type:'message',timestamp:new Date(t0+3).toISOString(),message:{role:'assistant',content:[{type:'text',text:'decoded reply'}]}}))),t0+3);
  db.prepare('INSERT INTO trajectory_runtime_events VALUES(?,?,?,?,?,?,?)').run('sess',1,'run-empty-test',JSON.stringify({type:'session.started',ts:new Date(t0+1).toISOString(),sessionKey:key,runId:'run-empty-test'}),t0+1,null,null);
  db.close();
  const read=readHostRecords(file,{from:t0-10,to:t0+100,sessionKey:key});assert.deepEqual(read.rows.map(r=>r.seq),[0,3,4]);
  assert.deepEqual(readHostRecords(file,{from:t0-10,to:t0+100,sessionKey:key,afterSessionSeq:{sess:0}}).rows.map(r=>r.seq),[3,4]);
  const events=collectEvents({runtimeRoot:root,from:t0-10,to:t0+100,sources:['openclaw-session','openclaw-trajectory']});
  assert.equal(events.sourceStatus.find(s=>s.source==='openclaw-session').status,'available');
  const audit=buildTurnAudit(events,{sessionKey:key,from:t0-10,to:t0+100});assert.equal(audit.trajectory.present,true);assert.equal(audit.inbound.agentInboundCount,1);
  assert(events.some(e=>e.correlation.runId==='run-empty-test'&&e.source==='openclaw-session'));
  assert(events.some(e=>e.correlation.runId==='run-empty-test'&&e.source==='openclaw-trajectory'));
  const writable=new DatabaseSync(file);writable.prepare('INSERT INTO transcript_events VALUES(?,?,?,?,?)').run('sess',5,'{broken',null,t0+4);writable.close();
  const issues=[],partial=readHostRecords(file,{from:t0-10,to:t0+100,sessionKey:key,onIssue:e=>issues.push(e)});
  assert.equal(issues.length,1);assert.equal(partial.rows.length,3);
  const partialEvents=collectEvents({runtimeRoot:root,from:t0-10,to:t0+100,sources:['openclaw-session']});
  assert.equal(partialEvents.sourceStatus.find(s=>s.source==='openclaw-session').status,'partial');
  assert(partialEvents.some(e=>e.kind==='agent.inbound'&&e.correlation.runId==='run-empty-test'));
  assert.throws(()=>readHostRecords(file,{from:t0-10,to:t0+100,sessionKey:key}), /JSON/);
});

function makeEvent(overrides = {}) {
  const epochMs = overrides.epochMs ?? Date.parse('2026-12-12T02:00:00.000Z');
  return {
    schemaVersion: 1,
    eventId: overrides.eventId ?? `evt_${Math.random().toString(16).slice(2)}`,
    at: new Date(epochMs).toISOString(),
    epochMs,
    source: overrides.source ?? 'trace-events',
    kind: overrides.kind ?? 'trace.event',
    correlation: overrides.correlation ?? {},
    data: overrides.data ?? {},
    ...(overrides.sourceRef ? {sourceRef: overrides.sourceRef} : {}),
  };
}

function runCliJson(args) {
  const out = execFileSync(process.execPath, [CLI, ...args, '--json'], {encoding: 'utf8'});
  return JSON.parse(out);
}

test('normalized severity spans native levels, business errors, denials, silent drops and trajectory anomalies without mutating data.level', () => {
  const base = Date.parse('2026-12-12T02:00:00.000Z');
  const events = [
    makeEvent({epochMs: base + 1000, source: 'openclaw-runtime', kind: 'openclaw.log', data: {level: 'INFO', subsystem: 'gw', message: 'ready'}}),
    makeEvent({epochMs: base + 2000, source: 'openclaw-runtime', kind: 'openclaw.log', data: {level: 'WARN', subsystem: 'gw', message: 'slow upstream'}}),
    makeEvent({epochMs: base + 3000, source: 'openclaw-runtime', kind: 'openclaw.log', data: {level: 'ERROR', subsystem: 'gw', message: 'boom'}}),
    makeEvent({epochMs: base + 4000, source: 'knowledgemap', kind: 'knowledgemap.request', data: {ok: false, code: 'upstream_502'}}),
    makeEvent({epochMs: base + 5000, source: 'access-control', kind: 'access.tool', data: {tool: 'exec', decision: 'deny', code: 'capability_not_allowed'}}),
    makeEvent({epochMs: base + 6000, source: 'trace-events', kind: 'qq.silent_drop_suspected', data: {reason: 'zero_outbound'}}),
    makeEvent({epochMs: base + 7000, source: 'openclaw-trajectory', kind: 'trajectory.prompt_observed', data: {matchesAssembledPrompt: false}}),
    makeEvent({epochMs: base + 8000, source: 'openclaw-trajectory', kind: 'trajectory.session_ended', data: {status: 'error', timedOut: true, timedOutFlags: ['idleTimedOut']}}),
  ];

  assert.deepEqual(events.map(eventSeverity), ['info', 'warn', 'error', 'error', 'error', 'error', 'warn', 'error']);
  assert.equal(events[3].data.level, undefined);

  const warnAndAbove = renderQuery(events, {from: base, to: base + 10_000, minSeverity: 'warn'});
  // Includes raw native WARN/ERROR lines automatically when severity excludes info.
  assert.equal(warnAndAbove.json.shown, 7);
  assert.equal(warnAndAbove.json.events.some(e => e.data.message === 'ready'), false);

  const onlyWarn = renderQuery(events, {from: base, to: base + 10_000, severities: ['warn']});
  assert.deepEqual(onlyWarn.json.events.map(e => e.kind), ['openclaw.log', 'trajectory.prompt_observed']);

  const table = renderQuery(events, {from: base, to: base + 10_000, minSeverity: 'error', format: 'table', fields: 'source,kind,severity'});
  assert.equal(table.lines[0], 'source\tkind\tseverity');
  assert.ok(table.lines.slice(1).every(line => line.endsWith('\terror')));
});

test('domains and channels partition mixed trace-events and host events cleanly', () => {
  const base = Date.parse('2026-12-12T02:00:00.000Z');
  const events = [
    makeEvent({epochMs: base + 100, source: 'trace-events', kind: 'mail.inbox.attachment_saved', data: {ok: true}}),
    makeEvent({epochMs: base + 200, source: 'media', kind: 'media.read', data: {ok: true}}),
    makeEvent({epochMs: base + 300, source: 'trace-events', kind: 'bills.import.commit', data: {ok: true}}),
    makeEvent({epochMs: base + 400, source: 'knowledgemap', kind: 'knowledgemap.request', data: {path: '/api/v1/bills/add'}}),
    makeEvent({epochMs: base + 500, source: 'knowledgemap', kind: 'knowledgemap.request', data: {path: '/api/v1/reminders'}}),
    makeEvent({epochMs: base + 600, source: 'coding', kind: 'coding.submitted', data: {ok: true}}),
    makeEvent({epochMs: base + 700, source: 'cron-runs', kind: 'cron.run_state', correlation: {cronJobId: 'job-1'}, data: {status: 'ok'}}),
    makeEvent({epochMs: base + 800, source: 'cron-runs', kind: 'subagent.task_run', correlation: {childSessionKey: 'agent:researcher:subagent:1'}, data: {status: 'succeeded'}}),
    makeEvent({epochMs: base + 900, source: 'channel-delivery', kind: 'qq.delivery_state', correlation: {recipientId: '100000001'}, data: {status: 'sent'}}),
  ];

  assert.deepEqual(filterEvents(events, {domains: ['mail']}).map(e => e.kind), ['mail.inbox.attachment_saved']);
  assert.deepEqual(filterEvents(events, {domains: ['media']}).map(e => e.kind), ['media.read']);
  assert.deepEqual(filterEvents(events, {domains: ['bills']}).map(e => e.kind), ['bills.import.commit', 'knowledgemap.request']);
  assert.deepEqual(filterEvents(events, {domains: ['host']}).map(e => e.kind), ['coding.submitted']);
  assert.deepEqual(filterEvents(events, {channels: ['cron']}).map(e => e.kind), ['cron.run_state']);
  assert.deepEqual(filterEvents(events, {channels: ['subagent']}).map(e => e.kind), ['subagent.task_run']);
  assert.deepEqual(filterEvents(events, {channels: ['qq']}).map(e => e.kind), ['qq.delivery_state']);
});

test('value-only tokenized search ignores JSON keys and paths, supports quotes, negation, wildcards and ReDoS safety', () => {
  const base = Date.parse('2026-12-12T02:00:00.000Z');
  const benign = makeEvent({
    epochMs: base + 100,
    source: 'trace-events',
    kind: 'qq.progress_summary',
    data: {isError: false, status: 'ok', note: '正常完成'},
    sourceRef: {path: '/var/log/error-path/trace-events.jsonl', line: 1},
  });
  const matching = makeEvent({
    epochMs: base + 200,
    source: 'papers',
    kind: 'paper.translate.failed',
    data: {message: '论文翻译上游 rate limit exceeded，已重试'},
  });
  const excluded = makeEvent({
    epochMs: base + 300,
    source: 'papers',
    kind: 'paper.translate.failed',
    data: {message: '论文翻译上游 rate limit exceeded，known-ignore'},
  });

  // Searching "error" must NOT match benign's JSON key `isError` or `sourceRef.path`.
  assert.equal(matchesSearch(benign, parseSearchQuery('error')), false);
  // Tokenized AND + quoted phrase + wildcard + negation.
  const q = parseSearchQuery('论文* "rate limit" -known-ignore');
  assert.equal(matchesSearch(matching, q), true);
  assert.equal(matchesSearch(excluded, q), false);

  // Wildcard ? and ReDoS-shaped pattern finish immediately.
  assert.equal(matchesSearch(matching, parseSearchQuery('r?te*exceeded')), true);
  const redosStart = Date.now();
  assert.equal(matchesSearch(matching, parseSearchQuery(`${'a*'.repeat(40)}z`)), false);
  assert.ok(Date.now() - redosStart < 200);

  // --exclude-keyword filters full event substring.
  const kept = filterEvents([matching, excluded], {excludeKeywords: ['known-ignore']});
  assert.equal(kept.length, 1);
  assert.equal(kept[0].eventId, matching.eventId);
});

test('general --tool, --min-duration, --order desc and --stats --bucket work across views', () => {
  const base = Date.parse('2026-12-12T00:10:00.000Z'); // 08:10 Asia/Shanghai
  const events = [
    makeEvent({
      epochMs: base,
      source: 'openclaw-session',
      kind: 'agent.tool_call',
      correlation: {sessionId: 's1', runId: 'r1', toolCallId: 'tc1'},
      data: {tool: 'kurumi_voice', declaredTool: 'tool_call'},
    }),
    makeEvent({
      epochMs: base + 1500,
      source: 'openclaw-session',
      kind: 'agent.tool_result',
      correlation: {sessionId: 's1', runId: 'r1', toolCallId: 'tc1'},
      data: {tool: 'kurumi_voice', declaredTool: 'tool_call', status: 'ok', summary: {ok: true}},
    }),
    makeEvent({
      epochMs: base + 2000,
      source: 'openclaw-session',
      kind: 'agent.tool_call',
      correlation: {sessionId: 's1', runId: 'r1', toolCallId: 'tc2'},
      data: {tool: 'browser', declaredTool: 'browser'},
    }),
    makeEvent({
      epochMs: base + 2100,
      source: 'openclaw-session',
      kind: 'agent.tool_result',
      correlation: {sessionId: 's1', runId: 'r1', toolCallId: 'tc2'},
      data: {tool: 'browser', declaredTool: 'browser', status: 'ok', summary: {ok: true}},
    }),
    makeEvent({
      epochMs: base + 3600_000, // 09:10 Asia/Shanghai
      source: 'openclaw-session',
      kind: 'agent.model_usage',
      correlation: {sessionId: 's1', runId: 'r2'},
      data: {provider: 'cortex', model: 'gpt-6.1-sol', usage: {input: 1000, output: 200, totalTokens: 1200}, usageAvailable: true},
    }),
  ];

  // --tool works outside --errors and finds wrapped inner tool.
  const voiceOnly = renderQuery(events, {from: base - 1000, to: base + 4000_000, tools: ['kurumi_voice']});
  assert.equal(voiceOnly.json.calls.length, 1);
  assert.equal(voiceOnly.json.calls[0].tool, 'kurumi_voice');

  // --min-duration matches paired call duration (1500ms >= 1000ms, excludes 100ms browser call).
  const slowOnly = renderQuery(events, {from: base - 1000, to: base + 4000_000, minDurationMs: 1000});
  assert.equal(slowOnly.json.calls.length, 1);
  assert.equal(slowOnly.json.calls[0].tool, 'kurumi_voice');

  // --order desc returns newest first before slicing limit.
  const newest = renderQuery(events, {from: base - 1000, to: base + 4000_000, order: 'desc', limit: 2});
  assert.equal(newest.json.events[0].kind, 'agent.model_usage');
  assert.ok(newest.json.events[0].epochMs > newest.json.events[1].epochMs);

  // --stats --bucket 1h groups into 2 Shanghai hourly buckets with token counts.
  const stats = renderQuery(events, {from: base - 1000, to: base + 4000_000, stats: true, bucket: '1h'}).json;
  assert.equal(stats.bucket, '1h');
  assert.equal(stats.buckets.length, 2);
  assert.equal(stats.buckets[0].events, 4);
  assert.equal(stats.buckets[1].events, 1);
  assert.equal(stats.buckets[1].modelTokens, 1200);
});

test('openclaw-trajectory decodes plain/br/zstd, guards corrupt rows, hides prompts by default, and integrates with --turn-audit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-traj-test-'));
  try {
    const agentDir = path.join(root, 'agents', 'main', 'agent');
    fs.mkdirSync(agentDir, {recursive: true});
    const dbPath = path.join(agentDir, 'openclaw-agent.sqlite');
    const db = new DatabaseSync(dbPath);
    const t0 = Date.parse('2026-12-12T02:00:00.000Z');
    db.exec(`
      CREATE TABLE session_windows (
        session_id TEXT PRIMARY KEY, session_key TEXT, created_at INTEGER, updated_at INTEGER,
        channel TEXT, account_id TEXT, chat_type TEXT, primary_conversation_id TEXT
      );
      CREATE TABLE transcript_events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, created_at INTEGER NOT NULL, event_zstd BLOB
      );
      CREATE TABLE trajectory_runtime_events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT, event_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, event_utf8_bytes INTEGER, event_payload BLOB, event_codec TEXT
      );
    `);
    db.prepare('INSERT INTO session_windows VALUES (?,?,?,?,?,?,?,?)')
      .run('sess-1', 'agent:main:kurumi-qq:direct:100000001', t0 - 1000, t0 + 5000, 'kurumi-qq', 'default', 'direct', '100000001');
    db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?,?)')
      .run('sess-1', 1, JSON.stringify({timestamp: new Date(t0).toISOString(), message: {role: 'user', content: 'hi'}}), t0, null);
    db.prepare('INSERT INTO transcript_events VALUES (?,?,?,?,?)')
      .run('sess-1', 2, JSON.stringify({timestamp: new Date(t0 + 2000).toISOString(), __openclaw: {runId: 'run-traj-1'}, message: {role: 'assistant', provider: 'cortex', model: 'gpt-6.1-sol', stopReason: 'stop', content: [{type: 'text', text: 'hello'}]}}), t0 + 2000, null);

    const insTraj = db.prepare('INSERT INTO trajectory_runtime_events VALUES (?,?,?,?,?,?,?,?)');
    // 1) Plain JSON session.started
    insTraj.run('sess-1', 1, 'run-traj-1', JSON.stringify({
      type: 'session.started', ts: new Date(t0 + 10).toISOString(), sessionKey: 'agent:main:kurumi-qq:direct:100000001', runId: 'run-traj-1',
      provider: 'cortex', modelId: 'gpt-6.1-sol', data: {trigger: 'user', agentId: 'main', messageChannel: 'kurumi-qq', toolCount: 3},
    }), t0 + 10, null, null, null);
    // 2) Brotli-compressed trace.metadata with systemPromptReport & skills
    const metaPayload = brotliCompressSync(Buffer.from(JSON.stringify({
      type: 'trace.metadata', ts: new Date(t0 + 20).toISOString(), sessionKey: 'agent:main:kurumi-qq:direct:100000001', runId: 'run-traj-1',
      data: {
        model: {provider: 'cortex', name: 'gpt-6.1-sol', thinkLevel: 'max'},
        skills: {snapshotVersion: 1, entries: [{name: 'kurumi-weather', available: true}, {name: 'disabled-skill', disableModelInvocation: true}]},
        plugins: {importedRuntimePluginIds: ['kurumi-qq', 'kurumi-logs']},
        prompting: {systemPromptReport: {systemPrompt: {chars: 14000, hash: 'abc'}, bootstrapTruncation: {truncatedFiles: ['SOUL.md']}}},
      },
    })));
    insTraj.run('sess-1', 2, 'run-traj-1', '', t0 + 20, metaPayload.length, metaPayload, 'br');
    // 3) Zstd-compressed context.compiled with secret-like token in systemPrompt (must stay hidden by default)
    const compiledPayload = zstdCompressSync(Buffer.from(JSON.stringify({
      type: 'context.compiled', ts: new Date(t0 + 30).toISOString(), sessionKey: 'agent:main:kurumi-qq:direct:100000001', runId: 'run-traj-1',
      data: {
        systemPrompt: 'SECRET_SYSTEM_PROMPT Bearer sk-secret1234567890',
        prompt: 'PRIVATE_USER_PROMPT',
        messages: [{role: 'user', content: 'hi'}],
        tools: [{name: 'tool_search'}, {name: 'dispatch_action'}],
        providerVisibleTools: [{name: 'tool_search'}],
        streamStrategy: 'boundary-aware', transport: 'auto',
      },
    })));
    insTraj.run('sess-1', 3, 'run-traj-1', '', t0 + 30, compiledPayload.length, compiledPayload, 'zstd');
    // 4) Duplicate tool.call (must be skipped so it never duplicates openclaw-session)
    insTraj.run('sess-1', 4, 'run-traj-1', JSON.stringify({
      type: 'tool.call', ts: new Date(t0 + 40).toISOString(), runId: 'run-traj-1', data: {toolCallId: 'tc1', name: 'tool_search'},
    }), t0 + 40, null, null, null);
    // 5) Prompt mismatch warning
    insTraj.run('sess-1', 5, 'run-traj-1', JSON.stringify({
      type: 'provider.prompt.observed', ts: new Date(t0 + 50).toISOString(), runId: 'run-traj-1',
      data: {egress: 'responses-sdk', expectedChars: 14000, observedChars: 13000, matchesAssembledPrompt: false},
    }), t0 + 50, null, null, null);
    // 6) Corrupt row (must mark partial, not throw)
    insTraj.run('sess-1', 6, 'run-traj-1', '{corrupt json', t0 + 60, null, null, null);
    // 7) Session ended with timeout
    insTraj.run('sess-1', 7, 'run-traj-1', JSON.stringify({
      type: 'session.ended', ts: new Date(t0 + 70).toISOString(), runId: 'run-traj-1',
      data: {status: 'error', stopReason: 'timeout', timedOut: true, idleTimedOut: true},
    }), t0 + 70, null, null, null);
    db.close();

    // Default read hides prompt body and marks partial due to corrupt row.
    const events = collectEvents({from: t0 - 1000, to: t0 + 10_000, runtimeRoot: root, sources: ['openclaw-trajectory']});
    assert.equal(events.sourceStatus.find(s => s.source === 'openclaw-trajectory')?.status, 'partial');
    assert.equal(events.some(e => e.kind === 'tool.call'), false);
    assert.equal(JSON.stringify(events).includes('SECRET_SYSTEM_PROMPT'), false);
    const compiled = events.find(e => e.kind === 'trajectory.context_compiled');
    assert.deepEqual(compiled.data.tools, ['tool_search', 'dispatch_action']);
    assert.deepEqual(compiled.data.providerVisibleTools, ['tool_search']);

    // Explicit fullContent + expand exposes redacted expanded prompts.
    const expanded = collectEvents({from: t0 - 1000, to: t0 + 10_000, runtimeRoot: root, sources: ['openclaw-trajectory'], fullContent: true, expand: true});
    const expCompiled = expanded.find(e => e.kind === 'trajectory.context_compiled');
    assert.ok(expCompiled.data.expanded.systemPrompt.includes('SECRET_SYSTEM_PROMPT'));
    assert.equal(expCompiled.data.expanded.systemPrompt.includes('sk-secret1234567890'), false);

    // --turn-audit surfaces trajectory summary, prompt_mismatch and run_timed_out, and preserves trajectory in --no-text.
    const auditOut = runCliJson(['--runtime-root', root, '--run-id', 'run-traj-1', '--around', '2026-12-12T10:00:00+08:00', '--window', '2m', '--turn-audit', '--no-text']);
    assert.equal(auditOut.verdict.status, 'failed');
    assert.ok(auditOut.verdict.reasons.includes('run_timed_out'));
    assert.ok(auditOut.verdict.reasons.includes('prompt_mismatch'));
    assert.equal(auditOut.trajectory.present, true);
    assert.equal(auditOut.trajectory.systemPromptChars, 14000);
    assert.deepEqual(auditOut.trajectory.skills, ['kurumi-weather']);
    assert.deepEqual(auditOut.trajectory.truncatedBootstrapFiles, ['SOUL.md']);
    assert.deepEqual(auditOut.trajectory.timedOutFlags, ['timedOut', 'idleTimedOut']);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('kurumi_logs policy and admin-web parseLogQuery validate and forward new filters strictly', () => {
  const now = Date.parse('2026-12-12T06:00:00.000Z'); // 14:00 Asia/Shanghai
  const opts = queryOptions({
    view: 'events',
    since: 'today',
    domains: ['openclaw', 'mail'],
    channels: ['qq'],
    minSeverity: 'warn',
    tools: ['kurumi_voice'],
    minDurationMs: 500,
    order: 'desc',
    search: 'voice -ignore',
    excludeKeywords: ['noise'],
  }, now);
  assert.equal(opts.from, '2026-12-11T16:00:00.000Z'); // 2026-12-12 00:00:00+08:00
  assert.equal(opts.sources.includes('openclaw-trajectory'), true);
  assert.equal(opts.sources.includes('trace-events'), true);
  assert.equal(opts.sources.includes('proactive'), false);

  const argv = cliArguments({backendRoot: path.resolve('.'), runtimeRoot: '/tmp/rt', snowlumaRoot: '/tmp/sl'}, opts, {ownerId: '100000001'});
  assert.ok(argv.includes('--min-severity=warn'));
  assert.ok(argv.includes('--order=desc'));
  assert.ok(argv.includes('--min-duration=500'));
  assert.ok(argv.includes('--search=voice -ignore'));
  assert.ok(argv.includes('--tool=kurumi_voice'));
  assert.ok(argv.includes('--domain') && argv.includes('mail'));

  const aroundOpts = queryOptions({view: 'stats', around: '2026-12-12 10:00:00', window: '10m', bucket: '5m'}, now);
  assert.equal(aroundOpts.from, '2026-12-12T01:50:00.000Z');
  assert.equal(aroundOpts.to, '2026-12-12T02:10:00.000Z');

  // Policy rejects proactive domain, conflicting around+since, bucket outside stats, invalid severity.
  assert.throws(() => queryOptions({domains: ['proactive']}, now), /invalid_query/);
  assert.throws(() => queryOptions({around: '2026-12-12 10:00:00', since: '1h'}, now), /invalid_query/);
  assert.throws(() => queryOptions({view: 'events', bucket: '1h'}, now), /invalid_query/);
  assert.throws(() => queryOptions({minSeverity: 'critical'}, now), /invalid_query/);

  // admin-web parseLogQuery accepts new metadata filters and rejects unknown values.
  const webParams = parseLogQuery(new URLSearchParams({
    hours: '24', source: 'openclaw-trajectory', minSeverity: 'warn', domain: 'openclaw', channel: 'cron', tool: 'tool_search',
  }), now);
  assert.equal(webParams.minSeverity, 'warn');
  assert.equal(webParams.domain, 'openclaw');
  assert.equal(webParams.channel, 'cron');
  assert.equal(webParams.tool, 'tool_search');
  assert.throws(() => parseLogQuery(new URLSearchParams({minSeverity: 'bogus'}), now));
  assert.throws(() => parseLogQuery(new URLSearchParams({domain: 'unknown-domain'}), now));
});
