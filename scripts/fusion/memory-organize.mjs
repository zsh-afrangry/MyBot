#!/usr/bin/env node
// Document 29 operator dry-run. Production is read as bytes only; all SQLite
// opens, migration and organization target a disposable private snapshot.
// --apply sends snapshot text to the configured paid model, writes a private
// review report, then removes the sandbox. It never applies memory to production.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseEnv} from 'node:util';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {RecordApplication} from '../../chatbot/plugins/kurumi-memory/system/application.js';
import {migrateMemoryV3} from '../../chatbot/plugins/kurumi-memory/system/migration.js';
import {NOTICE_V3, SCHEMA_V3} from '../../chatbot/plugins/kurumi-memory/system/policy.js';
import {emptyState, MEMORY_NOTICE} from '../../chatbot/packages/memory-continuity/index.js';
import {createTraceSink} from '../../chatbot/packages/observability/index.js';
import {runOrganizerPass, renderOrganizerReport} from '../../chatbot/plugins/kurumi-memory/system/organizer.js';

const DEFAULT_PROD_ROOT = '/home/afrangry/.openclaw-fusion';
class OrganizerCliError extends Error {
  constructor(code) {super(code); this.code = code;}
}
const fail = code => new OrganizerCliError(code);
const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const usage = `Usage: node scripts/fusion/memory-organize.mjs (--snapshot-prod | --live) [--dry-run | --apply]
  --snapshot-prod    read-only copy to disposable temp sandbox (never writes production)
  --live             incremental organizer pass against an already-migrated v3 runtime store
  --prod-root DIR    runtime root (default: ${DEFAULT_PROD_ROOT})
  --dry-run          denoised ingestion and JSON counts only; default, no model calls
  --apply            organize using the configured paid model
  --provider NAME    default: kurumi-memory system.organizerModel, else prefer deepseek; Chat Completions only
  --model ID         configured model ID, optionally provider/ID
  --batch-limit N    raw rows per batch, 1–100 (default: 35)
  --max-batches N    successful batches per pass (default: 30)
  --out PATH         private report (default for --snapshot-prod: test-output/memory-dryrun-report.md)
`;

function parseArgs(argv) {
  const options = {prodRoot: DEFAULT_PROD_ROOT, apply: false, batchLimit: 35, maxBatches: 30,
    out: undefined};
  const values = new Map([['--prod-root', 'prodRoot'], ['--provider', 'provider'], ['--model', 'model'],
    ['--batch-limit', 'batchLimit'], ['--max-batches', 'maxBatches'], ['--out', 'out']]);
  let mode;
  for (let index = 0; index < argv.length; index++) {
    const [flag, ...rest] = argv[index].split('='), inlineValue = rest.length ? rest.join('=') : undefined;
    if (flag === '--help' && inlineValue === undefined) return {help: true};
    if (flag === '--snapshot-prod' && inlineValue === undefined) {options.snapshotProd = true; continue;}
    if (flag === '--live' && inlineValue === undefined) {options.live = true; continue;}
    if (['--dry-run', '--apply'].includes(flag) && inlineValue === undefined) {
      if (mode && mode !== flag) throw fail('memory_organizer_conflicting_modes');
      mode = flag; options.apply = flag === '--apply'; continue;
    }
    if (!values.has(flag)) throw fail('memory_organizer_invalid_argument');
    const value = inlineValue ?? argv[++index];
    if (!value || value.startsWith('--')) throw fail('memory_organizer_missing_argument');
    options[values.get(flag)] = value;
  }
  if (options.snapshotProd && options.live) throw fail('memory_organizer_conflicting_modes');
  if (!options.snapshotProd && !options.live) throw fail('memory_organizer_snapshot_required');
  if (options.snapshotProd && options.out === undefined) options.out = 'test-output/memory-dryrun-report.md';
  for (const key of ['batchLimit', 'maxBatches']) {
    if (!/^\d+$/u.test(String(options[key]))) throw fail('memory_organizer_invalid_limit');
    options[key] = Number(options[key]);
    if (!Number.isSafeInteger(options[key]) || options[key] < 1 || key === 'batchLimit' && options[key] > 100) throw fail('memory_organizer_invalid_limit');
  }
  return options;
}

