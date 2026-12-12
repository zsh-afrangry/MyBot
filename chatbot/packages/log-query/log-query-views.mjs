/**
 * Presentation layer for log-query: view filters, tool-call pairing, turn
 * grouping, error and audit views. Input is the normalized event list from
 * log-query.mjs; nothing here reads files or calls services, so every view is
 * testable with synthetic events.
 */
import {summarizeText} from '../observability/index.js';
import {eventReference} from './log-query-privacy.mjs';

/** Unclassified native log lines; hidden unless --raw or an explicit --kind asks for them. */
export const RAW_KINDS = new Set(['openclaw.log', 'snowluma.log']);
const CALL_KINDS = new Set(['agent.tool_call', 'agent.tool_result', 'agent.tool_nested', 'access.tool']);
const WRAPPERS = new Set(['tool_call', 'dispatch_action']);
const OUTCOME = {ok: '成功', error: '失败', deny: '拒绝', pending: '未返回'};
// Member events stay out of the JSON form of a call; --expand reads them here.
const MEMBERS = new WeakMap();
export function messageTextMetrics(text = '') {
  return {characters: Array.from(text).length, hasLongHash: /\b[a-f0-9]{40,64}\b/iu.test(text)};
}

/** Parse JSON-in-string layers (tool results are often JSON text inside JSON). */
export function deepParseJson(value, layers = 0) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (layers < 8 && text && ['{', '[', '"'].includes(text[0])) {
      try { return deepParseJson(JSON.parse(text), layers + 1); } catch { return value; }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => deepParseJson(item, layers));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deepParseJson(item, layers)]));
  return value;
}

export function localTime(epoch) {
  return new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'}).format(new Date(epoch)).replace(/\//gu, '-');
}

/** Prefix match: `agent.tool_` selects agent.tool_call/result/nested. A trailing `*` is optional. */
export function matchesKind(kind, patterns = []) {
  return patterns.some((pattern) => kind.startsWith(String(pattern).replace(/\*$/u, '')));
}

export function applyViewFilters(events, {kinds = [], excludeKinds = [], excludeSources = [], raw = false, showKnown=false} = {}) {
  return events.filter((item) => (raw || showKnown&&item.data?.known || !RAW_KINDS.has(item.kind) || (kinds.length && matchesKind(item.kind, kinds)))
    && (!kinds.length || matchesKind(item.kind, kinds))
    && !matchesKind(item.kind, excludeKinds)
    && !excludeSources.includes(item.source));
}

function errorText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return String(value.code ?? value.message ?? '');
  return String(value);
}

/** Heuristic class for free-text tool errors; explicit codes always win. */
export function classifyError(text) {
  if (!text) return 'tool_error';
  if (/invalid argument|validation|schema|参数|缺少|必须|二选一|不存在|不能|只能/iu.test(text)) return 'validation';
  if (/timeout|timed out|超时/iu.test(text)) return 'timeout';
  return 'tool_error';
}

const failed = (item) => item && (item.data.isError === true || item.data.summary?.ok === false
  || item.data.businessOutcome === 'error' || ['error', 'failed', 'rejected', 'blocked'].includes(item.data.summary?.status));

function explicitErrorCode(item) {
  const code = item?.data.summary?.code ?? item?.data.error?.code ?? item?.data.summary?.error?.code;
  return typeof code === 'string' && code ? code : undefined;
}

/**
 * One row per model tool call. The outer `toolCallId` keys the call and its
 * result; nested real-tool records point back through `parentToolCallId`, and
 * access decisions carry either the outer or the nested ID.
 */
