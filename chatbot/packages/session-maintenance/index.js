// Operator-owned session maintenance. No model calls, delivery, scheduler or memory writes.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {zstdDecompressSync} from 'node:zlib';

export const DEFAULT_COMPACTION_POLICY = Object.freeze({
  idleTokenThreshold: 100_000,
  idleMinMs: 120 * 60 * 1000,
  nightlyTokenThreshold: 60_000,
  nightlyIdleMinMs: 15 * 60 * 1000,
  nightlyHourStart: 4,
  nightlyHourEnd: 5,
  timeZone: 'Asia/Shanghai',
});
const IDLE_STATUSES = new Set(['done', 'idle', 'completed', 'error', 'aborted']);

export function evaluateCompactionDecision({estimatedTokens, lastUserMessageAtMs, foregroundActive = false,
  nowMs = Date.now(), mode = 'auto', policy = DEFAULT_COMPACTION_POLICY}) {
  if (!['auto', 'idle', 'nightly'].includes(mode)) throw Error('session_compact_invalid_mode');
  const shanghaiHour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: policy.timeZone, hour: 'numeric', hourCycle: 'h23',
  }).format(new Date(nowMs)));
  const idleMs = lastUserMessageAtMs != null ? Math.max(0, nowMs - lastUserMessageAtMs) : Infinity;
  const facts = {estimatedTokens, lastUserMessageAtMs, foregroundActive, idleMs, shanghaiHour, mode};
  const decision = (shouldCompact, reason) => ({shouldCompact, reason, ...facts});
  if (foregroundActive) return decision(false, 'foreground_active');
  if (!Number.isFinite(estimatedTokens) || estimatedTokens <= 0) return decision(false, 'no_tokens');
  const nightly = mode === 'nightly' || (mode === 'auto'
    && shanghaiHour >= policy.nightlyHourStart && shanghaiHour < policy.nightlyHourEnd);
  if (nightly && estimatedTokens > policy.nightlyTokenThreshold && idleMs >= policy.nightlyIdleMinMs) {
    return decision(true, 'nightly_threshold');
  }
  if ((mode === 'idle' || mode === 'auto') && estimatedTokens > policy.idleTokenThreshold && idleMs >= policy.idleMinMs) {
    return decision(true, 'idle_threshold');
  }
  if (estimatedTokens <= policy.nightlyTokenThreshold) return decision(false, 'below_threshold');
  // Outside the nightly window a mid-size session waits on the daytime token threshold, not on idleness.
  if (!nightly && estimatedTokens <= policy.idleTokenThreshold) return decision(false, 'below_idle_threshold');
  return decision(false, 'not_idle_enough');
}

export function evaluateIdleOrganizeDecision({lastUserMessageAtMs, foregroundActive = false, hasPendingRaw = false,
  nowMs = Date.now(), policy = DEFAULT_COMPACTION_POLICY}) {
  const idleMs = lastUserMessageAtMs != null ? Math.max(0, nowMs - lastUserMessageAtMs) : Infinity;
  const decision = (shouldOrganize, reason) => ({shouldOrganize, reason, idleMs, hasPendingRaw});
  if (foregroundActive) return decision(false, 'foreground_active');
  if (!hasPendingRaw) return decision(false, 'no_pending_raw');
  if (idleMs >= policy.idleMinMs) return decision(true, 'idle_organize');
  return decision(false, 'not_idle_enough');
}

function isForegroundRace(error) {
  return ['SESSION_LIFECYCLE_CHANGED', 'FOREGROUND_ACTIVE', 'SESSION_ACTIVE'].includes(error?.code)
    || error?.details?.reason === 'session-changed'
    || /SESSION_LIFECYCLE_CHANGED|Session .* changed before compaction|Session .* has an active run|foreground[_ ]active/iu.test(error?.message ?? '');
}

// Only fixed lowercase memory_* codes may reach a trace; messages, paths and foreign codes collapse to a generic code.
const MEMORY_ERROR_CODE = /^memory_[a-z0-9_]{1,80}$/u;
export function organizerErrorCode(value) {
  const code = typeof value === 'string' ? value : value?.code;
  return typeof code === 'string' && MEMORY_ERROR_CODE.test(code) ? code : 'memory_organizer_failed';
}