// Check every ancestor, including a symlink at a missing/dangling leaf. Copied
// symlinks must never cause later migration, cleanup or report writes to escape.
function noSymlinks(file) {
  const absolute = path.resolve(file);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, {throwIfNoEntry: false});
    if (!stat) return;
    if (stat.isSymbolicLink()) throw fail('memory_snapshot_symlink_rejected');
  }
}

function stamp(file) {
  const stat = fs.lstatSync(file, {throwIfNoEntry: false, bigint: true});
  if (!stat) return null;
  if (!stat.isFile()) throw fail('memory_snapshot_not_regular');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function copyPrivateFile(source, target) {
  const input = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let output;
  try {
    const stat = fs.fstatSync(input);
    if (!stat.isFile()) throw fail('memory_snapshot_not_regular');
    output = fs.openSync(target, 'wx', 0o600);
    const buffer = Buffer.alloc(1024 * 1024);
    // A concurrently growing WAL cannot make a capture attempt unbounded.
    let remaining = stat.size;
    while (remaining) {
      const count = fs.readSync(input, buffer, 0, Math.min(buffer.length, remaining), null);
      if (!count) throw fail('memory_snapshot_changed');
      let written = 0;
      while (written < count) written += fs.writeSync(output, buffer, written, count - written);
      remaining -= count;
    }
  } finally {fs.closeSync(input); if (output !== undefined) fs.closeSync(output);}
}

function snapshotDatabase(source, target) {
  // READONLY SQLite can still create/update production SHM. First capture only
  // bytes (including WAL/SHM/journal), check a stable window, then vacuum locally.
  const suffixes = ['', '-wal', '-shm', '-journal'];
  for (let attempt = 0; attempt < 3; attempt++) {
    const staging = fs.mkdtempSync(path.join(path.dirname(target), '.memory-capture-'));
    try {
      fs.chmodSync(staging, 0o700);
      const sources = suffixes.map(suffix => source + suffix);
      sources.forEach(noSymlinks);
      const before = sources.map(stamp), staged = path.join(staging, 'source.sqlite');
      if (!before[0]) throw fail('memory_snapshot_changed');
      for (const [index, file] of sources.entries()) if (before[index]) copyPrivateFile(file, staged + suffixes[index]);
      const after = sources.map(stamp);
      if (before.some((value, index) => value !== after[index])) continue;
      const db = new DatabaseSync(staged);
      try {
        db.exec('PRAGMA busy_timeout=2000');
        if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw fail('memory_snapshot_integrity_failed');
        db.exec("VACUUM INTO '" + target.replaceAll("'", "''") + "'");
      } finally {db.close();}
      fs.chmodSync(target, 0o600);
      return;
    } catch (error) {
      fs.rmSync(target, {force: true});
      if (error.code !== 'ENOENT' && error.code !== 'memory_snapshot_changed') throw error;
    } finally {fs.rmSync(staging, {recursive: true, force: true});}
  }
  throw fail('memory_snapshot_busy');
}

function copyMemoryDirectory(source, target) {
  noSymlinks(source);
  if (!fs.existsSync(source)) {fs.mkdirSync(target, {mode: 0o700}); return;}
  if (!fs.lstatSync(source).isDirectory()) throw fail('memory_snapshot_not_directory');
  fs.mkdirSync(target, {mode: 0o700});
  const entries = fs.readdirSync(source, {withFileTypes: true});
  for (const entry of entries) {
    const src = path.join(source, entry.name), dst = path.join(target, entry.name);
    if (entry.isSymbolicLink()) throw fail('memory_snapshot_symlink_rejected');
    if (entry.isDirectory()) copyMemoryDirectory(src, dst);
    else if (!entry.isFile()) throw fail('memory_snapshot_not_regular');
    else if (/\.(?:sqlite|db)-(?:wal|shm|journal)$/u.test(entry.name)) {
      // A sidecar without its database is ambiguous, not an empty memory store.
      if (!fs.existsSync(src.replace(/-(?:wal|shm|journal)$/u, ''))) throw fail('memory_snapshot_orphan_sidecar');
    } else if (/\.(?:sqlite|db)$/u.test(entry.name)) snapshotDatabase(src, dst);
    else copyPrivateFile(src, dst);
  }
}

function initializeSnapshot(workspace, ownerId, backupRoot) {
  const file = path.join(workspace, '.kurumi-memory/state.sqlite'), notice = path.join(workspace, 'MEMORY.md');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, '', {mode: 0o600, flag: 'wx'});
    const db = new DatabaseSync(file);
    try {
      db.exec(SCHEMA_V3);
      const {facts: ignored, ...aux} = emptyState(ownerId);
      db.prepare('INSERT INTO memory_aux VALUES(1,?)').run(JSON.stringify(aux));
    } finally {db.close();}
    fs.writeFileSync(notice, NOTICE_V3, {mode: 0o600});
    return;
  }
  const db = new DatabaseSync(file, {readOnly: true});
  let version;
  try {version = db.prepare('PRAGMA user_version').get().user_version;} finally {db.close();}
  if (!fs.existsSync(notice)) fs.writeFileSync(notice, version === 3 ? NOTICE_V3 : MEMORY_NOTICE, {mode: 0o600, flag: 'wx'});
  const location = {workspace, ownerId}, preview = migrateMemoryV3(location);
  migrateMemoryV3({...location, backupRoot, apply: true, expectedStateHash: preview.stateHash});
}