export function pairCalls(events) {
  const calls = new Map();
  const scoped=(item,id)=>JSON.stringify([item.correlation.sessionKey??item.correlation.sessionId??item.correlation.runId??'',id]);
  const entry = (item,id) => {
    const key=scoped(item,id);
    if (!calls.has(key)) calls.set(key, {toolCallId:id,call: undefined, result: undefined, nested: [], access: []});
    return calls.get(key);
  };
  const nestedParent = new Map();
  for (const item of events) {
    if (item.kind === 'agent.tool_nested' && item.correlation.toolCallId && item.correlation.parentToolCallId) nestedParent.set(scoped(item,item.correlation.toolCallId), item.correlation.parentToolCallId);
  }
  for (const item of events) {
    const id = item.correlation.toolCallId;
    if (!id || !CALL_KINDS.has(item.kind)) continue;
    if (item.kind === 'agent.tool_call') entry(item,id).call = item;
    else if (item.kind === 'agent.tool_result') entry(item,id).result = item;
    else if (item.kind === 'agent.tool_nested') entry(item,item.correlation.parentToolCallId ?? id).nested.push(item);
    else entry(item,nestedParent.get(scoped(item,id)) ?? id).access.push(item);
  }
  return [...calls.values()].map(parts => {
    const toolCallId=parts.toolCallId;
    const {call, result, nested, access} = parts;
    const members = [call, ...access, ...nested, result].filter(Boolean);
    const first = members.reduce((min, item) => item.epochMs < min.epochMs ? item : min);
    const real = access.find((item) => !WRAPPERS.has(item.data.tool));
    const tool = nested[0]?.data.tool ?? call?.data.tool ?? result?.data.tool ?? real?.data.tool ?? access[0]?.data.tool ?? 'unknown';
    const declaredTool = call?.data.declaredTool ?? result?.data.declaredTool ?? access.find((item) => WRAPPERS.has(item.data.tool))?.data.tool ?? tool;
    const denied = access.find((item) => item.data.decision === 'deny');
    const blocked = result?.data.hostStatus === 'blocked';
    const error = !denied && !blocked && (failed(result) || nested.some(failed));
    const outcome = denied || blocked ? 'deny' : error ? 'error' : result || nested.length ? 'ok' : 'pending';
    const failedResults = [...nested, result].filter(failed);
    let errorCode;
    if (denied) errorCode = denied.data.code ?? 'denied';
    else if (blocked) errorCode = result?.data.summary?.code ?? nested.find(item => item.data.summary?.code)?.data.summary.code ?? 'blocked';
    else if (error) {
      errorCode = failedResults.map(explicitErrorCode).find(Boolean)
        ?? classifyError(errorText(failedResults[0]?.data.error ?? result?.data.error));
    }
    const nestedDuration = nested.map((item) => item.data.durationMs).filter(Number.isFinite);
    const durationMs = nestedDuration.length ? Math.max(...nestedDuration) : call && result ? result.epochMs - call.epochMs : undefined;
    const correlation = {...first.correlation, ...call?.correlation, toolCallId};
    delete correlation.parentToolCallId;
    const row = {
      executionOutcome: denied || blocked ? 'deny' : members.some(item => item.data.isError === true) ? 'error' : result || nested.length ? 'ok' : 'pending',
      businessOutcome: members.some(item => item.data.businessOutcome ? item.data.businessOutcome === 'error' : item.data.summary?.ok === false || ['error', 'failed', 'rejected', 'blocked'].includes(item.data.summary?.status)) ? 'error'
        : members.some(item => item.data.businessOutcome ? item.data.businessOutcome === 'ok' : item.data.summary?.ok === true || ['ok', 'success', 'succeeded'].includes(item.data.summary?.status)) ? 'ok' : 'unknown',
      kind: 'tool.call', at: first.at, epochMs: first.epochMs, toolCallId, tool, declaredTool, outcome,
      ...(errorCode ? {errorCode} : {}),
      ...(durationMs !== undefined ? {durationMs} : {}),
      access: access.map((item) => ({tool: item.data.tool, decision: item.data.decision, code: item.data.code})),
      nestedToolCallIds: nested.map((item) => item.correlation.toolCallId).filter(Boolean),
      requiresUserInput: members.some(item => item.data.summary?.requiresUserInput === true),
      resultConflict: members.some(item => item.data.resultConflict === true),
      correlation,
    };
    MEMBERS.set(row, members);
    return row;
  }).sort((a, b) => a.epochMs - b.epochMs);
}

export function callMembers(row) { return MEMBERS.get(row) ?? []; }

const sessionOf = (item) => item.correlation.sessionKey ?? item.correlation.sessionId;
const MARKERS = new Set(['session.reset', 'session.compaction']);