export async function runSilentCompaction({sessionKey, inspectSession, compactSession, beforeCompact, onIdleOrganize, hasPendingRaw, onTrace,
  now = Date.now, mode = 'auto', dryRun = false, policy = DEFAULT_COMPACTION_POLICY}) {
  const initial = await inspectSession(sessionKey);
  let decision = evaluateCompactionDecision({...initial, nowMs: now(), mode, policy});
  // Never forward inspection extras, hook output, gateway results or exception text to a trace.
  const finish = async outcome => {
    await onTrace?.({source: 'session-maintenance', kind: 'session.silent_compact',
      correlation: {sessionKey, ...(initial.sessionId ? {sessionId: initial.sessionId} : {})},
      data: {compacted: outcome.compacted, dryRun, yielded: outcome.yielded === true,
        shouldCompact: decision.shouldCompact, reason: outcome.reason ?? decision.reason,
        mode, shanghaiHour: decision.shanghaiHour, idleMs: Number.isFinite(decision.idleMs) ? decision.idleMs : null}});
    return outcome;
  };
  if (!decision.shouldCompact && (hasPendingRaw !== undefined || onIdleOrganize !== undefined)) {
    const pending = typeof hasPendingRaw === 'function' ? await hasPendingRaw() : hasPendingRaw ?? false;
    const idleOrganizeDecision = evaluateIdleOrganizeDecision({...initial, hasPendingRaw: pending, nowMs: now(), policy});
    if (!idleOrganizeDecision.shouldOrganize || dryRun) {
      return finish({compacted: false, organized: false, dryRun, decision, idleOrganizeDecision});
    }
    let organized = true, error;
    try {
      const result = await onIdleOrganize?.({sessionKey, sessionId: initial.sessionId, decision, idleOrganizeDecision});
      // A pass that stops early (e.g. exhausted cursor-conflict retries) resolves with ok:false instead of throwing.
      if (result?.ok === false) {organized = false; error = organizerErrorCode(result.organizer?.reason ?? result.reason);}
    } catch (failure) {
      organized = false; error = organizerErrorCode(failure);
    }
    await onTrace?.({source: 'session-maintenance', kind: 'session.idle_organize',
      correlation: {sessionKey, ...(initial.sessionId ? {sessionId: initial.sessionId} : {})},
      data: {organized, dryRun: false, reason: organized ? 'idle_organize' : 'organize_failed', ...(organized ? {} : {error}),
        idleMs: Number.isFinite(idleOrganizeDecision.idleMs) ? idleOrganizeDecision.idleMs : null}});
    return {compacted: false, organized, dryRun: false, ...(!organized ? {reason: decision.reason} : {}), decision, idleOrganizeDecision};
  }
  if (!decision.shouldCompact || dryRun) return finish({compacted: false, dryRun, decision});
  try {
    await beforeCompact?.({sessionKey, sessionId: initial.sessionId, decision});
    // A hook can take time. Recheck even without a hook: never use an earlier idle snapshot to preempt chat.
    const current = await inspectSession(sessionKey);
    if (current.sessionId !== initial.sessionId || current.lifecycleRevision !== initial.lifecycleRevision
      || current.activeWriterRunId !== initial.activeWriterRunId) {
      return finish({compacted: false, yielded: true, reason: 'session_changed', decision});
    }
    decision = evaluateCompactionDecision({...current, nowMs: now(), mode, policy});
    if (!decision.shouldCompact) return finish({compacted: false, yielded: true, reason: decision.reason, decision});
    const result = await compactSession(sessionKey);
    // The native RPC can succeed without actually compacting (e.g. no compactable history).
    const compacted = result?.compacted !== false && result?.ok !== false;
    return finish({compacted, ...(!compacted ? {reason: 'not_compacted'} : {}), decision, result});
  } catch (error) {
    if (!isForegroundRace(error)) throw error;
    return finish({compacted: false, yielded: true, reason: 'session_changed', decision});
  }
}

const timestamp = value => {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
};
const latest = (...values) => {
  const times = values.map(timestamp).filter(value => value !== null);
  return times.length ? Math.max(...times) : null;
};
const hasTable = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const parseJson = (text, code) => {
  try {return JSON.parse(text);} catch {throw Error(code);}
};
function metadata(entry, transcript = {}) {
  const estimatedTokens = [entry.totalTokens, entry.contextTokens]
    .find(value => Number.isFinite(value) && value >= 0) ?? Math.ceil((transcript.bytes ?? 0) / 4);
  const writerActive = Boolean(entry.activeWriterRunId) && !IDLE_STATUSES.has(entry.status);
  return {sessionId: entry.sessionId ?? null, estimatedTokens,
    lastUserMessageAtMs: latest(entry.lastUserMessageAtMs, entry.lastUserMessageAt, entry.lastInteractionAt, transcript.lastUserMessageAtMs),
    foregroundActive: Boolean(entry.foregroundActive || entry.lifecycleRunId || writerActive
      || ['running', 'queued'].includes(entry.status) || transcript.foregroundActive),
    ...(entry.lifecycleRevision !== undefined ? {lifecycleRevision: entry.lifecycleRevision} : {}),
    ...(entry.activeWriterRunId !== undefined ? {activeWriterRunId: entry.activeWriterRunId} : {})};
}

