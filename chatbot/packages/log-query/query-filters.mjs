// Pure query filtering, normalized severity, safe value-only search and time-window helpers.
import {eventError} from './log-query-views.mjs';
import {SEVERITIES, STAT_BUCKETS} from './sources.js';

export const SEVERITY_RANK = Object.freeze({info: 0, warn: 1, error: 2});
const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const BUCKET_MS = Object.freeze({
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 3600_000,
  '6h': 6 * 3600_000,
  '1d': DAY_MS,
});

function isFailedToolResult(item) {
  const data = item?.data ?? {};
  return data.isError === true
    || data.summary?.ok === false
    || data.businessOutcome === 'error'
    || ['error', 'failed', 'rejected', 'blocked'].includes(data.summary?.status);
}

/**
 * Normalized severity across native log lines and structured business/host events.
 * Preserves native `data.level` untouched while ensuring business failures, access
 * denials, tool errors and run timeouts are queryable via a single severity axis.
 */
export function eventSeverity(item) {
  const data = item?.data ?? {};
  const level = String(data.level ?? '').toUpperCase();
  if (level === 'ERROR' || level === 'FATAL') return 'error';
  if (item?.kind === 'qq.silent_drop_suspected') return 'error';
  if (['agent.tool_result', 'agent.tool_nested'].includes(item?.kind) && isFailedToolResult(item)) return 'error';
  if (['trajectory.session_ended', 'trajectory.model_completed', 'trajectory.artifacts'].includes(item?.kind)) {
    const status = String(data.status ?? data.finalStatus ?? '');
    if (data.timedOut === true || data.aborted === true || ['error', 'failed', 'timed_out', 'aborted'].includes(status)) {
      return 'error';
    }
  }
  const classified = eventError(item, {fullContent: true});
  if (classified && classified.type !== 'host_warning') return 'error';
  if (level === 'WARN') return 'warn';
  if (classified?.type === 'host_warning') return 'warn';
  if (item?.kind === 'outbound.session_warning') return 'warn';
  if (item?.kind === 'trajectory.prompt_observed' && data.matchesAssembledPrompt === false) return 'warn';
  return 'info';
}

export function matchesSeverity(item, {severities = [], minSeverity} = {}) {
  if (!severities.length && !minSeverity) return true;
  const sev = eventSeverity(item);
  if (severities.length && !severities.includes(sev)) return false;
  if (minSeverity && SEVERITY_RANK[sev] < SEVERITY_RANK[minSeverity]) return false;
  return true;
}

export function severityExcludesInfo({severities = [], minSeverity} = {}) {
  if (minSeverity && SEVERITY_RANK[minSeverity] >= SEVERITY_RANK.warn) return true;
  if (severities.length && !severities.includes('info')) return true;
  return false;
}

/** Collect leaf scalar values only (no JSON keys, no sourceRef filesystem paths). */
export function eventValueText(item) {
  const parts = [];
  const visit = (value, depth = 0) => {
    if (value === null || value === undefined || depth > 12) return;
    if (typeof value === 'string') {
      if (value) parts.push(value);
      return;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      parts.push(String(value));
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      for (const child of Object.values(value)) visit(child, depth + 1);
    }
  };
  visit(item?.source);
  visit(item?.kind);
  visit(item?.at);
  visit(item?.correlation);
  visit(item?.data);
  return parts.join('\n').toLocaleLowerCase('zh-CN');
}

/**
 * Parse whitespace-separated search terms with optional double-quoted phrases
 * and leading `-` negation (e.g. `paper "timed out" -known`).
 */
export function parseSearchQuery(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return {include: [], exclude: []};
  const include = [], exclude = [];
  const tokenPattern = /(-?)"([^"]+)"|(\S+)/gu;
  for (const match of text.matchAll(tokenPattern)) {
    let negated = false;
    let term = '';
    if (match[2] !== undefined) {
      negated = match[1] === '-';
      term = match[2];
    } else {
      const token = match[3] ?? '';
      if (token.startsWith('-') && token.length > 1) {
        negated = true;
        term = token.slice(1);
      } else {
        term = token;
      }
    }
    const normalized = term.toLocaleLowerCase('zh-CN').trim();
    if (!normalized) continue;
    if (negated) exclude.push(normalized);
    else include.push(normalized);
  }
  return {include, exclude};
}

/**
 * Linear-time safe wildcard substring match (`*` = 0+ chars, `?` = 1 char).
 * Immune to ReDoS regardless of caller input.
 */
function matchGlobSubstring(haystack, pattern) {
  if (!pattern.includes('*') && !pattern.includes('?')) return haystack.includes(pattern);
  const parts = pattern.split('*').filter(Boolean);
  if (!parts.length) return true;
  let pos = 0;
  for (const segment of parts) {
    const found = findSegmentWithQuestion(haystack, segment, pos);
    if (found < 0) return false;
    pos = found + segment.length;
  }
  return true;
}

function findSegmentWithQuestion(haystack, segment, start) {
  if (!segment.includes('?')) return haystack.indexOf(segment, start);
  const max = haystack.length - segment.length;
  outer: for (let i = start; i <= max; i += 1) {
    for (let j = 0; j < segment.length; j += 1) {
      const ch = segment[j];
      if (ch !== '?' && haystack[i + j] !== ch) continue outer;
    }
    return i;
  }
  return -1;
}

export function matchesSearch(item, parsedQuery) {
  if (!parsedQuery || (!parsedQuery.include.length && !parsedQuery.exclude.length)) return true;
  const text = eventValueText(item);
  for (const term of parsedQuery.include) if (!matchGlobSubstring(text, term)) return false;
  for (const term of parsedQuery.exclude) if (matchGlobSubstring(text, term)) return false;
  return true;
}

/** Shanghai midnight (00:00:00+08:00) containing `epochMs`. */
export function shanghaiDayStart(epoch) {
  const shifted = epoch + SHANGHAI_OFFSET_MS;
  return Math.floor(shifted / DAY_MS) * DAY_MS - SHANGHAI_OFFSET_MS;
}

export function resolveSinceRange(since, now, parseDuration) {
  if (since === 'all') return {from: 0, to: now};
  if (since === 'today') return {from: shanghaiDayStart(now), to: now};
  if (since === 'yesterday') {
    const todayStart = shanghaiDayStart(now);
    return {from: todayStart - DAY_MS, to: todayStart};
  }
  const ms = parseDuration(since);
  return {from: now - ms, to: now};
}

export function bucketDurationMs(bucket) {
  if (!STAT_BUCKETS.includes(bucket)) throw Error(`Invalid stats bucket: ${bucket}`);
  return BUCKET_MS[bucket];
}

export function floorShanghaiBucket(epoch, bucketMs) {
  const shifted = epoch + SHANGHAI_OFFSET_MS;
  return Math.floor(shifted / bucketMs) * bucketMs - SHANGHAI_OFFSET_MS;
}

export function validateSeverities(severities = [], minSeverity) {
  if (severities.some(s => !SEVERITIES.includes(s))) throw Error('Invalid severity');
  if (minSeverity !== undefined && !SEVERITIES.includes(minSeverity)) throw Error('Invalid min-severity');
}