function configuredModel(config, prodRoot, options) {
  const envFile = path.join(prodRoot, '.env'); noSymlinks(envFile);
  const runtimeEnvFile = path.join(prodRoot, 'runtime-env.json'); noSymlinks(runtimeEnvFile);
  const runtimeEnv = fs.existsSync(runtimeEnvFile) ? JSON.parse(fs.readFileSync(runtimeEnvFile, 'utf8')) : {};
  const env = {...process.env, ...runtimeEnv, ...(fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, 'utf8')) : {})};
  const expand = value => typeof value === 'string' ? value.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/gu, (_, key) => env[key] ?? '') : '';
  const providers = config.models?.providers ?? {};
  // Explicit CLI selection wins; otherwise the repo-managed organizerModel; otherwise legacy deepseek preference.
  const configured = config.plugins?.entries?.['kurumi-memory']?.config?.system?.organizerModel;
  if (configured !== undefined && (typeof configured !== 'string' || !/^[^/\s]+\/\S+$/u.test(configured))) throw fail('memory_organizer_invalid_model_config');
  let providerName = options.provider, modelId = options.model;
  if (providerName === undefined && modelId === undefined && configured) modelId = configured;
  if (modelId?.includes('/')) {
    const slash = modelId.indexOf('/'), prefix = modelId.slice(0, slash);
    if (providerName && providerName !== prefix) throw fail('memory_organizer_model_provider_mismatch');
    providerName = prefix; modelId = modelId.slice(slash + 1);
  }
  const compatible = provider => provider && (!provider.api || provider.api === 'openai-completions' || provider.api === 'openai-responses');
  const primary = config.agents?.entries?.main?.model?.primary ?? config.agents?.defaults?.model?.primary;
  const primaryProvider = typeof primary === 'string' ? primary.split('/')[0] : undefined;
  providerName ??= compatible(providers.deepseek) ? 'deepseek' : compatible(providers[primaryProvider]) ? primaryProvider
    : Object.keys(providers).find(name => compatible(providers[name]));
  const provider = providers[providerName];
  if (!compatible(provider)) throw fail('memory_organizer_chat_provider_required');
  const models = (provider.models ?? []).map(model => typeof model === 'string' ? {id: model} : model);
  modelId ??= (providerName === 'deepseek' ? models.find(model => /flash|chat/iu.test(model.id))?.id : undefined)
    ?? (primaryProvider === providerName ? primary.slice(providerName.length + 1) : undefined) ?? models[0]?.id;
  if (!modelId || !models.some(model => model.id === modelId)) throw fail('memory_organizer_model_unavailable');
  const key = provider.apiKey?.source === 'env' ? env[provider.apiKey.id] : expand(provider.apiKey);
  if (typeof key !== 'string' || !key.trim()) throw fail('memory_organizer_credential_unavailable');
  const endpoint = new URL(expand(provider.baseUrl));
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw fail('memory_organizer_invalid_endpoint');
  const api = provider.api === 'openai-responses' ? 'openai-responses' : 'openai-completions';
  const basePath = endpoint.pathname.replace(/\/+$/u, '');
  if (api === 'openai-responses') {
    endpoint.pathname = basePath.endsWith('/responses') ? basePath : basePath + '/responses';
  } else {
    endpoint.pathname = basePath.endsWith('/chat/completions') ? basePath : basePath + '/chat/completions';
  }
  const entry = models.find(model => model.id === modelId);
  const maxTokens = Number.isInteger(entry?.maxTokens) && entry.maxTokens >= 8192 ? Math.min(entry.maxTokens, 16384) : 8192;
  return {endpoint: endpoint.href, api, key, modelId, maxTokens};
}