function inspectDatabase(file, sessionKey, readLegacyEntry) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN');
    let entry;
    if (hasTable(db, 'session_nodes')) {
      // Canonical SQLite wins over a retained sessions.json, including deletion/reset.
      const row = db.prepare('SELECT current_session_id, entry_json FROM session_nodes WHERE session_key=?').get(sessionKey);
      entry = row ? {...parseJson(row.entry_json, 'session_compact_invalid_entry'), sessionId: row.current_session_id} : undefined;
    } else {
      entry = readLegacyEntry();
      if (!entry?.sessionId && hasTable(db, 'session_windows')) {
        const row = db.prepare('SELECT session_id FROM session_windows WHERE session_key=? ORDER BY updated_at DESC LIMIT 1').get(sessionKey);
        if (row) entry = {sessionId: row.session_id};
      }
    }
    if (!entry?.sessionId) return metadata({});
    const transcript = {bytes: 0, lastUserMessageAtMs: null, foregroundActive: false};
    if (hasTable(db, 'transcript_events')) {
      const columns = new Set(db.prepare('PRAGMA table_info(transcript_events)').all().map(row => row.name));
      const fields = ['event_json', 'event_zstd', 'event_utf8_bytes', 'message_role', 'created_at'].filter(name => columns.has(name));
      for (const row of db.prepare(`SELECT ${fields.join(',')} FROM transcript_events WHERE session_id=?`).iterate(entry.sessionId)) {
        let raw = row.event_json;
        // Newer native rows carry role/size facts even when their payload has moved to cold storage.
        if (!raw && row.event_zstd && (!row.message_role || row.event_utf8_bytes == null)) {
          raw = zstdDecompressSync(row.event_zstd, {maxOutputLength: 4 * 1024 * 1024}).toString('utf8');
        }
        transcript.bytes += row.event_utf8_bytes ?? Buffer.byteLength(raw ?? '', 'utf8');
        const record = raw ? parseJson(raw, 'session_compact_invalid_transcript') : {};
        if ((row.message_role ?? record.message?.role ?? record.role) === 'user') {
          transcript.lastUserMessageAtMs = latest(transcript.lastUserMessageAtMs, record.timestamp, record.message?.timestamp, row.created_at);
        }
      }
    }
    if (hasTable(db, 'session_pending_inputs')) {
      const queued = db.prepare(`SELECT MAX(accepted_at) AS at FROM session_pending_inputs
        WHERE session_key=? AND session_id=? AND state IN ('queued','interrupted')`).get(sessionKey, entry.sessionId);
      transcript.foregroundActive = queued.at != null;
      transcript.lastUserMessageAtMs = latest(transcript.lastUserMessageAtMs, queued.at);
    }
    db.exec('COMMIT');
    return metadata(entry, transcript);
  } finally {db.close();}
}

/** Read only the selected session; return metadata, never chat text or credentials. */
export function inspectRuntimeMainSession(runtimeRoot, {agentId = 'main', sessionKey} = {}) {
  if (typeof agentId !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/iu.test(agentId) || typeof sessionKey !== 'string' || !sessionKey.trim()) {
    throw Error('session_compact_invalid_target');
  }
  const agentRoot = path.join(path.resolve(runtimeRoot), 'agents', agentId);
  const sessionsRoot = path.join(agentRoot, 'sessions');
  const sessionsFile = path.join(sessionsRoot, 'sessions.json');
  const readLegacyEntry = () => fs.existsSync(sessionsFile)
    ? parseJson(fs.readFileSync(sessionsFile, 'utf8'), 'session_compact_invalid_store')[sessionKey] : undefined;
  const database = path.join(agentRoot, 'agent', 'openclaw-agent.sqlite');
  if (fs.existsSync(database)) return inspectDatabase(database, sessionKey, readLegacyEntry);
  const entry = readLegacyEntry();
  if (!entry?.sessionId) return metadata({});
  if (!/^[a-z0-9_-]+$/iu.test(entry.sessionId)) throw Error('session_compact_invalid_session_id');
  const transcript = {bytes: 0, lastUserMessageAtMs: null};
  // Historical JSONL files stay within the selected agent's sessions directory.
  const candidate = entry.sessionFile ? path.resolve(sessionsRoot, entry.sessionFile) : path.join(sessionsRoot, entry.sessionId + '.jsonl');
  if (path.dirname(candidate) !== sessionsRoot) throw Error('session_compact_invalid_transcript_path');
  if (fs.existsSync(candidate)) {
    const raw = fs.readFileSync(candidate, 'utf8');
    transcript.bytes = Buffer.byteLength(raw, 'utf8');
    for (const line of raw.split('\n').filter(line => line.trim())) {
      const record = parseJson(line, 'session_compact_invalid_transcript');
      if ((record.message?.role ?? record.role) === 'user') {
        transcript.lastUserMessageAtMs = latest(transcript.lastUserMessageAtMs, record.timestamp ?? record.message?.timestamp);
      }
    }
  }
  return metadata(entry, transcript);
}
