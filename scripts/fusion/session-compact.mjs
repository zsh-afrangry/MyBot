#!/usr/bin/env node
// Default: read-only inspection. --apply may call paid organization/compaction models,
// write v3 memory, compact the selected native session via Gateway and emit metadata-only private traces.
// No QQ delivery/restart.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {primaryOwner, sessionFor, validatePolicy} from '../../chatbot/packages/access-control/index.js';
import {createTraceSink} from '../../chatbot/packages/observability/index.js';
import {inspectRuntimeMainSession, runSilentCompaction} from '../../chatbot/packages/session-maintenance/index.js';
import {runLiveOrganizerPass} from './memory-organize.mjs';
import {organizerErrorCode} from '../../chatbot/packages/session-maintenance/index.js';
import {REPO_ROOT, STATE_DIR} from './lib/runtime-paths.mjs';

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Probe organizer backlog without ingestion, cursor updates or schema creation. */
export function hasPendingMemoryRaw(runtimeRoot, cfg) {
  let memoryDb, hostDb;
  try {
    const workspace = cfg.agents?.entries?.main?.workspace ?? path.join(runtimeRoot, 'workspace');
    const memoryFile = path.join(workspace, '.kurumi-memory/state.sqlite');
    if (!fs.existsSync(memoryFile)) return false;
    memoryDb = new DatabaseSync(memoryFile, {readOnly: true});
    memoryDb.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN');
    if (memoryDb.prepare('PRAGMA user_version').get().user_version !== 3) return false;
    const afterSeq = memoryDb.prepare("SELECT after_seq FROM memory_cursors WHERE name='main'").get()?.after_seq ?? 0;
    if (memoryDb.prepare('SELECT 1 FROM memory_raw WHERE seq > ? LIMIT 1').get(afterSeq)) return true;

    const hostFile = cfg.plugins?.entries?.['kurumi-memory']?.config?.system?.hostDatabase
      ?? path.join(runtimeRoot, 'agents/main/agent/openclaw-agent.sqlite');
    if (!fs.existsSync(hostFile)) return false;
    hostDb = new DatabaseSync(hostFile, {readOnly: true});
    hostDb.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN');
    const sessionKey = sessionFor(primaryOwner(cfg));
    const canonical = hostDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_nodes'").get();
    const sessionId = canonical
      ? hostDb.prepare('SELECT current_session_id FROM session_nodes WHERE session_key=?').get(sessionKey)?.current_session_id
      : inspectRuntimeMainSession(runtimeRoot, {sessionKey}).sessionId;
    if (!sessionId) return false;
    // event_seq is the host sequence; memory_raw.seq is the organizer's independent cursor.
    const ingestedSeq = memoryDb.prepare('SELECT MAX(event_seq) AS seq FROM memory_raw WHERE session_id=?').get(sessionId).seq ?? 0;
    const hostSeq = hostDb.prepare(`SELECT MAX(seq) AS seq FROM transcript_events
      WHERE session_id=? AND message_role IN ('user','assistant')`).get(sessionId).seq ?? 0;
    return hostSeq > ingestedSeq;
  } catch {
    return false;
  } finally {
    hostDb?.close(); memoryDb?.close();
  }
}