/**
 * Turn = one agent.inbound up to the next inbound (or /new) in the same session.
 * Membership prefers runId, then the QQ message/reply ID, then time order, so a
 * QQ inbound logged a moment before its transcript entry still lands in its own turn.
 */
export function groupTurns(events, calls = pairCalls(events)) {
  const anchors = events.filter((item) => item.kind === 'agent.inbound');
  const markers = events.filter((item) => MARKERS.has(item.kind));
  const turns = anchors.map((item) => ({
    kind: 'turn', at: item.at, epochMs: item.epochMs, session: sessionOf(item) ?? null,
    runId: item.correlation.runId ?? null, qqMessageId: item.correlation.qqMessageId ?? null,
    userText: item.data.text ?? '', replies: [], outbound: 0, calls: [], errors: 0, denied: 0, aborted: false,
    inboundMetrics: messageTextMetrics(item.data.text), replyMetrics: [],
  }));
  const byRun = new Map(turns.filter((turn) => turn.runId).map((turn) => [turn.runId, turn]));
  const byMessage = new Map(turns.filter((turn) => turn.qqMessageId).map((turn) => [turn.qqMessageId, turn]));
  const boundaries = [...turns.map((turn) => ({turn, epochMs: turn.epochMs, session: turn.session})),
    ...markers.map((item) => ({turn: null, epochMs: item.epochMs, session: sessionOf(item)}))]
    .sort((a, b) => a.epochMs - b.epochMs);
  const byTime = (item) => {
    const session = sessionOf(item);
    let found;
    for (const boundary of boundaries) {
      if (boundary.epochMs > item.epochMs + 500) break;
      if (!session || !boundary.session || boundary.session === session) found = boundary;
    }
    return found?.turn ?? undefined;
  };
  const owner = (item) => byRun.get(item.correlation.runId) ?? byMessage.get(item.correlation.qqMessageId)
    ?? byMessage.get(item.correlation.replyToId) ?? byTime(item);
  let orphanEvents = 0;
  for (const call of calls) {
    const turn = owner(call);
    if (!turn) { orphanEvents += 1; continue; }
    turn.calls.push(call);
    if (call.outcome === 'error') turn.errors += 1;
    if (call.outcome === 'deny') turn.denied += 1;
  }
  for (const item of events) {
    if (!['agent.reply', 'qq.outbound', 'agent.turn_aborted', 'agent.model_error', 'agent.prompt_error'].includes(item.kind)) continue;
    const turn = owner(item);
    if (!turn) { orphanEvents += 1; continue; }
    if (item.kind === 'agent.reply') {
      turn.replies.push(item.data.text ?? '');
      turn.replyMetrics.push(messageTextMetrics(item.data.text));
    }
    else if (item.kind === 'qq.outbound') turn.outbound += 1;
    else if (item.kind === 'agent.turn_aborted') turn.aborted = true;
    else turn.errors += 1;
  }
  const timeline = [...turns, ...markers.map((item) => ({kind: item.kind, at: item.at, epochMs: item.epochMs, session: sessionOf(item) ?? null, data: item.data}))]
    .sort((a, b) => a.epochMs - b.epochMs);
  return {turns, markers: timeline.filter((item) => item.kind !== 'turn'), timeline, orphanEvents};
}

const WARN_LEVELS = new Set(['WARN', 'ERROR', 'FATAL']);

/** Some native lines put message text where the subsystem goes; a code must stay an identifier, never log text. */
function subsystemCode(value) {
  const text = String(value ?? '').trim();
  if (/^[\w./-]{1,48}$/u.test(text)) return text;
  const bracket = /^\[([\w./-]{1,48})\]/u.exec(text);
  if (bracket) return bracket[1];
  try { const parsed = JSON.parse(text); if (/^[\w./-]{1,48}$/u.test(String(parsed?.module ?? parsed?.subsystem ?? ''))) return parsed.module ?? parsed.subsystem; } catch {}
  return text.startsWith('(node:') ? 'node' : 'openclaw';
}

