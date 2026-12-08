// Offline only: synthetic trace files in a temp dir; no production state, model or QQ.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {checkOrganizerHealth, organizerHealth, organizerOutcomes, readJsonlTail} from '../lib/health-organizer.mjs';

const base = Date.parse('2026-12-07T06:00:00Z'), hour = 3_600_000;
const PRIVATE = 'SYNTHETIC_PRIVATE_CHAT_NOT_FOR_OUTPUT';
const idle = (n, organized, error) => ({source: 'session-maintenance', kind: 'session.idle_organize', epochMs: base + n * hour,
  data: {organized, dryRun: false, reason: organized ? 'idle_organize' : 'organize_failed', ...(error ? {error} : {}), note: PRIVATE}});
const pass = (n, ok) => ({source: 'kurumi-memory', kind: 'memory.organizer_pass', at: new Date(base + n * hour).toISOString(), data: {ok}});
const beforeCompact = (n, error) => ({source: 'session-maintenance', kind: 'memory.organizer_before_compact_failed', epochMs: base + n * hour, data: {error}});

test('three consecutive failures after a success are failing and report the newest fixed code', () => {
  const health = organizerHealth(organizerOutcomes([idle(0, true), idle(1, false), beforeCompact(2, 'memory_organizer_model_output_truncated'),
    idle(3, false, 'memory_organizer_model_http_failed')]));
  assert.equal(health.failing, true); assert.equal(health.consecutiveFailures, 3);
  assert.equal(health.lastError, 'memory_organizer_model_http_failed');
  assert.equal(health.lastSuccessAt, new Date(base).toISOString());
  assert.equal(health.lastFailureAt, new Date(base + 3 * hour).toISOString());
});

test('a successful idle run or organizer pass resets the streak; failed passes are not double-counted', () => {
  assert.equal(organizerHealth(organizerOutcomes([idle(0, false), idle(1, false), idle(2, true), idle(3, false)])).consecutiveFailures, 1);
  const viaPass = organizerHealth(organizerOutcomes([idle(0, false), idle(1, false), pass(2, true), idle(3, false)]));
  assert.equal(viaPass.consecutiveFailures, 1); assert.equal(viaPass.failing, false);
  const failedPass = organizerHealth(organizerOutcomes([idle(0, false), pass(0.5, false), idle(1, false)]));
  assert.equal(failedPass.consecutiveFailures, 2);
  assert.equal(organizerHealth([]).failing, false);
});

test('legacy events without codes and unsafe codes collapse to the generic code without leaking text', () => {
  const health = organizerHealth(organizerOutcomes([idle(0, false), idle(1, false, 'ERR_SQLITE_ERROR'), idle(2, false, 'memory_/home/private')]));
  assert.equal(health.failing, true); assert.equal(health.lastError, 'memory_organizer_failed');
  assert(!JSON.stringify(health).includes(PRIVATE)); assert(!JSON.stringify(health).includes('/home/private'));
  assert.equal(organizerHealth(organizerOutcomes([idle(0, false, 'memory_cursor_conflict')]), {threshold: 1}).lastError, 'memory_cursor_conflict');
});

test('tail reader skips a cut first line and malformed JSON; missing files read as empty', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-health-organizer-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'events.jsonl');
  const lines = [JSON.stringify(idle(0, true)), 'not json', JSON.stringify(idle(1, false))];
  fs.writeFileSync(file, lines.join('\n') + '\n');
  assert.equal(readJsonlTail(file).length, 2);
  const tailBytes = Buffer.byteLength(lines[2] + '\n') + 5;
  const tail = readJsonlTail(file, tailBytes);
  assert.equal(tail.length, 1); assert.equal(tail[0].data.organized, false);
  assert.deepEqual(readJsonlTail(path.join(dir, 'missing.jsonl')), []);
});

test('checkOrganizerHealth merges trace and memory event files in time order', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-health-organizer-root-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'channel'));
  const write = (name, events) => fs.writeFileSync(path.join(root, 'channel', name), events.map(e => JSON.stringify(e)).join('\n') + '\n');
  write('trace-events.jsonl', [idle(1, false), idle(2, false), idle(4, false), idle(5, false)]);
  write('memory-events.jsonl', [pass(3, true)]);
  const health = checkOrganizerHealth(root);
  assert.equal(health.consecutiveFailures, 2); assert.equal(health.failing, false); assert.equal(health.observed, 5);
  write('memory-events.jsonl', [pass(0, true)]);
  assert.equal(checkOrganizerHealth(root).failing, true);
  assert.equal(checkOrganizerHealth(path.join(root, 'absent')).observed, 0);
});
