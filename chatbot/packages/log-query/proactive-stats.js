// Metadata projections only: never instantiate WakeStore (it migrates/writes).
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {redactText} from '../observability/index.js';
import {DEFAULT_RESTRAINT_POLICY} from '../proactive-core/policy.js';

const runColumns = 'run_id,event_key,trigger_kind,status,reason,created,expires,usage_tokens,model_started_at';
const messageColumns = `m.message_key,m.run_id,m.created,m.status,m.reason,m.replied_at,m.writeback_status,
  m.source_card IS NOT NULL AS has_source_card`;
const identifier = value => typeof value === 'string' && /^[\w.:/+@-]{1,256}$/u.test(value) ? redactText(value) : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const increment = (object, key) => { Object.defineProperty(object,key,{value:(Object.hasOwn(object,key) ? object[key] : 0)+1,enumerable:true,writable:true,configurable:true}); };
const writebackStatus = value => ['injected','fallback','failed'].includes(value) ? value : 'pending';

// readonly_shm prevents SQLite from creating/updating a WAL index. SQLite
// shares an already writable SHM mapping within a process, so live WAL reads
// use a fresh reader process. Checkpointed files need no WAL recovery and use
// immutable mode; it must never be used when a WAL file is present.
function databaseSnapshot(file, query, isolated = false) {
  if (!fs.existsSync(file)) return null;
  const hasWal = fs.existsSync(file + '-wal');
  if (hasWal && !isolated) {
    const child = spawnSync(process.execPath, [import.meta.filename, '--read-proactive-db'], {
      input: JSON.stringify({file, query}), encoding: 'utf8', timeout: 8000, maxBuffer: 32 * 1024 * 1024,
    });
    if (child.error || child.status !== 0) throw Object.assign(new Error('proactive_database_read_failed'), {
      code:'proactive_database_read_failed', readerCode:child.error?.code ?? 'reader_exit_' + child.status,
    });
    try { return JSON.parse(child.stdout); } catch { throw new Error('proactive_database_read_failed'); }
  }
  const uri = pathToFileURL(path.resolve(file));
  uri.searchParams.set('mode', 'ro');
  uri.searchParams.set(hasWal ? 'readonly_shm' : 'immutable', '1');
  const db = new DatabaseSync(uri.href, {readOnly: true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN;');
    if (query.runId !== undefined) {
      return {
        run: db.prepare(`SELECT ${runColumns} FROM wake_run WHERE run_id=?`).get(query.runId) ?? null,
        messages: db.prepare(`SELECT ${messageColumns} FROM wake_message m WHERE m.run_id=? ORDER BY m.created,m.rowid`).all(query.runId),
        bilibili: db.prepare('SELECT video_id,seen_at FROM wake_bilibili_seen WHERE run_id=? ORDER BY seen_at,video_id').all(query.runId),
      };
    }
    const control = db.prepare('SELECT scope,paused,paused_until,last_activity FROM wake_control ORDER BY last_activity DESC,scope LIMIT 1').get() ?? null;
    return {
      control,
      runs: db.prepare(`SELECT ${runColumns} FROM wake_run WHERE created BETWEEN ? AND ? ORDER BY created DESC,run_id`).all(query.fromMs, query.toMs),
      messages: db.prepare(`SELECT ${messageColumns} FROM wake_message m JOIN wake_run r ON r.run_id=m.run_id
        WHERE m.created BETWEEN ? AND ? ORDER BY m.created,m.rowid`).all(query.fromMs, query.toMs),
      bilibili: db.prepare('SELECT run_id,seen_at FROM wake_bilibili_seen WHERE seen_at BETWEEN ? AND ?').all(query.fromMs, query.toMs),
      // The current ignored streak is independent of the reporting window.
      history: db.prepare(`SELECT m.created,m.replied_at,
        CASE WHEN json_valid(r.binding) THEN json_extract(r.binding,'$.restraint.ignoredWindowMs') END AS ignored_window_ms
        FROM wake_message m JOIN wake_run r ON r.run_id=m.run_id
        WHERE m.status='delivered' AND r.scope=? AND m.created<=? ORDER BY m.created DESC,m.rowid DESC`)
        .all(control?.scope ?? '', query.nowMs),
    };
  } finally { db.close(); }
}

function dayFormatter(timeZone) {
  const format = new Intl.DateTimeFormat('en-CA', {timeZone, year:'numeric', month:'2-digit', day:'2-digit'});
  return at => {
    const parts = Object.fromEntries(format.formatToParts(at).map(({type,value}) => [type,value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
}

function emptySummary() {
  return {
    totalWakes:0, wakesByStatus:{silent:0,completed:0,delivered:0,failed:0,cancelled:0,interrupted:0,unknown:0},
    wakesByTrigger:{idle:0,fallback:0,manual:0}, totalNotifies:0, deliveredNotifies:0, repliedNotifies:0,
    replyRate:null, ignoredStreak:0, totalTokens:0, bilibiliReads:0,
    writebackByStatus:{injected:0,fallback:0,failed:0,pending:0}, notifyByReason:{},
  };
}

function messageMetadata(row) {
  return {messageKey:identifier(row.message_key), status:identifier(row.status), reason:identifier(row.reason),
    repliedAt:row.replied_at ?? null, writebackStatus:writebackStatus(row.writeback_status), hasSourceCard:!!row.has_source_card};
}

function runMetadata(row, dayKey) {
  return {runId:identifier(row.run_id), eventKey:identifier(row.event_key), triggerKind:identifier(row.trigger_kind),
    status:identifier(row.status), reason:identifier(row.reason), created:row.created, usageTokens:count(row.usage_tokens), dayKey:dayKey(row.created)};
}

export function readProactiveStats(runtimeRoot, {fromMs = 0, toMs, nowMs = Date.now(), timeZone = 'Asia/Shanghai'} = {}) {
  toMs ??= nowMs;
  if (![fromMs,toMs,nowMs].every(value => Number.isSafeInteger(value) && value >= 0) || fromMs > toMs) throw new Error('Invalid proactive time range');
  const dayKey = dayFormatter(timeZone), summary = emptySummary();
  const snapshot = databaseSnapshot(path.join(runtimeRoot, 'state/proactive/proactive.sqlite'), {fromMs,toMs,nowMs});
  const control = {paused:!!snapshot?.control?.paused, pausedUntil:snapshot?.control?.paused_until ?? null, lastActivityAt:snapshot?.control?.last_activity ?? null};
  if (!snapshot) return {available:false, runs:[], stats:summary, control, summary, daily:[], recentRuns:[]};
  const days = new Map(), messagesByRun = new Map(), readsByRun = new Map();
  const day = at => {
    const key = dayKey(at);
    if (!days.has(key)) days.set(key, {dayKey:key,wakes:0,notifies:0,delivered:0,replied:0,tokens:0,bilibiliReads:0});
    return days.get(key);
  };
  for (const row of snapshot.runs) {
    summary.totalWakes++;
    increment(summary.wakesByStatus, Object.hasOwn(summary.wakesByStatus, row.status) ? row.status : 'unknown');
    increment(summary.wakesByTrigger, identifier(row.trigger_kind) ?? 'unknown');
    summary.totalTokens += count(row.usage_tokens);
    day(row.created).wakes++; day(row.created).tokens += count(row.usage_tokens);
  }
  for (const row of snapshot.messages) {
    summary.totalNotifies++; day(row.created).notifies++;
    increment(summary.writebackByStatus, writebackStatus(row.writeback_status));
    increment(summary.notifyByReason, identifier(row.reason) ?? 'unknown');
    if (row.status === 'delivered') {
      summary.deliveredNotifies++; day(row.created).delivered++;
      if (row.replied_at != null && row.replied_at >= row.created && row.replied_at <= nowMs) {
        summary.repliedNotifies++; day(row.created).replied++;
      }
    }
    if (!messagesByRun.has(row.run_id)) messagesByRun.set(row.run_id, []);
    messagesByRun.get(row.run_id).push(messageMetadata(row));
  }
  summary.replyRate = summary.deliveredNotifies ? summary.repliedNotifies / summary.deliveredNotifies : null;
  for (const row of snapshot.history) {
    if (control.lastActivityAt != null && row.created <= control.lastActivityAt || row.replied_at != null && row.replied_at <= nowMs) break;
    const window = count(row.ignored_window_ms) || DEFAULT_RESTRAINT_POLICY.ignoredWindowMs;
    if (nowMs - row.created >= window) summary.ignoredStreak++;
  }
  for (const row of snapshot.bilibili) {
    summary.bilibiliReads++; day(row.seen_at).bilibiliReads++;
    readsByRun.set(row.run_id, (readsByRun.get(row.run_id) ?? 0) + 1);
  }
  return {available:true, control, summary, daily:[...days.values()].sort((a,b) => a.dayKey.localeCompare(b.dayKey)),
    recentRuns:snapshot.runs.slice(0,20).map(row => ({...runMetadata(row,dayKey), messages:messagesByRun.get(row.run_id) ?? [], bilibiliReads:readsByRun.get(row.run_id) ?? 0}))};
}

const eventFields = {
  'proactive.run':['status','reason','code','triggerKind'], 'proactive.model':['durationMs'],
  'proactive.query':['kind','status','code','sourceId','hash','ok'],
  'proactive.bilibili':['mode','videoId','source','status','remainingToday','remainingThisWake','ok'],
  'proactive.exploration':['sourceId','tool','status','ok'], 'proactive.record':['action','id','version'],
  'proactive.notify_blocked':['reason','notifyReason'], 'proactive.delivery':['key','status','reason','hasSourceCard'],
  'proactive.writeback':['key','status','attempts'],
};
const numericFields = new Set(['durationMs','remainingToday','remainingThisWake','version','attempts']);
const usageFields = ['input','output','total','inputTokens','outputTokens','totalTokens','cacheRead','cacheWrite','cacheReadTokens','cacheWriteTokens','reasoningTokens'];

// Shared by the audit and generic trace adapter, even with --full-content.
export function sanitizeProactiveEvent(value) {
  if (!Object.hasOwn(eventFields,value?.kind)) return null;
  const atValue = value.epochMs ?? value.at ?? value.timestamp;
  const at = typeof atValue === 'number' ? atValue : Date.parse(atValue);
  if (!Number.isSafeInteger(at) || !Number.isFinite(new Date(at).getTime())) return null;
  const data = {}, raw = value.data ?? {};
  for (const key of eventFields[value.kind]) {
    const item = raw[key];
    if (numericFields.has(key)) { if (Number.isSafeInteger(item) && item >= 0) data[key] = item; }
    else if (key === 'hasSourceCard' || key === 'ok') { if (typeof item === 'boolean') data[key] = item; }
    else { const safe = identifier(item); if (safe !== null) data[key] = safe; }
  }
  if (value.kind === 'proactive.model' && raw.usage && typeof raw.usage === 'object') {
    data.usage = Object.fromEntries(usageFields.filter(key => Number.isSafeInteger(raw.usage[key]) && raw.usage[key] >= 0).map(key => [key,raw.usage[key]]));
  }
  if (value.kind === 'proactive.run' && Array.isArray(raw.messages)) {
    data.messages = raw.messages.map(row => ({key:identifier(row?.key), status:identifier(row?.status)}));
  }
  const runId = identifier(value.correlation?.runId);
  return {at:new Date(at).toISOString(), epochMs:at, source:'proactive', kind:value.kind,
    ...(identifier(value.eventId) ? {eventId:identifier(value.eventId)} : {}), correlation:runId ? {runId} : {}, data};
}

function runEvents(runtimeRoot, runId) {
  const events = [], issues = [];
  for (const suffix of ['.1','']) {
    let text;
    try { text = fs.readFileSync(path.join(runtimeRoot,'state/proactive/trace.jsonl') + suffix,'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') issues.push('trace_read_failed'); continue; }
    for (const line of text.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      try {
        const raw = JSON.parse(line);
        if (raw.correlation?.runId !== runId) continue;
        const event = sanitizeProactiveEvent(raw);
        if (event) events.push(event); else issues.push('trace_record_invalid');
      } catch { issues.push('trace_record_invalid'); }
    }
  }
  const seen = new Set();
  return {events:events.sort((a,b) => a.epochMs-b.epochMs).filter(event => {
    if (!event.eventId) return true;
    if (seen.has(event.eventId)) return false;
    seen.add(event.eventId); return true;
  }), issues};
}

export function readProactiveRunAudit(runtimeRoot, runId) {
  if (typeof runId !== 'string' || !runId || runId.length > 256) throw new Error('Invalid proactive run ID');
  const snapshot = databaseSnapshot(path.join(runtimeRoot,'state/proactive/proactive.sqlite'), {runId});
  const {events,issues} = runEvents(runtimeRoot,runId), row = snapshot?.run;
  const messages = (snapshot?.messages ?? []).map(item => ({...messageMetadata(item), created:item.created}));
  const bilibiliReads = (snapshot?.bilibili ?? []).map(item => ({videoId:identifier(item.video_id), seenAt:item.seen_at, dayKey:dayFormatter('Asia/Shanghai')(item.seen_at)}));
  const failed = [], warnings = [...issues];
  if (!snapshot) warnings.push('proactive_database_missing');
  else if (!row) warnings.push('run_not_found');
  if (['failed','interrupted'].includes(row?.status)) failed.push('run_' + row.status);
  if (messages.some(message => message.status === 'unknown') || events.some(event => event.kind === 'proactive.delivery' && event.data.status === 'unknown')) failed.push('delivery_unknown');
  if (messages.some(message => message.writebackStatus === 'failed') || events.some(event => event.kind === 'proactive.writeback' && event.data.status === 'failed')) failed.push('writeback_failed');
  if (events.some(event => event.kind === 'proactive.run' && ['failed','interrupted'].includes(event.data.status))) failed.push('run_failed_in_trace');
  if (messages.some(message => message.writebackStatus === 'fallback') || events.some(event => event.kind === 'proactive.writeback' && event.data.status === 'fallback')) warnings.push('writeback_fallback');
  if (events.some(event => ['proactive.query','proactive.bilibili','proactive.exploration'].includes(event.kind)
    && (['failed','error'].includes(event.data.status) || event.data.ok === false))) warnings.push('query_failed');
  if (events.some(event => event.kind === 'proactive.notify_blocked')) warnings.push('notify_blocked');
  const finished = events.filter(event => event.kind === 'proactive.run').at(-1);
  const model = events.filter(event => event.kind === 'proactive.model');
  return {available:snapshot !== null, run:row ? {...runMetadata(row,dayFormatter('Asia/Shanghai')),
    expires:row.expires, modelStartedAt:row.model_started_at ?? null,
    durationMs:finished && finished.epochMs >= row.created ? finished.epochMs-row.created : null,
    modelDurationMs:model.length ? model.reduce((sum,event) => sum+(event.data.durationMs ?? 0),0) : null} : null,
    messages, bilibiliReads, events:events.map(({at,kind,data}) => ({at,kind,data})),
    verdict:{status:failed.length ? 'failed' : warnings.length ? 'warn' : 'clean', reasons:[...new Set([...failed,...warnings])]}};
}

// Fixed private reader entry point; no SQL or executable input from callers.
if (process.argv[1] === import.meta.filename && process.argv[2] === '--read-proactive-db') {
  try {
    const {file,query} = JSON.parse(fs.readFileSync(0,'utf8'));
    console.log(JSON.stringify(databaseSnapshot(file,query,true)));
  } catch { process.exitCode = 1; }
}