/** Classify one non-call event for --errors; undefined means not an error. */
export function eventError(item, {fullContent = false} = {}) {
  const data = item.data ?? {};
  if (item.kind === 'qq.silent_drop_suspected') return {type: 'host_warning', code: 'qq_silent_drop_suspected'};
  if(item.source==='proactive'&&item.kind==='proactive.delivery'&&data.status==='unknown')return {type:'business_error',code:'wake_delivery_unknown'};
  if(item.source==='proactive'&&item.kind==='proactive.writeback'&&data.status==='failed')return {type:'business_error',code:'wake_writeback_failed'};
  if(item.source==='proactive'&&item.kind==='proactive.writeback'&&data.status==='fallback')return {type:'host_warning',code:'wake_writeback_fallback'};
  if (item.kind === 'agent.model_error') return {type: 'model_error', code: `model_${data.stopReason ?? 'error'}`};
  if (item.kind === 'agent.prompt_error') return {type: 'model_error', code: 'prompt_error'};
  if (item.kind === 'agent.turn_aborted') return {type: 'turn_aborted', code: 'turn_aborted'};
  if (item.kind === 'trajectory.prompt_observed' && data.matchesAssembledPrompt === false) return {type: 'host_warning', code: 'trajectory_prompt_mismatch'};
  if (['trajectory.session_ended', 'trajectory.model_completed'].includes(item.kind) && data.timedOut === true) {
    return {type: 'model_error', code: data.timedOutFlags?.[0] ? `trajectory_${data.timedOutFlags[0]}` : 'trajectory_timed_out'};
  }
  if (item.kind === 'qq.inbound_failed') return {type: 'business_error', code: 'qq_inbound_failed'};
  if (item.kind === 'access.tool' && data.decision === 'deny') return {type: 'access_denied', code: data.code ?? 'denied'};
  if (item.source === 'openclaw-runtime' && WARN_LEVELS.has(String(data.level ?? '').toUpperCase())) return {type: 'host_warning', code: item.kind === 'openclaw.log' ? `${subsystemCode(data.subsystem)}:${String(data.level).toUpperCase()}` : item.kind};
  if (item.source === 'snowluma' && WARN_LEVELS.has(String(data.level ?? '').toUpperCase())) return {type: 'host_warning', code: `snowluma:${String(data.level).toUpperCase()}`};
  const http = Number(data.httpStatus);
  if (Number.isFinite(http) && (http < 200 || http >= 300) && http !== 304) return {type: 'business_error', code: `http_${http}`};
  if (data.ok === false || ['error', 'failed', 'generation_failed'].includes(data.status) || /(?:^|[.])generation_failed$/.test(item.kind) || data.failureCode) {
    const code = String(data.code ?? data.failureCode ?? data.error ?? data.status ?? 'failed');
    return {type: 'business_error', code: fullContent || /^[\w.:-]{1,60}$/u.test(code) ? code : 'business_error'};
  }
  return undefined;
}

/** Failed/denied calls plus host warnings and failed backend records, with counts by code. */
export function collectErrors(events, calls = pairCalls(events), {details = false, fullContent = false, tools = [], businessOnly = false} = {}) {
  const items = calls.filter((call) => call.outcome === 'error' || call.outcome === 'deny').map((call) => ({
    type: call.outcome === 'deny' ? 'access_denied' : call.errorCode === 'validation' ? 'validation' : 'tool_error',
    code: call.errorCode, at: call.at, epochMs: call.epochMs, tool: call.tool, toolCallId: call.toolCallId, correlation: call.correlation,
    businessOutcome: call.businessOutcome,
    eventRef:eventReference(callMembers(call).at(-1)??call),
    ...(details ? {groupId:'tool:'+call.toolCallId,details:callMembers(call)} : {}),
  }));
  for (const item of events) {
    if (CALL_KINDS.has(item.kind) && item.correlation.toolCallId) continue;
    const found = eventError(item,{fullContent});
    if (found) items.push({...found, at: item.at, epochMs: item.epochMs, kind: item.kind, source: item.source, correlation: item.correlation, sourceRef: item.sourceRef,eventRef:eventReference(item),
      ...(typeof item.data?.tool === 'string' && {tool:item.data.tool}),
      ...(Number.isInteger(item.data?.exitCode) && {exitCode:item.data.exitCode}),
      ...(item.data?.stderrRecorded === true && {stderrRecorded:true}),
      ...(item.data?.exceptionRecordedInAudit!==undefined?{exceptionRecordedInAudit:item.data.exceptionRecordedInAudit,validationRecordedInAudit:item.data.validationRecordedInAudit,generationReferenceRecorded:item.data.generationReferenceRecorded}:{}),
      ...(details ? {groupId:item.correlation.toolCallId?'tool:'+item.correlation.toolCallId:eventReference(item),details:[item]} : {})});
  }
  const matching = items.filter(item => (!tools.length || tools.includes(item.tool))
    && (!businessOnly || item.type === 'business_error' || item.businessOutcome === 'error'));
  matching.sort((a, b) => a.epochMs - b.epochMs);
  const counts = {};
  for (const item of matching) counts[item.code] = (counts[item.code] ?? 0) + 1;
  const attempts=new Set(matching.filter(i=>i.correlation?.eventKey).map(i=>JSON.stringify([i.source,i.correlation.eventKey])));
  return {items:matching, counts,recordCount:matching.length,correlationGroups:new Set(matching.map(i=>i.correlation?.toolCallId?'tool:'+i.correlation.toolCallId:i.eventRef)).size,countBasis:'records',
    businessAttemptCount:attempts.size,businessAttemptBasis:'source+explicit_eventKey',unkeyedErrorRecords:matching.filter(i=>!i.correlation?.eventKey).length};
}