function modelSummarizer(model, fetchImpl) {
  return async ({systemPrompt, ...data}) => {
    const isResponses = model.api === 'openai-responses';
    const payload = isResponses
      ? {model: model.modelId, instructions: systemPrompt, input: JSON.stringify(data),
        max_output_tokens: model.maxTokens ?? 8192, text: {format: {type: 'json_object'}}, store: false}
      : {model: model.modelId, stream: false, temperature: 0.2, max_tokens: model.maxTokens ?? 8192,
        response_format: {type: 'json_object'}, messages: [{role: 'system', content: systemPrompt}, {role: 'user', content: JSON.stringify(data)}]};
    const response = await fetchImpl(model.endpoint, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180000),
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + model.key},
      body: JSON.stringify(payload)});
    // Never include an HTTP body, model reply or transport exception in output.
    if (!response.ok) throw fail('memory_organizer_model_http_failed');
    const result = await response.json();
    if (isResponses) {
      if (result.status === 'incomplete' && result.incomplete_details?.reason === 'max_output_tokens') {
        throw fail('memory_organizer_model_output_truncated');
      }
      const outputs = Array.isArray(result.output) ? result.output : [];
      if (outputs.some(item => item?.type === 'function_call')) throw fail('memory_organizer_model_tools_forbidden');
      const text = typeof result.output_text === 'string' && result.output_text.trim()
        ? result.output_text
        : outputs.flatMap(item => Array.isArray(item?.content) ? item.content : [])
          .filter(part => part?.type === 'output_text' && typeof part.text === 'string')
          .map(part => part.text).join('');
      if (!text.trim()) throw fail('memory_organizer_invalid_response');
      try {return JSON.parse(text);} catch {throw fail('memory_organizer_invalid_response');}
    }
    const choice = result.choices?.[0];
    if (choice?.finish_reason === 'length') throw fail('memory_organizer_model_output_truncated');
    if (choice?.message?.tool_calls?.length) throw fail('memory_organizer_model_tools_forbidden');
    if (typeof choice?.message?.content !== 'string') throw fail('memory_organizer_invalid_response');
    try {return JSON.parse(choice.message.content);} catch {throw fail('memory_organizer_invalid_response');}
  };
}

function reportTarget(out, prodRoot) {
  const target = path.resolve(out);
  noSymlinks(target);
  if (within(prodRoot, target) || within(DEFAULT_PROD_ROOT, target)) throw fail('memory_organizer_production_output_forbidden');
  return target;
}

function writeReport(target, report, prodRoot) {
  reportTarget(target, prodRoot);
  fs.mkdirSync(path.dirname(target), {recursive: true, mode: 0o700});
  const temporary = path.join(path.dirname(target), '.memory-report-' + randomUUID());
  try {
    fs.writeFileSync(temporary, report, {mode: 0o600, flag: 'wx'});
    fs.renameSync(temporary, target);
  } finally {fs.rmSync(temporary, {force: true});}
}

