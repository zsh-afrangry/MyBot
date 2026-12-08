// Read-only memory organizer health from metadata-only traces.
// Never opens memory databases, raw rows or message text; only event kinds, timestamps and fixed memory_* codes.
import fs from 'node:fs';
import path from 'node:path';
import {organizerErrorCode} from '../../../chatbot/packages/session-maintenance/index.js';

export const ORGANIZER_FAILURE_THRESHOLD = 3;
const TAIL_BYTES = 2 * 1024 * 1024;

/** Parse the trailing JSONL window; a cut first line and malformed lines are skipped. Missing file -> []. */
export function readJsonlTail(file, bytes = TAIL_BYTES) {
  let fd;
  try {fd = fs.openSync(file, 'r');} catch {return [];}
  try {
    const size = fs.fstatSync(fd).size, start = Math.max(0, size - bytes), length = size - start;
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    const events = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {events.push(JSON.parse(line));} catch {}
    }
    return events;
  } finally {fs.closeSync(fd);}
}

const eventTime = event => Number.isFinite(event?.epochMs) ? event.epochMs : Date.parse(event?.at ?? '');

/** Reduce trace events to ordered organizer outcomes {at, ok, error?}. */
export function organizerOutcomes(events) {
  const outcomes = [];
  for (const event of events) {
    const at = eventTime(event);
    if (!Number.isFinite(at)) continue;
    if (event?.source === 'session-maintenance' && event.kind === 'session.idle_organize') {
      outcomes.push(event.data?.organized === true ? {at, ok: true} : {at, ok: false, error: organizerErrorCode(event.data?.error)});
    } else if (event?.kind === 'memory.organizer_before_compact_failed') {
      outcomes.push({at, ok: false, error: organizerErrorCode(event.data?.error)});
    } else if (event?.source === 'kurumi-memory' && event.kind === 'memory.organizer_pass' && event.data?.ok === true) {
      // Failed passes are already reported by the session-maintenance caller; counting both would double-count.
      outcomes.push({at, ok: true});
    }
  }
  return outcomes.sort((a, b) => a.at - b.at);
}

const iso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : null;

export function organizerHealth(outcomes, {threshold = ORGANIZER_FAILURE_THRESHOLD} = {}) {
  let consecutiveFailures = 0, lastError = null, lastFailureAt = null, lastSuccessAt = null;
  for (let index = outcomes.length - 1; index >= 0; index--) {
    const outcome = outcomes[index];
    if (outcome.ok) {lastSuccessAt = outcome.at; break;}
    consecutiveFailures++;
    if (lastError === null) {lastError = outcome.error ?? 'memory_organizer_failed'; lastFailureAt = outcome.at;}
  }
  return {failing: consecutiveFailures >= threshold, threshold, consecutiveFailures,
    lastError, lastFailureAt: iso(lastFailureAt), lastSuccessAt: iso(lastSuccessAt), observed: outcomes.length};
}

export function checkOrganizerHealth(stateRoot, options = {}) {
  const events = [
    ...readJsonlTail(path.join(stateRoot, 'channel', 'trace-events.jsonl'), options.tailBytes),
    ...readJsonlTail(path.join(stateRoot, 'channel', 'memory-events.jsonl'), options.tailBytes),
  ];
  return organizerHealth(organizerOutcomes(events), options);
}