/** Per turn: denied tools (overreach attempts) and consecutive retries of the same tool after a failure. */
export function auditTurns(turns) {
  return turns.map((turn) => {
    const retries = [];
    let run = [];
    const flush = () => {
      if (run.length >= 2 && run.slice(0, -1).some((call) => call.outcome !== 'ok')) {
        retries.push({tool: run[0].tool, attempts: run.length, failures: run.filter((call) => call.outcome !== 'ok').length, finalOutcome: run.at(-1).outcome});
      }
      run = [];
    };
    for (const call of turn.calls) {
      if (run.length && run[0].tool !== call.tool) flush();
      run.push(call);
    }
    flush();
    const denied = turn.calls.filter((call) => call.outcome === 'deny').map((call) => ({tool: call.tool, code: call.errorCode, toolCallId: call.toolCallId}));
    const failures = turn.calls.filter(call => call.outcome === 'error').map(call => ({tool: call.tool, code: call.errorCode, toolCallId: call.toolCallId}));
    const recoveries = turn.calls.flatMap((call, index) => {
      if (!['error', 'deny'].includes(call.outcome)) return [];
      const later = turn.calls.slice(index + 1).find(next => next.tool === call.tool && next.outcome === 'ok');
      return later ? [{tool: call.tool, failedToolCallId: call.toolCallId, recoveredToolCallId: later.toolCallId, code: call.errorCode}] : [];
    });
    // Observation only: a later call to the same tool after requiresUserInput.
    // This flags the attempt, regardless of whether a business guard blocked it.
    const clarificationRetries = turn.calls.flatMap((call, index) => call.requiresUserInput
      ? turn.calls.slice(index + 1).filter(next => next.tool === call.tool).map(next => ({tool: call.tool,
        barrierToolCallId: call.toolCallId, toolCallId: next.toolCallId, outcome: next.outcome, code: next.errorCode})) : []);
    return {at: turn.at, epochMs: turn.epochMs, session: turn.session, runId: turn.runId, qqMessageId: turn.qqMessageId,
      tools: turn.calls.map((call) => call.tool), denied, retries, failures, recoveries, clarificationRetries,
      flagged: denied.length > 0 || failures.length > 0 || retries.length > 0 || clarificationRetries.length > 0};
  });
}

const idsText = (correlation = {}, names) => Object.entries(correlation)
  .filter(([key, value]) => value && (!names || names.includes(key))).map(([key, value]) => `${key}=${value}`).join(' ');
const clip = (value, limit, full) => full ? summarizeText(value, Number.MAX_SAFE_INTEGER) : summarizeText(value, limit);

function markerText(item) {
  const data = item.data ?? {};
  return item.kind === 'session.reset' ? `/new 新会话（${data.reason ?? '未知'}）`
    : `上下文压缩 tokens ${data.tokensBefore ?? '?'}→${data.tokensAfter ?? '?'}，摘要 ${data.summaryChars ?? 0} 字`;
}