async function organizeSnapshot(options, {fetchImpl, tempParent}) {
  const prodRoot = path.resolve(options.prodRoot);
  noSymlinks(prodRoot);
  if (!fs.statSync(prodRoot).isDirectory()) throw fail('memory_snapshot_not_directory');
  const configFile = path.join(prodRoot, 'openclaw.json'); noSymlinks(configFile);
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8')), ownerId = config.channels?.['kurumi-qq']?.ownerId;
  if (typeof ownerId !== 'string' || !/^\d{5,12}$/u.test(ownerId)) throw fail('memory_organizer_owner_required');
  const target = options.apply ? reportTarget(options.out, prodRoot) : undefined;
  noSymlinks(tempParent);
  if (within(prodRoot, path.resolve(tempParent)) || within(DEFAULT_PROD_ROOT, path.resolve(tempParent))) throw fail('memory_snapshot_roots_overlap');
  const sandbox = fs.mkdtempSync(path.join(tempParent, 'kurumi-memory-organize-'));
  let store;
  try {
    fs.chmodSync(sandbox, 0o700);
    const workspace = path.join(sandbox, 'workspace'), backupRoot = path.join(sandbox, 'backup');
    fs.mkdirSync(workspace, {mode: 0o700}); fs.mkdirSync(backupRoot, {mode: 0o700});
    copyMemoryDirectory(path.join(prodRoot, 'workspace/.kurumi-memory'), path.join(workspace, '.kurumi-memory'));
    const notice = path.join(prodRoot, 'workspace/MEMORY.md'); noSymlinks(notice);
    if (fs.existsSync(notice)) copyPrivateFile(notice, path.join(workspace, 'MEMORY.md'));
    const hostSource = path.join(prodRoot, 'agents/main/agent/openclaw-agent.sqlite'), hostCopy = path.join(sandbox, 'host.sqlite');
    noSymlinks(hostSource);
    if (fs.existsSync(hostSource)) snapshotDatabase(hostSource, hostCopy);
    initializeSnapshot(workspace, ownerId, backupRoot);
    store = new RecordApplication({workspace, ownerId});
    const ingest = store.ingestHost(hostCopy), rows = store.rawRows();
    const originBreakdown = {owner_said: 0, she_said: 0, tool_result: 0, external: 0};
    for (const row of rows) originBreakdown[row.origin] = (originBreakdown[row.origin] ?? 0) + 1;
    const cursor = store.db.prepare("SELECT after_seq FROM memory_cursors WHERE name='main'").get()?.after_seq ?? 0;
    const stats = {ok: true, mode: options.apply ? 'apply' : 'dry-run', totalRawRows: rows.length,
      visibleRawRows: rows.filter(row => !store.masked(row)).length, originBreakdown,
      batchCount: Math.ceil(rows.filter(row => row.seq > cursor).length / options.batchLimit), batchLimit: options.batchLimit, ingest};
    if (!options.apply) return stats;
    const model = configuredModel(config, prodRoot, options);
    const organizer = await runOrganizerPass(store, {summarizeBatch: modelSummarizer(model, fetchImpl),
      batchLimit: options.batchLimit, maxBatches: options.maxBatches});
    writeReport(target, renderOrganizerReport(store, {stats: organizer}), prodRoot);
    return {...stats, ok: organizer.ok, organizer, reportWritten: true};
  } finally {
    try {store?.close();} finally {fs.rmSync(sandbox, {recursive: true, force: true});}
  }
}

