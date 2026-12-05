#!/usr/bin/env node
// Default: read-only inspection. --apply may call a paid compaction model and writes
// only the selected native session via Gateway plus a metadata-only private trace. No QQ delivery/restart.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {primaryOwner, sessionFor, validatePolicy} from '../../chatbot/packages/access-control/index.js';
import {createTraceSink} from '../../chatbot/packages/observability/index.js';
import {inspectRuntimeMainSession, runSilentCompaction} from '../../chatbot/packages/session-maintenance/index.js';
import {runLiveOrganizerPass} from './memory-organize.mjs';
import {REPO_ROOT, STATE_DIR} from './lib/runtime-paths.mjs';

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export async function runSessionCompactCli(argv = process.argv.slice(2), {
  repoRoot = REPO_ROOT, env = process.env, request, organize = runLiveOrganizerPass, now = Date.now,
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
  const call = dryRun ? null : request ?? (await import('openclaw/plugin-sdk/gateway-runtime')).callGatewayFromCli;
  const v3Enabled = cfg.plugins?.entries?.['kurumi-memory']?.config?.system?.enabled === true;
  const beforeCompact = !dryRun && v3Enabled && !values['skip-organize'] && typeof organize === 'function'
    ? async () => {
      try {
        await organize({runtimeRoot, apply: true, batchLimit: 50, maxBatches: 10});
      } catch {
        // Metadata-only failure trace; never block silent compaction on organizer errors.
        sink?.emit({source: 'session-maintenance', kind: 'memory.organizer_before_compact_failed', data: {sessionKey}});
      }
    }
    : undefined;
  const outcome = await runSilentCompaction({sessionKey, dryRun, mode: values.mode, now,
    inspectSession: key => inspectRuntimeMainSession(runtimeRoot, {sessionKey: key}),
    beforeCompact,
    compactSession: async key => {
      const envFile = path.join(runtimeRoot, 'runtime-env.json');
      const runtimeEnv = {...env, ...(fs.existsSync(envFile) ? readJson(envFile) : {})};
      const port = Number(cfg.gateway?.port ?? runtimeEnv.OPENCLAW_GATEWAY_PORT ?? 18890);
      const token = runtimeEnv.OPENCLAW_GATEWAY_TOKEN;
      if (!token || !Number.isInteger(port) || port < 1024 || port > 65535) throw Error('session_compact_gateway_unavailable');
      return call('sessions.compact', {config: cfg, url: 'ws://127.0.0.1:' + port, token, timeout: '180000', json: true},
        {key}, {deviceIdentity: null, sharedStateMode: 'read-only'});
    },
    onTrace: sink ? event => sink.emit(event) : undefined,
  });
  // Native results may contain a generated summary. Only publish controller metadata.
  const output = {sessionKey, compacted: outcome.compacted, dryRun, yielded: outcome.yielded === true,
    reason: outcome.reason ?? outcome.decision.reason, decision: outcome.decision};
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