function trajectoryText(item) {
  const d = item.data ?? {};
  if (item.kind === 'trajectory.session_started') return `trigger=${d.trigger ?? '?'} agent=${d.agentId ?? '?'} tools=${d.toolCount ?? '?'}`;
  if (item.kind === 'trajectory.metadata') {
    const r = d.systemPromptReport;
    return [d.model?.provider && d.model?.name ? `${d.model.provider}/${d.model.name}` : d.model,
      r?.systemPromptChars != null ? `sysPrompt=${r.systemPromptChars}c` : null,
      d.availableSkills ? `skills=${d.availableSkills.length}` : null,
      r?.truncatedFiles?.length ? `truncated=[${r.truncatedFiles.join(',')}]` : null].filter(Boolean).join(' ');
  }
  if (item.kind === 'trajectory.context_compiled') {
    return `sys=${d.systemPromptChars ?? '?'}c prompt=${d.promptChars ?? '?'}c msgs=${d.messageCount ?? 0} visibleTools=[${(d.providerVisibleTools ?? []).join(',')}]`;
  }
  if (item.kind === 'trajectory.prompt_submitted') return `sys=${d.systemPromptChars ?? '?'}c prompt=${d.promptChars ?? '?'}c msgs=${d.messageCount ?? 0}`;
  if (item.kind === 'trajectory.prompt_observed') return `${d.egress ?? '?'} expected=${d.expectedChars ?? '?'} observed=${d.observedChars ?? '?'} match=${d.matchesAssembledPrompt}`;
  if (item.kind === 'trajectory.model_completed') {
    return [`stop=${d.stopReason ?? '?'}`, d.timedOut ? `timedOut=[${(d.timedOutFlags ?? []).join(',')}]` : null,
      d.aborted ? 'aborted' : null, d.promptCacheObservation ? `cacheBroke=${d.promptCacheObservation.broke}` : null].filter(Boolean).join(' ');
  }
  if (item.kind === 'trajectory.session_ended') {
    return [`status=${d.status ?? '?'}`, `stop=${d.stopReason ?? '?'}`, d.timedOut ? `timedOut=[${(d.timedOutFlags ?? []).join(',')}]` : null, d.aborted ? 'aborted' : null].filter(Boolean).join(' ');
  }
  if (item.kind === 'trajectory.artifacts') return `final=${d.finalStatus ?? '?'} compactions=${d.compactionCount ?? 0} tools=${d.toolMetas?.length ?? 0}`;
  return '';
}

export function formatEvent(eventValue, {full = false} = {}) {
  const ids = idsText(eventValue.correlation);
  const data = eventValue.data;
  const body = eventValue.source === 'access-control'
    ? [data.tool, data.permission, data.decision, data.code].filter(Boolean).join(' ')
    : eventValue.source === 'openclaw-trajectory' ? trajectoryText(eventValue)
    : MARKERS.has(eventValue.kind) ? markerText(eventValue)
    : data.snapshotOfCurrentState ? JSON.stringify(data)
    : data.text ?? data.textPreview ?? data.content ?? data.message ?? data.tool ?? data.result ?? '';
  const suffix = body ? ` | ${clip(typeof body === 'string' ? body : JSON.stringify(body), 260, full)}` : '';
  return `${localTime(eventValue.epochMs)} [${eventValue.kind}] ${eventValue.source}${ids ? ` (${ids})` : ''}${suffix}${data.textCompleteness ? ` [${data.textCompleteness}${!full && String(data.text ?? '').length > 260 ? ', display-truncated' : ''}]` : ''}`;
}

function callSummary(call) {
  return [call.tool + (call.declaredTool !== call.tool ? `（经 ${call.declaredTool}）` : ''), OUTCOME[call.outcome], `执行=${call.executionOutcome} 业务=${call.businessOutcome}`,
    call.errorCode, call.durationMs !== undefined ? `${call.durationMs}ms` : undefined].filter(Boolean).join(' ');
}

function expandedLines(call) {
  return callMembers(call).filter((item) => item.data.expanded).flatMap((item) => [
    `    ${item.kind}:`, ...JSON.stringify(item.data.expanded, null, 2).split('\n').map((line) => `      ${line}`)]);
}