export async function runLiveOrganizerPass({
  runtimeRoot = DEFAULT_PROD_ROOT, apply = true, provider, model, batchLimit = 35, maxBatches = 30,
  out, fetchImpl = globalThis.fetch,
} = {}) {
  const prodRoot = path.resolve(runtimeRoot);
  noSymlinks(prodRoot);
  if (!fs.statSync(prodRoot).isDirectory()) throw fail('memory_snapshot_not_directory');
  const configFile = path.join(prodRoot, 'openclaw.json'); noSymlinks(configFile);
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8')), ownerId = config.channels?.['kurumi-qq']?.ownerId;
  if (typeof ownerId !== 'string' || !/^\d{5,12}$/u.test(ownerId)) throw fail('memory_organizer_owner_required');
  const target = apply && out ? reportTarget(out, prodRoot) : undefined;
  const workspace = config.agents?.entries?.main?.workspace ?? path.join(prodRoot, 'workspace');
  const dbFile = path.join(workspace, '.kurumi-memory/state.sqlite');
  noSymlinks(dbFile);
  if (!fs.existsSync(dbFile)) throw fail('memory_organizer_v3_required');
  const probe = new DatabaseSync(dbFile, {readOnly: true});
  let version;
  try {version = probe.prepare('PRAGMA user_version').get().user_version;} finally {probe.close();}
  if (version !== 3) throw fail('memory_organizer_v3_required');
  const hostDb = config.plugins?.entries?.['kurumi-memory']?.config?.system?.hostDatabase
    ?? path.join(prodRoot, 'agents/main/agent/openclaw-agent.sqlite');
  let store;
  try {
    store = new RecordApplication({workspace, ownerId});
    const ingest = fs.existsSync(hostDb) ? store.ingestHost(hostDb) : {imported: 0, skipped: 0};
    const rows = store.rawRows();
    const originBreakdown = {owner_said: 0, she_said: 0, tool_result: 0, external: 0};
    for (const row of rows) originBreakdown[row.origin] = (originBreakdown[row.origin] ?? 0) + 1;
    const cursor = store.db.prepare("SELECT after_seq FROM memory_cursors WHERE name='main'").get()?.after_seq ?? 0;
    const stats = {ok: true, target: 'live', mode: apply ? 'apply' : 'dry-run', totalRawRows: rows.length,
      visibleRawRows: rows.filter(row => !store.masked(row)).length, originBreakdown,
      batchCount: Math.ceil(rows.filter(row => row.seq > cursor).length / batchLimit), batchLimit, ingest};
    if (!apply) return stats;
    const selected = configuredModel(config, prodRoot, {provider, model});
    const organizer = await runOrganizerPass(store, {summarizeBatch: modelSummarizer(selected, fetchImpl),
      batchLimit, maxBatches});
    if (target) writeReport(target, renderOrganizerReport(store, {stats: organizer}), prodRoot);
    try {
      const sink = createTraceSink(path.join(prodRoot, 'channel', 'memory-events.jsonl'));
      sink.emit({source: 'kurumi-memory', kind: 'memory.organizer_pass', data: {
        ok: organizer.ok, done: organizer.done, batchesProcessed: organizer.batchesProcessed,
        skippedEmptyBatches: organizer.skippedEmptyBatches, recordsWritten: organizer.recordsWritten,
        droppedCommands: organizer.droppedCommands, conflicts: organizer.conflicts,
      }});
    } catch {}
    return {...stats, ok: organizer.ok, organizer, reportWritten: Boolean(target)};
  } finally {store?.close();}
}

// Injectable transport/output is for offline fixtures; the executable uses the
// native fetch. Only this boundary emits output, and only fixed codes/counts.
export async function memoryOrganizeMain(argv = process.argv.slice(2), {
  fetchImpl = globalThis.fetch, stdout = process.stdout, stderr = process.stderr, tempParent = os.tmpdir(),
} = {}) {
  try {
    const options = parseArgs(argv);
    if (options.help) {stdout.write(usage); return 0;}
    const result = options.live
      ? await runLiveOrganizerPass({runtimeRoot: options.prodRoot, apply: options.apply, provider: options.provider,
        model: options.model, batchLimit: options.batchLimit, maxBatches: options.maxBatches, out: options.out, fetchImpl})
      : await organizeSnapshot(options, {fetchImpl, tempParent});
    stdout.write(JSON.stringify(result) + '\n');
    return result.ok ? 0 : 1;
  } catch (error) {
    // Only errors minted in this module carry printable codes. A transport or
    // model exception can put arbitrary private text in its message or code.
    const code = error instanceof OrganizerCliError ? error.code : 'memory_organizer_failed';
    stderr.write(JSON.stringify({ok: false, error: code}) + '\n');
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await memoryOrganizeMain();