export async function runSessionCompactCli(argv = process.argv.slice(2), {
  repoRoot = REPO_ROOT, env = process.env, request, organize = runLiveOrganizerPass,
  checkPendingRaw = hasPendingMemoryRaw, now = Date.now,
  stdout = text => process.stdout.write(text),
} = {}) {
  const {values} = parseArgs({args: argv, options: {
    'dry-run': {type: 'boolean'}, apply: {type: 'boolean'}, mode: {type: 'string', default: 'auto'},
    'runtime-root': {type: 'string', default: STATE_DIR}, json: {type: 'boolean'},
    'skip-organize': {type: 'boolean'},
  }});
  if (values.apply && values['dry-run']) throw Error('session_compact_conflicting_flags');
  if (!['auto', 'idle', 'nightly'].includes(values.mode)) throw Error('session_compact_invalid_mode');
  const runtimeRoot = path.resolve(values['runtime-root']);
  const runtimeConfigFile = path.join(runtimeRoot, 'openclaw.json');
  const cfg = readJson(fs.existsSync(runtimeConfigFile) ? runtimeConfigFile : path.join(repoRoot, 'config/runtime.config.json'));
  const policyFile = path.join(repoRoot, 'config/access-control.json');
  const owner = fs.existsSync(policyFile)
    ? validatePolicy(readJson(policyFile)).subjects.find(subject => subject.role === 'owner') : primaryOwner(cfg);
  if (cfg.channels?.['kurumi-qq']?.ownerId && cfg.channels['kurumi-qq'].ownerId !== owner.qq) {
    throw Error('session_compact_owner_mismatch');
  }
  const sessionKey = sessionFor(owner);
  const dryRun = values.apply !== true;
  const sink = dryRun ? null : createTraceSink(path.join(runtimeRoot, 'channel', 'trace-events.jsonl'));
  const v3Enabled = cfg.plugins?.entries?.['kurumi-memory']?.config?.system?.enabled === true;
  const organizeEnabled = v3Enabled && !values['skip-organize'] && typeof organize === 'function';
  const beforeCompact = !dryRun && organizeEnabled
    ? async () => {
      let error;
      try {
        const result = await organize({runtimeRoot, apply: true, batchLimit: 50, maxBatches: 10});
        if (result?.ok === false) error = organizerErrorCode(result.organizer?.reason ?? result.reason);
      } catch (failure) {
        error = organizerErrorCode(failure);
      }
      // Metadata-only failure trace with a fixed code; never block silent compaction on organizer errors.
      if (error) sink?.emit({source: 'session-maintenance', kind: 'memory.organizer_before_compact_failed', data: {sessionKey, error}});
    }
    : undefined;
  const outcome = await runSilentCompaction({sessionKey, dryRun, mode: values.mode, now,
    inspectSession: key => inspectRuntimeMainSession(runtimeRoot, {sessionKey: key}),
    beforeCompact,
    ...(organizeEnabled ? {
      hasPendingRaw: () => checkPendingRaw(runtimeRoot, cfg),
      onIdleOrganize: () => organize({runtimeRoot, apply: true, batchLimit: 50, maxBatches: 10}),
    } : {}),
    compactSession: async key => {
      const envFile = path.join(runtimeRoot, 'runtime-env.json');
      const runtimeEnv = {...env, ...(fs.existsSync(envFile) ? readJson(envFile) : {})};
      const port = Number(cfg.gateway?.port ?? runtimeEnv.OPENCLAW_GATEWAY_PORT ?? 18890);
      const token = runtimeEnv.OPENCLAW_GATEWAY_TOKEN;
      if (!token || !Number.isInteger(port) || port < 1024 || port > 65535) throw Error('session_compact_gateway_unavailable');
      const call = request ?? (await import('openclaw/plugin-sdk/gateway-runtime')).callGatewayFromCli;
      return call('sessions.compact', {config: cfg, url: 'ws://127.0.0.1:' + port, token, timeout: '180000', json: true},
        {key}, {deviceIdentity: null, sharedStateMode: 'read-only'});
    },
    onTrace: sink ? event => sink.emit(event) : undefined,
  });
  // Native results may contain a generated summary. Only publish controller metadata.
  const output = {sessionKey, compacted: outcome.compacted, dryRun, yielded: outcome.yielded === true,
    reason: outcome.reason ?? outcome.decision.reason, decision: outcome.decision,
    organized: outcome.organized === true, idleOrganize: outcome.idleOrganizeDecision ?? null};
  stdout(values.json ? JSON.stringify(output) + '\n'
    : `session.silent_compact ${dryRun ? 'dry_run' : output.compacted ? 'compacted' : output.yielded ? 'yielded' : 'skipped'} (${output.reason})\n`);
  return output;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSessionCompactCli().catch(() => {
    // Paths, malformed JSON and Gateway errors can contain private input or credentials.
    console.error(JSON.stringify({error: 'session_compact_failed'}));
    process.exitCode = 1;
  });
}