export function formatCall(call, {expand = false} = {}) {
  const access = call.access.length ? ` 访问=${call.access.map((item) => `${item.tool}:${item.decision}${item.decision === 'deny' ? `:${item.code}` : ''}`).join(',')}` : '';
  const ids = idsText(call.correlation, ['runId', 'qqMessageId', 'toolCallId']);
  return [`${localTime(call.epochMs)} [tool.call] ${callSummary(call)}${access}${ids ? ` (${ids})` : ''}`, ...(expand ? expandedLines(call) : [])];
}

/** Default text listing: the call/result/nested/access rows of one call collapse into one line. */
export function formatListing(events, {expand = false, calls = pairCalls(events)} = {}) {
  const owner = new Map();
  for (const call of calls) for (const item of callMembers(call)) owner.set(item, call);
  const printed = new Set();
  const lines = [];
  for (const item of events) {
    const call = owner.get(item);
    if (!call) { lines.push(formatEvent(item, {full: expand})); continue; }
    if (printed.has(call)) continue;
    printed.add(call);
    lines.push(...formatCall(call, {expand}));
  }
  return lines;
}

export function formatTurns({timeline, orphanEvents}, {full = false} = {}) {
  const lines = [];
  for (const item of timeline) {
    if (item.kind !== 'turn') { lines.push(`${localTime(item.epochMs)} ── ${markerText(item)} ──${item.session ? ` ${item.session}` : ''}`); continue; }
    lines.push(`${localTime(item.epochMs)} 回合${item.runId || item.qqMessageId ? ` (${idsText({runId: item.runId, qqMessageId: item.qqMessageId})})` : ''}`);
    lines.push(`  用户：${clip(item.userText, 200, full)}`);
    for (const call of item.calls) lines.push(`  工具：${callSummary(call)}`);
    for (const [index, reply] of item.replies.entries()) {
      const metrics = item.replyMetrics?.[index] ?? messageTextMetrics(reply);
      lines.push(`  回复：${clip(reply, 200, full)}（${metrics.characters} 字${metrics.hasLongHash ? '，含长哈希' : ''}）`);
    }
    if (item.outbound) lines.push(`  QQ 发出 ${item.outbound} 条`);
    if (item.aborted) lines.push('  （本回合中断）');
  }
  if (orphanEvents) lines.push(`（另有 ${orphanEvents} 条调用或回复不在本时间窗的任何回合内）`);
  return lines;
}

export function formatErrors({items, counts}) {
  const summary = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([code, count]) => `${code}×${count}`).join('，');
  return [`按错误码：${summary || '无'}`, ...items.map((item) => `${localTime(item.epochMs)} [${item.type}] ${item.code} ${item.tool ?? item.kind}${item.exitCode !== undefined ? ` 退出码=${item.exitCode}` : ''}${item.stderrRecorded ? ' 私有 stderr 已记录' : ''}${idsText(item.correlation, ['runId', 'qqMessageId', 'toolCallId']) ? ` (${idsText(item.correlation, ['runId', 'qqMessageId', 'toolCallId'])})` : ''}`)];
}

/** Text lists only flagged turns; the JSON view keeps every row. */
export function formatAudit(rows, {limit = Infinity} = {}) {
  const flagged = rows.filter((row) => row.flagged);
  return [`${rows.length} 个回合，${flagged.length} 个需要注意`, ...flagged.slice(0, limit).map((row) => {
    const notes = [
      ...row.denied.map((item) => `拒绝 ${item.tool}:${item.code}`),
      ...row.failures.map(item => `失败 ${item.tool}:${item.code}`),
      ...row.recoveries.map(item => `失败后成功 ${item.tool}:${item.code}`),
      ...row.clarificationRetries.map(item => `要求用户补充后仍调用 ${item.tool}:${item.code ?? item.outcome}`),
      ...row.retries.map((item) => `重试 ${item.tool}×${item.attempts}（失败 ${item.failures}，最终${OUTCOME[item.finalOutcome]}）`),
    ];
    return `${localTime(row.epochMs)}${row.runId ? ` runId=${row.runId}` : ''} 工具=[${row.tools.join(',')}]${notes.length ? ` 注意：${notes.join('；')}` : ''}`;
  })];
}
